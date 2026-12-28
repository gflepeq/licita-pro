import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";

// Cliente HTTP de Mercado Público compartido por la sincronización y las páginas.
// La API rechaza peticiones simultáneas del mismo ticket (Codigo 10500), incluso
// entre la v1 y la v2 de Compra Ágil, así que TODAS las llamadas pasan por una
// sola cola en serie con una pausa mínima.

export const MP_BASE = "https://api.mercadopublico.cl/servicios/v1/publico";
export const MP_TICKET = process.env.MERCADO_PUBLICO_TICKET || "";
const CA_BASE = process.env.COMPRA_AGIL_API_BASE || "https://api2.mercadopublico.cl";
const CA_TICKET = process.env.COMPRA_AGIL_API_TICKET || MP_TICKET;

const GAP_MS = 300;

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Cola en serie con prioridad: las consultas que espera un usuario (prioridad 1)
// se atienden antes que la sincronización de fondo (prioridad 0).
type Tarea = { prioridad: number; run: () => Promise<void> };
type Queue = { tareas: Tarea[]; activa: boolean; last: number };
const g = globalThis as unknown as { __mpQueues?: Record<string, Queue> };
g.__mpQueues ??= {};

const prioridadCtx = new AsyncLocalStorage<number>();

/** Ejecuta `fn` con sus llamadas a Mercado Público en prioridad alta. */
export function conPrioridad<T>(fn: () => Promise<T>): Promise<T> {
  return prioridadCtx.run(1, fn);
}

async function procesar(name: string, gapMs: number) {
  const q = g.__mpQueues![name];
  if (q.activa) return;
  q.activa = true;
  try {
    while (q.tareas.length) {
      // La de mayor prioridad primero; a igual prioridad, por orden de llegada.
      let i = 0;
      for (let k = 1; k < q.tareas.length; k++) if (q.tareas[k].prioridad > q.tareas[i].prioridad) i = k;
      const [t] = q.tareas.splice(i, 1);
      const wait = q.last + gapMs - Date.now();
      if (wait > 0) await sleep(wait);
      await t.run();
      q.last = Date.now();
    }
  } finally {
    q.activa = false;
  }
}

function enqueue<T>(name: string, gapMs: number, fn: () => Promise<T>, label = ""): Promise<T> {
  const q = (g.__mpQueues![name] ??= { tareas: [], activa: false, last: 0 });
  const prioridad = prioridadCtx.getStore() ?? 0;
  return new Promise<T>((resolve, reject) => {
    q.tareas.push({
      prioridad,
      run: async () => {
        const t0 = Date.now();
        try {
          resolve(await fn());
        } catch (e) {
          reject(e);
        } finally {
          if (process.env.MP_DEBUG) console.log(`[mp-api] ${name} p${prioridad} ${label} ${Date.now() - t0} ms`);
        }
      },
    });
    void procesar(name, gapMs);
  });
}

export class MpRateLimit extends Error {}

/** GET a la API v1. Devuelve null ante error; lanza MpRateLimit si la API pide esperar. */
export async function mpGet<T = Record<string, unknown>>(
  path: string,
  timeoutMs = 20000
): Promise<T | null> {
  if (!MP_TICKET) return null;
  const sep = path.includes("?") ? "&" : "?";
  const url = `${MP_BASE}/${path}${sep}ticket=${MP_TICKET}`;
  return enqueue("mp", GAP_MS, async () => {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(timeoutMs),
        headers: { Accept: "application/json" },
        cache: "no-store",
      });
      const ct = res.headers.get("content-type") ?? "";
      if (!ct.includes("json")) return null;
      const data = (await res.json()) as Record<string, unknown>;
      // Errores y rate-limit llegan como { Codigo, Mensaje } sin Listado.
      if (data && "Mensaje" in data && !("Listado" in data)) {
        if (Number(data.Codigo) === 10500) throw new MpRateLimit(String(data.Mensaje));
        return null;
      }
      return res.ok ? (data as T) : null;
    } catch (e) {
      if (e instanceof MpRateLimit) throw e;
      return null;
    }
  }, path.slice(0, 60));
}

/** Igual que mpGet, con reintentos ante rate-limit. */
export async function mpGetRetry<T = Record<string, unknown>>(
  path: string,
  tries = 3
): Promise<T | null> {
  for (let i = 0; i < tries; i++) {
    try {
      return await mpGet<T>(path);
    } catch (e) {
      if (!(e instanceof MpRateLimit)) return null;
      await sleep(1200 * (i + 1));
    }
  }
  return null;
}

/**
 * Busca el código de proveedor de un RUT (con puntos y guion: "76.543.210-3").
 * Null si la empresa no existe en Mercado Público; lanza un error si la API falla.
 */
export async function buscarProveedor(rut: string): Promise<{ codigo: string; nombre: string } | null> {
  const url = `${MP_BASE}/Empresas/BuscarProveedor?rutempresaproveedor=${encodeURIComponent(rut)}&ticket=${MP_TICKET}`;
  for (let i = 0; i < 5; i++) {
    const data = await enqueue("mp", GAP_MS, async () => {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(20000), cache: "no-store" });
        // "No hay resultados" llega como HTTP 500 con { Codigo, Mensaje }.
        return (await res.json()) as {
          listaEmpresas?: { CodigoEmpresa?: string; NombreEmpresa?: string }[];
          Mensaje?: string;
        };
      } catch {
        return null;
      }
    }, "BuscarProveedor");
    const e = data?.listaEmpresas?.[0];
    if (e?.CodigoEmpresa) return { codigo: String(e.CodigoEmpresa), nombre: String(e.NombreEmpresa ?? "").trim() };
    if (/no hay resultados/i.test(data?.Mensaje ?? "")) return null;
    await sleep(1200 * (i + 1));
  }
  throw new Error("BuscarProveedor sin respuesta válida");
}

/** GET a la API v2 de Compra Ágil (lenta: ~15-20 s por página de 50). */
export async function caGet<T = Record<string, unknown>>(
  path: string,
  timeoutMs = 90000
): Promise<T | null> {
  if (!CA_TICKET) return null;
  return enqueue("mp", GAP_MS, async () => {
    try {
      const res = await fetch(`${CA_BASE}/v2/compra-agil${path}`, {
        signal: AbortSignal.timeout(timeoutMs),
        headers: { ticket: CA_TICKET, Accept: "application/json" },
        cache: "no-store",
      });
      if (!res.ok) return null;
      const data = (await res.json()) as { success?: string; payload?: T };
      return data?.success === "OK" ? (data.payload ?? null) : null;
    } catch {
      return null;
    }
  }, "ca" + path.slice(0, 60));
}

// ---------- Normalización ----------

/** Fecha de la API (hora Chile, sin zona) → "YYYY-MM-DDTHH:MM:SS" o null. */
export function mpFecha(s: unknown): string | null {
  if (!s) return null;
  const m = String(s).trim().match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(:\d{2})?/);
  if (m) return `${m[1]}T${m[2]}${m[3] ?? ":00"}`;
  const d = String(s).match(/^(\d{4}-\d{2}-\d{2})$/);
  return d ? `${d[1]}T00:00:00` : null;
}

export function cleanRegion(r: unknown): string {
  const raw = String(r ?? "").trim();
  if (!raw) return "";
  const cleaned =
    raw
      .replace(/^Regi[oó]n\s+(del?\s+|de\s+la\s+|de\s+)?/i, "")
      .replace(/\s+de\s+Santiago$/i, "")
      .trim() || raw;
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

export function mapEstadoLic(codigo: unknown, estado?: unknown): string {
  const c = Number(codigo);
  if (c === 5) return "Publicada";
  if (c === 6) return "Cerrada";
  if (c === 7) return "Desierta";
  if (c === 8) return "Adjudicada";
  if (c === 18) return "Revocada";
  if (c === 19) return "Suspendida";
  const e = String(estado ?? "").toLowerCase();
  if (e.includes("public")) return "Publicada";
  if (e.includes("cerrad")) return "Cerrada";
  if (e.includes("desiert")) return "Desierta";
  if (e.includes("adjudic")) return "Adjudicada";
  return "Cerrada";
}

export function mapEstadoCA(codigo: unknown): string {
  const c = String(codigo ?? "").toLowerCase();
  if (c === "publicada") return "Publicada";
  if (c.includes("desiert")) return "Desierta";
  if (c.includes("seleccion") || c.includes("adjudic")) return "Adjudicada";
  return "Cerrada";
}

/** Ficha pública en mercadopublico.cl. */
export function fichaUrl(tipo: string, codigo: string): string {
  return tipo === "Compra Ágil"
    ? `https://buscador.mercadopublico.cl/ficha?code=${encodeURIComponent(codigo)}`
    : `https://www.mercadopublico.cl/Procurement/Modules/RFB/DetailsAcquisition.aspx?idlicitacion=${encodeURIComponent(codigo)}`;
}

/** Ficha pública de una orden de compra. */
export function ordenUrl(codigo: string): string {
  return `https://www.mercadopublico.cl/PurchaseOrder/Modules/PO/DetailsPurchaseOrder.aspx?codigoOC=${encodeURIComponent(codigo)}`;
}

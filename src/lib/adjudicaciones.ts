import "server-only";
import { getSql } from "@/lib/db";
import { hoyChile } from "@/lib/data";
import { formatoRut } from "@/lib/rut";
import {
  buscarProveedor,
  cleanRegion,
  conPrioridad,
  mpFecha,
  mpGetRetry,
  MP_TICKET,
} from "@/lib/mp-api";

// Adjudicaciones reales de una empresa según su RUT.
//
// La API no filtra por RUT: `ordenesdecompra.json?RutProveedor=` se ignora y
// devuelve las órdenes de todo Chile. El camino correcto es:
//  1. BuscarProveedor?rutempresaproveedor=<RUT con puntos> → CodigoEmpresa.
//  2. ordenesdecompra.json / licitaciones.json?fecha=<ddmmaaaa>&CodigoProveedor=<código>,
//     un día por llamada. `fecha` es la del último cambio de estado de la orden, o la
//     de adjudicación de la licitación.
// Por eso el historial se barre en segundo plano, del día más reciente hacia atrás,
// y se guarda en Postgres. Las visitas siguientes solo consultan los días nuevos.

const DIAS_HISTORIAL = 365;
const DIAS_PRIORITARIOS = 45; // lo reciente se adelanta a la sincronización del catálogo
const REFRESCO_MS = 60 * 60_000;
const REINTENTO_ERROR_MS = 2 * 60_000;
const DETALLES_POR_TANDA = 25;
const DETALLES_POR_CORRIDA = 400;
const MAX_FILAS = 100;

export type ClaseAdjudicacion = "licitacion" | "orden";
export type FiltroAdjudicacion = "todas" | "licitacion" | "agil" | "orden";

export interface Adjudicacion {
  tipo: "licitacion" | "agil" | "orden"; // agil: orden de compra nacida de una Compra Ágil
  codigo: string;
  nombre: string;
  organismo: string;
  region: string;
  monto: number; // OC: total con impuestos. Licitación: neto de los ítems ganados.
  moneda: string;
  estado: string;
  fecha: string;
  origen: string; // OC: licitación o compra ágil de origen, si la orden la indica
  itemsGanados: number;
  itemsTotal: number;
  conDetalle: boolean;
}

export interface ResumenAdjudicaciones {
  situacion: "sin-rut" | "rut-invalido" | "sin-ticket" | "no-encontrado" | "ok";
  rut: string;
  proveedor: string;
  sincronizando: boolean;
  completo: boolean; // el historial de 12 meses ya se revisó entero
  avance: number; // 0-100
  actualizado: string | null;
  error: boolean;
  licitaciones: number;
  agiles: number;
  ordenes: number; // las demás órdenes de compra (sin las de Compra Ágil)
  montoOrdenesClp: number;
  ordenesOtraMoneda: number;
  sinDetalle: number;
  organismos: number;
  items: Adjudicacion[];
}

type Estado = {
  codigo_proveedor: string;
  proveedor: string;
  desde: string | null;
  hasta: string | null;
  actualizado: Date | null;
  intento: Date | null;
  error: string;
};

const g = globalThis as unknown as { __adjSync?: Map<string, Promise<void>> };
const enCurso = (g.__adjSync ??= new Map());

const masDias = (iso: string, dias: number) => {
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + dias);
  return d.toISOString().slice(0, 10);
};
const ddmmaaaa = (iso: string) => iso.slice(8, 10) + iso.slice(5, 7) + iso.slice(0, 4);

async function leerEstado(rut: string): Promise<Estado | undefined> {
  const sql = await getSql();
  const [r] = await sql<Estado[]>`
    SELECT codigo_proveedor, proveedor, desde::text AS desde, hasta::text AS hasta,
           actualizado, intento, error
    FROM adjudicaciones_sync WHERE rut = ${rut}`;
  return r;
}

// ---------- Barrido por día ----------
type FilaLista = { Codigo?: string; CodigoExterno?: string; Nombre?: string; CodigoEstado?: number };

async function barrerDia(rut: string, proveedor: string, dia: string) {
  const sql = await getSql();
  const clases: [ClaseAdjudicacion, string][] = [
    ["orden", "ordenesdecompra.json"],
    ["licitacion", "licitaciones.json"],
  ];
  for (const [clase, recurso] of clases) {
    const data = await mpGetRetry<{ Listado?: FilaLista[] }>(
      `${recurso}?fecha=${ddmmaaaa(dia)}&CodigoProveedor=${encodeURIComponent(proveedor)}`,
      5
    );
    // Sin respuesta válida no se da el día por revisado: se retoma desde aquí.
    if (!Array.isArray(data?.Listado)) throw new Error(`sin respuesta de ${recurso} para ${dia}`);
    const filas = new Map<string, Record<string, string | number>>();
    for (const x of data.Listado) {
      const codigo = String(x.Codigo ?? x.CodigoExterno ?? "");
      if (!codigo) continue;
      filas.set(codigo, {
        rut,
        clase,
        codigo,
        nombre: String(x.Nombre ?? "").trim(),
        codigo_estado: Number(x.CodigoEstado) || 0,
        fecha: dia,
      });
    }
    const lista = [...filas.values()];
    for (let i = 0; i < lista.length; i += 500) {
      await sql`
        INSERT INTO adjudicaciones ${sql(lista.slice(i, i + 500), "rut", "clase", "codigo", "nombre", "codigo_estado", "fecha")}
        ON CONFLICT (rut, clase, codigo) DO UPDATE SET
          codigo_estado = EXCLUDED.codigo_estado, detalle_at = NULL, intentos = 0
        WHERE adjudicaciones.codigo_estado <> EXCLUDED.codigo_estado`;
    }
  }
}

// ---------- Detalle ----------
type DetalleOC = {
  Nombre?: string;
  Descripcion?: string;
  Estado?: string;
  CodigoLicitacion?: string;
  TipoMoneda?: string;
  Total?: number;
  Fechas?: { FechaCreacion?: string; FechaEnvio?: string };
  Comprador?: { NombreOrganismo?: string; RegionUnidad?: string };
  Proveedor?: { Codigo?: string };
  Items?: { Listado?: { Producto?: string; EspecificacionComprador?: string }[] };
};
type DetalleLic = {
  Nombre?: string;
  Estado?: string;
  Moneda?: string;
  Fechas?: { FechaAdjudicacion?: string };
  Adjudicacion?: { Fecha?: string } | null;
  Comprador?: { NombreOrganismo?: string; RegionUnidad?: string };
  Items?: {
    Listado?: {
      Adjudicacion?: { RutProveedor?: string; Cantidad?: number; MontoUnitario?: number } | null;
    }[];
  };
};

// Muchas órdenes se llaman solo "Orden de Compra generada por…": ahí es más útil lo comprado.
function nombreOrden(d: DetalleOC): string {
  const nombre = String(d.Nombre ?? "").replace(/\s+/g, " ").trim();
  if (nombre && !/^(b\/c\s*)?orden de compra (generada|desde)/i.test(nombre)) return nombre;
  const it = d.Items?.Listado?.[0];
  const producto = String(it?.EspecificacionComprador || it?.Producto || "").replace(/\s+/g, " ").trim();
  return producto.slice(0, 160) || nombre;
}

const origenOrden = (d: DetalleOC) =>
  String(d.CodigoLicitacion ?? "").trim() ||
  (`${d.Nombre ?? ""} ${d.Descripcion ?? ""}`.match(/\d+-\d+-COT\d+/)?.[0] ?? "");

async function detallar(rut: string, proveedor: string, limite: number): Promise<number> {
  const sql = await getSql();
  const pendientes = await sql<{ clase: ClaseAdjudicacion; codigo: string }[]>`
    SELECT clase, codigo FROM adjudicaciones
    WHERE rut = ${rut} AND detalle_at IS NULL AND intentos < 3
    ORDER BY (clase = 'licitacion') DESC, fecha DESC LIMIT ${limite}`;

  for (const { clase, codigo } of pendientes) {
    const quitar = () =>
      sql`DELETE FROM adjudicaciones WHERE rut = ${rut} AND clase = ${clase} AND codigo = ${codigo}`;
    const fallido = () =>
      sql`UPDATE adjudicaciones SET intentos = intentos + 1
          WHERE rut = ${rut} AND clase = ${clase} AND codigo = ${codigo}`;

    if (clase === "orden") {
      const r = await mpGetRetry<{ Listado?: DetalleOC[] }>(
        `ordenesdecompra.json?codigo=${encodeURIComponent(codigo)}`, 5
      );
      const d = r?.Listado?.[0];
      if (!d) { await fallido(); continue; }
      // Verificación final: la orden debe ser de este proveedor.
      if (String(d.Proveedor?.Codigo ?? "") !== proveedor) { await quitar(); continue; }
      await sql`
        UPDATE adjudicaciones SET
          nombre = COALESCE(NULLIF(${nombreOrden(d)}, ''), nombre),
          organismo = ${String(d.Comprador?.NombreOrganismo ?? "").trim()},
          region = ${cleanRegion(d.Comprador?.RegionUnidad)},
          monto = ${Number(d.Total) || 0},
          moneda = ${String(d.TipoMoneda || "CLP")},
          estado = ${String(d.Estado ?? "").trim()},
          origen = ${origenOrden(d)},
          fecha = COALESCE(${mpFecha(d.Fechas?.FechaEnvio) ?? mpFecha(d.Fechas?.FechaCreacion)}::timestamp::date, fecha),
          detalle_at = now()
        WHERE rut = ${rut} AND clase = ${clase} AND codigo = ${codigo}`;
    } else {
      const r = await mpGetRetry<{ Listado?: DetalleLic[] }>(
        `licitaciones.json?codigo=${encodeURIComponent(codigo)}`, 5
      );
      const d = r?.Listado?.[0];
      if (!d) { await fallido(); continue; }
      const items = d.Items?.Listado ?? [];
      const ganados = items.filter((i) => formatoRut(String(i.Adjudicacion?.RutProveedor ?? "")) === rut);
      // Verificación final: algún ítem debe estar adjudicado a este RUT.
      if (!ganados.length) { await quitar(); continue; }
      const monto = ganados.reduce(
        (t, i) => t + (Number(i.Adjudicacion?.Cantidad) || 0) * (Number(i.Adjudicacion?.MontoUnitario) || 0), 0
      );
      await sql`
        UPDATE adjudicaciones SET
          nombre = COALESCE(NULLIF(${String(d.Nombre ?? "").trim()}, ''), nombre),
          organismo = ${String(d.Comprador?.NombreOrganismo ?? "").trim()},
          region = ${cleanRegion(d.Comprador?.RegionUnidad)},
          monto = ${monto},
          moneda = ${String(d.Moneda || "CLP")},
          estado = ${String(d.Estado ?? "").trim()},
          items_ganados = ${ganados.length},
          items_total = ${items.length},
          fecha = COALESCE(${mpFecha(d.Fechas?.FechaAdjudicacion) ?? mpFecha(d.Adjudicacion?.Fecha)}::timestamp::date, fecha),
          detalle_at = now()
        WHERE rut = ${rut} AND clase = ${clase} AND codigo = ${codigo}`;
    }
  }
  return pendientes.length;
}

// ---------- Sincronización de un RUT ----------
async function sincronizar(rut: string) {
  const sql = await getSql();
  await sql`
    INSERT INTO adjudicaciones_sync (rut, intento) VALUES (${rut}, now())
    ON CONFLICT (rut) DO UPDATE SET intento = now()`;
  const e = (await leerEstado(rut))!;

  let proveedor = e.codigo_proveedor;
  if (!proveedor) {
    const p = await conPrioridad(() => buscarProveedor(rut));
    if (!p) {
      await sql`UPDATE adjudicaciones_sync SET actualizado = now(), error = '' WHERE rut = ${rut}`;
      return;
    }
    proveedor = p.codigo;
    await sql`
      UPDATE adjudicaciones_sync SET codigo_proveedor = ${p.codigo}, proveedor = ${p.nombre}
      WHERE rut = ${rut}`;
  }

  const hoy = hoyChile();
  const inicio = masDias(hoy, -DIAS_HISTORIAL);

  // Días nuevos. Se repite el último revisado porque pudo quedar a medias; tras una
  // ausencia más larga que la ventana, basta con la ventana.
  if (e.hasta) {
    let d = e.hasta < inicio ? inicio : e.hasta;
    for (; d <= hoy; d = masDias(d, 1)) {
      const dia = d;
      await conPrioridad(() => barrerDia(rut, proveedor, dia));
      await sql`UPDATE adjudicaciones_sync SET hasta = ${dia} WHERE rut = ${rut}`;
    }
    await conPrioridad(() => detallar(rut, proveedor, DETALLES_POR_TANDA));
  }

  // Historial hacia atrás (retoma donde quedó).
  let n = 0;
  for (let d = e.desde ? masDias(e.desde, -1) : hoy; d >= inicio; d = masDias(d, -1)) {
    const dia = d;
    const reciente = dia >= masDias(hoy, -DIAS_PRIORITARIOS);
    const paso = async () => {
      await barrerDia(rut, proveedor, dia);
      await sql`
        UPDATE adjudicaciones_sync SET desde = ${dia}, hasta = COALESCE(hasta, ${dia}::date)
        WHERE rut = ${rut}`;
      if (++n % 15 === 0) await detallar(rut, proveedor, DETALLES_POR_TANDA);
    };
    await (reciente ? conPrioridad(paso) : paso());
  }

  await detallar(rut, proveedor, DETALLES_POR_CORRIDA);
  await sql`UPDATE adjudicaciones_sync SET actualizado = now(), error = '' WHERE rut = ${rut}`;
}

/** Lanza la sincronización en segundo plano si hace falta. No bloquea. */
export async function asegurarSincronizacion(rutRaw: string): Promise<void> {
  const rut = formatoRut(rutRaw);
  if (!rut || !MP_TICKET || enCurso.has(rut)) return;
  const e = await leerEstado(rut);
  if (e?.error && e.intento && Date.now() - e.intento.getTime() < REINTENTO_ERROR_MS) return;
  if (e && !e.error && e.actualizado && Date.now() - e.actualizado.getTime() < REFRESCO_MS) return;
  if (enCurso.has(rut)) return; // otra visita la lanzó mientras se leía el estado
  const tarea = sincronizar(rut)
    .catch(async (err) => {
      const msg = String((err as Error)?.message ?? err).slice(0, 300);
      console.error("[adjudicaciones]", msg);
      const sql = await getSql();
      await sql`UPDATE adjudicaciones_sync SET error = ${msg} WHERE rut = ${rut}`;
    })
    .catch(() => undefined)
    .finally(() => enCurso.delete(rut));
  enCurso.set(rut, tarea);
}

// ---------- Lectura ----------
export async function getAdjudicaciones(
  rutRaw: string,
  filtro: FiltroAdjudicacion
): Promise<ResumenAdjudicaciones> {
  const base: ResumenAdjudicaciones = {
    situacion: "ok", rut: rutRaw, proveedor: "", sincronizando: false, completo: false, avance: 0,
    actualizado: null, error: false, licitaciones: 0, agiles: 0, ordenes: 0, montoOrdenesClp: 0,
    ordenesOtraMoneda: 0, sinDetalle: 0, organismos: 0, items: [],
  };
  if (!rutRaw.trim()) return { ...base, situacion: "sin-rut" };
  const rut = formatoRut(rutRaw);
  if (!rut) return { ...base, situacion: "rut-invalido" };
  if (!MP_TICKET) return { ...base, situacion: "sin-ticket" };

  await asegurarSincronizacion(rut);
  const e = await leerEstado(rut);
  const sincronizando = enCurso.has(rut);
  if (e && !e.codigo_proveedor && e.actualizado && !e.error && !sincronizando)
    return { ...base, rut, situacion: "no-encontrado" };

  const inicio = masDias(hoyChile(), -DIAS_HISTORIAL);
  const sql = await getSql();
  // Las órdenes canceladas se listan, pero no suman en los totales.
  const [t] = await sql<Record<string, number>[]>`
    SELECT
      count(*) FILTER (WHERE clase = 'licitacion')::int AS licitaciones,
      count(*) FILTER (WHERE clase = 'orden' AND codigo ~ '-AG[0-9]+$')::int AS agiles,
      count(*) FILTER (WHERE clase = 'orden' AND codigo !~ '-AG[0-9]+$')::int AS ordenes,
      COALESCE(sum(monto) FILTER (WHERE clase = 'orden' AND moneda = 'CLP' AND estado NOT ILIKE 'cancelada%'), 0)::float8 AS monto,
      count(*) FILTER (WHERE clase = 'orden' AND moneda <> 'CLP' AND estado NOT ILIKE 'cancelada%')::int AS otra,
      count(*) FILTER (WHERE detalle_at IS NULL)::int AS sin_detalle,
      count(DISTINCT NULLIF(organismo, ''))::int AS organismos
    FROM adjudicaciones WHERE rut = ${rut} AND fecha >= ${inicio}`;
  const porTipo = {
    todas: sql``,
    licitacion: sql`AND clase = 'licitacion'`,
    agil: sql`AND clase = 'orden' AND codigo ~ '-AG[0-9]+$'`,
    orden: sql`AND clase = 'orden' AND codigo !~ '-AG[0-9]+$'`,
  }[filtro];
  const filas = await sql<Record<string, string | number | boolean>[]>`
    SELECT clase, codigo, nombre, organismo, region, monto, moneda, estado, fecha::text AS fecha,
           origen, items_ganados, items_total, (detalle_at IS NOT NULL) AS con_detalle
    FROM adjudicaciones
    WHERE rut = ${rut} AND fecha >= ${inicio} ${porTipo}
    ORDER BY fecha DESC, codigo LIMIT ${MAX_FILAS}`;

  const revisados = e?.desde
    ? Math.round((Date.parse(hoyChile()) - Date.parse(e.desde)) / 86400_000)
    : 0;
  // Con el historial ya barrido una vez, `desde` queda fijo y la ventana solo avanza.
  const completo = revisados >= DIAS_HISTORIAL;
  return {
    ...base,
    rut,
    proveedor: e?.proveedor ?? "",
    sincronizando,
    completo,
    avance: Math.min(100, Math.round((revisados / DIAS_HISTORIAL) * 100)),
    actualizado: e?.actualizado ? e.actualizado.toISOString() : null,
    error: Boolean(e?.error),
    licitaciones: t.licitaciones,
    agiles: t.agiles,
    ordenes: t.ordenes,
    montoOrdenesClp: t.monto,
    ordenesOtraMoneda: t.otra,
    sinDetalle: t.sin_detalle,
    organismos: t.organismos,
    items: filas.map((f) => ({
      tipo: f.clase === "licitacion" ? "licitacion" : /-AG\d+$/.test(String(f.codigo)) ? "agil" : "orden",
      codigo: String(f.codigo),
      nombre: String(f.nombre),
      organismo: String(f.organismo),
      region: String(f.region),
      monto: Number(f.monto),
      moneda: String(f.moneda),
      estado: String(f.estado),
      fecha: String(f.fecha),
      origen: String(f.origen),
      itemsGanados: Number(f.items_ganados),
      itemsTotal: Number(f.items_total),
      conDetalle: Boolean(f.con_detalle),
    })),
  };
}

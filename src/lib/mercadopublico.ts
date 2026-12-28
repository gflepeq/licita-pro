import "server-only";
import { caGet } from "@/lib/mp-api";

// Consultas puntuales a Mercado Público. El listado de oportunidades ya no se
// consulta en vivo: lo sincroniza src/lib/mp-sync.ts en la tabla `oportunidades`.

// Detalle de una compra ágil: términos de referencia (descripción + productos).
export interface CompraAgilDetalle {
  descripcion: string;
  plazoEntregaDias: number | null;
  direccionEntrega: string;
  productos: { nombre: string; descripcion: string; cantidad: number; unidad: string }[];
  documentos: { nombre: string; url: string }[];
}

export async function getCompraAgilDetalle(
  codigo: string
): Promise<CompraAgilDetalle | null> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const payload = await caGet<Record<string, any>>(`/${encodeURIComponent(codigo)}`, 60000);
  if (!payload) return null;
  const prods = Array.isArray(payload.productos_solicitados)
    ? payload.productos_solicitados
    : [];
  const docs = Array.isArray(payload.documentos) ? payload.documentos : [];
  return {
    descripcion: String(payload.descripcion ?? "").trim(),
    plazoEntregaDias: payload.entrega?.plazo_entrega_dias ?? null,
    direccionEntrega: String(payload.entrega?.direccion_entrega ?? "").trim(),
    productos: prods.map((p: Record<string, unknown>) => ({
      nombre: String(p.nombre ?? ""),
      descripcion: String(p.descripcion ?? ""),
      cantidad: Number(p.cantidad) || 0,
      unidad: String(p.unidad_medida ?? ""),
    })),
    documentos: docs.map((d: Record<string, unknown>) => ({
      nombre: String(d.nombre ?? d.nombre_archivo ?? "Documento"),
      url: String(d.url ?? d.link ?? ""),
    })),
  };
}

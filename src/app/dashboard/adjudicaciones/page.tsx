import Link from "next/link";
import { redirect } from "next/navigation";
import {
  AlertTriangle, Building2, ExternalLink, FileText, Landmark, Loader2, Receipt, Trophy, Zap,
} from "lucide-react";
import { PageHeader, StatCard } from "@/components/dashboard/ui";
import { AutoRefresh } from "@/components/dashboard/auto-refresh";
import { PlanLock } from "@/components/dashboard/plan-lock";
import { fmtCLP, fmtFecha } from "@/lib/data";
import { currentUser } from "@/lib/current-user";
import { getAdjudicaciones, type Adjudicacion, type FiltroAdjudicacion } from "@/lib/adjudicaciones";
import { fichaUrl, ordenUrl } from "@/lib/mp-api";

export const dynamic = "force-dynamic";

const MONEDAS: Record<string, string> = { CLF: "UF", USD: "US$", UTM: "UTM", EUR: "€" };

function fmtMonto(monto: number, moneda: string) {
  if (moneda === "CLP") return fmtCLP(monto);
  const n = new Intl.NumberFormat("es-CL", { maximumFractionDigits: 2 }).format(monto);
  return `${MONEDAS[moneda] ?? moneda} ${n}`;
}

const fmtActualizado = (iso: string) =>
  new Date(iso).toLocaleString("es-CL", {
    timeZone: "America/Santiago", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit",
  });

const TIPOS = {
  licitacion: { label: "Licitación", icon: Trophy, cls: "bg-sky-500/10 text-sky-700 dark:text-sky-400" },
  agil: { label: "Compra Ágil", icon: Zap, cls: "bg-violet-500/10 text-violet-600 dark:text-violet-400" },
  orden: { label: "Orden de compra", icon: FileText, cls: "bg-accent-500/10 text-accent-600" },
};

export default async function AdjudicacionesPage({
  searchParams,
}: {
  searchParams: Promise<{ ver?: string | string[] }>;
}) {
  const user = await currentUser();
  if (!user) redirect("/login");

  if (!user.capacidades.includes("adjudicaciones")) {
    return (
      <div>
        <PageHeader
          title="Adjudicaciones"
          subtitle="Tus licitaciones ganadas y órdenes de compra reales en Mercado Público."
        />
        <PlanLock texto="El seguimiento de adjudicaciones está disponible en planes superiores." />
      </div>
    );
  }

  const { ver } = await searchParams;
  const filtro: FiltroAdjudicacion =
    ver === "licitacion" || ver === "agil" || ver === "orden" ? ver : "todas";
  const data = await getAdjudicaciones(user.rut, filtro);
  const irAConfig = { href: "/dashboard/configuracion", label: "Ir a Configuración" };

  if (data.situacion !== "ok") {
    return (
      <div>
        <PageHeader title="Adjudicaciones" subtitle="Resultados reales de tus compras públicas." />
        {data.situacion === "sin-rut" ? (
          <EmptyState
            icon={Building2}
            title="Falta el RUT de tu empresa"
            texto="Agrega el RUT de tu empresa en Configuración para traer tus adjudicaciones reales desde Mercado Público."
            cta={irAConfig}
          />
        ) : data.situacion === "rut-invalido" ? (
          <EmptyState
            icon={AlertTriangle}
            title="El RUT de tu empresa no es válido"
            texto={`"${user.rut}" no es un RUT válido. Revisa los números y el dígito verificador en Configuración.`}
            cta={irAConfig}
          />
        ) : data.situacion === "no-encontrado" ? (
          <EmptyState
            icon={Building2}
            title="Este RUT no aparece como proveedor"
            texto={`Mercado Público no tiene una empresa proveedora con el RUT ${data.rut}. Revisa que sea el RUT con el que tu empresa vende al Estado.`}
            cta={irAConfig}
          />
        ) : (
          <EmptyState
            icon={FileText}
            title="No pudimos cargar tus adjudicaciones"
            texto="La conexión con Mercado Público no está configurada."
          />
        )}
      </div>
    );
  }

  const todas = data.licitaciones + data.agiles + data.ordenes;
  const pestañas: { id: FiltroAdjudicacion; label: string; n: number }[] = [
    { id: "todas", label: "Todas", n: todas },
    { id: "licitacion", label: "Licitaciones", n: data.licitaciones },
    { id: "agil", label: "Compras Ágiles", n: data.agiles },
    { id: "orden", label: "Otras órdenes de compra", n: data.ordenes },
  ];
  const total = pestañas.find((p) => p.id === filtro)!.n;

  return (
    <div>
      <PageHeader
        title="Adjudicaciones"
        subtitle={`${data.proveedor ? `${data.proveedor} · ` : ""}RUT ${data.rut} · últimos 12 meses en Mercado Público`}
      />

      {(data.sincronizando || data.error) && <AutoRefresh ms={data.sincronizando ? 6000 : 30000} />}

      {data.sincronizando && !data.completo && (
        <div className="mb-6 rounded-2xl border border-line bg-card px-5 py-4">
          <p className="flex items-center gap-2 text-sm font-medium text-ink">
            <Loader2 size={16} className="animate-spin text-brand-600" />
            Revisando tu historial en Mercado Público: {data.avance}%
          </p>
          <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-surface">
            <div className="h-full rounded-full bg-brand-600" style={{ width: `${data.avance}%` }} />
          </div>
          <p className="mt-2 text-xs text-muted">
            Empezamos por lo más reciente. Puedes salir de esta página: la revisión continúa sola.
          </p>
        </div>
      )}

      {data.error && !data.sincronizando && (
        <p className="mb-6 flex items-center gap-2 rounded-2xl border border-line bg-card px-5 py-4 text-sm text-ink">
          <AlertTriangle size={16} className="shrink-0 text-amber-600" />
          Mercado Público dejó de responder y los datos pueden estar incompletos. Reintentaremos en unos minutos.
        </p>
      )}

      <div className="mb-6 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <StatCard icon={Trophy} label="Licitaciones ganadas" value={String(data.licitaciones)} tone="accent" />
        <StatCard
          icon={FileText}
          label="Órdenes de compra"
          value={String(data.agiles + data.ordenes)}
          hint={`${data.agiles} de Compra Ágil`}
        />
        <StatCard
          icon={Receipt}
          label="Monto en órdenes de compra"
          value={fmtCLP(data.montoOrdenesClp)}
          hint={
            data.ordenesOtraMoneda
              ? `Sin contar ${data.ordenesOtraMoneda} en otra moneda`
              : "Con impuestos, sin canceladas"
          }
          tone="accent"
        />
        <StatCard icon={Landmark} label="Organismos compradores" value={String(data.organismos)} tone="violet" />
      </div>

      <div className="overflow-hidden rounded-2xl border border-line bg-card">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-3">
          <nav className="flex flex-wrap gap-1" aria-label="Tipo de adjudicación">
            {pestañas.map((p) => (
              <Link
                key={p.id}
                href={p.id === "todas" ? "/dashboard/adjudicaciones" : `/dashboard/adjudicaciones?ver=${p.id}`}
                aria-current={p.id === filtro ? "page" : undefined}
                className={`rounded-lg px-3 py-1.5 text-sm font-semibold ${
                  p.id === filtro ? "bg-brand-600/10 text-brand-700 dark:text-brand-300" : "text-muted hover:text-ink"
                }`}
              >
                {p.label} <span className="num font-medium opacity-70">{p.n}</span>
              </Link>
            ))}
          </nav>
          {data.actualizado && (
            <span className="text-xs text-muted">Actualizado {fmtActualizado(data.actualizado)}</span>
          )}
        </div>

        {data.items.length ? (
          <ul className="divide-y divide-line">
            {data.items.map((a) => (
              <Fila key={`${a.tipo}-${a.codigo}`} a={a} />
            ))}
          </ul>
        ) : (
          <p className="px-6 py-14 text-center text-sm text-muted">
            {data.completo
              ? `No hay resultados de este tipo para el RUT ${data.rut} en los últimos 12 meses.`
              : "Aún no encontramos resultados de este tipo; falta revisar parte del historial."}
          </p>
        )}
      </div>

      <div className="mt-4 space-y-1 text-center text-xs text-muted">
        {total > data.items.length && (
          <p>Mostrando las {data.items.length} más recientes de {total}.</p>
        )}
        {data.sinDetalle > 0 && (
          <p>{data.sinDetalle} todavía sin detalle: su monto no está incluido en el total.</p>
        )}
        <p>Las Compras Ágiles aparecen cuando el organismo emite la orden de compra.</p>
      </div>
    </div>
  );
}

function Fila({ a }: { a: Adjudicacion }) {
  const cancelada = /^cancelada/i.test(a.estado);
  const { label, icon: Icon, cls } = TIPOS[a.tipo];
  return (
    <li className="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex min-w-0 items-start gap-3">
        <span className={`grid h-10 w-10 shrink-0 place-items-center rounded-xl ${cls}`}>
          <Icon size={18} />
        </span>
        <div className="min-w-0">
          <a
            href={a.tipo === "licitacion" ? fichaUrl("Licitación", a.codigo) : ordenUrl(a.codigo)}
            target="_blank"
            rel="noopener noreferrer"
            className="font-medium text-ink hover:underline"
          >
            {a.nombre || a.codigo}{" "}
            <ExternalLink size={13} className="inline text-muted" aria-label="(abre en Mercado Público)" />
          </a>
          {a.organismo && (
            <p className="mt-0.5 text-sm text-muted">
              {a.organismo}
              {a.region ? ` · ${a.region}` : ""}
            </p>
          )}
          <p className="mt-1 text-xs text-muted">
            {label} · <span className="font-medium text-ink">{a.codigo}</span>
            {a.origen ? ` · Origen ${a.origen}` : ""}
            {a.itemsTotal ? ` · Ganaste ${a.itemsGanados} de ${a.itemsTotal} ${a.itemsTotal === 1 ? "ítem" : "ítems"}` : ""}
          </p>
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-4 pl-13 sm:pl-0">
        <div className="sm:text-right">
          <p className={`num text-sm font-semibold text-ink ${cancelada ? "line-through opacity-60" : ""}`}>
            {a.conDetalle && a.monto ? fmtMonto(a.monto, a.moneda) : "—"}
            {a.tipo === "licitacion" && a.monto > 0 && <span className="font-normal text-muted"> neto</span>}
          </p>
          <p className="text-xs text-muted">{fmtFecha(a.fecha)}</p>
        </div>
        {a.estado && (
          <span
            className={`rounded-full px-2.5 py-1 text-xs font-semibold ${
              cancelada ? "bg-red-500/10 text-red-600" : "bg-accent-500/10 text-accent-600"
            }`}
          >
            {a.estado}
          </span>
        )}
      </div>
    </li>
  );
}

function EmptyState({
  icon: Icon,
  title,
  texto,
  cta,
}: {
  icon: React.ComponentType<{ size?: number; className?: string }>;
  title: string;
  texto: string;
  cta?: { href: string; label: string };
}) {
  return (
    <div className="rounded-2xl border border-line bg-card px-6 py-14 text-center">
      <span className="mx-auto mb-4 grid h-12 w-12 place-items-center rounded-xl bg-surface text-muted">
        <Icon size={22} />
      </span>
      <h2 className="font-semibold text-ink">{title}</h2>
      <p className="mx-auto mt-2 max-w-md text-sm text-muted">{texto}</p>
      {cta && (
        <Link
          href={cta.href}
          className="mt-5 inline-block rounded-lg btn-ink px-4 py-2 text-sm font-semibold"
        >
          {cta.label}
        </Link>
      )}
    </div>
  );
}

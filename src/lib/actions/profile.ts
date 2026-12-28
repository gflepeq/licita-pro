"use server";

import { asFormData, type FormInput } from "@/lib/form-input";
import { currentUser } from "@/lib/current-user";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import {
  completeOnboarding,
  updateProfile,
  updateAlerts,
  updateAppearance,
} from "@/lib/db";
import { requireUserId } from "@/lib/actions/auth";
import { asegurarSincronizacion } from "@/lib/adjudicaciones";

/** Adelanta la carga de adjudicaciones del RUT; si falla, la página la reintenta. */
async function precargarAdjudicaciones(rut: string) {
  try {
    const caps = (await currentUser())?.capacidades ?? [];
    if (caps.includes("adjudicaciones")) await asegurarSincronizacion(rut);
  } catch (e) {
    console.error("[adjudicaciones] precarga", e);
  }
}

export type FormState = { error?: string; ok?: boolean } | undefined;

export async function onboardingAction(
  _prev: FormState,
  input: FormInput
): Promise<FormState> {
  const formData = asFormData(input);
  const uid = await requireUserId();
  const empresa = String(formData.get("empresa") ?? "").trim();
  const rut = String(formData.get("rut") ?? "").trim();
  const rubros = formData.getAll("rubros").map(String);
  const regiones = formData.getAll("regiones").map(String);

  if (!empresa) return { error: "Ingresa el nombre de tu empresa." };
  if (rubros.length === 0)
    return { error: "Selecciona al menos un rubro de interés." };
  if (regiones.length === 0)
    return { error: "Selecciona al menos una región." };

  await completeOnboarding(uid, { empresa, rut, rubros, regiones });
  await precargarAdjudicaciones(rut);
  redirect("/dashboard");
}

export async function updateProfileAction(
  _prev: FormState,
  input: FormInput
): Promise<FormState> {
  const formData = asFormData(input);
  const uid = await requireUserId();
  const nombre = String(formData.get("nombre") ?? "").trim();
  const empresa = String(formData.get("empresa") ?? "").trim();
  const rut = String(formData.get("rut") ?? "").trim();
  const rubros = formData.getAll("rubros").map(String);
  const regiones = formData.getAll("regiones").map(String);

  if (!nombre || !empresa)
    return { error: "Nombre y empresa son obligatorios." };

  await updateProfile(uid, { nombre, empresa, rut, rubros, regiones });
  await precargarAdjudicaciones(rut);
  revalidatePath("/dashboard", "layout");
  return { ok: true };
}

export async function updateAlertsAction(
  _prev: FormState,
  input: FormInput
): Promise<FormState> {
  const formData = asFormData(input);
  const uid = await requireUserId();
  // Solo se pueden activar los canales que incluye el plan.
  const caps = (await currentUser())?.capacidades ?? [];
  await updateAlerts(uid, {
    alertCorreo: caps.includes("alertas_correo") && formData.get("alertCorreo") === "on",
    alertWhatsapp: caps.includes("alertas_whatsapp") && formData.get("alertWhatsapp") === "on",
    alertResumen: caps.includes("resumen_semanal") && formData.get("alertResumen") === "on",
    umbral: Number(formData.get("umbral") ?? 75),
  });
  return { ok: true };
}

export async function updateAppearanceAction(
  _prev: FormState,
  input: FormInput
): Promise<FormState> {
  const formData = asFormData(input);
  const uid = await requireUserId();
  const theme = formData.get("theme") === "dark" ? "dark" : "light";
  const accent = String(formData.get("accent") ?? "blue");
  await updateAppearance(uid, { theme, accent });

  // Persiste también en cookies para que el SSR renderice sin parpadeo.
  const { cookies } = await import("next/headers");
  const store = await cookies();
  store.set("theme", theme, { path: "/", maxAge: 60 * 60 * 24 * 365 });
  store.set("accent", accent, { path: "/", maxAge: 60 * 60 * 24 * 365 });

  revalidatePath("/dashboard", "layout");
  return { ok: true };
}

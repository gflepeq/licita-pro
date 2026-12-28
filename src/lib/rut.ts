// Utilidades de RUT chileno (sin dependencias: sirve en cliente y servidor).

/** "76543210-3", "76.543.210-3" o "765432103" → "76.543.210-3". Null si el dígito verificador no calza. */
export function formatoRut(raw: string): string | null {
  const limpio = raw.replace(/[^0-9kK]/g, "").toLowerCase();
  if (!/^\d{6,9}[\dk]$/.test(limpio)) return null;
  const cuerpo = limpio.slice(0, -1).replace(/^0+/, "");
  const dv = limpio.slice(-1);
  let suma = 0;
  let factor = 2;
  for (let i = cuerpo.length - 1; i >= 0; i--) {
    suma += Number(cuerpo[i]) * factor;
    factor = factor === 7 ? 2 : factor + 1;
  }
  const resto = 11 - (suma % 11);
  const esperado = resto === 11 ? "0" : resto === 10 ? "k" : String(resto);
  if (dv !== esperado) return null;
  return `${cuerpo.replace(/\B(?=(\d{3})+(?!\d))/g, ".")}-${dv}`;
}

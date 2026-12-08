/**
 * Dias úteis bancários (ONEMA-INT-001 v1.1, doc. 05): exclui sábados, domingos e feriados bancários nacionais.
 * Feriados fixos nacionais + móveis calculados pela Páscoa (Carnaval segunda e terça, Sexta-feira Santa, Corpus Christi),
 * conforme o calendário de feriados bancários da Febraban. Datas no formato AAAA-MM-DD, fuso America/Sao_Paulo.
 * Feriados municipais/estaduais não entram (o repasse é Pix, que liquida em dia útil bancário nacional).
 */

const FIXED = ['01-01', '04-21', '05-01', '09-07', '10-12', '11-02', '11-15', '11-20', '12-25'];

/** Domingo de Páscoa (algoritmo de Meeus/Jones/Butcher), em UTC ao meio-dia. */
export function easter(year: number): Date {
  const a = year % 19, b = Math.floor(year / 100), c = year % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(Date.UTC(year, month - 1, day, 12));
}

const iso = (d: Date) => d.toISOString().slice(0, 10);
const shift = (d: Date, days: number) => new Date(d.getTime() + days * 86400000);
const cache = new Map<number, Set<string>>();

/** Feriados bancários nacionais do ano (AAAA-MM-DD). */
export function bankHolidays(year: number): Set<string> {
  let s = cache.get(year);
  if (!s) {
    const e = easter(year);
    s = new Set([
      ...FIXED.map((md) => `${year}-${md}`),
      iso(shift(e, -48)), iso(shift(e, -47)), // Carnaval (segunda e terça)
      iso(shift(e, -2)), // Sexta-feira Santa
      iso(shift(e, 60)), // Corpus Christi
    ]);
    cache.set(year, s);
  }
  return s;
}

const parse = (date: string) => new Date(`${date}T12:00:00Z`);
/** 0 = domingo … 6 = sábado. */
export const weekday = (date: string) => parse(date).getUTCDay();
export const isBusinessDay = (date: string) => {
  const w = weekday(date);
  return w !== 0 && w !== 6 && !bankHolidays(Number(date.slice(0, 4))).has(date);
};
/** Soma `n` dias úteis APÓS `date` (o próprio dia não conta). */
export function addBusinessDays(date: string, n: number): string {
  let d = parse(date);
  let left = n;
  while (left > 0) {
    d = shift(d, 1);
    if (isBusinessDay(iso(d))) left--;
  }
  return iso(d);
}
/** Próximo dia útil a partir de `date` (inclusive). */
export function nextBusinessDay(date: string): string {
  let d = date;
  while (!isBusinessDay(d)) d = iso(shift(parse(d), 1));
  return d;
}
/** Data (AAAA-MM-DD) de um instante em São Paulo. */
export const dateSP = (instant: string | Date = new Date()) =>
  new Date(instant).toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });

/**
 * Prazo do repasse: D0 = dia em que conclusão e validação estão satisfeitas.
 * Previsão = D+2 dias úteis; limite = D+2 (D0 de segunda a quarta) ou D+4 dias úteis (quinta a domingo).
 */
export function payoutSchedule(d0: string) {
  const w = weekday(d0);
  const early = w >= 1 && w <= 3;
  return { d0, forecast: addBusinessDays(d0, 2), limit: addBusinessDays(d0, early ? 2 : 4) };
}

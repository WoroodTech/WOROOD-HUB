/**
 * Formatting rules for the portal. Getting these wrong is the most visible kind
 * of bug, so they live in exactly one place.
 *
 *  - money is EGP with NO decimals:            EGP 7,633,063
 *  - percents arrive already multiplied:       2.04 renders as 2.04%
 *  - every date is rendered in Africa/Cairo    with an explicit timeZone
 *  - one shape for every date and time:        2026/12/09 19:04:33
 *
 * ## One format, everywhere
 *
 * Dates used to be rendered per screen — "09 Dec 2026" here, "9 December"
 * there, a bare `toLocaleString()` somewhere else, each in whatever order
 * the reader's browser happened to prefer. The same timestamp therefore read
 * differently depending on which page you were on and which machine you were
 * sitting at, and 05/12 meant two different days to two people.
 *
 * So there is one shape: `YYYY/MM/DD`, a space, `hh:mm:ss` on a 24-hour
 * clock, always Africa/Cairo. It sorts the way it reads, it cannot be read
 * day-first by mistake, and it is the same for everybody.
 *
 * The digits are Latin even on the Arabic side. The format is a fixed shape
 * rather than a local convention, and a number somebody is expected to
 * compare with a printed paper or a ledger row should not change its glyphs
 * with the interface language.
 */

export const CAIRO = 'Africa/Cairo';

const moneyFmt = new Map<string, Intl.NumberFormat>();
function money0(currency: string): Intl.NumberFormat {
  const locale = typeof document !== 'undefined' && document.documentElement.lang === 'ar' ? 'ar-EG' : 'en-US';
  const key = `${locale}:${currency}`;
  let f = moneyFmt.get(key);
  if (!f) {
    f = new Intl.NumberFormat(locale, {
      style: 'currency', currency, currencyDisplay: 'code',
      minimumFractionDigits: 0, maximumFractionDigits: 0,
    });
    moneyFmt.set(key, f);
  }
  return f;
}

/** `EGP 7,633,063` -- never a decimal, never a bare number. */
export function formatMoney(value: number, currency = 'EGP'): string {
  if (!Number.isFinite(value)) return '--';
  // Intl inserts U+00A0 between code and amount; a normal space reads better.
  return money0(currency).format(value).replace(/ /g, ' ');
}

/** `EGP 7.63M` for tiles. The full value belongs in a `title` beside it. */
export function formatMoneyShort(value: number, currency = 'EGP'): string {
  if (!Number.isFinite(value)) return '--';
  const abs = Math.abs(value);
  const sign = value < 0 ? '-' : '';
  if (abs >= 1_000_000) return `${sign}${currency} ${trim(abs / 1_000_000)}M`;
  if (abs >= 10_000) return `${sign}${currency} ${trim(abs / 1_000)}K`;
  return formatMoney(value, currency);
}

/** Two decimals below 100, none above -- and only ever strip zeros that sit
 *  after a decimal point (stripping them from `300` would print `3`). */
const trim = (n: number) => {
  const s = n.toFixed(n >= 100 ? 0 : 2);
  return s.includes('.') ? s.replace(/\.?0+$/, '') : s;
};

export const formatInteger = (value: number): string =>
  Number.isFinite(value) ? new Intl.NumberFormat(
    typeof document !== 'undefined' && document.documentElement.lang === 'ar' ? 'ar-EG' : 'en-US',
    { maximumFractionDigits: 0 },
  ).format(value) : '--';

/** The API sends 2.04 for 2.04% -- format it, never multiply it again. */
export function formatPercent(value: number, digits = 2): string {
  if (!Number.isFinite(value)) return '--';
  const locale = typeof document !== 'undefined' && document.documentElement.lang === 'ar' ? 'ar-EG' : 'en-US';
  return `${new Intl.NumberFormat(locale, {
    minimumFractionDigits: 0, maximumFractionDigits: digits,
  }).format(value)}%`;
}

export type ValueFormat = 'money' | 'integer' | 'percent' | 'text' | 'datetime' | 'status';

export function formatValue(
  value: number | string | null | undefined,
  format: ValueFormat,
  currency = 'EGP',
): string {
  if (value === null || value === undefined || value === '') return '--';
  switch (format) {
    case 'money': return formatMoney(Number(value), currency);
    case 'integer': return formatInteger(Number(value));
    case 'percent': return formatPercent(Number(value));
    case 'datetime': return formatDateTime(String(value));
    default: return String(value);
  }
}

export function formatValueShort(
  value: number, format: 'money' | 'integer' | 'percent', currency = 'EGP',
): string {
  if (format === 'money') return formatMoneyShort(value, currency);
  if (format === 'percent') return formatPercent(value);
  if (Math.abs(value) >= 1_000_000) return `${trim(value / 1_000_000)}M`;
  if (Math.abs(value) >= 10_000) return `${trim(value / 1_000)}K`;
  return formatInteger(value);
}

/* ------------------------------------------------------------------ dates -- */

const safe = (iso: string | null | undefined): Date | null => {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
};

/**
 * The parts of a moment in Cairo, as fixed two-digit numbers.
 *
 * Composed from parts rather than from a locale pattern, because a pattern
 * is the browser's opinion about order and separators and this format has
 * none to give. `hourCycle: 'h23'` rather than `hour12: false`, which some
 * engines render as 24 for midnight.
 */
const partsOf = (d: Date): Record<string, string> => {
  const f = new Intl.DateTimeFormat('en-GB', {
    timeZone: CAIRO,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23',
  });
  const out: Record<string, string> = {};
  for (const part of f.formatToParts(d)) {
    if (part.type !== 'literal') out[part.type] = part.value;
  }
  return out;
};

/** The weekday, which is a word and so does follow the interface language. */
const weekdayOf = (d: Date, long = false): string =>
  new Intl.DateTimeFormat(
    typeof document !== 'undefined' && document.documentElement.lang === 'ar'
      ? 'ar-EG' : 'en-GB',
    { timeZone: CAIRO, weekday: long ? 'long' : 'short' },
  ).format(d);

/** `2026/12/09 19:04:33` — the portal's one date and time. */
export const formatDateTime = (iso?: string | null) => {
  const d = safe(iso);
  if (!d) return '--';
  const p = partsOf(d);
  return `${p.year}/${p.month}/${p.day} ${p.hour}:${p.minute}:${p.second}`;
};

/** `2026/12/09` — the same shape with the clock left off. */
export const formatDate = (iso?: string | null) => {
  const d = safe(iso);
  if (!d) return '--';
  const p = partsOf(d);
  return `${p.year}/${p.month}/${p.day}`;
};

/** `12/09` — a chart axis, where the year is the chart's own. */
export const formatDayMonth = (iso?: string | null) => {
  const d = safe(iso);
  if (!d) return '--';
  const p = partsOf(d);
  return `${p.month}/${p.day}`;
};

/** `2026/12` — a month, in the same order as everything else. */
export const formatMonth = (iso?: string | null) => {
  const d = safe(iso);
  if (!d) return '--';
  const p = partsOf(d);
  return `${p.year}/${p.month}`;
};

/** `19:04:33` — the clock alone, on the 24-hour one. */
export const formatTime = (iso?: string | null) => {
  const d = safe(iso);
  if (!d) return '--';
  const p = partsOf(d);
  return `${p.hour}:${p.minute}:${p.second}`;
};

/** `Wed 12/09` — the day of the week, for a calendar that needs it. */
export const formatWeekday = (iso?: string | null) => {
  const d = safe(iso);
  if (!d) return '--';
  const p = partsOf(d);
  return `${weekdayOf(d)} ${p.month}/${p.day}`;
};

/** `09:30` — a slot on a calendar grid, where the seconds are always zero
 *  and a column of `09:30:00` would be three characters of noise. */
export const formatClock = (iso?: string | null) => {
  const d = safe(iso);
  if (!d) return '--';
  const p = partsOf(d);
  return `${p.hour}:${p.minute}`;
};

/** "4 minutes ago" -- how old the figures on screen are. */
export function formatAge(seconds: number | null | undefined): string {
  // The API reports no age for figures it computes on the spot from the mirror,
  // rather than reading them from a snapshot -- say that, do not invent one.
  const arabic = typeof document !== 'undefined' && document.documentElement.lang === 'ar';
  if (seconds === null || seconds === undefined) {
    return arabic ? 'يُقرأ مباشرة من النسخة المحلية' : 'read live from the mirror';
  }
  if (seconds < 45) return arabic ? 'الآن' : 'just now';
  const m = Math.round(seconds / 60);
  if (m < 60) return arabic ? `منذ ${m} دقيقة` : `${m} minute${m === 1 ? '' : 's'} ago`;
  const h = Math.round(m / 60);
  if (h < 24) return arabic ? `منذ ${h} ساعة` : `${h} hour${h === 1 ? '' : 's'} ago`;
  const d = Math.round(h / 24);
  return arabic ? `منذ ${d} يومًا` : `${d} day${d === 1 ? '' : 's'} ago`;
}

/** "1 h 30 m" -- for room availability. */
export function formatDuration(minutes: number | null | undefined): string {
  if (minutes === null || minutes === undefined) return '--';
  const arabic = typeof document !== 'undefined' && document.documentElement.lang === 'ar';
  if (minutes < 60) return arabic ? `${Math.round(minutes)} د` : `${Math.round(minutes)} min`;
  const h = Math.floor(minutes / 60), m = Math.round(minutes % 60);
  if (h >= 24) {
    const d = Math.floor(h / 24);
    return arabic ? `${d} يوم+` : `${d} day${d === 1 ? '' : 's'}+`;
  }
  return m
    ? arabic ? `${h} س ${m} د` : `${h} h ${m} min`
    : arabic ? `${h} س` : `${h} h`;
}

/** Percentage change between two figures, or null when there is no baseline. */
export function deltaPercent(value: number, comparedTo: number | null | undefined): number | null {
  if (comparedTo === null || comparedTo === undefined || comparedTo === 0) return null;
  if (!Number.isFinite(value) || !Number.isFinite(comparedTo)) return null;
  return ((value - comparedTo) / Math.abs(comparedTo)) * 100;
}

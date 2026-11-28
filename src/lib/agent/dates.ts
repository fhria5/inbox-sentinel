// Phase 2 — relative-date interpretation.
// The email timestamp + the explicitly configured timezone are the only
// reference. Never invent a date: vague phrases return ambiguity flags.
export interface ResolvedDate {
  date: string | null; // YYYY-MM-DD in the configured timezone
  time: string | null; // HH:mm (24h) or null
  ambiguity_flags: string[];
}

const MONTHS_EN = ['january','february','march','april','may','june','july','august','september','october','november','december'];
const MONTHS_ID = ['januari','februari','maret','april','mei','juni','juli','agustus','september','oktober','november','desember'];
const WEEKDAYS_EN = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday'];
const WEEKDAYS_ID = ['minggu','senin','selasa','rabu','kamis','jumat','sabtu'];

function tzOffsetMinutes(tz: string, at: Date): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(at);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value || 0);
  const asUTC = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'));
  return Math.round((asUTC - at.getTime()) / 60000);
}

function zonedParts(tz: string, atMs: number): { y: number; m: number; d: number } {
  const at = new Date(atMs);
  const shifted = new Date(atMs + tzOffsetMinutes(tz, at) * 60000);
  return { y: shifted.getUTCFullYear(), m: shifted.getUTCMonth() + 1, d: shifted.getUTCDate() };
}

function fmtDate(y: number, m: number, d: number): string {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.toISOString().slice(0, 10);
}

function addDays(base: { y: number; m: number; d: number }, n: number): string {
  const dt = new Date(Date.UTC(base.y, base.m - 1, base.d + n));
  return dt.toISOString().slice(0, 10);
}

function nextWeekday(base: { y: number; m: number; d: number }, targetDow: number, includeToday: boolean): string {
  const dt = new Date(Date.UTC(base.y, base.m - 1, base.d));
  let delta = (targetDow - dt.getUTCDay() + 7) % 7;
  if (delta === 0 && !includeToday) delta = 7;
  return addDays(base, delta);
}

export function resolveRelativeDate(text: string, referenceMs: number, timezone: string): ResolvedDate {
  const flags: string[] = [];
  const lower = ` ${text.toLowerCase()} `;
  const base = zonedParts(timezone, referenceMs);
  let date: string | null = null;

  // Explicit ISO date wins, but DD/MM vs MM/DD is ambiguous.
  const iso = lower.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (iso) date = `${iso[1]}-${iso[2]}-${iso[3]}`;
  const slash = lower.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (slash && !date) {
    flags.push('ambiguous_date_format_dd_mm_vs_mm_dd');
    const a = Number(slash[1]), b = Number(slash[2]);
    date = a > 12 ? `${slash[3]}-${String(b).padStart(2, '0')}-${String(a).padStart(2, '0')}` : null;
    if (!date) flags.push('ambiguous_slash_date_unresolved');
  }
  // "2 December 2026" / "2 Desember 2026" / "December 2"
  const monthNames = [...MONTHS_EN, ...MONTHS_ID];
  const md = lower.match(/(\d{1,2})\s+(january|february|march|april|may|june|july|august|september|october|november|december|januari|februari|maret|mei|juni|juli|agustus|oktober|november|desember)(?:\s+(\d{4}))?/);
  if (md && !date) {
    const mi = monthNames.indexOf(md[2]) % 12;
    const yr = md[3] ? Number(md[3]) : base.y;
    date = fmtDate(yr, mi + 1, Number(md[1]));
  }
  const md2 = lower.match(/(january|february|march|april|may|june|july|august|september|october|november|december|januari|februari|maret|mei|juni|juli|agustus|oktober|november|desember)\s+(\d{1,2})(?:\s*,?\s*(\d{4}))?/);
  if (md2 && !date) {
    const mi = monthNames.indexOf(md2[1]) % 12;
    const yr = md2[3] ? Number(md2[3]) : base.y;
    date = fmtDate(yr, mi + 1, Number(md2[2]));
  }
  // Relative days
  if (!date) {
    if (/\btoday\b|\bhari ini\b/.test(lower)) date = fmtDate(base.y, base.m, base.d);
    else if (/\bday after tomorrow\b|\blusa\b/.test(lower)) date = addDays(base, 2);
    else if (/\btomorrow\b|\bbesok\b/.test(lower)) date = addDays(base, 1);
    else if (/\byesterday\b|\bkemarin\b/.test(lower)) { date = addDays(base, -1); flags.push('date_in_past'); }
  }
  const inDays = lower.match(/\bin (\d{1,2}) days?\b|\bdalam (\d{1,2}) hari\b/);
  if (inDays && !date) date = addDays(base, Number(inDays[1] || inDays[2]));
  // Weekdays: "next Monday" / "Senin depan" = next occurrence, never today.
  if (!date) {
    const wdAll = [...WEEKDAYS_EN, ...WEEKDAYS_ID];
    for (let i = 0; i < wdAll.length; i++) {
      const name = wdAll[i];
      if (lower.includes(`next ${name}`) || lower.includes(`${name} depan`)) { date = nextWeekday(base, i % 7, false); break; }
      if (new RegExp(`\\b${name}\\b`).test(lower)) { date = nextWeekday(base, i % 7, true); break; }
    }
  }
  // Vague phrases: never resolve, always flag.
  if (/\bnext week\b|\bminggu depan\b/.test(lower) && !date) flags.push('vague_next_week_no_specific_day');
  if (/\bsoon\b|\basep\b|\bsegera\b|\bnanti\b/.test(lower)) flags.push('vague_time_soon');
  if (/\basap\b/.test(lower)) flags.push('vague_time_asap');
  // Multiple distinct explicit dates
  const allIso = [...lower.matchAll(/\d{4}-\d{2}-\d{2}/g)].map((m) => m[0]);
  if (new Set(allIso).size > 1) flags.push('multiple_dates_present');

  // Time: "10:00", "14.30", "10am", "2pm", "jam 10", "pukul 14:30"
  let time: string | null = null;
  const hm = lower.match(/(?:jam|pukul)?\s*(\d{1,2})[:.](\d{2})\s*(wib|wita|wit|am|pm)?/);
  const ampm = lower.match(/(\d{1,2})\s*(am|pm)\b/);
  if (ampm) {
    let h = Number(ampm[1]);
    if (ampm[2] === 'pm' && h < 12) h += 12;
    if (ampm[2] === 'am' && h === 12) h = 0;
    time = `${String(h).padStart(2, '0')}:00`;
  } else if (hm) {
    const h = Number(hm[1]);
    if (h <= 23) time = `${String(h).padStart(2, '0')}:${hm[2]}`;
  }
  return { date, time, ambiguity_flags: [...new Set(flags)] };
}

export function parseDurationMinutes(text: string): number | null {
  const lower = text.toLowerCase();
  const m = lower.match(/(\d+)\s*(hour|hours|jam)\b/);
  const mins = lower.match(/(\d+)\s*(minute|minutes|menit)\b/);
  if (m && mins) return Number(m[1]) * 60 + Number(mins[1]);
  if (m) return Number(m[1]) * 60;
  if (mins) return Number(mins[1]);
  const range = lower.match(/(\d{1,2})[:.]\d{2}\s*[-–—]\s*(\d{1,2})[:.]\d{2}/);
  if (range) {
    const start = Number(range[1]), end = Number(range[2]);
    if (end > start) return (end - start) * 60;
  }
  return null;
}

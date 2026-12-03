/**
 * South African Consumer Protection Act, Regulation 4(1): direct marketing to a consumer may
 * not happen on Sundays or public holidays, on Saturdays before 09:00 or after 13:00, or on
 * other days before 08:00 or after 20:00. Applied to MARKETING campaigns only.
 */

export type MarketingHoursProfile = 'none' | 'za';

function localParts(now: Date, timeZone: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    minutes: Number(parts.hour) * 60 + Number(parts.minute),
    weekday: parts.weekday as 'Mon' | 'Tue' | 'Wed' | 'Thu' | 'Fri' | 'Sat' | 'Sun',
  };
}

/** Gregorian Easter Sunday (Anonymous Gregorian algorithm). Returns [month, day]. */
export function easterSunday(year: number): [number, number] {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return [month, day];
}

const key = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

/** South African public holidays for a year, as YYYY-MM-DD, including Sunday → Monday substitutes. */
export function zaPublicHolidays(year: number): Set<string> {
  const fixed: Array<[number, number]> = [
    [1, 1], // New Year's Day
    [3, 21], // Human Rights Day
    [4, 27], // Freedom Day
    [5, 1], // Workers' Day
    [6, 16], // Youth Day
    [8, 9], // National Women's Day
    [9, 24], // Heritage Day
    [12, 16], // Day of Reconciliation
    [12, 25], // Christmas Day
    [12, 26], // Day of Goodwill
  ];
  const out = new Set<string>();
  for (const [m, d] of fixed) {
    out.add(key(year, m, d));
    // Public Holidays Act: a holiday on a Sunday moves to the Monday.
    const date = new Date(Date.UTC(year, m - 1, d));
    if (date.getUTCDay() === 0) {
      const mon = new Date(date.getTime() + 86_400_000);
      out.add(key(mon.getUTCFullYear(), mon.getUTCMonth() + 1, mon.getUTCDate()));
    }
  }
  const [em, ed] = easterSunday(year);
  const easter = Date.UTC(year, em - 1, ed);
  for (const offset of [-2, 1]) {
    // Good Friday, Family Day
    const d = new Date(easter + offset * 86_400_000);
    out.add(key(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()));
  }
  return out;
}

/** Whether marketing may be sent right now under the profile. Times are in South African time. */
export function marketingAllowed(now: Date, profile: MarketingHoursProfile): boolean {
  if (profile === 'none') return true;
  const t = localParts(now, 'Africa/Johannesburg');
  if (zaPublicHolidays(t.year).has(key(t.year, t.month, t.day))) return false;
  if (t.weekday === 'Sun') return false;
  if (t.weekday === 'Sat') return t.minutes >= 9 * 60 && t.minutes < 13 * 60;
  return t.minutes >= 8 * 60 && t.minutes < 20 * 60;
}

export function describeMarketingHours(profile: MarketingHoursProfile): string | null {
  return profile === 'za' ? 'Marketing: Mon–Fri 08:00–20:00, Sat 09:00–13:00, not Sundays or SA public holidays (CPA Reg. 4)' : null;
}

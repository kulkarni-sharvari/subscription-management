export type BillingPeriod = "monthly" | "6_months" | "annually";

const MONTHS_PER_PERIOD: Record<BillingPeriod, number> = {
    monthly: 1,
    "6_months": 6,
    annually: 12,
};

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

const daysInMonth = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).getUTCDate();

// True only for a real calendar date in YYYY-MM-DD ("2026-02-30" fails).
export function isValidIsoDate(value: string): boolean {
    const match = ISO_DATE.exec(value);
    if (!match) return false;
    const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
    return month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month);
}

// Next due date (BR-003), on calendar dates so time zones cannot shift the day.
// A shorter target month clamps to its last day (31 Jan + 1 month = 28 Feb), as billing systems do.
export function addBillingPeriod(date: string, period: BillingPeriod): string {
    if (!isValidIsoDate(date)) throw new Error("invalid date");
    const [year, month, day] = date.split("-").map(Number);

    const monthIndex = year * 12 + (month - 1) + MONTHS_PER_PERIOD[period];
    const targetYear = Math.floor(monthIndex / 12);
    const targetMonth = (monthIndex % 12) + 1;
    const targetDay = Math.min(day, daysInMonth(targetYear, targetMonth));

    return [targetYear, targetMonth, targetDay].map((n, i) => String(n).padStart(i === 0 ? 4 : 2, "0")).join("-");
}

const DAY_MS = 24 * 60 * 60 * 1000;
const toUtcMs = (date: string) => {
    const [year, month, day] = date.split("-").map(Number);
    return Date.UTC(year, month - 1, day);
};
const fromUtcMs = (ms: number) => new Date(ms).toISOString().slice(0, 10);

// Whole calendar days from `from` to `to` (negative if earlier); UTC maths so DST cannot skew it.
export function daysBetween(from: string, to: string): number {
    return Math.round((toUtcMs(to) - toUtcMs(from)) / DAY_MS);
}

export function addDays(date: string, days: number): string {
    return fromUtcMs(toUtcMs(date) + days * DAY_MS);
}

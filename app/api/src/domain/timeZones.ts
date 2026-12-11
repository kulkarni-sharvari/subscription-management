// Time zones are IANA names (America/New_York), as browsers report them.

const ZONE_NAME = /^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+){0,2}$/;

// True only for a zone the runtime knows; shape is checked first so junk never reaches Intl.
export function isValidTimeZone(value: string): boolean {
    if (value.length > 64 || !ZONE_NAME.test(value)) return false;
    try {
        new Intl.DateTimeFormat("en-US", { timeZone: value });
        return true;
    } catch {
        return false;
    }
}

// Local date (YYYY-MM-DD) and hour (0-23) at `moment` in the zone.
export function localDateAndHour(moment: Date, timeZone: string): { date: string; hour: number } {
    const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        hourCycle: "h23",
    }).formatToParts(moment);
    const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
    return { date: `${get("year")}-${get("month")}-${get("day")}`, hour: Number(get("hour")) };
}

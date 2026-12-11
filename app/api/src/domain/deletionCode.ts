import { createHmac, randomInt, timingSafeEqual } from "node:crypto";

// Story 18, SEC-070: the one-time code emailed before an account is deleted.
export const CODE_TTL_MS = 10 * 60 * 1000;
export const MAX_WRONG_ATTEMPTS = 5;
// Codes per user per UTC day (migration 012). Keeps code emails from using up the daily email cap,
// and bounds wrong guesses to 25 a day whatever the request rate limiter allows.
export const CODES_PER_DAY = 5;

// Six digits from the operating system's secure random source (never Math.random).
export function generateCode(): string {
    return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

// The only form of the code that is stored: an HMAC keyed with a server-side secret, bound to the
// user, so a leaked table cannot be brute-forced offline (a million codes) without the secret,
// and one user's hash is useless for another.
export function hashCode(secret: string, userId: string, code: string): string {
    return createHmac("sha256", secret).update(`account-deletion:${userId}:${code}`).digest("hex");
}

// Constant time, so response timing reveals nothing about how much of a guess was right.
export function hashesMatch(a: string, b: string): boolean {
    const x = Buffer.from(a, "hex");
    const y = Buffer.from(b, "hex");
    return x.length === y.length && timingSafeEqual(x, y);
}

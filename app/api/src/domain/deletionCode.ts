import { createHmac, randomInt, timingSafeEqual } from "node:crypto";

// One-time code emailed before account deletion (Story 18, SEC-070).
export const CODE_TTL_MS = 10 * 60 * 1000;
export const MAX_WRONG_ATTEMPTS = 5;
// Codes per user per UTC day (migration 012): protects the daily email cap and bounds guesses to 25 a day.
export const CODES_PER_DAY = 5;

// Six digits from a cryptographically secure source (never Math.random).
export function generateCode(): string {
    return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

// Stored form of the code: a keyed HMAC bound to the user, so a leaked table cannot be brute-forced
// offline without the secret and one user's hash is useless for another.
export function hashCode(secret: string, userId: string, code: string): string {
    return createHmac("sha256", secret).update(`account-deletion:${userId}:${code}`).digest("hex");
}

// Constant-time compare so timing reveals nothing about a guess.
export function hashesMatch(a: string, b: string): boolean {
    const x = Buffer.from(a, "hex");
    const y = Buffer.from(b, "hex");
    return x.length === y.length && timingSafeEqual(x, y);
}

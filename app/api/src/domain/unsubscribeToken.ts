import { createHmac, timingSafeEqual } from "node:crypto";

// One-click unsubscribe link (Story 10, RFC 8058): HMAC of purpose+version+user id, so it works without sign-in
// and cannot be reused elsewhere. No expiry on purpose: providers expect it to keep working and it is undoable.
const PURPOSE = "monthly-summary-unsubscribe:v1:";

export function unsubscribeToken(secret: string, userId: string): string {
    return createHmac("sha256", secret).update(PURPOSE + userId).digest("base64url");
}

// Constant-time compare so timing leaks nothing.
export function isValidUnsubscribeToken(secret: string, userId: string, token: string): boolean {
    const expected = Buffer.from(unsubscribeToken(secret, userId));
    const given = Buffer.from(token);
    return given.length === expected.length && timingSafeEqual(given, expected);
}

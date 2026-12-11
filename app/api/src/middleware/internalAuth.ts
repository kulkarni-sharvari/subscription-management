import { createHash, timingSafeEqual } from "node:crypto";
import type { RequestHandler } from "express";
import { UnauthorizedError } from "../errors.js";

const sha256 = (value: string) => createHash("sha256").update(value).digest();

// Guards the Supabase Cron job routes with a shared secret, never the user session (SEC-016).
// Hashing both values first makes the compare timing-safe and hides the secret's length.
export function requireJobSecret(secret: string): RequestHandler {
    const expected = sha256(secret);
    return (req, _res, next) => {
        const given = req.get("x-internal-job-secret");
        if (!given || !timingSafeEqual(sha256(given), expected)) {
            // A wrong secret is a security event (SEC-049): log where it came from, never what was sent.
            console.warn("internal job request rejected", { path: req.baseUrl + req.path, ip: req.ip });
            throw new UnauthorizedError();
        }
        next();
    };
}

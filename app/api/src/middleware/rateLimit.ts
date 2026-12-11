import type { Request, RequestHandler } from "express";
import { ipKeyGenerator, rateLimit } from "express-rate-limit";
import { RateLimitedError } from "../errors.js";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

export interface RateLimitConfig {
    // Any signed-in request, per user.
    perUser: { limit: number; windowMs: number };
    writes: { limit: number; windowMs: number };
    login: { limit: number; windowMs: number };
    register: { limit: number; windowMs: number };
    session: { limit: number; windowMs: number };
    // Wrong or missing job secrets, per address. Correct requests are not counted.
    jobAuthFailures: { limit: number; windowMs: number };
    // GET /analytics/spending, per user: it aggregates the whole ledger (SEC-038, SEC-051).
    analytics: { limit: number; windowMs: number };
    // Bad unsubscribe links, per address. Only failures count: mail providers send real one-click
    // requests for many users from shared addresses, which must never be throttled.
    emailLinks: { limit: number; windowMs: number };
    // Story 18, SEC-064: each account endpoint, per user.
    deletionCode: { limit: number; windowMs: number };
    deleteAccount: { limit: number; windowMs: number };
}

// Measured, not guessed: a request holds a connection ~200 ms, so a pool of 10 serves ~50 req/s;
// 120/min per user keeps one account from taking a meaningful share (db/pool.ts guards the rest).
export const defaultRateLimits: RateLimitConfig = {
    perUser: { limit: 120, windowMs: MINUTE },
    writes: { limit: 60, windowMs: HOUR },
    login: { limit: 10, windowMs: 15 * MINUTE },
    register: { limit: 5, windowMs: HOUR },
    session: { limit: 30, windowMs: 15 * MINUTE },
    jobAuthFailures: { limit: 5, windowMs: MINUTE },
    analytics: { limit: 20, windowMs: MINUTE },
    emailLinks: { limit: 30, windowMs: 15 * MINUTE },
    deletionCode: { limit: 3, windowMs: HOUR },
    deleteAccount: { limit: 3, windowMs: HOUR },
};

type Window = { limit: number; windowMs: number };

function limiter(window: Window, key: (req: Request) => string, options: { onlyFailures?: boolean } = {}): RequestHandler {
    return rateLimit({
        ...window,
        // onlyFailures: count only responses with status 400 or above.
        skipSuccessfulRequests: options.onlyFailures ?? false,
        standardHeaders: "draft-8",
        legacyHeaders: false,
        keyGenerator: key,
        handler: (_req, _res, next) => next(new RateLimitedError()),
        // The key function is ours and handles IPv6, so skip the library's own check of it.
        validate: { keyGeneratorIpFallback: false },
    });
}

// Counted per signed-in user. Only mount it after the auth middleware has set req.userId.
const byUser = (req: Request) => req.userId ?? "anonymous";
// Per client address; IPv6 is reduced to its /56 so a client cannot dodge the limit by rotating addresses.
const byIp = (req: Request) => ipKeyGenerator(req.ip ?? "unknown");

export function createRateLimiters(config: RateLimitConfig = defaultRateLimits) {
    return {
        perUser: limiter(config.perUser, byUser),
        writes: limiter(config.writes, byUser),
        login: limiter(config.login, byIp),
        register: limiter(config.register, byIp),
        session: limiter(config.session, byIp),
        jobAuthFailures: limiter(config.jobAuthFailures, byIp, { onlyFailures: true }),
        analytics: limiter(config.analytics, byUser),
        emailLinks: limiter(config.emailLinks, byIp, { onlyFailures: true }),
        deletionCode: limiter(config.deletionCode, byUser),
        deleteAccount: limiter(config.deleteAccount, byUser),
    };
}

export type RateLimiters = ReturnType<typeof createRateLimiters>;

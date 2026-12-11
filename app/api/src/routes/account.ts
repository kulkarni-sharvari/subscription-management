import { Router } from "express";
import { z } from "zod";
import { UnauthorizedError } from "../errors.js";
import type { RateLimiters } from "../middleware/rateLimit.js";
import type { AccountService } from "../services/accountService.js";
import type { SessionCookies } from "../session/cookies.js";
import { parse } from "../validation.js";

// Strict: no user id or anything else can be sent; the account is always the caller's own (SEC-063).
const deleteBody = z.strictObject({
    confirmation: z.literal("DELETE", 'Type DELETE to confirm'),
    code: z.string("Enter the 6-digit code").regex(/^\d{6}$/, "Enter the 6-digit code"),
});

const ACTIONS: Record<string, string> = { "/deletion-code": "deletion_code", "/delete": "delete" };

// Security log outcome (SEC-064), named from the status alone. The log runs before the limiters,
// so rate-limited requests are logged too; never the email address, code or body.
export function accountOutcome(action: string, status: number): string {
    if (status === 204) return action === "delete" ? "deleted" : "sent";
    if (status === 400) return "invalid_request";
    if (status === 401) return "unauthenticated";
    if (status === 403) return "code_invalid";
    if (status === 429) return "rate_limited";
    return "failed";
}

// /api/v1/account (Story 18). Both endpoints act on the signed-in user only.
export function createAccountRouter(service: AccountService, cookies: SessionCookies, limiters: RateLimiters) {
    const router = Router();

    router.use((req, res, next) => {
        const action = ACTIONS[req.path];
        if (action) {
            res.on("finish", () => {
                console.info("account security event", { requestId: req.requestId, userId: req.userId, action, outcome: accountOutcome(action, res.statusCode) });
            });
        }
        next();
    });

    router.post("/deletion-code", limiters.deletionCode, async (req, res) => {
        if (!req.userId) throw new UnauthorizedError();
        parse(z.strictObject({}), req.body ?? {});
        await service.requestCode(req.userId);
        res.status(204).end();
    });

    router.post("/delete", limiters.deleteAccount, async (req, res) => {
        if (!req.userId) throw new UnauthorizedError();
        const body = parse(deleteBody, req.body ?? {});
        await service.deleteAccount(req.userId, body.code);
        // Signed out here too; the old tokens are already useless (refresh revoked, no profile).
        cookies.clear(res);
        res.status(204).end();
    });

    return router;
}

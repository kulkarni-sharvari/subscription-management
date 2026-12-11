import { Router } from "express";
import { z } from "zod";
import { NotFoundError, UnauthorizedError } from "../errors.js";
import type { RateLimiters } from "../middleware/rateLimit.js";
import type { PaymentMethodService } from "../services/paymentMethodService.js";
import { parse } from "../validation.js";

// Story 12: an optional label such as "Chase Visa". NFKC-normalised first (full-width "１２３４"
// becomes "1234") and stored that way, then trimmed; empty means none. No control characters
// (they could forge log lines or email headers), no invisible formatting characters (zero-width,
// right-to-left overrides: they could disguise the label), and at most 4 digits of any script in
// total, so a card number can never be stored here, even typed in by mistake. The database checks
// the same for ASCII digits and normalised text (migration 012).
const nickname = z
    .string()
    .normalize("NFKC")
    .trim()
    .max(40, "The nickname must be at most 40 characters")
    .regex(/^[^\p{Cc}\p{Cf}]*$/u, "The nickname contains characters that are not allowed")
    .refine((value) => (value.match(/\p{Nd}/gu) ?? []).length <= 4, "A nickname can have at most 4 digits. Never enter a card number.")
    .transform((value) => (value === "" ? null : value))
    .optional();

// .strict() rejects any field not listed, so a client cannot smuggle in userId, isActive and so on (SEC-030).
const createBody = z.strictObject({
    type: z.enum(["credit_card", "debit_card", "apple_pay"], "Choose credit card, debit card or Apple Pay"),
    nickname,
});

const listQuery = z.strictObject({
    activeOnly: z.enum(["true", "false"], "activeOnly must be true or false").default("true"),
});

// /api/v1/payment-methods (FR-041 to FR-043). HTTP layer only; the user id is the verified one.
export function createPaymentMethodsRouter(service: PaymentMethodService, limiters: RateLimiters) {
    const router = Router();

    router.post("/", limiters.writes, async (req, res) => {
        if (!req.userId) throw new UnauthorizedError();
        const body = parse(createBody, req.body);
        res.status(201).json(await service.create(req.userId, body.type, body.nickname ?? null));
    });

    router.get("/", async (req, res) => {
        if (!req.userId) throw new UnauthorizedError();
        const { activeOnly } = parse(listQuery, req.query);
        res.json(await service.list(req.userId, activeOnly === "true"));
    });

    // Story 12: "Remove". No body. A malformed id gets the same 404 as an unknown or someone else's (SEC-031).
    router.post("/:id/deactivate", limiters.writes, async (req, res) => {
        if (!req.userId) throw new UnauthorizedError();
        const id = z.uuid().safeParse(req.params.id);
        if (!id.success) throw new NotFoundError();
        parse(z.strictObject({}), req.body ?? {});
        res.json(await service.deactivate(req.userId, id.data));
    });

    return router;
}

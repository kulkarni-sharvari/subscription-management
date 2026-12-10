import { Router } from "express";
import { z } from "zod";
import { isValidIsoDate } from "../domain/billingDates.js";
import { NotFoundError, UnauthorizedError, ValidationError } from "../errors.js";
import type { RateLimiters } from "../middleware/rateLimit.js";
import { decodeCursor, type NewSubscription, type SubscriptionEdit } from "../repositories/subscriptionRepository.js";
import type { SubscriptionService } from "../services/subscriptionService.js";
import { parse } from "../validation.js";

// Free text a user types: trimmed, length-limited, and free of control characters (line breaks
// and the like), which would let a value forge log lines or email headers.
const text = (label: string, max: number) =>
    z
        .string(`Enter the ${label}`)
        .trim()
        .min(1, `Enter the ${label}`)
        .max(max, `The ${label} must be at most ${max} characters`)
        .regex(/^[^\p{Cc}]*$/u, `The ${label} contains characters that are not allowed`);

// A link must start with http:// or https:// and parse as a URL (SEC-035). javascript:, data: and
// vbscript: addresses fail both checks. An empty field means "no link".
const link = (label: string) =>
    z
        .string()
        .trim()
        .max(2048, `The ${label} must be at most 2048 characters`)
        .transform((value) => (value === "" ? undefined : value))
        .refine(
            (value) => {
                if (value === undefined) return true;
                if (!/^https?:\/\//i.test(value)) return false;
                try {
                    const url = new URL(value);
                    // No embedded credentials (https://user:pass@host).
                    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password;
                } catch {
                    return false;
                }
            },
            `The ${label} must be a valid http or https address`,
        )
        .optional();

const startDate = z
    .string("Enter the start date")
    .refine(isValidIsoDate, "Enter a valid start date (YYYY-MM-DD)")
    // A sanity range, so absurd years cannot reach date arithmetic or the database.
    .refine((value) => value >= "2000-01-01" && value <= "2100-12-31", "The start date must be between 2000 and 2100");

// Cost is a money amount: positive, at most two decimals, and within what NUMERIC(10,2) can hold.
const cost = z
    .number("Enter the cost")
    .positive("The cost must be greater than 0")
    .max(99_999_999.99, "The cost is too large")
    .refine((value) => Math.round(value * 100) / 100 === value, "The cost can have at most 2 decimal places");

// strictObject: unknown fields are an error, not ignored. status, userId and the like can never be set (SEC-030).
const createBody = z
    .strictObject({
        name: text("subscription name", 100),
        category: text("category", 50),
        subscriptionType: z.enum(["recurring", "one_time"], "Choose recurring or one-time"),
        billingPeriod: z.enum(["monthly", "6_months", "annually"], "Choose monthly, every 6 months or annually").optional(),
        startDate,
        cost,
        paymentMethodId: z.uuid("Choose a payment method"),
        renewalLink: link("renewal link"),
        cancellationLink: link("cancellation link"),
        autoRenews: z.boolean("Say whether it renews automatically"),
    })
    // BR-017: a recurring subscription needs a billing period; a one-time purchase must not have one.
    .superRefine((body, ctx) => {
        if (body.subscriptionType === "recurring" && !body.billingPeriod) {
            ctx.addIssue({ code: "custom", path: ["billingPeriod"], message: "Choose a billing period" });
        }
        if (body.subscriptionType === "one_time" && body.billingPeriod) {
            ctx.addIssue({ code: "custom", path: ["billingPeriod"], message: "A one-time purchase has no billing period" });
        }
    });

// "I renewed" (Story 6). Strict: no status, dates of cycles or user id can be sent; the API works
// out the cycles itself. `missed` answers "what happened?" when more than one renewal date passed.
const renewBody = z
    .strictObject({
        cost: cost.optional(),
        paymentMethodId: z.uuid("Choose a payment method").optional(),
        billingPeriod: z.enum(["monthly", "6_months", "annually"], "Choose monthly, every 6 months or annually").optional(),
        missed: z.enum(["paid_all", "restarted"], "Choose whether you kept paying or restarted").optional(),
        restartDate: startDate.optional(),
    })
    .superRefine((body, ctx) => {
        if (body.missed === "restarted" && !body.restartDate) ctx.addIssue({ code: "custom", path: ["restartDate"], message: "Enter the date you restarted" });
        if (body.missed !== "restarted" && body.restartDate) ctx.addIssue({ code: "custom", path: ["restartDate"], message: "A restart date goes only with \"restarted\"" });
    });

// Story 11 "Reactivate" (FR-039, BR-013). Strict: the start date to restart (absent to resume a
// subscription still paid up; the rules check which applies); cost, period and payment method
// only if they changed. Everything else is reused from the record and cannot be sent.
const reactivateBody = z.strictObject({
    startDate: startDate.optional(),
    cost: cost.optional(),
    billingPeriod: z.enum(["monthly", "6_months", "annually"], "Choose monthly, every 6 months or annually").optional(),
    paymentMethodId: z.uuid("Choose a payment method").optional(),
});

// Story 8 edit: the editable fields only (FR-030), each optional, with the same rules as create.
// strictObject: status, start date, due date, type or anything else is a 400 (SEC-030). An empty
// link clears it. expectedUpdatedAt is the updatedAt the form loaded (optimistic concurrency).
const editBody = z
    .strictObject({
        expectedUpdatedAt: z.iso.datetime({ offset: true, message: "expectedUpdatedAt must be the updatedAt you loaded" }),
        name: text("subscription name", 100).optional(),
        category: text("category", 50).optional(),
        cost: cost.optional(),
        billingPeriod: z.enum(["monthly", "6_months", "annually"], "Choose monthly, every 6 months or annually").optional(),
        paymentMethodId: z.uuid("Choose a payment method").optional(),
        renewalLink: link("renewal link"),
        cancellationLink: link("cancellation link"),
        autoRenews: z.boolean("Say whether it renews automatically").optional(),
    })
    .refine((body) => Object.keys(body).length > 1, { message: "Nothing to change" });

// SEC-041: every renew and reactivate carries a client-generated UUID, so a retry or double click records once.
const idempotencyKey = z.uuid("Send an Idempotency-Key header with a UUID");

const DEFAULT_PAGE_SIZE = 20;

//cursor is opaque and checked when it is decoded (a bad one is a 400).
const listQuery = z.strictObject({
    status: z.enum(["active", "active-unknown", "inactive"], "status must be active, active-unknown or inactive"),
    limit: z
        .string()
        .regex(/^\d{1,3}$/, "limit must be a whole number from 1 to 100")
        .transform(Number)
        .refine((n) => n >= 1 && n <= 100, "limit must be a whole number from 1 to 100")
        .optional(),
    cursor: z.string().max(512, "cursor is not valid").optional(),
});

// /api/v1/subscriptions (Story 2). HTTP layer only: validate, call the service, shape the answer.
export function createSubscriptionsRouter(service: SubscriptionService, limiters: RateLimiters) {
    const router = Router();

    router.post("/", limiters.writes, async (req, res) => {
        if (!req.userId) throw new UnauthorizedError();
        const body = parse(createBody, req.body);
        const input: NewSubscription = {
            ...body,
            billingPeriod: body.billingPeriod ?? null,
            renewalLink: body.renewalLink ?? null,
            cancellationLink: body.cancellationLink ?? null,
        };
        res.status(201).json(await service.create(req.userId, input, req.requestId));
    });

    router.get("/", async (req, res) => {
        if (!req.userId) throw new UnauthorizedError();
        const { status, limit, cursor } = parse(listQuery, req.query);
        let after;
        if (cursor !== undefined) {
            after = decodeCursor(cursor) ?? undefined;
            if (!after) throw new ValidationError("cursor is not valid", "cursor");
        }
        res.json(await service.list(req.userId, status, { limit: limit ?? DEFAULT_PAGE_SIZE, after }));
    });

    // A malformed id gets the same 404 as an unknown or someone else's (SEC-031).
    router.get("/:id", async (req, res) => {
        if (!req.userId) throw new UnauthorizedError();
        const id = z.uuid().safeParse(req.params.id);
        if (!id.success) throw new NotFoundError();
        res.json(await service.get(req.userId, id.data));
    });

    // Story 8: edit details.
    router.patch("/:id", limiters.writes, async (req, res) => {
        if (!req.userId) throw new UnauthorizedError();
        const id = z.uuid().safeParse(req.params.id);
        if (!id.success) throw new NotFoundError();
        const { expectedUpdatedAt, renewalLink, cancellationLink, ...rest } = parse(editBody, req.body ?? {});
        // A link that was sent but is empty means "clear it"; one that was not sent stays as it is.
        const sent = (key: string) => typeof req.body === "object" && req.body !== null && key in req.body;
        const edit: SubscriptionEdit = {
            ...rest,
            ...(sent("renewalLink") && { renewalLink: renewalLink ?? null }),
            ...(sent("cancellationLink") && { cancellationLink: cancellationLink ?? null }),
        };
        res.json(await service.update(req.userId, id.data, edit, expectedUpdatedAt));
    });

    // Story 7: "I cancelled". No body at all: nothing about the cancellation is the client's to choose.
    router.post("/:id/cancel", limiters.writes, async (req, res) => {
        if (!req.userId) throw new UnauthorizedError();
        const id = z.uuid().safeParse(req.params.id);
        if (!id.success) throw new NotFoundError();
        parse(z.strictObject({}), req.body ?? {});
        res.json(await service.cancel(req.userId, id.data));
    });

    router.post("/:id/renew", limiters.writes, async (req, res) => {
        if (!req.userId) throw new UnauthorizedError();
        const id = z.uuid().safeParse(req.params.id);
        if (!id.success) throw new NotFoundError();
        const key = idempotencyKey.safeParse(req.get("Idempotency-Key"));
        if (!key.success) throw new ValidationError("Send an Idempotency-Key header with a UUID", "Idempotency-Key");
        const body = parse(renewBody, req.body ?? {});
        const choice =
            body.missed === "restarted" ? { missed: "restarted" as const, restartDate: body.restartDate! }
            : body.missed === "paid_all" ? { missed: "paid_all" as const }
            : {};
        res.json(
            await service.renew(req.userId, id.data, { cost: body.cost, paymentMethodId: body.paymentMethodId, billingPeriod: body.billingPeriod, choice }, { requestId: req.requestId, idempotencyKey: key.data }),
        );
    });

    // Story 11: "Reactivate". Creates a billing row, so it carries an Idempotency-Key like renew.
    router.post("/:id/reactivate", limiters.writes, async (req, res) => {
        if (!req.userId) throw new UnauthorizedError();
        const id = z.uuid().safeParse(req.params.id);
        if (!id.success) throw new NotFoundError();
        const key = idempotencyKey.safeParse(req.get("Idempotency-Key"));
        if (!key.success) throw new ValidationError("Send an Idempotency-Key header with a UUID", "Idempotency-Key");
        const body = parse(reactivateBody, req.body ?? {});
        res.json(await service.reactivate(req.userId, id.data, body, { requestId: req.requestId, idempotencyKey: key.data }));
    });

    return router;
}

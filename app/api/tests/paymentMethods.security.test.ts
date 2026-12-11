// Story 12 ("Manage Stored Payment Methods") security tests: the nickname rules (never card data),
// removal as a one-way soft delete (FR-042, BR-019) that leaves subscriptions and the ledger
// alone, the database policy behind it, strict input and ownership.
import supertest from "supertest";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { withUserContext } from "../src/db/pool.js";
import { addDays } from "../src/domain/billingDates.js";
import { renewalDigestEmail, subscriptionsAddedEmail } from "../src/email/templates.js";
import type { EmailMessage } from "../src/services/emailService.js";
import { addBilling, addPaymentMethod, addSubscription, connect, createUser, errorOf, type Db } from "./dbHelpers.js";
import { buildDbTestApp, createTestKeys, ORIGIN, sessionCookie, type TestKeys } from "./helpers.js";

const local = inject("localPg");

describe("SEC-047: a nickname in an email is escaped and labelled with its type", () => {
    const nick = "<img src=x onerror=alert(1)>";
    it("subscription emails", () => {
        const { html, text } = subscriptionsAddedEmail([{
            id: "x", name: "n", category: "c", cost: 5, billingPeriod: "monthly", subscriptionType: "recurring", status: "active",
            autoRenews: false, paymentMethod: { id: "p", type: "credit_card", nickname: nick }, currentCycle: { dueDate: "2026-12-26", status: "paid" },
            renewalLink: null, cancellationLink: null, startDate: "2026-11-26", cancelledOn: null, createdAt: new Date(), updatedAt: new Date(),
        }]);
        expect(html).not.toContain("<img");
        expect(text).toContain(`Payment method: ${nick} (Credit card)`);
    });
    it("the digest", () => {
        const { html, text } = renewalDigestEmail([
            { name: "n", cost: 5, billingPeriod: "monthly", dueDate: "2026-12-26", daysLeft: 2, paymentMethodType: "debit_card", paymentMethodNickname: nick, renewalLink: null },
        ]);
        expect(html).not.toContain("<img");
        expect(text).toContain(`${nick} (Debit card)`);
    });
});

describe.skipIf(!local)("Story 12 against the database", () => {
    let db: Db;
    let keys: TestKeys;
    let api: ReturnType<typeof supertest>;
    const outbox: EmailMessage[] = [];
    const today = new Date().toISOString().slice(0, 10);

    beforeAll(async () => {
        db = connect(local!);
        keys = await createTestKeys();
        api = supertest(buildDbTestApp({ keys, db, now: () => new Date(`${today}T12:00:00Z`), sendEmail: async (m) => void outbox.push(m) }).app);
    });
    afterAll(() => db.close());

    async function person() {
        const user = await createUser(db);
        return { ...user, cookie: await sessionCookie(keys, user.id) };
    }
    type Person = Awaited<ReturnType<typeof person>>;
    const add = (p: Person, body: object) => api.post("/api/v1/payment-methods").set("Origin", ORIGIN).set("Cookie", p.cookie).send(body);
    const list = (p: Person, activeOnly = "true") => api.get(`/api/v1/payment-methods?activeOnly=${activeOnly}`).set("Cookie", p.cookie);
    const remove = (p: Person, id: string, body?: object) =>
        api.post(`/api/v1/payment-methods/${id}/deactivate`).set("Origin", ORIGIN).set("Cookie", p.cookie).send(body);

    describe("adding, with an optional nickname", () => {
        it("FR-041, BR-020: two of the same type, told apart by nickname; the nickname is trimmed and an empty one is none", async () => {
            const u = await person();
            const a = await add(u, { type: "credit_card", nickname: "  Chase Visa 1234 " });
            const b = await add(u, { type: "credit_card", nickname: "" });
            expect(a.status).toBe(201);
            expect(a.body).toMatchObject({ type: "credit_card", nickname: "Chase Visa 1234", isActive: true, inUse: 0 });
            expect(b.body).toMatchObject({ type: "credit_card", nickname: null });
            expect((await list(u)).body.map((m: { nickname: string | null }) => m.nickname)).toEqual(["Chase Visa 1234", null]);
        });

        it.each([
            ["a card number", "4111111111111111"],
            ["a spaced card number", "4111 1111 1111 1111"],
            ["more than 4 digits", "Visa 12345"],
            ["41 characters", "x".repeat(41)],
            ["a line break", "Visa\nBcc: x"],
            ["full-width digits", "Visa \uFF14\uFF11\uFF11\uFF11\uFF11"],
            ["Arabic-Indic digits", "Visa \u0664\u0661\u0661\u0661\u0661"],
            ["a right-to-left override", "Visa \u202E4321"],
            ["a zero-width space", "Vi\u200Bsa"],
        ])("a nickname with %s is a 400 on nickname, and nothing is stored", async (_label, value) => {
            const u = await person();
            const res = await add(u, { type: "credit_card", nickname: value });
            expect(res.status).toBe(400);
            expect(res.body.error.field).toBe("nickname");
            expect((await list(u, "false")).body).toEqual([]);
        });

        it("the nickname is stored NFKC-normalised: full-width letters and up to 4 full-width digits become plain ones", async () => {
            const u = await person();
            const res = await add(u, { type: "credit_card", nickname: "\uFF36\uFF49\uFF53\uFF41 \uFF11\uFF12\uFF13\uFF14" });
            expect(res.status).toBe(201);
            expect(res.body.nickname).toBe("Visa 1234");
        });

        it.each([
            ["a card number", "4111111111111111"],
            ["full-width digits (not normalised)", "Visa \uFF14\uFF11\uFF11\uFF11\uFF11"],
            ["a right-to-left override", "Visa \u202E4321"],
            ["a zero-width space", "Vi\u200Bsa"],
            ["a byte order mark", "\uFEFFVisa"],
        ])("the database refuses a nickname with %s too (backstop)", async (_label, value) => {
            const u = await person();
            expect(await errorOf(db, u.id, "INSERT INTO payment_methods (user_id, type, nickname) VALUES ($1, 'credit_card', $2)", [u.id, value])).toMatch(/check constraint/);
        });

        it("SEC-030: isActive, userId or anything else cannot be sent", async () => {
            const u = await person();
            expect((await add(u, { type: "credit_card", isActive: false })).status).toBe(400);
            expect((await add(u, { type: "credit_card", userId: crypto.randomUUID() })).status).toBe(400);
        });
    });

    describe("removing", () => {
        let u: Person;
        let pm: string;
        let sub: string;
        beforeAll(async () => {
            u = await person();
            pm = await addPaymentMethod(db, u.id);
            sub = await addSubscription(db, u.id, pm, { name: "Netflix" });
            await addBilling(db, u.id, sub, pm, addDays(today, 10));
        });

        it("the list says how many subscriptions use it", async () => {
            expect((await list(u)).body).toEqual([expect.objectContaining({ id: pm, inUse: 1 })]);
        });

        it("FR-042, BR-019: it is no longer offered; the subscription and its billing keep it", async () => {
            const res = await remove(u, pm);
            expect(res.status).toBe(200);
            expect(res.body).toMatchObject({ id: pm, isActive: false, inUse: 1 });
            expect((await list(u)).body).toEqual([]);
            expect((await list(u, "false")).body).toEqual([expect.objectContaining({ id: pm, isActive: false })]);
            const detail = await api.get(`/api/v1/subscriptions/${sub}`).set("Cookie", u.cookie);
            expect(detail.body.paymentMethod).toMatchObject({ id: pm, type: "credit_card" });
            const billing = await db.admin.query("SELECT payment_method_id FROM billing WHERE subscription_id = $1", [sub]);
            expect(billing.rows).toEqual([{ payment_method_id: pm }]);
            expect((await db.admin.query("SELECT count(*)::int AS n FROM payment_methods WHERE id = $1", [pm])).rows[0].n).toBe(1);
        });

        it("removing it again is a 200 that changes nothing", async () => {
            const before = (await db.admin.query("SELECT updated_at FROM payment_methods WHERE id = $1", [pm])).rows[0];
            const res = await remove(u, pm);
            expect(res.status).toBe(200);
            expect(res.body.isActive).toBe(false);
            expect((await db.admin.query("SELECT updated_at FROM payment_methods WHERE id = $1", [pm])).rows[0]).toEqual(before);
        });

        it("FR-043: a removed method cannot be chosen for a new subscription or an edit", async () => {
            const created = await api.post("/api/v1/subscriptions").set("Origin", ORIGIN).set("Cookie", u.cookie).send({
                name: "New", category: "TV", subscriptionType: "recurring", billingPeriod: "monthly", startDate: today, cost: 5, paymentMethodId: pm, autoRenews: true,
            });
            expect(created.status).toBe(400);
            expect(created.body.error.field).toBe("paymentMethodId");
        });

        it("no email is sent for a removal", async () => {
            await new Promise((r) => setTimeout(r, 50));
            expect(outbox.filter((m) => m.to === u.email)).toHaveLength(0);
        });

        it("three clicks at once all answer 200 and the method ends removed", async () => {
            const v = await person();
            const id = await addPaymentMethod(db, v.id);
            const results = await Promise.all([1, 2, 3].map(() => remove(v, id)));
            expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
            expect((await list(v)).body).toEqual([]);
        });
    });

    describe("SEC-021, SEC-030, SEC-031: who may remove", () => {
        it("another user's method, an unknown id and a malformed id give the identical 404, and nothing changes", async () => {
            const a = await person();
            const b = await person();
            const theirs = await addPaymentMethod(db, b.id);
            const r1 = await remove(a, theirs);
            const r2 = await remove(a, crypto.randomUUID());
            const r3 = await api.post("/api/v1/payment-methods/not-a-uuid/deactivate").set("Origin", ORIGIN).set("Cookie", a.cookie);
            expect(r1.status).toBe(404);
            expect(r2.body).toEqual(r1.body);
            expect(r3.body).toEqual(r1.body);
            expect((await db.admin.query("SELECT is_active FROM payment_methods WHERE id = $1", [theirs])).rows[0].is_active).toBe(true);
        });

        it("without a session it is a 401; without the app's Origin it is a 403; a body is a 400", async () => {
            const u = await person();
            const id = await addPaymentMethod(db, u.id);
            expect((await api.post(`/api/v1/payment-methods/${id}/deactivate`).set("Origin", ORIGIN)).status).toBe(401);
            expect((await api.post(`/api/v1/payment-methods/${id}/deactivate`).set("Origin", "https://evil.example").set("Cookie", u.cookie)).status).toBe(403);
            expect((await remove(u, id, { isActive: true })).status).toBe(400);
            expect((await db.admin.query("SELECT is_active FROM payment_methods WHERE id = $1", [id])).rows[0].is_active).toBe(true);
        });
    });

    describe("the database allows the API role one change only: active -> removed, on its own methods", () => {
        let u: Person;
        let id: string;
        beforeAll(async () => {
            u = await person();
            id = await addPaymentMethod(db, u.id);
            await withUserContext(db.app, u.id, (c) => c.query("UPDATE payment_methods SET is_active = false WHERE id = $1", [id]));
        });

        it("a removed method cannot be switched back on (no row reached)", async () => {
            const r = await withUserContext(db.app, u.id, (c) => c.query("UPDATE payment_methods SET is_active = true WHERE id = $1", [id]));
            expect(r.rowCount).toBe(0);
        });

        it("an active method cannot be updated to stay active (the policy accepts only a removal)", async () => {
            const other = await addPaymentMethod(db, u.id);
            expect(await errorOf(db, u.id, "UPDATE payment_methods SET updated_at = now() WHERE id = $1", [other])).toMatch(/row-level security/);
        });

        it.each([
            ["type", "UPDATE payment_methods SET type = 'apple_pay'"],
            ["nickname", "UPDATE payment_methods SET nickname = 'x'"],
            ["user_id", "UPDATE payment_methods SET user_id = user_id"],
        ])("the %s column cannot be changed", async (_label, sql) => {
            expect(await errorOf(db, u.id, sql)).toMatch(/permission denied/);
        });

        it("another user's methods are out of reach (no row reached)", async () => {
            const b = await person();
            const theirs = await addPaymentMethod(db, b.id);
            const r = await withUserContext(db.app, u.id, (c) => c.query("UPDATE payment_methods SET is_active = false WHERE id = $1", [theirs]));
            expect(r.rowCount).toBe(0);
        });

        it("DELETE is still denied", async () => {
            expect(await errorOf(db, u.id, "DELETE FROM payment_methods WHERE id = $1", [id])).toMatch(/permission denied/);
        });
    });
});

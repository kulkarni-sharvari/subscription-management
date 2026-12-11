// Story 11 ("Reactivate") security tests: the start-date rules, reuse of the old record (BR-013),
// one new paid cycle and an untouched ledger (BR-021), idempotency and double submits (SEC-041),
// one email, strict input and ownership.
import supertest from "supertest";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { addBillingPeriod, addDays } from "../src/domain/billingDates.js";
import { firstStartDueAfter, planReactivation, reactivationInfo, ReactivationRefused, type ReactivationState } from "../src/domain/reactivation.js";
import { subscriptionReactivatedEmail } from "../src/email/templates.js";
import type { EmailMessage } from "../src/services/emailService.js";
import { addBilling, addPaymentMethod, addSubscription, connect, createUser, type Db } from "./dbHelpers.js";
import { buildDbTestApp, createTestKeys, JOB_SECRET, ORIGIN, sessionCookie, type TestKeys } from "./helpers.js";

const local = inject("localPg");

describe("the reactivation rules (pure)", () => {
    const base: ReactivationState = {
        status: "inactive",
        subscriptionType: "recurring",
        lastDue: "2026-10-30",
        today: "2026-11-26",
        period: "monthly",
    };
    const refusal = (fn: () => unknown) => {
        try {
            fn();
        } catch (err) {
            if (err instanceof ReactivationRefused) return { kind: err.kind, field: err.field };
            throw err;
        }
        throw new Error("not refused");
    };

    it("any day from the end of the last paid period to today", () => {
        expect(reactivationInfo(base)).toEqual({ allowed: true, mode: "restart", earliestStartDate: "2026-10-30", latestStartDate: "2026-11-26" });
        expect(planReactivation(base, { startDate: "2026-11-10" })).toEqual({ kind: "restart", startDate: "2026-11-10", dueDate: "2026-12-10", billingPeriod: "monthly" });
        expect(planReactivation(base, { startDate: "2026-10-30" }).dueDate).toBe("2026-11-30");
        expect(planReactivation(base, { startDate: "2026-11-26" }).dueDate).toBe("2026-12-26");
    });

    it("never a payment that is overdue at once: the first due date must be after today, for the period chosen", () => {
        // Last paid long ago: the earliest start is one period before today, not the old due date.
        const old = { ...base, lastDue: "2025-01-01" };
        expect(firstStartDueAfter("2026-11-26", "monthly")).toBe("2026-10-27");
        expect(firstStartDueAfter("2026-11-26", "annually")).toBe("2025-11-27");
        // Month end: 02-28 + 1 month is 03-28, not after 03-30, so the earliest start is 03-01.
        expect(firstStartDueAfter("2026-03-30", "monthly")).toBe("2026-03-01");
        expect(reactivationInfo(old)).toMatchObject({ mode: "restart", earliestStartDate: "2026-10-27" });
        expect(reactivationInfo({ ...old, period: "annually" })).toMatchObject({ mode: "restart", earliestStartDate: "2025-11-27" });
        expect(refusal(() => planReactivation(old, { startDate: "2026-10-26" }))).toEqual({ kind: "invalid", field: "startDate" });
        expect(planReactivation(old, { startDate: "2026-10-27" }).dueDate).toBe("2026-11-27");
        // The same date is fine with a longer period chosen in the form.
        expect(planReactivation(old, { startDate: "2026-01-01", billingPeriod: "annually" }).dueDate).toBe("2027-01-01");
        expect(refusal(() => planReactivation(old, { startDate: "2026-01-01" }))).toEqual({ kind: "invalid", field: "startDate" });
        // A one-time purchase has no next due date to protect.
        expect(reactivationInfo({ ...old, subscriptionType: "one_time", period: null })).toMatchObject({ earliestStartDate: "2025-01-02" });
    });

    it("a new billing period sets the first due date", () => {
        expect(planReactivation(base, { startDate: "2026-11-10", billingPeriod: "annually" })).toEqual({ kind: "restart", startDate: "2026-11-10", dueDate: "2027-11-10", billingPeriod: "annually" });
    });

    it("refuses a start before the last paid period ends (an overlapping payment) or in the future", () => {
        expect(refusal(() => planReactivation(base, { startDate: "2026-10-29" }))).toEqual({ kind: "invalid", field: "startDate" });
        expect(refusal(() => planReactivation(base, { startDate: "2026-11-27" }))).toEqual({ kind: "invalid", field: "startDate" });
        expect(refusal(() => planReactivation(base, {}))).toEqual({ kind: "invalid", field: "startDate" });
    });

    it("still paid up: resume the paid cycle, with no start date (it would move a paid period)", () => {
        const paidUp = { ...base, lastDue: "2026-12-05" };
        expect(reactivationInfo(paidUp)).toEqual({ allowed: true, mode: "resume", paidUntil: "2026-12-05" });
        expect(planReactivation(paidUp, {})).toEqual({ kind: "resume", billingPeriod: "monthly" });
        expect(planReactivation(paidUp, { billingPeriod: "annually" })).toEqual({ kind: "resume", billingPeriod: "annually" });
        expect(refusal(() => planReactivation(paidUp, { startDate: "2026-11-26" }))).toEqual({ kind: "invalid", field: "startDate" });
        // Paid up to today: the period is over, so it is a restart from today.
        expect(reactivationInfo({ ...paidUp, lastDue: "2026-11-26" })).toMatchObject({ mode: "restart", earliestStartDate: "2026-11-26" });
    });

    it("only an inactive subscription", () => {
        for (const status of ["active", "active-unknown"] as const) {
            expect(reactivationInfo({ ...base, status })).toEqual({ allowed: false, reason: "not_inactive" });
            expect(refusal(() => planReactivation({ ...base, status }, { startDate: "2026-11-10" }))).toEqual({ kind: "conflict", field: undefined });
        }
    });

    it("a one-time purchase: due on its start, a later day than the last one, and no billing period", () => {
        const once = { ...base, subscriptionType: "one_time" as const, period: null };
        expect(reactivationInfo(once)).toMatchObject({ allowed: true, mode: "restart", earliestStartDate: "2026-10-31" });
        expect(planReactivation(once, { startDate: "2026-11-10" })).toEqual({ kind: "restart", startDate: "2026-11-10", dueDate: "2026-11-10", billingPeriod: null });
        expect(refusal(() => planReactivation(once, { startDate: "2026-10-30" }))).toEqual({ kind: "invalid", field: "startDate" });
        expect(refusal(() => planReactivation(once, { startDate: "2026-11-10", billingPeriod: "monthly" }))).toEqual({ kind: "invalid", field: "billingPeriod" });
    });

    it("the month-end rule applies to the new first cycle", () => {
        expect(planReactivation({ ...base, today: "2027-02-01" }, { startDate: "2027-01-31" }).dueDate).toBe("2027-02-28");
    });
});

describe("SEC-047: the reactivated email escapes every value", () => {
    it("markup in a name arrives as text", () => {
        const { html } = subscriptionReactivatedEmail({
            id: "x", name: "<img src=x onerror=alert(1)>", category: "c", cost: 5, billingPeriod: "monthly", subscriptionType: "recurring", status: "active",
            autoRenews: false, paymentMethod: { id: "p", type: "credit_card" }, currentCycle: { dueDate: "2026-12-26", status: "paid" },
            renewalLink: null, cancellationLink: null, startDate: "2026-11-26", cancelledOn: null, createdAt: new Date(), updatedAt: new Date(),
        });
        expect(html).not.toContain("<img");
        expect(html).toContain("&lt;img");
    });
});

describe.skipIf(!local)("Story 11 against the database", () => {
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

    const sentTo = (address: string) => outbox.filter((m) => m.to === address);
    async function person() {
        const user = await createUser(db);
        return { ...user, pm: await addPaymentMethod(db, user.id), cookie: await sessionCookie(keys, user.id) };
    }
    type Person = Awaited<ReturnType<typeof person>>;
    // A cancelled subscription whose last cycle was due on `due` (lapsed and unpaid if it is past).
    async function cancelled(owner: Person, due: string, o: { name?: string; renewalLink?: string } = {}) {
        const id = await addSubscription(db, owner.id, owner.pm, { name: o.name ?? `Sub-${due}`, renewalLink: o.renewalLink });
        await addBilling(db, owner.id, id, owner.pm, due);
        if (due < today) await db.admin.query("UPDATE billing SET status = 'due' WHERE subscription_id = $1", [id]);
        await db.admin.query("UPDATE subscriptions SET status = 'inactive', cancelled_on = $2 WHERE id = $1", [id, addDays(today, -3)]);
        return id;
    }
    const reactivate = (owner: Person, id: string, body: object, key: string = crypto.randomUUID()) =>
        api.post(`/api/v1/subscriptions/${id}/reactivate`).set("Origin", ORIGIN).set("Cookie", owner.cookie).set("Idempotency-Key", key).send(body);
    const ledger = async (id: string) =>
        (await db.admin.query("SELECT due_date, paid_on, status, amount FROM billing WHERE subscription_id = $1 ORDER BY due_date", [id])).rows.map(
            (r) => `${r.due_date}:${r.status}:${r.amount}:${r.paid_on}`,
        );
    const row = async (id: string) =>
        (await db.admin.query("SELECT status, start_date, cancelled_on, price, billing_period, name, renewal_link FROM subscriptions WHERE id = $1", [id])).rows[0];

    describe("a cancelled subscription comes back", () => {
        let u: Person;
        let id: string;
        let oldDue: string;
        const start = addDays(today, -1);
        beforeAll(async () => {
            u = await person();
            oldDue = addDays(today, -40);
            id = await cancelled(u, oldDue, { name: "Netflix", renewalLink: "https://example.com/renew" });
        });

        it("the detail says which start dates are accepted", async () => {
            const detail = await api.get(`/api/v1/subscriptions/${id}`).set("Cookie", u.cookie);
            // The later of the old due date and one month before today (so the new payment is not overdue at once).
            const earliest = [oldDue, firstStartDueAfter(today, "monthly")].sort()[1];
            expect(detail.body.reactivation).toEqual({ allowed: true, mode: "restart", earliestStartDate: earliest, latestStartDate: today });
        });

        it("FR-039, BR-013: the same record, active, new start date, cancellation date cleared, one new paid cycle", async () => {
            const res = await reactivate(u, id, { startDate: start });
            expect(res.status).toBe(200);
            expect(res.body).toMatchObject({
                id,
                status: "active",
                name: "Netflix",
                renewalLink: "https://example.com/renew",
                startDate: start,
                cancelledOn: null,
                cost: 15.49,
                billingPeriod: "monthly",
                paymentMethod: { id: u.pm },
                currentCycle: { dueDate: addBillingPeriod(start, "monthly"), status: "paid" },
            });
            expect(res.body.reactivation).toBeUndefined();
            // BR-021: the lapsed cycle stays unpaid; the gap is not filled in.
            const rows = await ledger(id);
            expect(rows).toHaveLength(2);
            expect(rows[0].startsWith(`${oldDue}:due:15.49:`)).toBe(true);
            expect(rows[1]).toBe(`${addBillingPeriod(start, "monthly")}:paid:15.49:${start}`);
            expect((await db.admin.query("SELECT count(*)::int AS n FROM subscriptions WHERE user_id = $1", [u.id])).rows[0].n).toBe(1);
        });

        it("FR-034: one 'Reactivation recorded' email", async () => {
            await expect.poll(() => sentTo(u.email).length).toBe(1);
            expect(sentTo(u.email)[0].subject).toBe("Reactivation recorded: Netflix");
            expect(sentTo(u.email)[0].text).toContain(`Start date: ${start}`);
        });

        it("reactivating again with a new key is a 409 and sends nothing more", async () => {
            expect((await reactivate(u, id, { startDate: today })).status).toBe(409);
            await new Promise((r) => setTimeout(r, 50));
            expect(sentTo(u.email)).toHaveLength(1);
        });
    });

    it("cost, billing period and payment method can change; they apply to the new cycle and going forward", async () => {
        const u = await person();
        const debit = await addPaymentMethod(db, u.id, "debit_card");
        const id = await cancelled(u, addDays(today, -10));
        const res = await reactivate(u, id, { startDate: today, cost: 99.99, billingPeriod: "annually", paymentMethodId: debit });
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ cost: 99.99, billingPeriod: "annually", paymentMethod: { id: debit, type: "debit_card" }, currentCycle: { dueDate: addBillingPeriod(today, "annually") } });
        const newest = (await db.admin.query("SELECT amount, payment_method_id FROM billing WHERE subscription_id = $1 ORDER BY due_date DESC LIMIT 1", [id])).rows[0];
        expect(newest).toEqual({ amount: "99.99", payment_method_id: debit });
    });

    it("SEC-041: the same key again returns the current state and records nothing; one email", async () => {
        const u = await person();
        const id = await cancelled(u, addDays(today, -10));
        const key = crypto.randomUUID();
        const first = await reactivate(u, id, { startDate: today }, key);
        const second = await reactivate(u, id, { startDate: today }, key);
        expect(first.status).toBe(200);
        expect(second.status).toBe(200);
        expect(second.body).toEqual(first.body);
        expect(await ledger(id)).toHaveLength(2);
        await expect.poll(() => sentTo(u.email).length).toBe(1);
        await new Promise((r) => setTimeout(r, 50));
        expect(sentTo(u.email)).toHaveLength(1);
    });

    it("three submits at once with different keys: one reactivation, two 409s, one email", async () => {
        const u = await person();
        const id = await cancelled(u, addDays(today, -10));
        const results = await Promise.all([1, 2, 3].map(() => reactivate(u, id, { startDate: today })));
        expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409]);
        expect(await ledger(id)).toHaveLength(2);
        await expect.poll(() => sentTo(u.email).length).toBe(1);
        await new Promise((r) => setTimeout(r, 50));
        expect(sentTo(u.email)).toHaveLength(1);
    });

    describe("still paid up: resume", () => {
        let u: Person;
        let id: string;
        let before: { start_date: string };
        const due = addDays(today, 10);
        beforeAll(async () => {
            u = await person();
            id = await cancelled(u, due, { name: "Paid-up" });
            before = await row(id);
        });

        it("the detail offers a resume until the paid date", async () => {
            const detail = await api.get(`/api/v1/subscriptions/${id}`).set("Cookie", u.cookie);
            expect(detail.body.reactivation).toEqual({ allowed: true, mode: "resume", paidUntil: due });
        });

        it("a start date is refused (it would record an overlapping payment)", async () => {
            const res = await reactivate(u, id, { startDate: today });
            expect(res.status).toBe(400);
            expect(res.body.error.field).toBe("startDate");
            expect((await row(id)).status).toBe("inactive");
        });

        it("active again on the same paid cycle: no new payment, start date kept, cancellation date cleared, one email", async () => {
            const res = await reactivate(u, id, { cost: 20 });
            expect(res.status).toBe(200);
            expect(res.body).toMatchObject({ status: "active", cancelledOn: null, cost: 20, startDate: before.start_date, currentCycle: { dueDate: due, status: "paid" } });
            const rows = await ledger(id);
            expect(rows).toHaveLength(1);
            expect(rows[0].startsWith(`${due}:paid:15.49:`)).toBe(true); // the new cost applies from the next renewal
            await expect.poll(() => sentTo(u.email).length).toBe(1);
            expect(sentTo(u.email)[0].subject).toBe("Reactivation recorded: Paid-up");
        });

        it("a repeat (even with the same key) is a 409: nothing was created to replay; no second email", async () => {
            expect((await reactivate(u, id, {})).status).toBe(409);
            await new Promise((r) => setTimeout(r, 50));
            expect(sentTo(u.email)).toHaveLength(1);
        });
    });

    it("resume with a removed saved payment method is a 400 on paymentMethodId; choosing an active one works", async () => {
        const u = await person();
        const id = await cancelled(u, addDays(today, 10));
        await db.admin.query("UPDATE payment_methods SET is_active = false WHERE id = $1", [u.pm]);
        const refused = await reactivate(u, id, {});
        expect(refused.status).toBe(400);
        expect(refused.body.error.field).toBe("paymentMethodId");
        expect((await row(id)).status).toBe("inactive");
        const other = await addPaymentMethod(db, u.id, "apple_pay");
        expect((await reactivate(u, id, { paymentMethodId: other })).status).toBe(200);
    });

    it("a restart whose first payment would already be overdue is a 400 on startDate", async () => {
        const u = await person();
        const id = await cancelled(u, addDays(today, -400));
        const tooEarly = addDays(firstStartDueAfter(today, "monthly"), -1);
        const res = await reactivate(u, id, { startDate: tooEarly });
        expect(res.status).toBe(400);
        expect(res.body.error.field).toBe("startDate");
        expect((await row(id)).status).toBe("inactive");
        const ok = await reactivate(u, id, { startDate: firstStartDueAfter(today, "monthly") });
        expect(ok.status).toBe(200);
        expect(ok.body.currentCycle.dueDate > today).toBe(true);
    });

    it("SEC-041: a key already used by another request on this subscription is a 409, not a false 'done'", async () => {
        const u = await person();
        const id = await cancelled(u, addDays(today, -10));
        const key = crypto.randomUUID();
        // As if an earlier renew had used this key.
        await db.admin.query(
            `INSERT INTO billing (subscription_id, user_id, amount, payment_method_id, status, due_date, paid_on, created_by, request_id, idempotency_key)
             VALUES ($1, $2, 15.49, $3, 'due', $4, $5, 'user', 'req-test', $6)`,
            [id, u.id, u.pm, addDays(today, -40), addDays(today, -70), key],
        );
        const res = await reactivate(u, id, { startDate: today }, key);
        expect(res.status).toBe(409);
        expect((await row(id)).status).toBe("inactive");
    });

    it.each([
        ["before the last paid period ended", -11],
        ["in the future", 1],
    ])("a start date %s is a 400 on startDate and changes nothing", async (_label, offset) => {
        const u = await person();
        const id = await cancelled(u, addDays(today, -10));
        const res = await reactivate(u, id, { startDate: addDays(today, offset) });
        expect(res.status).toBe(400);
        expect(res.body.error.field).toBe("startDate");
        expect((await row(id)).status).toBe("inactive");
        expect(await ledger(id)).toHaveLength(1);
    });

    it("an active or active-unknown subscription cannot be reactivated (409)", async () => {
        const u = await person();
        const id = await addSubscription(db, u.id, u.pm);
        await addBilling(db, u.id, id, u.pm, addDays(today, 10));
        expect((await reactivate(u, id, { startDate: today })).status).toBe(409);
        await db.admin.query("UPDATE subscriptions SET status = 'active-unknown' WHERE id = $1", [id]);
        expect((await reactivate(u, id, { startDate: today })).status).toBe(409);
    });

    it("a removed saved payment method is a 400 on paymentMethodId; choosing an active one works", async () => {
        const u = await person();
        const id = await cancelled(u, addDays(today, -10));
        await db.admin.query("UPDATE payment_methods SET is_active = false WHERE id = $1", [u.pm]);
        const refused = await reactivate(u, id, { startDate: today });
        expect(refused.status).toBe(400);
        expect(refused.body.error.field).toBe("paymentMethodId");
        const other = await addPaymentMethod(db, u.id, "apple_pay");
        expect((await reactivate(u, id, { startDate: today, paymentMethodId: other })).status).toBe(200);
    });

    it("BR-007: after reactivation it is tracked again (in the digest when it renews soon)", async () => {
        const u = await person();
        // A start date such that the new cycle is due in 3 days: today + 3 days - 1 month.
        const due = addDays(today, 3);
        const [y, m, d] = due.split("-").map(Number);
        const start = new Date(Date.UTC(y, m - 2, d)).toISOString().slice(0, 10);
        if (addBillingPeriod(start, "monthly") !== due) return; // month-end clamp: skip on those days
        const id = await cancelled(u, addDays(start, -20), { name: "Back-again" });
        expect((await reactivate(u, id, { startDate: start })).status).toBe(200);
        await expect.poll(() => sentTo(u.email).length).toBe(1);
        expect((await api.post("/api/v1/internal/jobs/send-reminders").set("X-Internal-Job-Secret", JOB_SECRET)).status).toBe(200);
        expect(sentTo(u.email).some((msg) => msg.text.includes("Back-again") && !msg.subject.startsWith("Reactivation"))).toBe(true);
    });

    describe("SEC-021, SEC-030, SEC-031: who may reactivate, and what may be sent", () => {
        let u: Person;
        let id: string;
        beforeAll(async () => {
            u = await person();
            id = await cancelled(u, addDays(today, -10));
        });
        const unchanged = async () => expect((await row(id)).status).toBe("inactive");

        it("another user's subscription, an unknown id and a malformed id give the identical 404, and nothing changes", async () => {
            const other = await person();
            const theirs = await reactivate(other, id, { startDate: today });
            const unknown = await reactivate(u, crypto.randomUUID(), { startDate: today });
            const malformed = await api
                .post("/api/v1/subscriptions/not-a-uuid/reactivate")
                .set("Origin", ORIGIN)
                .set("Cookie", u.cookie)
                .set("Idempotency-Key", crypto.randomUUID())
                .send({ startDate: today });
            expect(theirs.status).toBe(404);
            expect(unknown.body).toEqual(theirs.body);
            expect(malformed.body).toEqual(theirs.body);
            await unchanged();
        });

        it("another user's payment method is refused (400) and nothing changes", async () => {
            const other = await person();
            const res = await reactivate(u, id, { startDate: today, paymentMethodId: other.pm });
            expect(res.status).toBe(400);
            expect(res.body.error.field).toBe("paymentMethodId");
            await unchanged();
        });

        it("without a session it is a 401; without the app's Origin it is a 403", async () => {
            const url = `/api/v1/subscriptions/${id}/reactivate`;
            expect((await api.post(url).set("Origin", ORIGIN).set("Idempotency-Key", crypto.randomUUID()).send({ startDate: today })).status).toBe(401);
            expect((await api.post(url).set("Origin", "https://evil.example").set("Cookie", u.cookie).set("Idempotency-Key", crypto.randomUUID()).send({ startDate: today })).status).toBe(403);
            await unchanged();
        });

        it("a missing or malformed Idempotency-Key is a 400", async () => {
            const url = `/api/v1/subscriptions/${id}/reactivate`;
            expect((await api.post(url).set("Origin", ORIGIN).set("Cookie", u.cookie).send({ startDate: today })).status).toBe(400);
            expect((await reactivate(u, id, { startDate: today }, "not-a-uuid")).status).toBe(400);
            await unchanged();
        });

        it.each([
            ["no start date", {}],
            ["a null start date", { startDate: null }],
            ["an invalid start date", { startDate: "2026-02-30" }],
            ["a status", { startDate: today, status: "active" }],
            ["a name (reused, not sent)", { startDate: today, name: "Renamed" }],
            ["a due date", { startDate: today, dueDate: today }],
            ["a user id", { startDate: today, userId: crypto.randomUUID() }],
            ["a negative cost", { startDate: today, cost: -1 }],
            ["an unknown billing period", { startDate: today, billingPeriod: "weekly" }],
        ])("a body with %s is a 400 and changes nothing", async (_label, body) => {
            expect((await reactivate(u, id, body)).status).toBe(400);
            await unchanged();
        });

        it("a one-time purchase cannot be given a billing period", async () => {
            const owner = await person();
            const once = await addSubscription(db, owner.id, owner.pm, { type: "one_time", period: null });
            await addBilling(db, owner.id, once, owner.pm, addDays(today, -10));
            await db.admin.query("UPDATE subscriptions SET status = 'inactive' WHERE id = $1", [once]);
            const res = await reactivate(owner, once, { startDate: today, billingPeriod: "monthly" });
            expect(res.status).toBe(400);
            expect(res.body.error.field).toBe("billingPeriod");
            const ok = await reactivate(owner, once, { startDate: today });
            expect(ok.body).toMatchObject({ status: "active", billingPeriod: null, currentCycle: { dueDate: today, status: "paid" } });
        });
    });
});

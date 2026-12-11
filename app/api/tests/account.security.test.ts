// Story 18 ("Delete My Account") security tests: the emailed one-time code (SEC-070), the strict
// delete request (SEC-063), limits and the security log (SEC-064), the cascade and the
// de-identified ledger (SEC-065 to SEC-067), dead tokens afterwards (SEC-068) and the emails (SEC-069).
import supertest from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, inject, it, vi } from "vitest";
import { withUserContext } from "../src/db/pool.js";
import { addDays } from "../src/domain/billingDates.js";
import { generateCode, hashCode, hashesMatch } from "../src/domain/deletionCode.js";
import { accountDeletedEmail, deletionCodeEmail } from "../src/email/templates.js";
import { reserveEmailSlot } from "../src/repositories/notificationLogRepository.js";
import { EMAIL_DAILY_CAP } from "../src/services/notificationService.js";
import type { EmailMessage } from "../src/services/emailService.js";
import { addBilling, addPaymentMethod, addSubscription, connect, createUser, type Db } from "./dbHelpers.js";
import { buildDbTestApp, createTestKeys, DELETION_CODE_SECRET, NO_LIMITS, ORIGIN, sessionCookie, type TestKeys } from "./helpers.js";

const local = inject("localPg");

describe("the code (pure)", () => {
    it("is 6 digits from a secure generator", () => {
        const codes = Array.from({ length: 200 }, generateCode);
        expect(codes.every((c) => /^\d{6}$/.test(c))).toBe(true);
        expect(new Set(codes).size).toBeGreaterThan(190);
    });
    it("its hash is keyed and bound to the user", () => {
        const h = hashCode("k".repeat(43), "u1", "123456");
        expect(h).toMatch(/^[0-9a-f]{64}$/);
        expect(h).not.toContain("123456");
        expect(hashCode("k".repeat(43), "u2", "123456")).not.toBe(h);
        expect(hashCode("j".repeat(43), "u1", "123456")).not.toBe(h);
        expect(hashesMatch(h, h)).toBe(true);
        expect(hashesMatch(h, hashCode("k".repeat(43), "u1", "123457"))).toBe(false);
        expect(hashesMatch(h, "abcd")).toBe(false);
    });
});

describe("SEC-069: the emails carry no account data", () => {
    it("the code email has the code and how to ignore it", () => {
        const { subject, text } = deletionCodeEmail("042917");
        expect(subject).toBe("Your account deletion code");
        expect(text).toContain("042917");
        expect(text).toMatch(/ignore this email/);
    });
    it("the confirmation email has no amounts", () => {
        expect(accountDeletedEmail().text).not.toMatch(/\d/);
    });
});

describe.skipIf(!local)("Story 18 against the database", () => {
    let db: Db;
    let keys: TestKeys;
    const outbox: EmailMessage[] = [];
    let api: ReturnType<typeof supertest>;
    // Failure injection for the Supabase delete (SEC-067): "fail" fails before deleting,
    // "deleteThenFail" deletes and then reports an error (a timeout on the reply), "slow" waits
    // 300 ms before deleting. deleteCalls counts every call.
    let deleteMode: "ok" | "fail" | "deleteThenFail" | "slow" = "ok";
    let deleteCalls = 0;

    beforeAll(async () => {
        db = connect(local!);
        keys = await createTestKeys();
        api = supertest(
            buildDbTestApp({
                keys,
                db,
                sendEmail: async (m) => void outbox.push(m),
                deleteAuthUser: async (userId) => {
                    deleteCalls++;
                    if (deleteMode === "fail") throw new Error("supabase unavailable");
                    if (deleteMode === "slow") await new Promise((r) => setTimeout(r, 300));
                    await db.admin.query("DELETE FROM auth.users WHERE id = $1", [userId]);
                    if (deleteMode === "deleteThenFail") throw new Error("supabase timeout");
                },
            }).app,
        );
    });
    afterAll(() => db.close());
    afterEach(() => {
        deleteMode = "ok";
        vi.restoreAllMocks();
    });

    const today = new Date().toISOString().slice(0, 10);
    async function person() {
        const user = await createUser(db);
        return { ...user, cookie: await sessionCookie(keys, user.id) };
    }
    type Person = Awaited<ReturnType<typeof person>>;
    // A user with a payment method, a subscription and two billing rows.
    async function withData() {
        const p = await person();
        const pm = await addPaymentMethod(db, p.id);
        const sub = await addSubscription(db, p.id, pm, { name: "Secret-Netflix" });
        await addBilling(db, p.id, sub, pm, addDays(today, -20));
        await addBilling(db, p.id, sub, pm, addDays(today, 10));
        return { ...p, pm, sub };
    }
    const askCode = (p: Person) => api.post("/api/v1/account/deletion-code").set("Origin", ORIGIN).set("Cookie", p.cookie);
    const del = (p: Person, body: object) => api.post("/api/v1/account/delete").set("Origin", ORIGIN).set("Cookie", p.cookie).send(body);
    const codesSentTo = (p: Person) => outbox.filter((m) => m.to === p.email && m.subject === "Your account deletion code").map((m) => /(\d{6})/.exec(m.text)![1]);
    async function code(p: Person) {
        expect((await askCode(p)).status).toBe(204);
        return codesSentTo(p).at(-1)!;
    }
    const exists = async (p: Person) => (await db.admin.query("SELECT count(*)::int AS n FROM profiles WHERE id = $1", [p.id])).rows[0].n === 1;

    describe("the whole flow", () => {
        let u: Awaited<ReturnType<typeof withData>>;
        let other: Awaited<ReturnType<typeof withData>>;
        let res: supertest.Response;
        let ledgerBefore: Array<{ transaction_id: string; amount: string; due_date: string; status: string }>;

        beforeAll(async () => {
            u = await withData();
            other = await withData();
            ledgerBefore = (await db.admin.query("SELECT transaction_id, amount, due_date::text, status FROM billing WHERE user_id = $1 ORDER BY due_date", [u.id])).rows;
            const c = await code(u);
            res = await del(u, { confirmation: "DELETE", code: c });
        });

        it("SEC-070: one code email to the address on file; only a keyed hash is stored", async () => {
            // The code row went with the account, so check a fresh user's stored row.
            const v = await person();
            const c = await code(v);
            const { rows } = await db.admin.query("SELECT code_hash FROM account_deletion_codes WHERE user_id = $1", [v.id]);
            expect(rows[0].code_hash).toBe(hashCode(DELETION_CODE_SECRET, v.id, c));
            expect(rows[0].code_hash).not.toContain(c);
            expect(codesSentTo(u)).toHaveLength(1);
        });

        it("FR-101: 204, signed out, and the account and every user-owned row are gone", async () => {
            expect(res.status).toBe(204);
            expect(String(res.headers["set-cookie"])).toMatch(/sm_access=;.*Expires=Thu, 01 Jan 1970/);
            for (const table of ["profiles", "payment_methods", "subscriptions", "notification_log", "account_deletion_codes"]) {
                const column = table === "profiles" ? "id" : "user_id";
                const { rows } = await db.admin.query(`SELECT count(*)::int AS n FROM ${table} WHERE ${column} = $1`, [u.id]);
                expect(rows[0].n, table).toBe(0);
            }
            expect((await db.admin.query("SELECT count(*)::int AS n FROM auth.users WHERE id = $1", [u.id])).rows[0].n).toBe(0);
        });

        it("FR-102, BR-036, SEC-066: the ledger rows are kept, unchanged except for the links and the request id, which are cleared", async () => {
            const ids = ledgerBefore.map((r) => r.transaction_id);
            const { rows } = await db.admin.query(
                "SELECT transaction_id, amount, due_date::text, status, user_id, subscription_id, payment_method_id, request_id, idempotency_key FROM billing WHERE transaction_id = ANY($1) ORDER BY due_date",
                [ids],
            );
            expect(rows).toEqual(ledgerBefore.map((r) => ({ ...r, user_id: null, subscription_id: null, payment_method_id: null, request_id: null, idempotency_key: null })));
        });

        it("only that account: the other user is untouched", async () => {
            expect(await exists(other)).toBe(true);
            const { rows } = await db.admin.query("SELECT count(*)::int AS n FROM billing WHERE user_id = $1 AND subscription_id = $2", [other.id, other.sub]);
            expect(rows[0].n).toBe(2);
        });

        it("FR-105, SEC-069: one confirmation email, with no subscription data", async () => {
            await expect.poll(() => outbox.filter((m) => m.to === u.email && m.subject === "Your account was deleted").length).toBe(1);
            const mail = outbox.find((m) => m.to === u.email && m.subject === "Your account was deleted")!;
            expect(mail.text).not.toContain("Secret-Netflix");
            expect(mail.html).not.toContain("15.49");
        });

        it("FR-104, SEC-068: the old token gets 401 everywhere and writes nothing", async () => {
            expect((await api.get("/api/v1/me").set("Cookie", u.cookie)).status).toBe(401);
            expect((await api.get("/api/v1/subscriptions?status=active").set("Cookie", u.cookie)).status).toBe(401);
            expect((await api.post("/api/v1/payment-methods").set("Origin", ORIGIN).set("Cookie", u.cookie).send({ type: "apple_pay" })).status).toBe(401);
            expect((await askCode(u)).status).toBe(401);
            // FR-103: a repeat of the delete finds no profile.
            expect((await del(u, { confirmation: "DELETE", code: "000000" })).status).toBe(401);
            expect((await db.admin.query("SELECT count(*)::int AS n FROM payment_methods WHERE user_id = $1", [u.id])).rows[0].n).toBe(0);
        });
    });

    describe("SEC-063, SEC-070: every code failure is the same 403 and changes nothing", () => {
        const expectInvalid = async (p: Person, body: object) => {
            const r = await del(p, { confirmation: "DELETE", ...body });
            expect(r.status).toBe(403);
            expect(r.body).toEqual({ error: { code: "CODE_INVALID", message: "This code is not valid. Ask for a new one." } });
            expect(await exists(p)).toBe(true);
        };

        it("no code was ever asked for", async () => {
            await expectInvalid(await person(), { code: "123456" });
        });

        it("a wrong code", async () => {
            const p = await person();
            const c = await code(p);
            await expectInvalid(p, { code: c === "000000" ? "000001" : "000000" });
        });

        it("an expired code", async () => {
            const p = await person();
            const c = await code(p);
            await db.admin.query("UPDATE account_deletion_codes SET expires_at = now() - interval '1 second' WHERE user_id = $1", [p.id]);
            await expectInvalid(p, { code: c });
        });

        it("a used code", async () => {
            const p = await person();
            const c = await code(p);
            await db.admin.query("UPDATE account_deletion_codes SET used_at = now() WHERE user_id = $1", [p.id]);
            await expectInvalid(p, { code: c });
        });

        it("a replaced code (asking again invalidates the first)", async () => {
            const p = await person();
            const first = await code(p);
            const second = await code(p);
            if (first === second) return; // one chance in a million
            await expectInvalid(p, { code: first });
            expect((await del(p, { confirmation: "DELETE", code: second })).status).toBe(204);
        });

        it("after 5 wrong codes even the right one is refused", async () => {
            const p = await person();
            const c = await code(p);
            const wrong = c === "999999" ? "999998" : "999999";
            for (let i = 0; i < 5; i++) await expectInvalid(p, { code: wrong });
            await expectInvalid(p, { code: c });
        });

        it("another user's code does not work for you", async () => {
            const a = await person();
            const b = await person();
            await code(a);
            const bs = await code(b);
            await expectInvalid(a, { code: bs === codesSentTo(a)[0] ? "000000" : bs });
        });
    });

    describe("SEC-063: the request itself", () => {
        it.each([
            ["no confirmation", { code: "123456" }],
            ["a lowercase confirmation", { confirmation: "delete", code: "123456" }],
            ["a 5-digit code", { confirmation: "DELETE", code: "12345" }],
            ["a numeric code", { confirmation: "DELETE", code: 123456 }],
            ["a user id", { confirmation: "DELETE", code: "123456", userId: crypto.randomUUID() }],
        ])("%s is a 400 and changes nothing", async (_label, body) => {
            const p = await person();
            const c = await code(p);
            const r = await del(p, body);
            expect(r.status).toBe(400);
            expect(await exists(p)).toBe(true);
            // The code was not spent by a malformed request.
            expect((await del(p, { confirmation: "DELETE", code: c })).status).toBe(204);
        });

        it("without a session 401; without the app's Origin 403; a body on the code request 400", async () => {
            const p = await person();
            expect((await api.post("/api/v1/account/deletion-code").set("Origin", ORIGIN)).status).toBe(401);
            expect((await api.post("/api/v1/account/delete").set("Origin", "https://evil.example").set("Cookie", p.cookie).send({ confirmation: "DELETE", code: "123456" })).status).toBe(403);
            expect((await api.post("/api/v1/account/deletion-code").set("Origin", ORIGIN).set("Cookie", p.cookie).send({ userId: p.id })).status).toBe(400);
            expect(await exists(p)).toBe(true);
        });
    });

    describe("FR-103, SEC-067: all or nothing", () => {
        it("if the Supabase delete fails: generic 500, everything kept, no email, and a retry with the same code works", async () => {
            const p = await withData();
            const c = await code(p);
            deleteMode = "fail";
            const failed = await del(p, { confirmation: "DELETE", code: c });
            expect(failed.status).toBe(500);
            expect(JSON.stringify(failed.body)).not.toMatch(/supabase/i);
            expect(await exists(p)).toBe(true);
            expect((await db.admin.query("SELECT count(*)::int AS n FROM billing WHERE user_id = $1", [p.id])).rows[0].n).toBe(2);
            expect(outbox.filter((m) => m.to === p.email && m.subject === "Your account was deleted")).toHaveLength(0);
            deleteMode = "ok";
            expect((await del(p, { confirmation: "DELETE", code: c })).status).toBe(204);
        });

        it("if Supabase deletes the user but the reply fails (a timeout): still 204, signed out, and the confirmation email is sent", async () => {
            const p = await withData();
            const c = await code(p);
            deleteMode = "deleteThenFail";
            const res = await del(p, { confirmation: "DELETE", code: c });
            expect(res.status).toBe(204);
            expect(String(res.headers["set-cookie"])).toMatch(/sm_access=;/);
            expect(await exists(p)).toBe(false);
            await expect.poll(() => outbox.filter((m) => m.to === p.email && m.subject === "Your account was deleted").length).toBe(1);
        });

        it("a code works once: two overlapping deletes with a slow Supabase call delete only once", async () => {
            const p = await person();
            const c = await code(p);
            deleteMode = "slow";
            deleteCalls = 0;
            const first = del(p, { confirmation: "DELETE", code: c }).then((r) => r); // .then sends it now
            await new Promise((r) => setTimeout(r, 100)); // the first has taken the code and is waiting on Supabase
            const second = await del(p, { confirmation: "DELETE", code: c });
            expect(second.status).toBe(403);
            expect((await first).status).toBe(204);
            expect(deleteCalls).toBe(1);
        });

        it("two deletes with the same code at once: one succeeds, the other is refused", async () => {
            const p = await person();
            const c = await code(p);
            const results = await Promise.all([del(p, { confirmation: "DELETE", code: c }), del(p, { confirmation: "DELETE", code: c })]);
            const statuses = results.map((r) => r.status).sort();
            expect(statuses[0]).toBe(204);
            expect([401, 403]).toContain(statuses[1]);
            await expect.poll(() => outbox.filter((m) => m.to === p.email && m.subject === "Your account was deleted").length).toBe(1);
        });
    });

    describe("SEC-064, SEC-070: limits and the security log", () => {
        it("code requests count toward the daily email cap: over it, 429 and no code", async () => {
            const p = await person();
            for (let i = 0; i < EMAIL_DAILY_CAP; i++) await withUserContext(db.app, p.id, (c) => reserveEmailSlot(c, p.id, EMAIL_DAILY_CAP));
            expect((await askCode(p)).status).toBe(429);
            expect((await db.admin.query("SELECT count(*)::int AS n FROM account_deletion_codes WHERE user_id = $1", [p.id])).rows[0].n).toBe(0);
            expect(codesSentTo(p)).toHaveLength(0);
        });

        it("at most 5 codes a day: the 6th is a 429, sends nothing, and leaves the rest of the email cap for reminders", async () => {
            const p = await person();
            const statuses = [];
            for (let i = 0; i < 6; i++) statuses.push((await askCode(p)).status);
            expect(statuses).toEqual([204, 204, 204, 204, 204, 429]);
            expect(codesSentTo(p)).toHaveLength(5);
            const { rows } = await db.admin.query("SELECT sent FROM email_daily_count WHERE user_id = $1", [p.id]);
            expect(rows[0].sent).toBe(5);
            expect(5).toBeLessThan(EMAIL_DAILY_CAP);
        });

        it("the fourth request in an hour is a 429, for each endpoint", async () => {
            const log = vi.spyOn(console, "info").mockImplementation(() => {});
            const limited = supertest(buildDbTestApp({ keys, db, sendEmail: async (m) => void outbox.push(m), limits: { ...NO_LIMITS, deletionCode: { limit: 3, windowMs: 3_600_000 }, deleteAccount: { limit: 3, windowMs: 3_600_000 } } }).app);
            const p = await person();
            const codeStatuses = [];
            const deleteStatuses = [];
            for (let i = 0; i < 4; i++) codeStatuses.push((await limited.post("/api/v1/account/deletion-code").set("Origin", ORIGIN).set("Cookie", p.cookie)).status);
            for (let i = 0; i < 4; i++) deleteStatuses.push((await limited.post("/api/v1/account/delete").set("Origin", ORIGIN).set("Cookie", p.cookie).send({ confirmation: "DELETE", code: "000000" })).status);
            expect(codeStatuses).toEqual([204, 204, 204, 429]);
            expect(deleteStatuses.slice(0, 3).every((s) => s === 403 || s === 204)).toBe(true);
            expect(deleteStatuses[3]).toBe(429);
            await vi.waitFor(() => expect(log.mock.calls.filter(([msg, e]) => msg === "account security event" && (e as { userId: string }).userId === p.id)).toHaveLength(8));
            const limitedEvents = log.mock.calls.filter(([msg, e]) => msg === "account security event" && (e as { outcome: string }).outcome === "rate_limited");
            expect(limitedEvents.map(([, e]) => (e as { action: string }).action)).toEqual(["deletion_code", "delete"]);
        });

        it("every attempt is logged with user id and outcome, never the email or the code", async () => {
            const log = vi.spyOn(console, "info").mockImplementation(() => {});
            const p = await person();
            const c = await code(p);
            await api.post("/api/v1/account/deletion-code").set("Origin", ORIGIN).set("Cookie", p.cookie).send({ extra: 1 });
            await del(p, { confirmation: "nope", code: c });
            await del(p, { confirmation: "DELETE", code: c === "000000" ? "000001" : "000000" });
            await del(p, { confirmation: "DELETE", code: c });
            await vi.waitFor(() => expect(log.mock.calls.filter(([msg]) => msg === "account security event")).toHaveLength(5));
            const events = log.mock.calls.filter(([msg]) => msg === "account security event").map(([, e]) => e as { userId: string; action: string; outcome: string });
            expect(events.map((e) => `${e.action}:${e.outcome}`)).toEqual([
                "deletion_code:sent",
                "deletion_code:invalid_request",
                "delete:invalid_request",
                "delete:code_invalid",
                "delete:deleted",
            ]);
            expect(events.every((e) => e.userId === p.id)).toBe(true);
            const all = JSON.stringify(log.mock.calls);
            expect(all).not.toContain(p.email);
            expect(all).not.toContain(c);
        });
    });

    describe("the database: the API role reaches only its own code row", () => {
        it("cannot read or change another user's code, and cannot delete rows", async () => {
            const a = await person();
            const b = await person();
            await code(b);
            const read = await withUserContext(db.app, a.id, (c) => c.query("SELECT * FROM account_deletion_codes WHERE user_id = $1", [b.id]));
            expect(read.rowCount).toBe(0);
            const upd = await withUserContext(db.app, a.id, (c) => c.query("UPDATE account_deletion_codes SET attempts = 0 WHERE user_id = $1", [b.id]));
            expect(upd.rowCount).toBe(0);
            await expect(withUserContext(db.app, b.id, (c) => c.query("DELETE FROM account_deletion_codes WHERE user_id = $1", [b.id]))).rejects.toThrow(/permission denied/);
            await expect(withUserContext(db.app, a.id, (c) => c.query("INSERT INTO account_deletion_codes (user_id, code_hash, expires_at) VALUES ($1, $2, now())", [b.id, "a".repeat(64)]))).rejects.toThrow(/row-level security/);
        });
    });
});

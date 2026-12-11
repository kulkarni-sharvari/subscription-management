import type pg from "pg";
import { z } from "zod";
import { withUserContext } from "../db/pool.js";
import { isValidIsoDate, type BillingPeriod } from "../domain/billingDates.js";
import { planReactivation, reactivationInfo, ReactivationRefused, type ReactivationInfo } from "../domain/reactivation.js";
import { planRenewal, renewalInfo, RenewalRefused, type RenewalChoice, type RenewalInfo } from "../domain/renewal.js";
import { isValidTimeZone, localDateAndHour } from "../domain/timeZones.js";
import { ConflictError, NotFoundError, ValidationError } from "../errors.js";
import type { PaymentMethodType } from "./paymentMethodRepository.js";

export type SubscriptionType = "recurring" | "one_time";
export type SubscriptionStatus = "active" | "active-unknown" | "inactive";

// The user id is never part of the input; it comes from the verified token.
export interface NewSubscription {
    name: string;
    category: string;
    cost: number;
    subscriptionType: SubscriptionType;
    billingPeriod: BillingPeriod | null;
    startDate: string;
    paymentMethodId: string;
    renewalLink: string | null;
    cancellationLink: string | null;
    autoRenews: boolean;
}

export interface FirstCycle {
    dueDate: string;
    requestId: string;
}

export interface SubscriptionListItem {
    id: string;
    name: string;
    category: string;
    cost: number;
    billingPeriod: BillingPeriod | null;
    subscriptionType: SubscriptionType;
    status: SubscriptionStatus;
    autoRenews: boolean;
    paymentMethod: { id: string; type: PaymentMethodType; nickname: string | null };
    currentCycle: { dueDate: string; status: "paid" | "due" } | null;
}

export interface SubscriptionDetail extends SubscriptionListItem {
    renewalLink: string | null;
    cancellationLink: string | null;
    startDate: string;
    createdAt: Date;
    updatedAt: Date;
    // Null unless inactive (Story 7).
    cancelledOn: string | null;
    // "I renewed" eligibility (Story 6); set on single reads, absent right after create.
    renewal?: RenewalInfo;
    // "Reactivate" eligibility and allowed start dates (Story 11); only when inactive.
    reactivation?: ReactivationInfo;
}

// Editable fields (Story 8, FR-030): absent means unchanged; null clears a link.
export interface SubscriptionEdit {
    name?: string;
    category?: string;
    cost?: number;
    billingPeriod?: BillingPeriod;
    paymentMethodId?: string;
    renewalLink?: string | null;
    cancellationLink?: string | null;
    autoRenews?: boolean;
}

// Fixed field-to-column map, so a request value never becomes SQL (SEC-033).
const EDIT_COLUMNS: Record<keyof SubscriptionEdit, string> = {
    name: "name",
    category: "category",
    cost: "price",
    billingPeriod: "billing_period",
    paymentMethodId: "payment_method_id",
    renewalLink: "renewal_link",
    cancellationLink: "cancellation_link",
    autoRenews: "auto_renews",
};

// Changes "I renewed" may carry (Story 6); they apply going forward.
export interface RenewalInput {
    cost?: number;
    paymentMethodId?: string;
    billingPeriod?: BillingPeriod;
    choice: RenewalChoice;
}

// Everything not given is reused from the record (Story 11, BR-013).
export interface ReactivationInput {
    // Required to restart; must be absent to resume (still paid up).
    startDate?: string;
    cost?: number;
    billingPeriod?: BillingPeriod;
    paymentMethodId?: string;
}

export interface ReactivationResult {
    subscription: SubscriptionDetail;
    // Idempotency-Key reused: nothing new recorded (SEC-041).
    replayed: boolean;
}

export interface RenewalResult {
    subscription: SubscriptionDetail;
    // active-unknown -> active; false for an early renewal.
    statusChanged: boolean;
    // Idempotency-Key reused: nothing new recorded (SEC-041).
    replayed: boolean;
    // Paid cycles this request added.
    payments: number;
}

// The user's local date; falls back to UTC if the stored zone is invalid.
const localToday = (timeZone: string) => localDateAndHour(new Date(), isValidTimeZone(timeZone) ? timeZone : "UTC").date;

// Keyset of a page's last row; sorts end with id so pages never skip or repeat a row.
// "infinity" means no billing cycle yet and sorts last.
export interface PageKey {
    due: string;
    name: string;
    id: string;
}

const cursorSchema = z.strictObject({
    due: z.union([z.literal("infinity"), z.string().refine(isValidIsoDate)]),
    name: z.string().min(1).max(100),
    id: z.uuid(),
});

// Unsigned on purpose: tampering only moves the caller within their own rows (user_id filter and RLS).
// Decoded strictly and only ever used as query parameters.
export function encodeCursor(key: PageKey): string {
    return Buffer.from(JSON.stringify(key)).toString("base64url");
}

export function decodeCursor(text: string): PageKey | null {
    try {
        const parsed = cursorSchema.safeParse(JSON.parse(Buffer.from(text, "base64url").toString("utf8")));
        return parsed.success ? parsed.data : null;
    } catch {
        return null;
    }
}

// Fixed SQL per status, so a request value never becomes SQL (SEC-033); "after" values bind from $4.
interface Sort {
    order: string;
    after: string;
    params: (key: PageKey) => unknown[];
}
const BY_DUE: Sort = {
    order: "COALESCE(c.due_date, 'infinity'::date), s.name, s.id",
    after: "AND (COALESCE(c.due_date, 'infinity'::date), s.name, s.id) > ($4::date, $5, $6::uuid)",
    params: (key) => [key.due, key.name, key.id],
};
const BY_NAME: Sort = {
    order: "s.name, s.id",
    after: "AND (s.name, s.id) > ($4, $5::uuid)",
    params: (key) => [key.name, key.id],
};
const SORT: Record<SubscriptionStatus, Sort> = {
    active: BY_DUE,
    "active-unknown": BY_DUE, // oldest missed renewal first: the most urgent
    inactive: BY_NAME,
};

const LIST_COLUMNS = `s.id, s.name, s.category, s.price, s.billing_period, s.subscription_type,
       s.status, s.auto_renews, p.id AS pm_id, p.type AS pm_type, p.nickname AS pm_nickname, c.due_date, c.status AS cycle_status`;
// Current cycle is the newest billing row; the payment method join also matches user_id so no other user's method shows.
const FROM_SUBSCRIPTIONS = `FROM subscriptions s
       JOIN payment_methods p ON p.id = s.payment_method_id AND p.user_id = s.user_id
       LEFT JOIN LATERAL (
            SELECT b.due_date, b.status FROM billing b
             WHERE b.subscription_id = s.id AND b.user_id = s.user_id
             ORDER BY b.due_date DESC LIMIT 1
       ) c ON true`;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toListItem(row: any): SubscriptionListItem {
    return {
        id: row.id,
        name: row.name,
        category: row.category,
        cost: Number(row.price),
        billingPeriod: row.billing_period,
        subscriptionType: row.subscription_type,
        status: row.status,
        autoRenews: row.auto_renews,
        paymentMethod: { id: row.pm_id, type: row.pm_type, nickname: row.pm_nickname },
        currentCycle: row.due_date ? { dueDate: row.due_date, status: row.cycle_status } : null,
    };
}

export interface SubscriptionPage {
    items: SubscriptionListItem[];
    // Null on the last page.
    nextCursor: string | null;
}

export function createSubscriptionRepository(pool: pg.Pool) {
    return {
        // Saves the subscription and its first billing row atomically (FR-011, FR-044).
        async createWithFirstBilling(userId: string, input: NewSubscription, cycle: FirstCycle): Promise<SubscriptionDetail> {
            return withUserContext(pool, userId, async (client) => {
                // Must be the caller's own active method; missing and foreign ids answer the same, so ids cannot be probed (SEC-031).
                const method = await client.query(
                    "SELECT id, type, nickname FROM payment_methods WHERE id = $1 AND user_id = $2 AND is_active",
                    [input.paymentMethodId, userId],
                );
                if (method.rowCount !== 1) {
                    throw new ValidationError("Choose one of your active payment methods", "paymentMethodId");
                }

                const { rows } = await client.query(
                    `INSERT INTO subscriptions
                       (user_id, name, category, price, billing_period, subscription_type, start_date,
                        payment_method_id, renewal_link, cancellation_link, auto_renews)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
                     RETURNING id, status, created_at AS "createdAt", updated_at AS "updatedAt"`,
                    [
                        userId, input.name, input.category, input.cost.toFixed(2), input.billingPeriod,
                        input.subscriptionType, input.startDate, input.paymentMethodId,
                        input.renewalLink, input.cancellationLink, input.autoRenews,
                    ],
                );
                const created = rows[0];

                await client.query(
                    `INSERT INTO billing
                       (subscription_id, user_id, amount, payment_method_id, status, due_date, paid_on, created_by, request_id)
                     VALUES ($1, $2, $3, $4, 'paid', $5, $6, 'user', $7)`,
                    // First payment is made on the start date.
                    [created.id, userId, input.cost.toFixed(2), input.paymentMethodId, cycle.dueDate, input.startDate, cycle.requestId],
                );

                return {
                    id: created.id,
                    name: input.name,
                    category: input.category,
                    cost: input.cost,
                    billingPeriod: input.billingPeriod,
                    subscriptionType: input.subscriptionType,
                    status: created.status,
                    autoRenews: input.autoRenews,
                    paymentMethod: { id: method.rows[0].id, type: method.rows[0].type, nickname: method.rows[0].nickname },
                    currentCycle: { dueDate: cycle.dueDate, status: "paid" },
                    renewalLink: input.renewalLink,
                    cancellationLink: input.cancellationLink,
                    startDate: input.startDate,
                    cancelledOn: null,
                    createdAt: created.createdAt,
                    updatedAt: created.updatedAt,
                };
            });
        },

        // Reads one extra row to learn whether another page exists.
        async listByStatus(userId: string, status: SubscriptionStatus, page: { limit: number; after?: PageKey }): Promise<SubscriptionPage> {
            const sort = SORT[status];
            return withUserContext(pool, userId, async (client) => {
                const { rows } = await client.query(
                    `SELECT ${LIST_COLUMNS} ${FROM_SUBSCRIPTIONS}
                      WHERE s.user_id = $1 AND s.status = $2 ${page.after ? sort.after : ""}
                      ORDER BY ${sort.order}
                      LIMIT $3`,
                    [userId, status, page.limit + 1, ...(page.after ? sort.params(page.after) : [])],
                );
                const last = rows.length > page.limit ? rows[page.limit - 1] : null;
                return {
                    items: rows.slice(0, page.limit).map(toListItem),
                    nextCursor: last ? encodeCursor({ due: last.due_date ?? "infinity", name: last.name, id: last.id }) : null,
                };
            });
        },

        // Another user's id and a missing id both return null.
        async findById(userId: string, id: string): Promise<SubscriptionDetail | null> {
            return withUserContext(pool, userId, (client) => selectDetail(client, userId, id));
        },

        // Plain edits, never status, start date or ledger (Story 8, FR-030). Optimistic concurrency:
        // a row changed since the caller's updatedAt is a 409, not silently overwritten.
        async update(userId: string, id: string, edit: SubscriptionEdit, expectedUpdatedAt: string): Promise<SubscriptionDetail> {
            return withUserContext(pool, userId, async (client) => {
                const locked = await client.query(
                    `SELECT subscription_type, date_trunc('milliseconds', updated_at) = $3::timestamptz AS fresh
                       FROM subscriptions WHERE id = $1 AND user_id = $2 FOR UPDATE`,
                    [id, userId, expectedUpdatedAt],
                );
                if (locked.rowCount !== 1) throw new NotFoundError();
                if (!locked.rows[0].fresh) throw new ConflictError("This subscription changed since you opened it. Reload to see the latest.");
                // A one-time purchase has no billing period (BR-017).
                if (edit.billingPeriod !== undefined && locked.rows[0].subscription_type === "one_time") {
                    throw new ValidationError("A one-time purchase has no billing period", "billingPeriod");
                }
                if (edit.paymentMethodId !== undefined) {
                    const method = await client.query("SELECT 1 FROM payment_methods WHERE id = $1 AND user_id = $2 AND is_active", [edit.paymentMethodId, userId]);
                    if (method.rowCount !== 1) throw new ValidationError("Choose one of your active payment methods", "paymentMethodId");
                }

                const fields = (Object.keys(EDIT_COLUMNS) as Array<keyof SubscriptionEdit>).filter((key) => edit[key] !== undefined);
                const values = fields.map((key) => (key === "cost" ? (edit.cost as number).toFixed(2) : edit[key]));
                const sets = fields.map((key, i) => `${EDIT_COLUMNS[key]} = $${i + 3}`);
                await client.query(`UPDATE subscriptions SET ${[...sets, "updated_at = now()"].join(", ")} WHERE id = $1 AND user_id = $2`, [id, userId, ...values]);
                return (await selectDetail(client, userId, id))!;
            });
        },

        // "I cancelled": inactive but kept, ledger untouched (Story 7, FR-032, BR-009).
        // Row lock makes a concurrent double click or lapse wait; the second click gets a 409.
        async cancel(userId: string, id: string): Promise<SubscriptionDetail> {
            return withUserContext(pool, userId, async (client) => {
                const locked = await client.query(
                    `SELECT s.status, p.time_zone FROM subscriptions s JOIN profiles p ON p.id = s.user_id
                      WHERE s.id = $1 AND s.user_id = $2 FOR UPDATE OF s`,
                    [id, userId],
                );
                if (locked.rowCount !== 1) throw new NotFoundError();
                if (locked.rows[0].status === "inactive") throw new ConflictError("This subscription is already cancelled");
                await client.query(
                    `UPDATE subscriptions SET status = 'inactive', cancelled_on = $3::date, updated_at = now()
                      WHERE id = $1 AND user_id = $2`,
                    [id, userId, localToday(locked.rows[0].time_zone)],
                );
                return (await selectDetail(client, userId, id))!;
            });
        },

        // "I renewed" (Story 6, FR-031); the row lock makes a double submit or concurrent lapse wait and see the new state.
        async renew(userId: string, id: string, input: RenewalInput, ctx: { requestId: string; idempotencyKey: string }): Promise<RenewalResult> {
            return withUserContext(pool, userId, async (client) => {
                const locked = await client.query(
                    `SELECT s.status, s.subscription_type, s.billing_period, s.price, s.payment_method_id, p.time_zone
                       FROM subscriptions s JOIN profiles p ON p.id = s.user_id
                      WHERE s.id = $1 AND s.user_id = $2
                      FOR UPDATE OF s`,
                    [id, userId],
                );
                if (locked.rowCount !== 1) throw new NotFoundError();
                const sub = locked.rows[0];

                // Replayed key: return current state, record nothing (SEC-041).
                const seen = await client.query("SELECT 1 FROM billing WHERE subscription_id = $1 AND idempotency_key = $2", [id, ctx.idempotencyKey]);
                if (seen.rowCount === 1) {
                    return { subscription: (await selectDetail(client, userId, id))!, statusChanged: false, replayed: true, payments: 0 };
                }

                const current = await client.query("SELECT due_date FROM billing WHERE subscription_id = $1 ORDER BY due_date DESC LIMIT 1", [id]);
                if (current.rowCount !== 1) throw new ConflictError("This subscription has no billing cycle to renew");

                let plan;
                try {
                    plan = planRenewal(
                        {
                            status: sub.status,
                            subscriptionType: sub.subscription_type,
                            billingPeriod: sub.billing_period,
                            currentDue: current.rows[0].due_date,
                            today: localToday(sub.time_zone),
                        },
                        input.choice,
                        input.billingPeriod,
                    );
                } catch (err) {
                    if (err instanceof RenewalRefused) {
                        throw err.kind === "conflict" ? new ConflictError(err.message) : new ValidationError(err.message, err.field);
                    }
                    throw err;
                }

                // A new payment method must be the caller's own and active.
                if (input.paymentMethodId !== undefined) {
                    const method = await client.query("SELECT 1 FROM payment_methods WHERE id = $1 AND user_id = $2 AND is_active", [input.paymentMethodId, userId]);
                    if (method.rowCount !== 1) throw new ValidationError("Choose one of your active payment methods", "paymentMethodId");
                }
                // Changes apply going forward; catch-up cycles keep the old values.
                const price = input.cost !== undefined ? input.cost.toFixed(2) : sub.price;
                const paymentMethodId = input.paymentMethodId ?? sub.payment_method_id;

                // Insert only, never touch earlier cycles (BR-005, BR-021). Key goes on the first row;
                // UNIQUE (subscription_id, due_date) also blocks a repeat with a different key.
                for (const [i, cycle] of plan.cycles.entries()) {
                    await client.query(
                        `INSERT INTO billing (subscription_id, user_id, amount, payment_method_id, status, due_date, paid_on, created_by, request_id, idempotency_key)
                         VALUES ($1, $2, $3, $4, 'paid', $5, $6, 'user', $7, $8)`,
                        [
                            id, userId,
                            cycle.catchUp ? sub.price : price,
                            cycle.catchUp ? sub.payment_method_id : paymentMethodId,
                            cycle.dueDate, cycle.paidOn, ctx.requestId, i === 0 ? ctx.idempotencyKey : null,
                        ],
                    );
                }
                await client.query(
                    `UPDATE subscriptions
                        SET status = 'active', price = $3, payment_method_id = $4, billing_period = $5,
                            start_date = COALESCE($6::date, start_date), updated_at = now()
                      WHERE id = $1 AND user_id = $2`,
                    [id, userId, price, paymentMethodId, input.billingPeriod ?? sub.billing_period, plan.newStartDate ?? null],
                );
                return {
                    subscription: (await selectDetail(client, userId, id))!,
                    statusChanged: sub.status !== "active",
                    replayed: false,
                    payments: plan.cycles.length,
                };
            });
        },

        // "Reactivate" the same record: restart adds one paid cycle, resume adds none (Story 11, FR-039, BR-013).
        // Row lock means a double submit records once; only a restart's key can replay (SEC-041), a repeated resume is a 409.
        async reactivate(userId: string, id: string, input: ReactivationInput, ctx: { requestId: string; idempotencyKey: string }): Promise<ReactivationResult> {
            return withUserContext(pool, userId, async (client) => {
                const locked = await client.query(
                    `SELECT s.status, s.subscription_type, s.billing_period, s.price, s.payment_method_id, p.time_zone
                       FROM subscriptions s JOIN profiles p ON p.id = s.user_id
                      WHERE s.id = $1 AND s.user_id = $2
                      FOR UPDATE OF s`,
                    [id, userId],
                );
                if (locked.rowCount !== 1) throw new NotFoundError();
                const sub = locked.rows[0];

                const seen = await client.query("SELECT 1 FROM billing WHERE subscription_id = $1 AND idempotency_key = $2", [id, ctx.idempotencyKey]);
                if (seen.rowCount === 1) {
                    // Key seen before: if still inactive it belonged to another request (a renew), so refuse it.
                    if (sub.status === "inactive") throw new ConflictError("This request key was already used for a different request. Try again.");
                    return { subscription: (await selectDetail(client, userId, id))!, replayed: true };
                }

                const last = await client.query("SELECT due_date FROM billing WHERE subscription_id = $1 ORDER BY due_date DESC LIMIT 1", [id]);
                let plan;
                try {
                    plan = planReactivation(
                        {
                            status: sub.status,
                            subscriptionType: sub.subscription_type,
                            period: sub.billing_period,
                            lastDue: last.rows[0]?.due_date ?? null,
                            today: localToday(sub.time_zone),
                        },
                        { startDate: input.startDate, billingPeriod: input.billingPeriod },
                    );
                } catch (err) {
                    if (err instanceof ReactivationRefused) {
                        throw err.kind === "conflict" ? new ConflictError(err.message) : new ValidationError(err.message, err.field);
                    }
                    throw err;
                }

                // New or stored, the method must be active: an active subscription never points at a removed card.
                const paymentMethodId = input.paymentMethodId ?? sub.payment_method_id;
                const method = await client.query("SELECT 1 FROM payment_methods WHERE id = $1 AND user_id = $2 AND is_active", [paymentMethodId, userId]);
                if (method.rowCount !== 1) {
                    throw new ValidationError(
                        input.paymentMethodId ? "Choose one of your active payment methods" : "The saved payment method was removed. Choose another one.",
                        "paymentMethodId",
                    );
                }
                const price = input.cost !== undefined ? input.cost.toFixed(2) : sub.price;

                if (plan.kind === "resume") {
                    await client.query(
                        `UPDATE subscriptions
                            SET status = 'active', cancelled_on = NULL, price = $3, billing_period = $4, payment_method_id = $5, updated_at = now()
                          WHERE id = $1 AND user_id = $2`,
                        [id, userId, price, plan.billingPeriod, paymentMethodId],
                    );
                    return { subscription: (await selectDetail(client, userId, id))!, replayed: false };
                }

                // Insert only (BR-021); the gap since cancellation stays unpaid. Paid on the start date.
                await client.query(
                    `INSERT INTO billing (subscription_id, user_id, amount, payment_method_id, status, due_date, paid_on, created_by, request_id, idempotency_key)
                     VALUES ($1, $2, $3, $4, 'paid', $5, $6, 'user', $7, $8)`,
                    [id, userId, price, paymentMethodId, plan.dueDate, plan.startDate, ctx.requestId, ctx.idempotencyKey],
                );
                await client.query(
                    `UPDATE subscriptions
                        SET status = 'active', cancelled_on = NULL, start_date = $3::date, price = $4,
                            billing_period = $5, payment_method_id = $6, updated_at = now()
                      WHERE id = $1 AND user_id = $2`,
                    [id, userId, plan.startDate, price, plan.billingPeriod, paymentMethodId],
                );
                return { subscription: (await selectDetail(client, userId, id))!, replayed: false };
            });
        },
    };
}

export type SubscriptionRepository = ReturnType<typeof createSubscriptionRepository>;

// Detail with renewal/reactivation info, or null for a missing or foreign id; runs in the caller's user context.
async function selectDetail(client: pg.PoolClient, userId: string, id: string): Promise<SubscriptionDetail | null> {
    const { rows } = await client.query(
        `SELECT ${LIST_COLUMNS}, s.renewal_link, s.cancellation_link, s.start_date, s.created_at, s.updated_at, s.cancelled_on, u.time_zone
           ${FROM_SUBSCRIPTIONS}
           JOIN profiles u ON u.id = s.user_id
          WHERE s.id = $1 AND s.user_id = $2`,
        [id, userId],
    );
    if (rows.length === 0) return null;
    const row = rows[0];
    const item = toListItem(row);
    return {
        ...item,
        renewalLink: row.renewal_link,
        cancellationLink: row.cancellation_link,
        startDate: row.start_date,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        cancelledOn: row.cancelled_on,
        ...(item.currentCycle && {
            renewal: renewalInfo({
                status: item.status,
                subscriptionType: item.subscriptionType,
                billingPeriod: item.billingPeriod,
                currentDue: item.currentCycle.dueDate,
                today: localToday(row.time_zone),
            }),
        }),
        ...(item.status === "inactive" && {
            reactivation: reactivationInfo({
                status: item.status,
                subscriptionType: item.subscriptionType,
                lastDue: item.currentCycle?.dueDate ?? null,
                period: item.billingPeriod,
                today: localToday(row.time_zone),
            }),
        }),
    };
}

export interface ReminderCandidate {
    userId: string;
    email: string;
    timeZone: string;
    subscriptionId: string;
    name: string;
    cost: number;
    billingPeriod: BillingPeriod;
    renewalLink: string | null;
    paymentMethodType: PaymentMethodType;
    paymentMethodNickname: string | null;
    dueDate: string;
    // "active-unknown": dueDate passed with nothing recorded (Story 5).
    status: "active" | "active-unknown";
}

// CROSS-USER, digest job only (job_runner, never app_user): paid cycles due in range plus every lapsed active-unknown one.
export async function findReminderCandidatesForAllUsers(
    db: Pick<pg.Pool, "query">,
    dueFrom: string,
    dueTo: string,
): Promise<ReminderCandidate[]> {
    const { rows } = await db.query(
        `SELECT p.id AS user_id, p.email, p.time_zone, s.id, s.name, s.price, s.billing_period, s.status,
                s.renewal_link, pm.type AS pm_type, pm.nickname AS pm_nickname, c.due_date
           FROM subscriptions s
           JOIN profiles p ON p.id = s.user_id
           JOIN payment_methods pm ON pm.id = s.payment_method_id AND pm.user_id = s.user_id
           JOIN LATERAL (
                SELECT b.due_date, b.status FROM billing b
                 WHERE b.subscription_id = s.id AND b.user_id = s.user_id
                 ORDER BY b.due_date DESC LIMIT 1
           ) c ON true
          WHERE s.subscription_type = 'recurring'
            AND ((s.status = 'active' AND c.status = 'paid' AND c.due_date BETWEEN $1::date AND $2::date)
              OR (s.status = 'active-unknown' AND c.status = 'due'))
          ORDER BY p.id, c.due_date, s.name, s.id`,
        [dueFrom, dueTo],
    );
    return rows.map((row) => ({
        userId: row.user_id,
        email: row.email,
        timeZone: row.time_zone,
        subscriptionId: row.id,
        name: row.name,
        cost: Number(row.price),
        billingPeriod: row.billing_period,
        renewalLink: row.renewal_link,
        paymentMethodType: row.pm_type,
        paymentMethodNickname: row.pm_nickname,
        dueDate: row.due_date,
        status: row.status,
    }));
}

// A user who may have a lapse; the job checks per user, in their time zone, whether the date has passed.
export interface OverdueUser {
    userId: string;
    email: string;
    timeZone: string;
    // Lets the job skip users whose local date has not reached it yet.
    earliestDueDate: string;
}

// CROSS-USER, overdue job only (job_runner); read-only.
export async function findUsersWithOverdueForAllUsers(db: Pick<pg.Pool, "query">, dueOnOrBefore: string): Promise<OverdueUser[]> {
    const { rows } = await db.query(
        `SELECT p.id AS user_id, p.email, p.time_zone, MIN(c.due_date) AS earliest_due
           FROM subscriptions s
           JOIN profiles p ON p.id = s.user_id
           JOIN LATERAL (
                SELECT b.due_date, b.status FROM billing b
                 WHERE b.subscription_id = s.id AND b.user_id = s.user_id
                 ORDER BY b.due_date DESC LIMIT 1
           ) c ON true
          WHERE s.status = 'active' AND s.subscription_type = 'recurring' AND c.status = 'paid'
            AND c.due_date <= $1::date
          GROUP BY p.id, p.email, p.time_zone
          ORDER BY p.id`,
        [dueOnOrBefore],
    );
    return rows.map((row) => ({ userId: row.user_id, email: row.email, timeZone: row.time_zone, earliestDueDate: row.earliest_due }));
}

// As shown in the status-change email.
export interface LapsedSubscription {
    subscriptionId: string;
    name: string;
    cost: number;
    billingPeriod: BillingPeriod;
    dueDate: string;
    renewalLink: string | null;
}

// Lapses a user's overdue paid cycles to active-unknown (FR-033, FR-045, BR-006). Rows are locked and rechecked
// in one statement, so a concurrent renewal wins and a rerun is a no-op; returns only rows this call changed.
export async function lapseOverdueForUser(client: pg.PoolClient, userId: string, localToday: string): Promise<LapsedSubscription[]> {
    const { rows } = await client.query(
        `WITH lapsed AS (
              SELECT s.id, s.name, s.price, s.billing_period, s.renewal_link, c.transaction_id, c.due_date
                FROM subscriptions s
                JOIN LATERAL (
                     SELECT b.transaction_id, b.due_date, b.status FROM billing b
                      WHERE b.subscription_id = s.id AND b.user_id = s.user_id
                      ORDER BY b.due_date DESC LIMIT 1
                ) c ON true
               WHERE s.user_id = $1 AND s.status = 'active' AND s.subscription_type = 'recurring'
                 AND c.status = 'paid' AND c.due_date < $2::date
                 FOR UPDATE OF s
         ), cycles AS (
              UPDATE billing b SET status = 'due', updated_at = now()
                FROM lapsed l
               WHERE b.transaction_id = l.transaction_id AND b.status = 'paid'
         )
         UPDATE subscriptions s SET status = 'active-unknown', updated_at = now()
           FROM lapsed l
          WHERE s.id = l.id
         RETURNING l.id, l.name, l.price, l.billing_period, l.renewal_link, l.due_date`,
        [userId, localToday],
    );
    return rows
        .map((row) => ({
            subscriptionId: row.id,
            name: row.name,
            cost: Number(row.price),
            billingPeriod: row.billing_period,
            dueDate: row.due_date,
            renewalLink: row.renewal_link,
        }))
        .sort((a, b) => a.dueDate.localeCompare(b.dueDate) || a.name.localeCompare(b.name) || a.subscriptionId.localeCompare(b.subscriptionId));
}

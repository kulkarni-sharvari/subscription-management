import type pg from "pg";
import { withUserContext } from "../db/pool.js";
import { NotFoundError } from "../errors.js";

export type PaymentMethodType = "credit_card" | "debit_card" | "apple_pay";

export interface PaymentMethod {
    id: string;
    type: PaymentMethodType;
    // Optional label to tell two methods of the same type apart (Story 12, BR-020).
    nickname: string | null;
    isActive: boolean;
    createdAt: Date;
    // Subscriptions that are not inactive and use this method (shown before removing it).
    inUse: number;
}

// "inUse" counts the caller's own subscriptions only (same user_id), under row-level security too.
const COLUMNS = `pm.id, pm.type, pm.nickname, pm.is_active AS "isActive", pm.created_at AS "createdAt",
    (SELECT count(*)::int FROM subscriptions s
      WHERE s.payment_method_id = pm.id AND s.user_id = pm.user_id AND s.status <> 'inactive') AS "inUse"`;

// Every query filters on user_id as well as running under row-level security: two layers, so a
// mistake in one is caught by the other (SEC-028).
export function createPaymentMethodRepository(pool: pg.Pool) {
    return {
        async create(userId: string, type: PaymentMethodType, nickname: string | null): Promise<PaymentMethod> {
            return withUserContext(pool, userId, async (client) => {
                const { rows } = await client.query(
                    `INSERT INTO payment_methods (user_id, type, nickname) VALUES ($1, $2, $3) RETURNING id`,
                    [userId, type, nickname],
                );
                return (await selectOne(client, userId, rows[0].id))!;
            });
        },

        async list(userId: string, activeOnly: boolean): Promise<PaymentMethod[]> {
            return withUserContext(pool, userId, async (client) => {
                // The two queries are fixed text; nothing from the request is placed into the SQL.
                const sql = activeOnly
                    ? `SELECT ${COLUMNS} FROM payment_methods pm WHERE pm.user_id = $1 AND pm.is_active ORDER BY pm.created_at`
                    : `SELECT ${COLUMNS} FROM payment_methods pm WHERE pm.user_id = $1 ORDER BY pm.created_at`;
                const { rows } = await client.query(sql, [userId]);
                return rows;
            });
        },

        // Story 12, FR-042, BR-019: "Remove". A soft delete: the method stops being offered, and
        // subscriptions and billing rows that use it keep it. One way only (the database policy
        // allows nothing else). Removing a method already removed changes nothing and answers the
        // same; a double click waits on the row lock and then finds it removed.
        async deactivate(userId: string, id: string): Promise<PaymentMethod> {
            return withUserContext(pool, userId, async (client) => {
                await client.query(
                    "UPDATE payment_methods SET is_active = false, updated_at = now() WHERE id = $1 AND user_id = $2 AND is_active",
                    [id, userId],
                );
                const method = await selectOne(client, userId, id);
                if (!method) throw new NotFoundError();
                return method;
            });
        },
    };
}

async function selectOne(client: pg.PoolClient, userId: string, id: string): Promise<PaymentMethod | null> {
    const { rows } = await client.query(`SELECT ${COLUMNS} FROM payment_methods pm WHERE pm.id = $1 AND pm.user_id = $2`, [id, userId]);
    return rows[0] ?? null;
}

export type PaymentMethodRepository = ReturnType<typeof createPaymentMethodRepository>;

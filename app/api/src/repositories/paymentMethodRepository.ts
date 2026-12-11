import type pg from "pg";
import { withUserContext } from "../db/pool.js";
import { NotFoundError } from "../errors.js";

export type PaymentMethodType = "credit_card" | "debit_card" | "apple_pay";

export interface PaymentMethod {
    id: string;
    type: PaymentMethodType;
    // Tells two methods of the same type apart (Story 12, BR-020).
    nickname: string | null;
    isActive: boolean;
    createdAt: Date;
    // Non-inactive subscriptions using this method, shown before removal.
    inUse: number;
}

// "inUse" counts only the caller's own subscriptions (same user_id, plus RLS).
const COLUMNS = `pm.id, pm.type, pm.nickname, pm.is_active AS "isActive", pm.created_at AS "createdAt",
    (SELECT count(*)::int FROM subscriptions s
      WHERE s.payment_method_id = pm.id AND s.user_id = pm.user_id AND s.status <> 'inactive') AS "inUse"`;

// Every query filters on user_id and runs under RLS, so a mistake in one layer is caught by the other (SEC-028).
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
                // Fixed SQL text; nothing from the request is interpolated.
                const sql = activeOnly
                    ? `SELECT ${COLUMNS} FROM payment_methods pm WHERE pm.user_id = $1 AND pm.is_active ORDER BY pm.created_at`
                    : `SELECT ${COLUMNS} FROM payment_methods pm WHERE pm.user_id = $1 ORDER BY pm.created_at`;
                const { rows } = await client.query(sql, [userId]);
                return rows;
            });
        },

        // "Remove" as a one-way soft delete; existing subscriptions keep it (Story 12, FR-042, BR-019).
        // Idempotent: a double click waits on the row lock, then finds it already removed.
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

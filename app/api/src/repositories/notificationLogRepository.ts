import type pg from "pg";

// Notification tables (migration 003). Functions take the caller's transaction, so a failed send rolls back the log row and slot.

export type NotificationType = "reminder_digest" | "escalation" | "status_changed" | "monthly_summary" | "import_summary";

// False means it was already recorded, so it was sent and must not be sent again (FR-051, NFR-041).
export async function recordOnce(
    client: pg.PoolClient,
    entry: { userId: string; type: NotificationType; dedupKey: string; subscriptionId?: string },
): Promise<boolean> {
    const { rowCount } = await client.query(
        `INSERT INTO notification_log (user_id, subscription_id, notification_type, dedup_key)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (user_id, notification_type, dedup_key) DO NOTHING
         RETURNING id`,
        [entry.userId, entry.subscriptionId ?? null, entry.type, entry.dedupKey],
    );
    return rowCount === 1;
}

// Takes one of today's (UTC) email slots; false at the cap (SEC-048). One statement, so concurrent sends cannot share the last slot.
export async function reserveEmailSlot(client: pg.PoolClient, userId: string, cap: number): Promise<boolean> {
    const { rowCount } = await client.query(
        `INSERT INTO email_daily_count AS e (user_id, day, sent)
         VALUES ($1, (now() AT TIME ZONE 'UTC')::date, 1)
         ON CONFLICT (user_id, day) DO UPDATE SET sent = e.sent + 1 WHERE e.sent < $2
         RETURNING sent`,
        [userId, cap],
    );
    return rowCount === 1;
}

// Cross-user total for today (UTC); only the job role can see every row.
export async function emailsSentTodayForAllUsers(db: Pick<pg.Pool, "query">): Promise<number> {
    const { rows } = await db.query(
        `SELECT COALESCE(SUM(sent), 0)::int AS total FROM email_daily_count WHERE day = (now() AT TIME ZONE 'UTC')::date`,
    );
    return rows[0].total;
}

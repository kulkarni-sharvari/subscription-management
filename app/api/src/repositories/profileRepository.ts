import type pg from "pg";
import { withUserContext } from "../db/pool.js";

const PROFILE_COLUMNS = `id, email, time_zone AS "timeZone", monthly_summary AS "monthlySummary", created_at AS "createdAt"`;
// The only user-editable settings and their columns (never email or id).
const SETTING_COLUMNS = { timeZone: "time_zone", monthlySummary: "monthly_summary" } as const;
export type ProfileSettings = Partial<{ timeZone: string; monthlySummary: boolean }>;

// User-scoped queries run in withUserContext so the RLS policy sees the user (migration 001).
export function createProfileRepository(pool: pg.Pool) {
    return {
        // A deleted account has no profile (SEC-068); RLS shows only this row, so no row truly means none.
        async exists(userId: string): Promise<boolean> {
            return withUserContext(pool, userId, async (client) => {
                const { rowCount } = await client.query("SELECT 1 FROM profiles WHERE id = $1", [userId]);
                return rowCount === 1;
            });
        },

        async findById(userId: string): Promise<Profile | null> {
            return withUserContext(pool, userId, async (client) => {
                const { rows } = await client.query(
                    `SELECT ${PROFILE_COLUMNS} FROM profiles WHERE id = $1`,
                    [userId],
                );
                return rows[0] ?? null;
            });
        },

        // Column names come only from SETTING_COLUMNS and values are parameters, so the SQL stays safe.
        async update(userId: string, settings: ProfileSettings): Promise<Profile | null> {
            const entries = Object.entries(settings).filter(([, value]) => value !== undefined) as Array<[keyof typeof SETTING_COLUMNS, unknown]>;
            if (entries.length === 0) throw new Error("no settings to change");
            const sets = entries.map(([key], i) => `${SETTING_COLUMNS[key]} = $${i + 2}`).join(", ");
            return withUserContext(pool, userId, async (client) => {
                const { rows } = await client.query(
                    `UPDATE profiles SET ${sets}, updated_at = now() WHERE id = $1 RETURNING ${PROFILE_COLUMNS}`,
                    [userId, ...entries.map(([, value]) => value)],
                );
                return rows[0] ?? null;
            });
        },
    };
}

export interface Profile {
    id: string;
    email: string;
    timeZone: string;
    monthlySummary: boolean;
    createdAt: Date;
}

export type ProfileRepository = ReturnType<typeof createProfileRepository>;

// Monthly summary recipients (Story 10); cross-user, so only on the job_runner pool, never as app_user.
export async function findMonthlySummaryRecipients(db: Pick<pg.Pool, "query">): Promise<Array<{ userId: string; email: string; timeZone: string }>> {
    const { rows } = await db.query(
        `SELECT id AS "userId", email, time_zone AS "timeZone" FROM profiles WHERE monthly_summary ORDER BY id`,
    );
    return rows;
}

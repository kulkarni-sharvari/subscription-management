import type pg from "pg";
import { withUserContext } from "../db/pool.js";
import { CODES_PER_DAY, hashesMatch, MAX_WRONG_ATTEMPTS } from "../domain/deletionCode.js";
import { reserveEmailSlot } from "./notificationLogRepository.js";

class EmailCapReached extends Error {}

// Deletion code rows (Story 18, migration 011), always the caller's own row by user_id and RLS.
export function createAccountRepository(pool: pg.Pool) {
    return {
        // Replaces any earlier code; expiry uses only the database clock. Enforces CODES_PER_DAY and takes
        // an email slot (SEC-048) in the same transaction, so a refusal stores nothing.
        async issueCode(userId: string, codeHash: string, ttlMs: number, emailCap: number): Promise<"issued" | "code_limit" | "email_cap"> {
            try {
                return await withUserContext(pool, userId, async (client) => {
                    const { rowCount } = await client.query(
                        `INSERT INTO account_deletion_codes AS c (user_id, code_hash, expires_at)
                         VALUES ($1, $2, now() + $3 * interval '1 millisecond')
                         ON CONFLICT (user_id) DO UPDATE
                            SET code_hash = EXCLUDED.code_hash, expires_at = EXCLUDED.expires_at,
                                attempts = 0, used_at = NULL, created_at = now(),
                                codes_sent = CASE WHEN c.codes_day = (now() AT TIME ZONE 'UTC')::date THEN c.codes_sent + 1 ELSE 1 END,
                                codes_day = (now() AT TIME ZONE 'UTC')::date
                          WHERE c.codes_day <> (now() AT TIME ZONE 'UTC')::date OR c.codes_sent < $4`,
                        [userId, codeHash, ttlMs, CODES_PER_DAY],
                    );
                    if (rowCount !== 1) return "code_limit";
                    // Throwing rolls the new code back with the refused slot.
                    if (!(await reserveEmailSlot(client, userId, emailCap))) throw new EmailCapReached();
                    return "issued";
                });
            } catch (err) {
                if (err instanceof EmailCapReached) return "email_cap";
                throw err;
            }
        },

        // Accepts a valid code once; the row lock stops two requests with the same code both passing.
        // A wrong code counts an attempt; every failure is the same `false`.
        async consumeCode(userId: string, codeHash: string): Promise<boolean> {
            return withUserContext(pool, userId, async (client) => {
                const { rows } = await client.query(
                    `SELECT code_hash, attempts, used_at IS NULL AND expires_at > now() AS usable
                       FROM account_deletion_codes WHERE user_id = $1 FOR UPDATE`,
                    [userId],
                );
                const row = rows[0];
                if (!row || !row.usable || row.attempts >= MAX_WRONG_ATTEMPTS) return false;
                if (!hashesMatch(row.code_hash, codeHash)) {
                    await client.query("UPDATE account_deletion_codes SET attempts = attempts + 1 WHERE user_id = $1", [userId]);
                    return false;
                }
                await client.query("UPDATE account_deletion_codes SET used_at = now() WHERE user_id = $1", [userId]);
                return true;
            });
        },

        // Deletion failed after the code was accepted: make it usable again for a retry (FR-103), same expiry.
        async releaseCode(userId: string): Promise<void> {
            await withUserContext(pool, userId, (client) => client.query("UPDATE account_deletion_codes SET used_at = NULL WHERE user_id = $1", [userId]));
        },
    };
}

export type AccountRepository = ReturnType<typeof createAccountRepository>;

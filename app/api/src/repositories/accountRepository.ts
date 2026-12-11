import type pg from "pg";
import { withUserContext } from "../db/pool.js";
import { CODES_PER_DAY, hashesMatch, MAX_WRONG_ATTEMPTS } from "../domain/deletionCode.js";
import { reserveEmailSlot } from "./notificationLogRepository.js";

class EmailCapReached extends Error {}

// Story 18: the deletion code rows (migration 011). Every query is the caller's own row, by
// user_id and under row-level security.
export function createAccountRepository(pool: pg.Pool) {
    return {
        // A new code replaces any earlier one, with a fresh expiry and no attempts or use. The
        // expiry is set and checked by the database clock alone, so two clocks can never disagree.
        // In the same transaction: at most CODES_PER_DAY codes per user per UTC day, and one slot
        // of the daily email cap (SEC-048). If either is refused nothing is stored or counted.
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

        // Accepts the code once: true only if it exists, is unexpired, unused, has fewer than 5
        // wrong attempts and matches. A match is marked used in the same transaction (the row is
        // locked), so two requests with the same code cannot both pass. A wrong code counts an
        // attempt. Every other outcome is the same `false`.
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

        // The deletion failed after the code was accepted: make it usable again so the user can
        // simply retry (FR-103). It still expires at its original time.
        async releaseCode(userId: string): Promise<void> {
            await withUserContext(pool, userId, (client) => client.query("UPDATE account_deletion_codes SET used_at = NULL WHERE user_id = $1", [userId]));
        },
    };
}

export type AccountRepository = ReturnType<typeof createAccountRepository>;

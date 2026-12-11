import pg from "pg";
import { z } from "zod";
import { ServiceUnavailableError } from "../errors.js";

// Keep DATE columns as 'YYYY-MM-DD' text; the default Date at local midnight shifts the day with the server's time zone.
pg.types.setTypeParser(pg.types.builtins.DATE, (value) => value);

export function createPool(
    connectionString: string,
    options: { max?: number; connectionTimeoutMillis?: number } = {},
): pg.Pool {
    const pool = new pg.Pool({
        connectionString,
        max: options.max ?? 10,
        // A request that waits too long for a connection fails fast with a 503 instead of queueing without bound.
        connectionTimeoutMillis: options.connectionTimeoutMillis ?? 5000,
        // Close idle connections so a quiet server does not hold database slots.
        idleTimeoutMillis: 30_000,
    });
    pool.on("error", (err) => {
        console.error("idle database client error", err.message);
    });
    return pool;
}

// Runs fn in one transaction. Called directly only by scheduled jobs (cross-user by design); user requests use withUserContext.
export async function withTransaction<T>(pool: pg.Pool, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    let client: pg.PoolClient;
    try {
        client = await pool.connect();
    } catch (err) {
        // Pool exhausted or database unreachable: report 503.
        console.error("could not get a database connection:", err instanceof Error ? err.message : err);
        throw new ServiceUnavailableError();
    }
    let discardClient = false;
    try {
        await client.query("BEGIN");
        const result = await fn(client);
        await client.query("COMMIT");
        return result;
    } catch (err) {
        try {
            await client.query("ROLLBACK");
        } catch {
            // ROLLBACK failed, so the connection is broken; discard it rather than return it to the pool.
            discardClient = true;
        }
        throw err;
    } finally {
        // Always release, or the pool leaks connections.
        client.release(discardClient);
    }
}

// Runs fn in a transaction scoped to one user, so RLS policies on app.user_id apply (the API uses one shared login).
export async function withUserContext<T>(
    pool: pg.Pool,
    userId: string,
    fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
    // Defence in depth: userId (the token's `sub`) must be a UUID.
    z.uuid().parse(userId);

    return withTransaction(pool, async (client) => {
        // set_config allows a bound parameter (SET does not); `true` makes it transaction-local so it
        // cannot leak to the next request on this pooled connection.
        await client.query("SELECT set_config('app.user_id', $1, true)", [userId]);
        return fn(client);
    });
}

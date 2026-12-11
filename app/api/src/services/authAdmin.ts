import { createClient } from "@supabase/supabase-js";

// The only use of the service-role key, kept apart from authService: hard-deleting a user (Story 18).
export interface AuthAdmin {
    // Hard delete; the database cascade removes the user's data and de-identifies the ledger.
    deleteUser(userId: string): Promise<void>;
}

export function createAuthAdmin(config: { supabaseUrl: string; secretKey: string }): AuthAdmin {
    const admin = createClient(config.supabaseUrl, config.secretKey, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
    return {
        async deleteUser(userId) {
            // false = hard delete, not soft (SEC-067).
            const { error } = await admin.auth.admin.deleteUser(userId, false);
            if (error) throw new Error(`auth user delete failed: ${error.code ?? error.status ?? "unknown"}`);
        },
    };
}

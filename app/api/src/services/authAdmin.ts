import { createClient } from "@supabase/supabase-js";

// The one place the API uses Supabase's secret (service-role) key: hard-deleting a user (Story 18).
// Kept apart from authService, which only ever uses the publishable key.
export interface AuthAdmin {
    // Deletes the Supabase Auth user for good (not Supabase's soft delete). The database cascade
    // that follows removes the user's data and de-identifies the ledger in one transaction.
    deleteUser(userId: string): Promise<void>;
}

export function createAuthAdmin(config: { supabaseUrl: string; secretKey: string }): AuthAdmin {
    const admin = createClient(config.supabaseUrl, config.secretKey, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
    return {
        async deleteUser(userId) {
            // shouldSoftDelete = false: a hard delete (SEC-067).
            const { error } = await admin.auth.admin.deleteUser(userId, false);
            if (error) throw new Error(`auth user delete failed: ${error.code ?? error.status ?? "unknown"}`);
        },
    };
}

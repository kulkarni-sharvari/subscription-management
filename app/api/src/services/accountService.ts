import { CODE_TTL_MS, generateCode, hashCode } from "../domain/deletionCode.js";
import { accountDeletedEmail, deletionCodeEmail } from "../email/templates.js";
import { AppError, RateLimitedError, UnauthorizedError } from "../errors.js";
import type { AccountRepository } from "../repositories/accountRepository.js";
import type { ProfileRepository } from "../repositories/profileRepository.js";
import type { AuthAdmin } from "./authAdmin.js";
import type { EmailService } from "./emailService.js";

// Every code failure (wrong, expired, used, replaced, none asked for, too many tries) is this
// one answer, so a caller learns nothing about which it was (SEC-063, SEC-070).
export class CodeInvalidError extends AppError {
    constructor() {
        super(403, "CODE_INVALID", "This code is not valid. Ask for a new one.");
    }
}

// Story 18, FR-100 to FR-105.
export function createAccountService(deps: {
    accounts: AccountRepository;
    profiles: Pick<ProfileRepository, "findById">;
    email: EmailService;
    // The daily email cap (SEC-048); each code email takes one slot.
    emailDailyCap: number;
    authAdmin: AuthAdmin;
    codeSecret: string;
}) {
    return {
        // FR-100: email a one-time code to the address on file. A new code replaces the last one.
        // The security log entry for this and for deleteAccount is written by the route (SEC-064).
        async requestCode(userId: string): Promise<void> {
            const profile = await deps.profiles.findById(userId);
            if (!profile) throw new UnauthorizedError();
            const code = generateCode();
            const issued = await deps.accounts.issueCode(userId, hashCode(deps.codeSecret, userId, code), CODE_TTL_MS, deps.emailDailyCap);
            if (issued !== "issued") throw new RateLimitedError();
            // Awaited: without the email the code is useless, so a failed send is a failed request.
            await deps.email.send({ to: profile.email, ...deletionCodeEmail(code) });
        },

        // FR-100 to FR-105. The confirmation word is checked by the route before this is called.
        async deleteAccount(userId: string, code: string): Promise<void> {
            if (!(await deps.accounts.consumeCode(userId, hashCode(deps.codeSecret, userId, code)))) {
                throw new CodeInvalidError();
            }
            // Read before deleting: afterwards there is no address left to write to.
            const profile = await deps.profiles.findById(userId);
            if (!profile) throw new UnauthorizedError();
            try {
                // One hard delete; the database cascade does the rest in a single transaction,
                // so it either all happens or none of it does (SEC-067).
                await deps.authAdmin.deleteUser(userId);
            } catch (err) {
                // The call can fail after Supabase has deleted the user (a timeout on the reply).
                // The profile row says which: gone means the delete happened, so finish as a success.
                const stillThere = await deps.profiles.findById(userId).catch(() => profile);
                if (stillThere) {
                    await deps.accounts.releaseCode(userId).catch(() => {});
                    throw err;
                }
            }
            // FR-105: one attempt, no retry, no data; a failure never affects the deletion.
            deps.email.send({ to: profile.email, ...accountDeletedEmail() }).catch((err: unknown) => {
                console.error("account-deleted email failed", { userId, reason: err instanceof Error ? err.message : "unknown" });
            });
        },
    };
}

export type AccountService = ReturnType<typeof createAccountService>;

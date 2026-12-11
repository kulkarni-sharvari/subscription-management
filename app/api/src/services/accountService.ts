import { CODE_TTL_MS, generateCode, hashCode } from "../domain/deletionCode.js";
import { accountDeletedEmail, deletionCodeEmail } from "../email/templates.js";
import { AppError, RateLimitedError, UnauthorizedError } from "../errors.js";
import type { AccountRepository } from "../repositories/accountRepository.js";
import type { ProfileRepository } from "../repositories/profileRepository.js";
import type { AuthAdmin } from "./authAdmin.js";
import type { EmailService } from "./emailService.js";

// One answer for every code failure, so a caller learns nothing about which it was (SEC-063, SEC-070).
export class CodeInvalidError extends AppError {
    constructor() {
        super(403, "CODE_INVALID", "This code is not valid. Ask for a new one.");
    }
}

// Account deletion by emailed code (Story 18, FR-100 to FR-105).
export function createAccountService(deps: {
    accounts: AccountRepository;
    profiles: Pick<ProfileRepository, "findById">;
    email: EmailService;
    // Daily email cap (SEC-048); each code email takes one slot.
    emailDailyCap: number;
    authAdmin: AuthAdmin;
    codeSecret: string;
}) {
    return {
        // Emails a one-time code that replaces any earlier one (FR-100); the route writes the security log (SEC-064).
        async requestCode(userId: string): Promise<void> {
            const profile = await deps.profiles.findById(userId);
            if (!profile) throw new UnauthorizedError();
            const code = generateCode();
            const issued = await deps.accounts.issueCode(userId, hashCode(deps.codeSecret, userId, code), CODE_TTL_MS, deps.emailDailyCap);
            if (issued !== "issued") throw new RateLimitedError();
            // Awaited: without the email the code is useless, so a failed send fails the request.
            await deps.email.send({ to: profile.email, ...deletionCodeEmail(code) });
        },

        // Deletes the account after a valid code (FR-100 to FR-105); the route checks the confirmation word.
        async deleteAccount(userId: string, code: string): Promise<void> {
            if (!(await deps.accounts.consumeCode(userId, hashCode(deps.codeSecret, userId, code)))) {
                throw new CodeInvalidError();
            }
            // Read first: after the delete there is no address to email.
            const profile = await deps.profiles.findById(userId);
            if (!profile) throw new UnauthorizedError();
            try {
                // One hard delete; the database cascade removes the rest atomically (SEC-067).
                await deps.authAdmin.deleteUser(userId);
            } catch (err) {
                // The call can fail after Supabase deleted the user (reply timeout); if the profile is gone,
                // treat it as success, otherwise free the code and rethrow.
                const stillThere = await deps.profiles.findById(userId).catch(() => profile);
                if (stillThere) {
                    await deps.accounts.releaseCode(userId).catch(() => {});
                    throw err;
                }
            }
            // Best effort, one attempt (FR-105); a failure never affects the deletion.
            deps.email.send({ to: profile.email, ...accountDeletedEmail() }).catch((err: unknown) => {
                console.error("account-deleted email failed", { userId, reason: err instanceof Error ? err.message : "unknown" });
            });
        },
    };
}

export type AccountService = ReturnType<typeof createAccountService>;

import type pg from "pg";
import { monthlySummaryEmail, renewalDigestEmail, subscriptionCancelledEmail, subscriptionReactivatedEmail, subscriptionRenewedEmail, subscriptionsAddedEmail, type DigestItem, type OverdueItem } from "../email/templates.js";
import { reserveEmailSlot } from "../repositories/notificationLogRepository.js";
import type { ProfileRepository } from "../repositories/profileRepository.js";
import type { SubscriptionDetail } from "../repositories/subscriptionRepository.js";
import type { EmailService } from "./emailService.js";

// Emails per user per UTC day, all kinds (SEC-048); stops a loop or abuse well before the provider's quota.
export const EMAIL_DAILY_CAP = 10;

// Single path for all emails, so the daily cap is enforced once; address and content share one user id (SEC-045).
export function createNotificationService(deps: {
    profiles: Pick<ProfileRepository, "findById">;
    email: EmailService;
    // Takes one of today's email slots in its own transaction, as that user.
    reserveSlot: (userId: string) => Promise<boolean>;
}) {
    return {
        // One email per add action (a single subscription or an import batch).
        async subscriptionsAdded(userId: string, subscriptions: SubscriptionDetail[]): Promise<void> {
            if (subscriptions.length === 0) return;
            const profile = await deps.profiles.findById(userId);
            if (!profile) return; // account deleted: send nothing
            if (!(await deps.reserveSlot(userId))) {
                console.warn("email not sent: daily cap reached", { userId, kind: "subscriptions_added" });
                return;
            }
            await deps.email.send({ to: profile.email, ...subscriptionsAddedEmail(subscriptions) });
        },

        // Story 7.
        async subscriptionCancelled(userId: string, subscription: SubscriptionDetail): Promise<void> {
            const profile = await deps.profiles.findById(userId);
            if (!profile) return;
            if (!(await deps.reserveSlot(userId))) {
                console.warn("email not sent: daily cap reached", { userId, kind: "subscription_cancelled" });
                return;
            }
            await deps.email.send({ to: profile.email, ...subscriptionCancelledEmail(subscription) });
        },

        // Story 11.
        async subscriptionReactivated(userId: string, subscription: SubscriptionDetail): Promise<void> {
            const profile = await deps.profiles.findById(userId);
            if (!profile) return;
            if (!(await deps.reserveSlot(userId))) {
                console.warn("email not sent: daily cap reached", { userId, kind: "subscription_reactivated" });
                return;
            }
            await deps.email.send({ to: profile.email, ...subscriptionReactivatedEmail(subscription) });
        },

        // Sent when "I renewed" brought a subscription back to active (Story 6).
        async subscriptionRenewed(userId: string, subscription: SubscriptionDetail, payments: number): Promise<void> {
            const profile = await deps.profiles.findById(userId);
            if (!profile) return;
            if (!(await deps.reserveSlot(userId))) {
                console.warn("email not sent: daily cap reached", { userId, kind: "subscription_renewed" });
                return;
            }
            await deps.email.send({ to: profile.email, ...subscriptionRenewedEmail(subscription, payments) });
        },

        // Daily digest, in the reminder job's transaction so a failed send rolls back the slot with the log row.
        // "capped": today's cap reached, nothing sent.
        async renewalDigest(
            client: pg.PoolClient,
            recipient: { userId: string; email: string },
            items: DigestItem[],
            overdue: OverdueItem[] = [],
        ): Promise<"sent" | "capped"> {
            if (!(await reserveEmailSlot(client, recipient.userId, EMAIL_DAILY_CAP))) return "capped";
            await deps.email.send({ to: recipient.email, ...renewalDigestEmail(items, overdue) });
            return "sent";
        },

        // Monthly summary (Story 10), transactional like the digest, with a signed one-click unsubscribe (RFC 8058).
        async monthlySummary(
            client: pg.PoolClient,
            recipient: { userId: string; email: string },
            content: Parameters<typeof monthlySummaryEmail>,
            oneClickUnsubscribeUrl: string,
            // One per user and month, so a retry is delivered once.
            idempotencyKey: string,
        ): Promise<"sent" | "capped"> {
            if (!(await reserveEmailSlot(client, recipient.userId, EMAIL_DAILY_CAP))) return "capped";
            await deps.email.send({
                to: recipient.email,
                ...monthlySummaryEmail(...content),
                headers: { "List-Unsubscribe": `<${oneClickUnsubscribeUrl}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
                idempotencyKey,
            });
            return "sent";
        },
    };
}

export type NotificationService = ReturnType<typeof createNotificationService>;

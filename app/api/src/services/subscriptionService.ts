import { addBillingPeriod } from "../domain/billingDates.js";
import { NotFoundError } from "../errors.js";
import type { NewSubscription, PageKey, ReactivationInput, RenewalInput, SubscriptionEdit, SubscriptionRepository, SubscriptionStatus } from "../repositories/subscriptionRepository.js";
import type { NotificationService } from "./notificationService.js";

export function createSubscriptionService(deps: {
    subscriptions: SubscriptionRepository;
    notifications: Pick<NotificationService, "subscriptionsAdded" | "subscriptionRenewed" | "subscriptionCancelled" | "subscriptionReactivated">;
}) {
    return {
        // Creates an always-active subscription (FR-010 to FR-013, FR-044).
        async create(userId: string, input: NewSubscription, requestId: string) {
            // First due date is derived (BR-003): recurring is start + one period; one-time is the start date.
            const dueDate =
                input.subscriptionType === "recurring" && input.billingPeriod
                    ? addBillingPeriod(input.startDate, input.billingPeriod)
                    : input.startDate;

            const created = await deps.subscriptions.createWithFirstBilling(userId, input, { dueDate, requestId });

            // Best-effort email: not awaited and only logged on failure, so it can never fail the save.
            deps.notifications.subscriptionsAdded(userId, [created]).catch((err: unknown) => {
                console.error("subscription-added email failed", { userId, reason: err instanceof Error ? err.message : "unknown" });
            });
            return created;
        },

        list: (userId: string, status: SubscriptionStatus, page: { limit: number; after?: PageKey }) =>
            deps.subscriptions.listByStatus(userId, status, page),

        // Another user's subscription gets the same 404 as a missing one (FR-021, SEC-031).
        async get(userId: string, id: string) {
            const found = await deps.subscriptions.findById(userId, id);
            if (!found) throw new NotFoundError();
            return found;
        },

        // No email: an edit never changes the status (Story 8, FR-030).
        update: (userId: string, id: string, edit: SubscriptionEdit, expectedUpdatedAt: string) =>
            deps.subscriptions.update(userId, id, edit, expectedUpdatedAt),

        // "I cancelled" with best-effort email; a 409 or 404 sends nothing (Story 7, FR-032).
        async cancel(userId: string, id: string) {
            const cancelled = await deps.subscriptions.cancel(userId, id);
            deps.notifications.subscriptionCancelled(userId, cancelled).catch((err: unknown) => {
                console.error("subscription-cancelled email failed", { userId, reason: err instanceof Error ? err.message : "unknown" });
            });
            return cancelled;
        },

        // "I renewed"; best-effort email only when the status changed and not on a replay (Story 6, FR-031).
        async renew(userId: string, id: string, input: RenewalInput, ctx: { requestId: string; idempotencyKey: string }) {
            const result = await deps.subscriptions.renew(userId, id, input, ctx);
            if (result.statusChanged && !result.replayed) {
                deps.notifications.subscriptionRenewed(userId, result.subscription, result.payments).catch((err: unknown) => {
                    console.error("subscription-renewed email failed", { userId, reason: err instanceof Error ? err.message : "unknown" });
                });
            }
            return result.subscription;
        },

        // "Reactivate"; one best-effort email per action, none on a replay (Story 11, FR-039).
        async reactivate(userId: string, id: string, input: ReactivationInput, ctx: { requestId: string; idempotencyKey: string }) {
            const result = await deps.subscriptions.reactivate(userId, id, input, ctx);
            if (!result.replayed) {
                deps.notifications.subscriptionReactivated(userId, result.subscription).catch((err: unknown) => {
                    console.error("subscription-reactivated email failed", { userId, reason: err instanceof Error ? err.message : "unknown" });
                });
            }
            return result.subscription;
        },
    };
}

export type SubscriptionService = ReturnType<typeof createSubscriptionService>;

import type pg from "pg";
import { withTransaction } from "../db/pool.js";
import { addDays, daysBetween } from "../domain/billingDates.js";
import { isValidTimeZone, localDateAndHour } from "../domain/timeZones.js";
import type { DigestItem, OverdueItem } from "../email/templates.js";
import { emailsSentTodayForAllUsers, recordOnce } from "../repositories/notificationLogRepository.js";
import { findReminderCandidatesForAllUsers, type ReminderCandidate } from "../repositories/subscriptionRepository.js";
import type { NotificationService } from "../services/notificationService.js";

// Local hour from which digests go out; the job runs hourly, so the first run at or after it sends.
export const SEND_HOUR = 9;
// A subscription is in the digest on each of the 5 days before it renews (FR-050).
export const FIRST_REMINDER_DAYS = 5;
// "Needs action" digest the day after the renewal date, then every this-many days (FR-053, BR-018).
export const NEEDS_ACTION_EVERY_DAYS = 3;
// Resend's free plan sends at most 100 emails a day; a warning is logged at 80% (SEC-048).
export const PROVIDER_DAILY_LIMIT = 100;

export interface ReminderRunResult {
    // Something renews in 1 to 5 days (local calendar), or it is a "Needs action" day.
    usersDue: number;
    sent: number;
    // Already sent a digest today (an earlier run, or a retry).
    alreadySent: number;
    // Not yet 09:00 where the user is.
    notYetMorning: number;
    capped: number;
    failed: number;
}

class CapReached extends Error {}

// Daily digest, at most one per user per local day from 09:00, run as job_runner: "Renews soon"
// (FR-050, BR-007) and "Needs action" (BR-008, FR-053), sent on a renews-soon or needs-action day.
export function createSendRemindersJob(deps: {
    pool: pg.Pool;
    notifications: Pick<NotificationService, "renewalDigest">;
    now?: () => Date;
}) {
    const now = deps.now ?? (() => new Date());

    return {
        async run(): Promise<ReminderRunResult> {
            const moment = now();
            const utcToday = moment.toISOString().slice(0, 10);
            // Every zone's today is within a day of UTC's, so this window covers all users; exact days are per user below.
            const candidates = await findReminderCandidatesForAllUsers(deps.pool, utcToday, addDays(utcToday, FIRST_REMINDER_DAYS + 1));

            const byUser = new Map<string, ReminderCandidate[]>();
            for (const row of candidates) byUser.set(row.userId, [...(byUser.get(row.userId) ?? []), row]);

            const result: ReminderRunResult = { usersDue: 0, sent: 0, alreadySent: 0, notYetMorning: 0, capped: 0, failed: 0 };

            for (const [userId, rows] of byUser) {
                // The API only stores valid zones; this guards against a value written some other way.
                const timeZone = isValidTimeZone(rows[0].timeZone) ? rows[0].timeZone : "UTC";
                const local = localDateAndHour(moment, timeZone);
                const items: DigestItem[] = rows
                    .filter((row) => row.status === "active")
                    .map((row) => ({ row, daysLeft: daysBetween(local.date, row.dueDate) }))
                    .filter(({ daysLeft }) => daysLeft >= 1 && daysLeft <= FIRST_REMINDER_DAYS)
                    .map(({ row, daysLeft }) => ({
                        name: row.name,
                        cost: row.cost,
                        billingPeriod: row.billingPeriod,
                        dueDate: row.dueDate,
                        daysLeft,
                        paymentMethodType: row.paymentMethodType,
                        paymentMethodNickname: row.paymentMethodNickname,
                        renewalLink: row.renewalLink,
                    }));
                const overdue: OverdueItem[] = rows
                    .filter((row) => row.status === "active-unknown")
                    .map((row) => ({ row, daysOverdue: daysBetween(row.dueDate, local.date) }))
                    // A cycle can be "due" before its date ends only through a direct database edit; skip it.
                    .filter(({ daysOverdue }) => daysOverdue >= 1)
                    .map(({ row, daysOverdue }) => ({
                        name: row.name,
                        cost: row.cost,
                        billingPeriod: row.billingPeriod,
                        dueDate: row.dueDate,
                        daysOverdue,
                        paymentMethodType: row.paymentMethodType,
                        paymentMethodNickname: row.paymentMethodNickname,
                        renewalLink: row.renewalLink,
                    }))
                    .sort((a, b) => b.daysOverdue - a.daysOverdue || a.name.localeCompare(b.name));
                // Day 1 after the renewal date, then days 4, 7, 10 ...
                const needsActionDay = overdue.some((o) => (o.daysOverdue - 1) % NEEDS_ACTION_EVERY_DAYS === 0);
                if (items.length === 0 && !needsActionDay) continue;
                result.usersDue++;
                if (local.hour < SEND_HOUR) {
                    result.notYetMorning++;
                    continue;
                }

                // Per-user transaction: a failed send or the cap rolls back the log row so a later run retries.
                try {
                    const outcome = await withTransaction(deps.pool, async (client) => {
                        const fresh = await recordOnce(client, { userId, type: "reminder_digest", dedupKey: `reminder-digest:${local.date}` });
                        if (!fresh) return "alreadySent" as const;
                        const sent = await deps.notifications.renewalDigest(client, { userId, email: rows[0].email }, items, overdue);
                        if (sent === "capped") throw new CapReached();
                        return "sent" as const;
                    });
                    result[outcome]++;
                } catch (err) {
                    if (err instanceof CapReached) {
                        result.capped++;
                        console.warn("email not sent: daily cap reached", { userId, kind: "reminder_digest" });
                    } else {
                        result.failed++;
                        // No address and no provider text in the log (SEC-019).
                        console.error("reminder digest failed", { userId, reason: err instanceof Error ? err.message : "unknown" });
                    }
                }
            }

            const sentToday = await emailsSentTodayForAllUsers(deps.pool);
            if (sentToday >= PROVIDER_DAILY_LIMIT * 0.8) {
                console.warn("email volume near the provider's daily limit", { sentToday, limit: PROVIDER_DAILY_LIMIT });
            }
            return result;
        },
    };
}

export type SendRemindersJob = ReturnType<typeof createSendRemindersJob>;

import { addBillingPeriod, addDays, type BillingPeriod } from "./billingDates.js";

// Rules for reactivating an inactive subscription (Story 11, FR-039, BR-013).

export type ReactivationInfo =
    | { allowed: false; reason: "not_inactive" }
    // "resume": the last payment still covers time ahead, so it reuses that paid cycle; a new
    // payment would count the overlap twice.
    | { allowed: true; mode: "resume"; paidUntil: string }
    // "restart": paid period is over; a new streak starts on a user-chosen date with one payment. For recurring,
    // earliestStartDate keeps that payment's due date after today so the nightly job does not mark it unpaid.
    | { allowed: true; mode: "restart"; earliestStartDate: string; latestStartDate: string };

export interface ReactivationState {
    status: "active" | "active-unknown" | "inactive";
    subscriptionType: "recurring" | "one_time";
    // Newest billing row's due date; null if none.
    lastDue: string | null;
    // Null for a one-time purchase.
    period: BillingPeriod | null;
    // The user's local date.
    today: string;
}

// Matches the start date's validation floor.
const FLOOR = "2000-01-01";

export function reactivationInfo(s: ReactivationState): ReactivationInfo {
    if (s.status !== "inactive") return { allowed: false, reason: "not_inactive" };
    // Recurring: a new streak may start on the last due date. One-time: it was "due" on purchase day, so a rebuy is a later day.
    const earliest = s.lastDue === null ? FLOOR : s.subscriptionType === "one_time" ? addDays(s.lastDue, 1) : s.lastDue;
    // Earliest date ahead of today means a still-running, paid cycle: resume it.
    if (earliest > s.today) return { allowed: true, mode: "resume", paidUntil: s.lastDue! };
    const notOverdue = s.period ? firstStartDueAfter(s.today, s.period) : earliest;
    return { allowed: true, mode: "restart", earliestStartDate: notOverdue > earliest ? notOverdue : earliest, latestStartDate: s.today };
}

// Earliest start date whose first due date is after today; the loop runs at most a year back.
export function firstStartDueAfter(today: string, period: BillingPeriod): string {
    let start = today;
    while (addBillingPeriod(addDays(start, -1), period) > today) start = addDays(start, -1);
    return start;
}

export class ReactivationRefused extends Error {
    constructor(
        readonly kind: "conflict" | "invalid",
        message: string,
        readonly field?: string,
    ) {
        super(message);
    }
}

export type ReactivationPlan =
    | { kind: "resume"; billingPeriod: BillingPeriod | null }
    | RestartPlan;

export interface RestartPlan {
    kind: "restart";
    startDate: string;
    dueDate: string;
    billingPeriod: BillingPeriod | null;
}

// Validates a reactivation request; `input.billingPeriod` overrides the stored period.
export function planReactivation(
    s: ReactivationState,
    input: { startDate?: string; billingPeriod?: BillingPeriod },
): ReactivationPlan {
    if (s.status !== "inactive") throw new ReactivationRefused("conflict", "Only a cancelled subscription can be reactivated.");
    if (s.subscriptionType === "one_time" && input.billingPeriod !== undefined) {
        throw new ReactivationRefused("invalid", "A one-time purchase has no billing period", "billingPeriod");
    }
    const period = s.subscriptionType === "recurring" ? (input.billingPeriod ?? s.period) : null;
    if (s.subscriptionType === "recurring" && !period) throw new Error("recurring subscription without a billing period");
    // Allowed start dates depend on the period the restart will use.
    const info = reactivationInfo({ ...s, period });
    if (!info.allowed) throw new ReactivationRefused("conflict", "Only a cancelled subscription can be reactivated.");

    if (info.mode === "resume") {
        // Resume continues the current streak, so a start date is refused.
        if (input.startDate !== undefined) {
            throw new ReactivationRefused("invalid", `It is still paid up to ${info.paidUntil}, so no start date is needed`, "startDate");
        }
        return { kind: "resume", billingPeriod: period };
    }
    if (input.startDate === undefined) throw new ReactivationRefused("invalid", "Enter the start date", "startDate");
    if (input.startDate < info.earliestStartDate || input.startDate > info.latestStartDate) {
        throw new ReactivationRefused(
            "invalid",
            `The start date must be from ${info.earliestStartDate} to ${info.latestStartDate}`,
            "startDate",
        );
    }
    return {
        kind: "restart",
        startDate: input.startDate,
        dueDate: period ? addBillingPeriod(input.startDate, period) : input.startDate,
        billingPeriod: period,
    };
}

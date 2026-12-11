import { addBillingPeriod, addDays, type BillingPeriod } from "./billingDates.js";

// Story 11, FR-039, BR-013: the rules for bringing an inactive subscription back. 

export type ReactivationInfo =
    | { allowed: false; reason: "not_inactive" }
    // "resume": the last payment still covers time ahead (cancelled, then turned back on before the period ended). It goes back to active with that paid cycle: no new payment, no new start
    // date, and the next renewal stays paidUntil. Recording a payment here would count the overlap twice.
    | { allowed: true; mode: "resume"; paidUntil: string }
    // "restart": the paid period is over. A new streak starts on a date the user confirms, from earliestStartDate to today (the user's calendar), with one new payment.
    // For a recurring subscription earliestStartDate is also late enough that this payment's due date is after today, so the
    // payment just recorded is never already overdue (the nightly job would mark it unpaid). It depends on the billing period.
    | { allowed: true; mode: "restart"; earliestStartDate: string; latestStartDate: string };

export interface ReactivationState {
    status: "active" | "active-unknown" | "inactive";
    subscriptionType: "recurring" | "one_time";
    // The newest billing row's due date (paid or lapsed); null if there is none.
    lastDue: string | null;
    // The billing period the restart would use (null for a one-time purchase).
    period: BillingPeriod | null;
    // The user's local date.
    today: string;
}

// A sanity floor matching the start date's validation range.
const FLOOR = "2000-01-01";

export function reactivationInfo(s: ReactivationState): ReactivationInfo {
    if (s.status !== "inactive") return { allowed: false, reason: "not_inactive" };
    // A recurring cycle pays up to its due date, so a new streak may start on that day.
    // A one-time purchase is "due" on the day it was bought, so buying it again must be a later day.
    const earliest = s.lastDue === null ? FLOOR : s.subscriptionType === "one_time" ? addDays(s.lastDue, 1) : s.lastDue;
    // Only a cycle that is still running can be ahead of today, and a running cycle is paid (a cycle lapses to "due" only after its date has passed).
    if (earliest > s.today) return { allowed: true, mode: "resume", paidUntil: s.lastDue! };
    const notOverdue = s.period ? firstStartDueAfter(s.today, s.period) : earliest;
    return { allowed: true, mode: "restart", earliestStartDate: notOverdue > earliest ? notOverdue : earliest, latestStartDate: s.today };
}

// The earliest start date whose first due date (start + one period) is after today. At most a
// year back, so the loop is short; addBillingPeriod never goes backwards as the start moves on.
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

// `period` in the state is the stored billing period; `input.billingPeriod` what the user chose, if anything.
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
    // The allowed start dates depend on the period the restart will use.
    const info = reactivationInfo({ ...s, period });
    if (!info.allowed) throw new ReactivationRefused("conflict", "Only a cancelled subscription can be reactivated.");

    if (info.mode === "resume") {
        // The current streak simply continues; a start date would only move a paid period.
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

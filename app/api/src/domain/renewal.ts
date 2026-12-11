import { addBillingPeriod, addDays, daysBetween, type BillingPeriod } from "./billingDates.js";

// Early renewal is allowed only within the digest reminder window (FR-050), so a stray click cannot move the date on.
export const EARLY_RENEWAL_DAYS = 5;
// Most missed renewals "I kept paying" records in one action; a longer gap must be a restart.
export const MAX_PAYMENTS_PER_RENEWAL = 24;

export type RenewalInfo =
    | { allowed: false; reason: "inactive" | "one_time" | "too_early"; opensOn?: string }
    | {
          allowed: true;
          // Passed renewal dates with nothing recorded, oldest first; more than one needs a `missed` choice.
          missedDates: string[];
          nextDueIfPaidAll: string;
      };

export interface RenewalState {
    status: "active" | "active-unknown" | "inactive";
    subscriptionType: "recurring" | "one_time";
    billingPeriod: BillingPeriod | null;
    // Due date of the newest cycle.
    currentDue: string;
    // The user's local date.
    today: string;
}

function datesUpTo(from: string, period: BillingPeriod, today: string): string[] {
    const dates: string[] = [];
    // Loop guard only; the planner refuses more than MAX_PAYMENTS_PER_RENEWAL anyway.
    for (let d = from; d <= today && dates.length <= MAX_PAYMENTS_PER_RENEWAL; d = addBillingPeriod(d, period)) dates.push(d);
    return dates;
}

// What the user may do now; shown on the detail page and rechecked by the planner.
export function renewalInfo(s: RenewalState): RenewalInfo {
    if (s.status === "inactive") return { allowed: false, reason: "inactive" };
    if (s.subscriptionType === "one_time" || !s.billingPeriod) return { allowed: false, reason: "one_time" };
    if (daysBetween(s.today, s.currentDue) > EARLY_RENEWAL_DAYS) {
        return { allowed: false, reason: "too_early", opensOn: addDays(s.currentDue, -EARLY_RENEWAL_DAYS) };
    }
    const missedDates = datesUpTo(s.currentDue, s.billingPeriod, s.today);
    const last = missedDates.at(-1) ?? s.currentDue;
    return { allowed: true, missedDates, nextDueIfPaidAll: addBillingPeriod(last, s.billingPeriod) };
}

export type RenewalChoice = { missed?: undefined } | { missed: "paid_all" } | { missed: "restarted"; restartDate: string };

export interface RenewalPlan {
    // New paid cycles, oldest first. `catchUp` cycles keep the old cost, method and period; only the
    // newest uses the user's changes.
    cycles: Array<{ paidOn: string; dueDate: string; catchUp: boolean }>;
    // Set on restart: the new streak's start (BR-013).
    newStartDate?: string;
}

export class RenewalRefused extends Error {
    constructor(
        readonly kind: "conflict" | "invalid",
        message: string,
        readonly field?: string,
    ) {
        super(message);
    }
}

// Plans the cycles one "I renewed" creates; throws RenewalRefused when it does not apply.
export function planRenewal(s: RenewalState, choice: RenewalChoice, newPeriod?: BillingPeriod): RenewalPlan {
    const info = renewalInfo(s);
    if (!info.allowed) {
        const message = {
            inactive: "This subscription is cancelled. Reactivate it instead.",
            one_time: "A one-time purchase does not renew.",
            too_early: `It can be marked renewed from ${info.opensOn}, ${EARLY_RENEWAL_DAYS} days before its renewal date.`,
        }[info.reason];
        throw new RenewalRefused("conflict", message);
    }
    const period = s.billingPeriod as BillingPeriod;
    const next = newPeriod ?? period;

    if (choice.missed === "restarted") {
        // Restarted after a missed renewal: the old cycle stays due and a new streak starts on the restart date.
        if (info.missedDates.length === 0) throw new RenewalRefused("invalid", "Nothing was missed, so there is no restart to record", "missed");
        if (!(choice.restartDate > s.currentDue && choice.restartDate <= s.today)) {
            throw new RenewalRefused("invalid", `The restart date must be after ${s.currentDue} and not in the future`, "restartDate");
        }
        // Every cycle since the restart uses the new values and period.
        const paid = datesUpTo(choice.restartDate, next, s.today);
        if (paid.length > MAX_PAYMENTS_PER_RENEWAL) throw new RenewalRefused("invalid", "The restart date is too long ago", "restartDate");
        return { cycles: paid.map((d) => ({ paidOn: d, dueDate: addBillingPeriod(d, next), catchUp: false })), newStartDate: choice.restartDate };
    }

    if (info.missedDates.length > 1 && choice.missed !== "paid_all") {
        throw new RenewalRefused("invalid", `${info.missedDates.length} renewal dates have passed. Say whether you kept paying or restarted.`, "missed");
    }
    if (info.missedDates.length > MAX_PAYMENTS_PER_RENEWAL) {
        throw new RenewalRefused("invalid", `More than ${MAX_PAYMENTS_PER_RENEWAL} renewals were missed. Record it as a restart.`, "missed");
    }
    // One payment per missed date (or the current one if early); only the newest uses the new period.
    const paidOn = info.missedDates.length > 0 ? info.missedDates : [s.currentDue];
    return {
        cycles: paidOn.map((d, i) =>
            i < paidOn.length - 1 ? { paidOn: d, dueDate: addBillingPeriod(d, period), catchUp: true } : { paidOn: d, dueDate: addBillingPeriod(d, next), catchUp: false },
        ),
    };
}

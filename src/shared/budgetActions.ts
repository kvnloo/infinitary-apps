import { z } from "zod";
import { accountReserveSchema } from "./accountReserve";
import type { AccountView } from "./accounts";
import type { ActionLine } from "./actions";
import { type AccountBudget, accountBudgetSchema } from "./budget";
import { formatUsd } from "./costLimit";

/**
 * The catalog line for an account's spending budget (docs/quota.md, "A
 * spending budget"): asked, since a budget only paces work and holds the
 * account the way a spent allowance does.
 */
export const budgetLines = {
  "account-budget": {
    area: "intelligence",
    tier: "asked",
    change: "inf:accounts:budget",
    current: "inf:accounts:list",
    value: z.strictObject({
      accountId: z.string().min(1),
      budget: accountBudgetSchema.nullable(),
    }),
    // i18n-exempt: served to the first mate, a model, never shown
    line: "Set an account's spending budget when asked: {usd, period} in estimated US dollars per day, week or month (calendar periods in the home computer's time, weeks from Monday), or null to remove it. Only the home computer's own custom connections without an allowance reader, OpenRouter and Amazon Bedrock take one, and a custom connection needs a price or Free on each model first. Routing then weighs the account against an even pace to its budget, and holds it once the budget is spent until the period resets.",
    toRequest: (v) => [v.accountId, v.budget],
    readValue: (c) => ({
      accounts: (c as AccountView[]).map((a) => ({
        id: a.id,
        provider: a.providerId,
        budget: a.budget ?? null,
      })),
    }),
    done: (v) => {
      const budget = v.budget as AccountBudget | null;
      // i18n-exempt: served to the first mate, a model, never shown
      return budget
        ? `account ${v.accountId} budget ${formatUsd(budget.usd)} per ${budget.period}`
        : `account ${v.accountId} budget removed`;
    },
  },
  "account-crew-reserve": {
    area: "intelligence",
    tier: "asked",
    change: "inf:accounts:crew-reserve",
    current: "inf:accounts:list",
    value: z.strictObject({
      accountId: z.string().min(1),
      reservePercent: accountReserveSchema.nullable(),
    }),
    // i18n-exempt: served to the first mate, a model, never shown
    line: "Set an account's reserve for the first mate when asked: an integer percentage (1 to 99) of remaining allowance to keep for the first mate, or null to clear it. Only the home computer's own accounts with a percentage allowance take one. Once remaining allowance drops to or below the reserve, crew work stops using that account until the limiting window resets, while the first mate continues unaffected.",
    toRequest: (v) => [v.accountId, v.reservePercent],
    readValue: (c) => ({
      accounts: (c as AccountView[]).map((a) => ({
        id: a.id,
        provider: a.providerId,
        crewReservePercent: a.crewReservePercent ?? null,
      })),
    }),
    done: (v) => {
      const pct = v.reservePercent as number | null;
      // i18n-exempt: served to the first mate, a model, never shown
      return pct !== null
        ? `account ${v.accountId} reserve for first mate set to ${pct}%`
        : `account ${v.accountId} reserve for first mate removed`;
    },
  },
} as const satisfies Record<string, ActionLine>;

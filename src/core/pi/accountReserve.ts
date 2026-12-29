import { accountReserveSchema, takesCrewReserve } from "@shared/accountReserve";
import { type AccountBudget, accountBudgetSchema, budgetPeriod } from "@shared/budget";
import { takesBudget } from "@shared/budgetProviders";
import type { AccountRecord } from "./accountRecord";

/** Read an account's validated first-mate reserve percentage, or undefined when unset. */
export function readCrewReserve(account: AccountRecord | undefined): number | undefined {
  if (account?.crewReservePercent === undefined) return undefined;
  const parsed = accountReserveSchema.safeParse(account.crewReservePercent);
  return parsed.success ? parsed.data : undefined;
}

/** Validate and write an account's first-mate reserve percentage (undefined clears it). */
export function writeCrewReserve(
  account: AccountRecord,
  percent: number | undefined,
  save: () => void,
): void {
  if (percent !== undefined && !takesCrewReserve(account.providerId, account.allowanceReader)) {
    throw new Error(
      "Only an account with a percentage allowance takes a reserve for the first mate.",
    );
  }
  if (percent !== undefined) account.crewReservePercent = accountReserveSchema.parse(percent);
  else delete account.crewReservePercent;
  save();
}

/** Read an account's validated spending budget, or undefined when unset. */
export function readAccountBudget(account: AccountRecord | undefined): AccountBudget | undefined {
  if (!account?.budget) return undefined;
  const parsed = accountBudgetSchema.safeParse(account.budget);
  return parsed.success ? parsed.data : undefined;
}

/** Validate and save/clear an account's spending budget, returning whether an old budget hold should clear. */
export function writeAccountBudget(
  account: AccountRecord,
  budget: AccountBudget | undefined,
  now: number,
  standing: { class: string; resetsAt?: number } | undefined,
  save: () => void,
): boolean {
  if (budget !== undefined && !takesBudget(account.providerId)) {
    throw new Error("Only an account billed by use takes a spending budget.");
  }
  const before = readAccountBudget(account);
  if (budget !== undefined) account.budget = accountBudgetSchema.parse(budget);
  else delete account.budget;
  save();
  return Boolean(
    before &&
      standing?.class === "no_headroom" &&
      standing.resetsAt === budgetPeriod(before.period, now).end,
  );
}

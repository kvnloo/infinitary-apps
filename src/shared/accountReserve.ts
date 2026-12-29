import { z } from "zod";
import { allowanceProviderOf } from "./quota";

/**
 * Optional percentage of an account's allowance kept for the first mate (#1167).
 * Unset by default so nothing changes unless the captain sets one.
 * Once remaining allowance drops to or below this percentage, crew work stops
 * using the account until the limiting window resets, while the first mate
 * continues unaffected.
 */
export const accountReserveSchema = z.number().int().min(1).max(99);

/**
 * Whether an account has a metered percentage allowance that can hold a reserve
 * for the first mate: a subscription with a known allowance reader or a custom
 * connection with its own allowance reader.
 */
export function takesCrewReserve(providerId: string, allowanceReader?: string): boolean {
  return allowanceProviderOf(providerId) !== undefined || Boolean(allowanceReader);
}

/** A typed percentage (1..99), allowing an optional trailing "%", else undefined. */
export function typedReservePercent(text: string): number | undefined {
  const cleaned = text.trim().replace(/%$/, "").trim();
  if (!/^\d{1,2}$/.test(cleaned)) return undefined;
  const value = Number(cleaned);
  return Number.isInteger(value) && value >= 1 && value <= 99 ? value : undefined;
}

import { type AccountView, standingCutOff } from "@shared/accounts";
import { answersOnCredits, type QuotaProviderView } from "@shared/quota";
import { providerScopes } from "@shared/quotaSignals";
import { modelScope, routingRow } from "./catalog";

/**
 * Whether a scope's remaining percentage falls inside the first-mate reserve:
 * positive yet at or below `reservePercent`, or at 0% while the account would
 * otherwise keep going on paid credits (preventing crew from bypassing the
 * reserve onto extra usage once the first mate reaches 0%).
 * Genuine 0% exhaustion without credits continuation is NOT a reserve hold.
 */
function scopeInReserve(
  percentRemaining: number | undefined,
  reservePercent: number,
  onCredits: boolean,
): boolean {
  if (percentRemaining === undefined || percentRemaining > reservePercent) return false;
  return percentRemaining > 0 || onCredits;
}

/**
 * Whether `provider`'s remaining allowance is held by its configured reserve
 * for the first mate (#1167), and when every limiting window at or below that
 * reserve resets.
 *
 * Unset reserve, unknown/stale readings, or an account genuinely exhausted at
 * 0% without credits continuation all return undefined.
 */
export function reserveHoldOf(
  provider: QuotaProviderView | undefined,
  reservePercent: number | undefined,
  nowMs: number,
  modelId?: string,
): { reservePercent: number; resetsAt?: number } | undefined {
  if (reservePercent === undefined) return undefined;
  const row = routingRow(provider, nowMs);
  if (!row) return undefined;
  const scope = modelScope(row, nowMs, modelId);
  if (
    !scope ||
    !scopeInReserve(scope.effectivePercentRemaining, reservePercent, answersOnCredits(row))
  ) {
    return undefined;
  }
  const bounds = new Set(scope.boundedBy);
  let latest: number | undefined;
  for (const { id, percentRemaining, resetsAtMs } of row.windows) {
    if (
      bounds.has(id) &&
      percentRemaining !== undefined &&
      percentRemaining <= reservePercent &&
      resetsAtMs !== undefined &&
      Number.isFinite(resetsAtMs) &&
      resetsAtMs > (latest ?? nowMs)
    ) {
      latest = resetsAtMs;
    }
  }
  if (latest === undefined && scope.limitingWindowId) {
    const reset = row.windows.find((w) => w.id === scope.limitingWindowId)?.resetsAtMs;
    if (reset !== undefined && Number.isFinite(reset) && reset > nowMs) latest = reset;
  }
  return { reservePercent, ...(latest !== undefined ? { resetsAt: latest } : {}) };
}

/**
 * Per-scope reserve flags for `servingState()` and `reservedProviders()`:
 * checks both the account-wide scope and every narrower model scope (e.g.
 * `seven_day_opus` crossing the reserve while overall weekly stays healthy).
 */
export function reservedScopes(
  provider: QuotaProviderView | undefined,
  reservePercent: number | undefined,
  nowMs: number,
): [string, boolean][] {
  if (reservePercent === undefined) return [];
  const row = routingRow(provider, nowMs);
  if (!row) return [];
  const onCredits = answersOnCredits(row);
  const view = providerScopes(row, nowMs);
  return [view.allModels, ...view.scopes].flatMap((scope) =>
    scope
      ? [[scope.scope, scopeInReserve(scope.effectivePercentRemaining, reservePercent, onCredits)]]
      : [],
  );
}

/** Whether any scope (account-wide or model-specific) on `provider` is held by `reservePercent`. */
export function anyScopeReserved(
  provider: QuotaProviderView | undefined,
  reservePercent: number | undefined,
  nowMs: number,
): boolean {
  return reservedScopes(provider, reservePercent, nowMs).some(([, hit]) => hit);
}

/**
 * Project a quota row for crew routing when the account carries a first-mate
 * reserve (#1167): any active window at or below `reservePercent` (when
 * positive, or even at 0% if the account would otherwise keep going on paid
 * credits) reads as 0% for crew while keeping its exact scope and reset time,
 * and credits are stripped so crew cannot bypass the reserve. The first mate
 * and the Settings meters keep reading the raw row.
 */
export function applyCrewReserveToRow(
  provider: QuotaProviderView,
  reservePercent: number | undefined,
  nowMs: number,
): { row: QuotaProviderView; reserved: boolean } {
  if (reservePercent === undefined) return { row: provider, reserved: false };
  const live = routingRow(provider, nowMs);
  if (!live) return { row: provider, reserved: false };
  const onCredits = answersOnCredits(live);
  let reserved = false;
  const windows = live.windows.map((window) => {
    const active = window.resetsAtMs === undefined || window.resetsAtMs > nowMs;
    if (active && scopeInReserve(window.percentRemaining, reservePercent, onCredits)) {
      reserved = true;
      return { ...window, percentRemaining: 0 };
    }
    return window;
  });
  if (!reserved) return { row: provider, reserved: false };
  const { keepGoingOnCredits: _credits, ...rest } = live;
  return { row: { ...rest, windows }, reserved: true };
}

/**
 * Providers on a computer (home or remote) whose active accounts currently have
 * at least one scope held by a configured first-mate reserve (#1167), ignoring
 * disabled, disconnected, or already cut-off accounts.
 */
export function reservedProvidersOf(
  accounts: readonly AccountView[],
  readings: readonly QuotaProviderView[],
  nowMs: number,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const account of accounts) {
    if (
      account.crewReservePercent === undefined ||
      !account.enabled ||
      !account.connected ||
      standingCutOff(account, nowMs)
    )
      continue;
    const row = readings.find((entry) => entry.accountId === account.id);
    if (anyScopeReserved(row, account.crewReservePercent, nowMs)) {
      out[account.providerId] = account.crewReservePercent;
    }
  }
  return out;
}

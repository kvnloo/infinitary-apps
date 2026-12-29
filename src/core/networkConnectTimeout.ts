import {
  getDefaultAutoSelectFamilyAttemptTimeout,
  setDefaultAutoSelectFamilyAttemptTimeout,
} from "node:net";

/**
 * Per-address connect wait for Node's dual-stack (`autoSelectFamily`) sockets.
 * Node's 250 ms default cuts off dual-stack provider hosts after ~500 ms on
 * congested lines when IPv6 fails immediately and two IPv4 addresses each get
 * 250 ms. Pi's terminal mode sets 2 000 ms; apply the same wait in every
 * process that runs model conversations while keeping any larger explicit value.
 */
export const CONNECT_ATTEMPT_TIMEOUT_MS = 2_000;

export function ensureConnectAttemptTimeout(ms: number = CONNECT_ATTEMPT_TIMEOUT_MS): number {
  if (
    typeof getDefaultAutoSelectFamilyAttemptTimeout !== "function" ||
    typeof setDefaultAutoSelectFamilyAttemptTimeout !== "function"
  )
    return ms;
  const current = getDefaultAutoSelectFamilyAttemptTimeout();
  if (current >= ms) return current;
  setDefaultAutoSelectFamilyAttemptTimeout(ms);
  return getDefaultAutoSelectFamilyAttemptTimeout();
}

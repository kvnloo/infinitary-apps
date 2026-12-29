import {
  accountReserveSchema,
  takesCrewReserve,
  typedReservePercent,
} from "@shared/accountReserve";
import type { QuotaProviderView } from "@shared/quota";
import { describe, expect, it } from "vitest";
import type { AccountRecord } from "../pi/accountRecord";
import { readCrewReserve, writeCrewReserve } from "../pi/accountReserve";
import { anyScopeReserved, applyCrewReserveToRow, reservedScopes, reserveHoldOf } from "./reserve";

const NOW = Date.UTC(2026, 11, 29, 12, 0, 0);
const HOUR = 3_600_000;
const DAY = 86_400_000;

function row(
  windows: QuotaProviderView["windows"],
  overrides: Partial<QuotaProviderView> = {},
): QuotaProviderView {
  return {
    provider: "codex",
    label: "Codex",
    accountId: "acct-codex",
    accountLabel: "Work",
    status: "ok",
    stale: false,
    measuredAt: NOW,
    windows,
    ...overrides,
  };
}

describe("accountReserve shared helpers (#1167)", () => {
  it("validates integer percentages 1..99 and parses optional % suffix", () => {
    expect(accountReserveSchema.safeParse(20).success).toBe(true);
    expect(accountReserveSchema.safeParse(1).success).toBe(true);
    expect(accountReserveSchema.safeParse(99).success).toBe(true);
    expect(accountReserveSchema.safeParse(0).success).toBe(false);
    expect(accountReserveSchema.safeParse(100).success).toBe(false);
    expect(accountReserveSchema.safeParse(12.5).success).toBe(false);

    expect(typedReservePercent("20")).toBe(20);
    expect(typedReservePercent(" 15% ")).toBe(15);
    expect(typedReservePercent("0")).toBeUndefined();
    expect(typedReservePercent("100")).toBeUndefined();
    expect(typedReservePercent("abc")).toBeUndefined();
  });

  it("offers reserves on metered accounts and custom APIs with an allowance reader", () => {
    expect(takesCrewReserve("openai-codex")).toBe(true);
    expect(takesCrewReserve("anthropic-claude")).toBe(true);
    expect(takesCrewReserve("openrouter")).toBe(false);
    expect(takesCrewReserve("custom:local", "check-quota")).toBe(true);
    expect(takesCrewReserve("custom:local")).toBe(false);
  });

  it("persists and clears crewReservePercent on AccountRecord and rejects unmetered accounts", () => {
    let saved = 0;
    const codex: AccountRecord = {
      id: "acct-1",
      providerId: "openai-codex",
      kind: "subscription_oauth",
      label: "Work",
      enabled: true,
      createdAt: NOW,
    };
    expect(readCrewReserve(codex)).toBeUndefined();
    writeCrewReserve(codex, 20, () => {
      saved++;
    });
    expect(readCrewReserve(codex)).toBe(20);
    expect(saved).toBe(1);
    writeCrewReserve(codex, undefined, () => {
      saved++;
    });
    expect(readCrewReserve(codex)).toBeUndefined();
    expect(saved).toBe(2);

    const openrouter: AccountRecord = {
      id: "acct-2",
      providerId: "openrouter",
      kind: "api_key",
      label: "OpenRouter",
      enabled: true,
      createdAt: NOW,
    };
    expect(() => writeCrewReserve(openrouter, 15, () => {})).toThrow(/percentage allowance/);
  });
});

describe("reserveHoldOf and applyCrewReserveToRow (#1167)", () => {
  it("returns undefined when unset, above reserve, stale/unknown, or already at 0%", () => {
    const at15 = row([
      { id: "seven_day", label: "Weekly", percentRemaining: 15, resetsAtMs: NOW + DAY },
    ]);
    expect(reserveHoldOf(at15, undefined, NOW)).toBeUndefined();
    expect(reserveHoldOf(at15, 10, NOW)).toBeUndefined();
    expect(reserveHoldOf({ ...at15, stale: true }, 20, NOW)).toBeUndefined();
    expect(
      reserveHoldOf(
        row([{ id: "seven_day", label: "Weekly", percentRemaining: 0, resetsAtMs: NOW + DAY }]),
        20,
        NOW,
      ),
    ).toBeUndefined();
  });

  it("triggers at or below reserve and reports the latest reset across windows at/below reserve", () => {
    const multi = row([
      { id: "five_hour", label: "Session", percentRemaining: 10, resetsAtMs: NOW + 2 * HOUR },
      { id: "seven_day", label: "Weekly", percentRemaining: 18, resetsAtMs: NOW + 3 * DAY },
    ]);
    // Both windows are <= 20%, so crew waits until the 3-day window resets.
    expect(reserveHoldOf(multi, 20, NOW)).toEqual({
      reservePercent: 20,
      resetsAt: NOW + 3 * DAY,
    });
    // At 15% reserve, only the 5-hour window (10%) is <= 15%, so crew resumes in 2h.
    expect(reserveHoldOf(multi, 15, NOW)).toEqual({
      reservePercent: 15,
      resetsAt: NOW + 2 * HOUR,
    });
  });

  it("projects only active windows at/below reserve to 0% for crew while stripping credits and ignoring expired windows", () => {
    const withExpired = row(
      [
        { id: "five_hour", label: "Session", percentRemaining: 5, resetsAtMs: NOW - HOUR },
        { id: "seven_day", label: "Weekly", percentRemaining: 15, resetsAtMs: NOW + 2 * DAY },
      ],
      { keepGoingOnCredits: true, credits: { state: "available" } },
    );
    const projected = applyCrewReserveToRow(withExpired, 20, NOW);
    expect(projected.reserved).toBe(true);
    expect(projected.row.keepGoingOnCredits).toBeUndefined();
    // Expired 5h window is NOT forced to 0; active 7d window IS forced to 0 with its reset intact.
    expect(projected.row.windows[0]?.percentRemaining).toBe(5);
    expect(projected.row.windows[1]).toMatchObject({
      id: "seven_day",
      percentRemaining: 0,
      resetsAtMs: NOW + 2 * DAY,
    });
  });

  it("still enforces the reserve at 0% when keepGoingOnCredits would otherwise unblock crew onto paid credits", () => {
    const atZeroWithCredits = row(
      [{ id: "seven_day", label: "Weekly", percentRemaining: 0, resetsAtMs: NOW + DAY }],
      {
        provider: "claude",
        keepGoingOnCredits: true,
        credits: { state: "available" },
      },
    );
    expect(reserveHoldOf(atZeroWithCredits, 20, NOW)).toEqual({
      reservePercent: 20,
      resetsAt: NOW + DAY,
    });
    const projected = applyCrewReserveToRow(atZeroWithCredits, 20, NOW);
    expect(projected.reserved).toBe(true);
    expect(projected.row.keepGoingOnCredits).toBeUndefined();

    // Without credits continuation, 0% stays genuine exhaustion (not a reserve hold).
    const atZeroNoCredits = row(
      [{ id: "seven_day", label: "Weekly", percentRemaining: 0, resetsAtMs: NOW + DAY }],
      { provider: "claude" },
    );
    expect(reserveHoldOf(atZeroNoCredits, 20, NOW)).toBeUndefined();
    expect(applyCrewReserveToRow(atZeroNoCredits, 20, NOW).reserved).toBe(false);
  });

  it("detects per-model scope reserves via reservedScopes and anyScopeReserved", () => {
    const modelScoped = row(
      [
        { id: "seven_day", label: "Weekly", percentRemaining: 80, resetsAtMs: NOW + DAY },
        {
          id: "seven_day_opus",
          label: "Weekly Opus",
          percentRemaining: 10,
          resetsAtMs: NOW + 2 * HOUR,
        },
      ],
      { provider: "claude" },
    );
    expect(anyScopeReserved(modelScoped, 20, NOW)).toBe(true);
    expect(reservedScopes(modelScoped, 20, NOW)).toEqual([
      ["all_models", false],
      ["model:opus", true],
    ]);
  });
});

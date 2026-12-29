import type { AccountView } from "@shared/accounts";
import { ANTIGRAVITY_PROVIDER_ID } from "@shared/antigravity";
import { CLAUDE_PROVIDER_ID } from "@shared/providers";
import type { QuotaProviderView } from "@shared/quota";
import { describe, expect, it } from "vitest";
import { choiceOver } from "../../../tests/helpers/accountSelectors";
import { effectiveFromProvider, limitingResetOf } from "../quota/catalog";
import { computerPool, heldReadings } from "./computerPool";

const NOW = Date.parse("2026-12-25T14:00:00Z");
const SHORT_RESET = NOW + 2 * 60 * 60 * 1000 + 40 * 60 * 1000;
const WEEKLY_RESET = NOW + 5 * 24 * 60 * 60 * 1000;

function account(overrides: Partial<AccountView> = {}): AccountView {
  return {
    id: "acct-ag",
    label: "Antigravity",
    providerId: ANTIGRAVITY_PROVIDER_ID,
    kind: "subscription_oauth",
    enabled: true,
    connected: true,
    pinned: true,
    createdAt: 1,
    ...overrides,
  };
}

describe("per-model holds laid into routing readings", () => {
  it("marks only the held model spent with its reset while leaving sibling groups and prefix-similar ids untouched", () => {
    const ag = account({
      modelHolds: [
        { model: "gemini-4-carbon", since: NOW - 1_000, resetsAt: SHORT_RESET, limit: "Gemini" },
      ],
    });
    const reading: QuotaProviderView = {
      provider: "antigravity",
      label: "Antigravity",
      accountId: ag.id,
      accountLabel: ag.label,
      status: "ok",
      stale: false,
      windows: [
        {
          id: "model:gemini:7d",
          label: "weekly (Gemini)",
          percentRemaining: 42,
          resetsAtMs: WEEKLY_RESET,
        },
        {
          id: "model:claude+gpt:7d",
          label: "weekly (Claude, GPT)",
          percentRemaining: 80,
          resetsAtMs: WEEKLY_RESET,
        },
      ],
    };
    const [laid] = heldReadings([reading], [ag], NOW);
    if (!laid) throw new Error("expected laid reading");
    expect(effectiveFromProvider(laid, NOW, "gemini-4-carbon").effectivePercentRemaining).toBe(0);
    expect(limitingResetOf(laid, NOW, "gemini-4-carbon")).toBe(SHORT_RESET);
    // Sibling model group keeps its own reading.
    expect(effectiveFromProvider(laid, NOW, "claude-sonnet-4-6").effectivePercentRemaining).toBe(
      80,
    );
    // Exact model match: a prefix-similar model not in modelHolds keeps the group's weekly reading.
    expect(effectiveFromProvider(laid, NOW, "gemini-4-carbon-lite").effectivePercentRemaining).toBe(
      42,
    );
  });

  it("keeps the later weekly reset when both the weekly meter and a shorter model hold are at 0%", () => {
    const ag = account({
      modelHolds: [
        { model: "gemini-4-carbon", since: NOW - 1_000, resetsAt: SHORT_RESET, limit: "Gemini" },
      ],
    });
    const reading: QuotaProviderView = {
      provider: "antigravity",
      label: "Antigravity",
      accountId: ag.id,
      accountLabel: ag.label,
      status: "ok",
      stale: false,
      windows: [
        {
          id: "model:gemini:7d",
          label: "weekly (Gemini)",
          percentRemaining: 0,
          resetsAtMs: WEEKLY_RESET,
        },
      ],
    };
    const [laid] = heldReadings([reading], [ag], NOW);
    if (!laid) throw new Error("expected laid reading");
    expect(effectiveFromProvider(laid, NOW, "gemini-4-carbon").effectivePercentRemaining).toBe(0);
    expect(limitingResetOf(laid, NOW, "gemini-4-carbon")).toBe(WEEKLY_RESET);
  });

  it("creates a row when no reading exists yet, marking only the held model spent and leaving other models unknown", () => {
    const ag = account({
      modelHolds: [
        { model: "gemini-4-carbon", since: NOW - 1_000, resetsAt: SHORT_RESET, limit: "Gemini" },
      ],
    });
    const [laid] = heldReadings([], [ag], NOW);
    if (!laid) throw new Error("expected laid reading");
    expect(effectiveFromProvider(laid, NOW, "gemini-4-carbon").effectivePercentRemaining).toBe(0);
    expect(limitingResetOf(laid, NOW, "gemini-4-carbon")).toBe(SHORT_RESET);
    expect(effectiveFromProvider(laid, NOW, "claude-sonnet-4-6").effectivePercentRemaining).toBe(
      undefined,
    );
  });

  it("does not mark a held credits-only model as keeping going on credits", () => {
    const claude = account({
      id: "acct-claude",
      label: "Claude",
      providerId: CLAUDE_PROVIDER_ID,
      keepGoingOnCredits: true,
      modelHolds: [{ model: "claude-fable-5", since: NOW - 1_000, resetsAt: SHORT_RESET }],
    });
    const reading: QuotaProviderView = {
      provider: "claude",
      label: "Claude",
      accountId: claude.id,
      accountLabel: claude.label,
      status: "ok",
      stale: false,
      keepGoingOnCredits: true,
      credits: { state: "available" },
      windows: [
        { id: "seven_day", label: "weekly", percentRemaining: 75, resetsAtMs: WEEKLY_RESET },
      ],
    };
    const [laid] = heldReadings([reading], [claude], NOW);
    const fable = effectiveFromProvider(laid, NOW, "claude-fable-5");
    expect(fable.effectivePercentRemaining).toBe(0);
    expect(fable.onCredits).toBeUndefined();
    expect(effectiveFromProvider(laid, NOW, "claude-opus-4-6").effectivePercentRemaining).toBe(75);
  });

  it("ignores expired model holds and applies standing ones identically on a work computer's pool", () => {
    const ag = account({
      modelHolds: [
        { model: "gemini-4-carbon", since: NOW - 10_000, resetsAt: NOW - 1 },
        { model: "gemini-4-neon", since: NOW - 1_000, resetsAt: SHORT_RESET, limit: "Gemini" },
      ],
    });
    const signIns = {
      providers: [],
      accounts: [ag],
      quota: {
        generatedAt: new Date(NOW).toISOString(),
        fetchedAt: NOW,
        providers: [
          {
            provider: "antigravity",
            label: "Antigravity",
            accountId: ag.id,
            accountLabel: ag.label,
            status: "ok" as const,
            stale: false,
            windows: [
              {
                id: "model:gemini:7d",
                label: "weekly (Gemini)",
                percentRemaining: 42,
                resetsAtMs: WEEKLY_RESET,
              },
            ],
          },
        ],
      },
      served: [
        {
          accountId: ag.id,
          models: [
            { provider: ANTIGRAVITY_PROVIDER_ID, id: "gemini-4-carbon" },
            { provider: ANTIGRAVITY_PROVIDER_ID, id: "gemini-4-neon" },
          ],
        },
      ],
    };
    const pool = computerPool(
      "Linux box",
      signIns,
      [
        { provider: ANTIGRAVITY_PROVIDER_ID, id: "gemini-4-carbon", name: "Gemini 4 Carbon" },
        { provider: ANTIGRAVITY_PROVIDER_ID, id: "gemini-4-neon", name: "Gemini 4 Neon" },
      ],
      NOW,
      choiceOver("linux-box", signIns, () => NOW),
    );
    expect(pool.catalog.find((m) => m.id === "gemini-4-carbon")?.effectivePercentRemaining).toBe(
      42,
    );
    expect(pool.catalog.find((m) => m.id === "gemini-4-neon")?.effectivePercentRemaining).toBe(0);
  });

  it("keeps keepGoingOnCredits off for a held model even when a longer 0% model window wins the reset", () => {
    const claude = account({
      id: "acct-claude",
      label: "Claude",
      providerId: CLAUDE_PROVIDER_ID,
      modelHolds: [
        { model: "claude-opus-5-5", since: NOW - 1_000, resetsAt: SHORT_RESET, limit: "Opus" },
      ],
    });
    const reading: QuotaProviderView = {
      provider: "claude",
      label: "Claude",
      accountId: claude.id,
      accountLabel: claude.label,
      status: "ok",
      stale: false,
      keepGoingOnCredits: true,
      credits: { state: "available" },
      windows: [
        { id: "seven_day", label: "Weekly", percentRemaining: 60, resetsAtMs: WEEKLY_RESET },
        {
          id: "seven_day_opus",
          label: "Weekly (Opus)",
          percentRemaining: 0,
          resetsAtMs: WEEKLY_RESET,
        },
      ],
    };
    const [laid] = heldReadings([reading], [claude], NOW);
    if (!laid) throw new Error("expected laid reading");
    const opus = effectiveFromProvider(laid, NOW, "claude-opus-5-5");
    expect(opus.effectivePercentRemaining).toBe(0);
    expect(opus.onCredits).toBeUndefined();
    expect(limitingResetOf(laid, NOW, "claude-opus-5-5")).toBe(WEEKLY_RESET);
  });
});

import type { QuotaProviderView } from "@shared/quota";
import { describe, expect, it } from "vitest";
import { PushedQuotaStore } from "../quota/pushedQuota";
import { ownAllowance } from "./ownAccounts";

const NOW = 1_000_000;

/** One computer's allowance side with what its sessions said kept in memory, as a computer that runs work keeps it. */
function wordsHere() {
  const store = {
    vault: { servesOnCredits: () => false },
  } as unknown as Parameters<typeof ownAllowance>[0];
  const allowance = ownAllowance(
    store,
    {
      access: async () => undefined,
      configDir: () => "/nowhere",
      keychain: { read: async () => undefined } as never,
      mayAsk: false,
    },
    () => NOW,
  );
  return allowance.pushedWords(new PushedQuotaStore());
}

// INF-8661's disagreement 18, settled by INF-8738: the Claude client on a
// computer that runs work pushes plan-window readings the home acts on at
// once for its own accounts; there, a refusal moves the allowance now too.
describe("a computer hearing its Claude client's plan windows", () => {
  it("reads its allowance again each time a window starts or stops refusing, and not for a model that needs usage credits", () => {
    const reads: string[] = [];
    const words = wordsHere();
    const heard = (accountId: string, reading: Parameters<typeof words.rateLimit>[1]) =>
      words.rateLimit(accountId, reading, () => reads.push("pushed"));

    heard("acct-1", { status: "allowed", windowId: "five_hour", utilization: 0.4 });
    heard("acct-1", { status: "rejected", windowId: "five_hour", resetsAt: 1_800_000 });
    heard("acct-1", { status: "rejected", windowId: "five_hour", resetsAt: 1_800_000 });
    heard("acct-2", {
      status: "rejected",
      windowId: "five_hour",
      errorCode: "credits_required",
    });
    heard("acct-1", { status: "allowed", windowId: "five_hour", utilization: 0.1 });
    heard("acct-1", { status: "rejected" });

    // acct-1 refused once, then served again; nothing else moved a window.
    expect(reads).toEqual(["pushed", "pushed"]);
  });

  // INF-11370 (gap 6 of INF-11366's plan): a work computer's own reading
  // carries a session's refusal, as the home's own does.
  it("lays a refused window over its own reading at no room until its reset", () => {
    const words = wordsHere();
    words.rateLimit(
      "acct-1",
      { status: "rejected", windowId: "five_hour", resetsAt: NOW + 3_600_000 },
      () => {},
    );
    const sensed: QuotaProviderView = {
      provider: "claude",
      label: "Claude",
      accountId: "acct-1",
      status: "ok",
      windows: [
        { id: "five_hour", label: "5h", percentRemaining: 40, resetsAtMs: NOW + 3_600_000 },
      ],
    } as QuotaProviderView;

    const laid = words.overlay(sensed, NOW);

    expect(laid.windows.find((window) => window.id === "five_hour")?.percentRemaining).toBe(0);

    words.refusalEnded("acct-1");
    expect(
      words.overlay(sensed, NOW).windows.find((window) => window.id === "five_hour")
        ?.percentRemaining,
    ).toBe(40);
  });

  // Issue #3412: model-only credit refusals carrying a credit/extra-usage
  // errorCode or utilization < 1 must not zero the plan window, while full-window
  // or generic plan-limit refusals still zero it.
  it("does not zero the plan window for credit error codes or under-full rejected readings, and still zeroes for full or generic plan-limit refusals", () => {
    const sensed: QuotaProviderView = {
      provider: "claude",
      label: "Claude",
      accountId: "acct-1",
      status: "ok",
      windows: [
        { id: "five_hour", label: "5h", percentRemaining: 70, resetsAtMs: NOW + 3_600_000 },
      ],
    } as QuotaProviderView;

    for (const reading of [
      {
        status: "rejected" as const,
        windowId: "five_hour",
        resetsAt: NOW + 3_600_000,
        errorCode: "extra_usage_required",
      },
      {
        status: "rejected" as const,
        windowId: "five_hour",
        resetsAt: NOW + 3_600_000,
        errorCode: "overage_required",
      },
      {
        status: "rejected" as const,
        windowId: "five_hour",
        resetsAt: NOW + 3_600_000,
        utilization: 0.3,
      },
    ]) {
      const reads: string[] = [];
      const words = wordsHere();
      words.rateLimit("acct-1", reading, () => reads.push("pushed"));
      expect(reads).toEqual([]);
      expect(
        words.overlay(sensed, NOW).windows.find((window) => window.id === "five_hour")
          ?.percentRemaining,
      ).toBe(70);
    }

    // Controls: full-window (utilization: 1) and generic non-credit errorCode
    // without utilization still zero the meter and trigger a refresh.
    for (const accountWide of [
      {
        status: "rejected" as const,
        windowId: "five_hour",
        resetsAt: NOW + 3_600_000,
        utilization: 1,
        overageStatus: "rejected" as const,
        overageDisabledReason: "out_of_credits",
      },
      {
        status: "rejected" as const,
        windowId: "five_hour",
        resetsAt: NOW + 3_600_000,
        errorCode: "plan_limit_exceeded",
      },
    ]) {
      const full = wordsHere();
      const fullReads: string[] = [];
      full.rateLimit("acct-1", accountWide, () => fullReads.push("pushed"));
      expect(fullReads).toEqual(["pushed"]);
      expect(
        full.overlay(sensed, NOW).windows.find((window) => window.id === "five_hour")
          ?.percentRemaining,
      ).toBe(0);
    }
  });
});

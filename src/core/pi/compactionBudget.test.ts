import type { AgentSession, SessionEntry } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { SESSION_COMPACTION, summaryCompaction } from "../session/compaction";
import {
  awaitingPostSummaryReading,
  budgetCustomCompaction,
  measuredPostSummaryTokens,
} from "./compactionBudget";

const RESERVE = 16_384;
const KEEP_RECENT = 20_000;

function assistantEntry(
  input: number,
  extra: {
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    stopReason?: string;
    provider?: string;
    model?: string;
  } = {},
): SessionEntry {
  return {
    type: "message",
    message: {
      role: "assistant",
      stopReason: extra.stopReason ?? "stop",
      provider: extra.provider ?? "opencode-go",
      model: extra.model ?? "claude-haiku-5-5",
      usage: {
        input,
        output: extra.output ?? 200,
        cacheRead: extra.cacheRead ?? 0,
        cacheWrite: extra.cacheWrite ?? 0,
        totalTokens:
          input + (extra.output ?? 200) + (extra.cacheRead ?? 0) + (extra.cacheWrite ?? 0),
      },
    },
  } as unknown as SessionEntry;
}

function compactionEntry(): SessionEntry {
  return {
    type: "compaction",
    id: "c1",
    summary: "Summary",
    firstKeptEntryId: "k1",
    tokensBefore: 90_000,
  } as unknown as SessionEntry;
}

function stubSession(
  options: {
    branch?: SessionEntry[];
    tiers?: number[];
    contextWindow?: number;
    provider?: string;
    modelId?: string;
    systemPrompt?: string;
  } = {},
) {
  let appliedReserve: number | undefined;
  const session = {
    model: {
      provider: options.provider ?? "opencode-go",
      id: options.modelId ?? "claude-haiku-5-5",
      contextWindow: options.contextWindow ?? 500_000,
      maxTokens: 8_192,
      cost: {
        input: 1,
        output: 5,
        cacheRead: 0.1,
        cacheWrite: 1.25,
        tiers: (options.tiers ?? [100_000]).map((inputTokensAbove) => ({
          inputTokensAbove,
          input: 2,
          output: 10,
          cacheRead: 0.2,
          cacheWrite: 2.5,
        })),
      },
    },
    systemPrompt: options.systemPrompt ?? "x".repeat(40_000),
    agent: { state: { tools: [] } },
    sessionManager: {
      getBranch: () => options.branch ?? [],
    },
    settingsManager: {
      getCompactionKeepRecentTokens: () => KEEP_RECENT,
      applyOverrides: (overrides: { compaction?: { reserveTokens?: number } }) => {
        appliedReserve = overrides.compaction?.reserveTokens;
      },
    },
  } as unknown as AgentSession;
  return {
    session,
    model: session.model as NonNullable<AgentSession["model"]>,
    trigger: () =>
      appliedReserve === undefined
        ? undefined
        : (options.contextWindow ?? 500_000) - appliedReserve,
  };
}

describe("compactionBudget measured post-summary price step guard (#3461)", () => {
  it("uses the 100,000 price step before any summary when the estimate fits", () => {
    const { session, trigger } = stubSession();
    budgetCustomCompaction(session, SESSION_COMPACTION, { maxTokens: undefined }, RESERVE);
    expect(trigger()).toBe(100_000 - RESERVE);
  });

  it("skips the 100,000 price step when the first post-summary reply measures 108,000 tokens", () => {
    const { session, trigger } = stubSession({
      branch: [compactionEntry(), assistantEntry(108_000)],
    });
    budgetCustomCompaction(session, SESSION_COMPACTION, { maxTokens: undefined }, RESERVE);
    expect(trigger()).toBe(300_000);
  });

  it("moves to the next usable price step when one exists above the measured post-summary size", () => {
    const { session, trigger } = stubSession({
      tiers: [100_000, 200_000],
      branch: [compactionEntry(), assistantEntry(108_000)],
    });
    budgetCustomCompaction(session, SESSION_COMPACTION, { maxTokens: undefined }, RESERVE);
    expect(trigger()).toBe(200_000 - RESERVE);
  });

  it("skips a price step when the post-summary reply leaves less than one reserve below the trigger, and keeps it when room remains", () => {
    // Trigger is 100_000 - 16_384 = 83_616; boundary is 83_616 - 16_384 = 67_232.
    const atBoundary = stubSession({
      branch: [compactionEntry(), assistantEntry(67_232)],
    });
    budgetCustomCompaction(
      atBoundary.session,
      SESSION_COMPACTION,
      { maxTokens: undefined },
      RESERVE,
    );
    expect(atBoundary.trigger()).toBe(300_000);

    const belowBoundary = stubSession({
      branch: [compactionEntry(), assistantEntry(67_231)],
    });
    budgetCustomCompaction(
      belowBoundary.session,
      SESSION_COMPACTION,
      { maxTokens: undefined },
      RESERVE,
    );
    expect(belowBoundary.trigger()).toBe(100_000 - RESERVE);
  });

  it("uses only the first completed reply after a summary, skipping errors and aborts and ignoring output and later growth", () => {
    const { session, model } = stubSession({
      branch: [
        compactionEntry(),
        assistantEntry(0, { stopReason: "error" }),
        assistantEntry(120_000, { stopReason: "aborted" }),
        assistantEntry(45_000, { cacheRead: 5_000, output: 30_000 }),
        assistantEntry(140_000),
      ],
    });
    // Counts input + cacheRead + cacheWrite (50_000), not output (30_000) and not later turn (140_000).
    expect(measuredPostSummaryTokens(session, model)).toBe(50_000);
    expect(awaitingPostSummaryReading(session)).toBe(false);
  });

  it("stops the post-summary scan at a completed reply from another model so failover growth is never mistaken for the floor", () => {
    const { session, model, trigger } = stubSession({
      branch: [
        compactionEntry(),
        assistantEntry(45_000, { model: "claude-sonnet-5" }),
        assistantEntry(150_000, { model: "claude-sonnet-5" }),
        assistantEntry(155_000),
      ],
    });
    expect(measuredPostSummaryTokens(session, model)).toBeUndefined();
    expect(awaitingPostSummaryReading(session)).toBe(false);
    budgetCustomCompaction(session, SESSION_COMPACTION, { maxTokens: undefined }, RESERVE);
    expect(trigger()).toBe(100_000 - RESERVE);
  });

  it("handles partial provider usage fields without producing NaN", () => {
    const partialEntry = {
      type: "message",
      message: {
        role: "assistant",
        stopReason: "stop",
        provider: "opencode-go",
        model: "claude-haiku-5-5",
        usage: { input: 52_000 },
      },
    } as unknown as SessionEntry;
    const { session, model } = stubSession({
      branch: [compactionEntry(), partialEntry],
    });
    expect(measuredPostSummaryTokens(session, model)).toBe(52_000);
  });

  it("keeps the prior post-summary measurement while a newer summary awaits its first reply, then updates on that reply", () => {
    const waiting = stubSession({
      branch: [compactionEntry(), assistantEntry(108_000), compactionEntry()],
    });
    expect(measuredPostSummaryTokens(waiting.session, waiting.model)).toBe(108_000);
    expect(awaitingPostSummaryReading(waiting.session)).toBe(true);

    const smaller = stubSession({
      branch: [
        compactionEntry(),
        assistantEntry(108_000),
        compactionEntry(),
        assistantEntry(42_000),
      ],
    });
    expect(measuredPostSummaryTokens(smaller.session, smaller.model)).toBe(42_000);
    expect(awaitingPostSummaryReading(smaller.session)).toBe(false);
  });

  it("leaves a fixed user summary point, model limit, and Copilot unchanged", () => {
    const fixed = stubSession({
      branch: [compactionEntry(), assistantEntry(108_000)],
    });
    budgetCustomCompaction(
      fixed.session,
      summaryCompaction(150_000),
      { maxTokens: undefined },
      RESERVE,
    );
    expect(fixed.trigger()).toBe(150_000);

    const modelLimit = stubSession({
      branch: [compactionEntry(), assistantEntry(108_000)],
    });
    budgetCustomCompaction(
      modelLimit.session,
      summaryCompaction("model"),
      { maxTokens: undefined },
      RESERVE,
    );
    expect(modelLimit.trigger()).toBe(500_000 - RESERVE);

    const copilot = stubSession({
      provider: "github-copilot",
      branch: [compactionEntry(), assistantEntry(42_000)],
    });
    budgetCustomCompaction(copilot.session, SESSION_COMPACTION, { maxTokens: undefined }, RESERVE);
    expect(copilot.trigger()).toBe(300_000);
    expect(awaitingPostSummaryReading(copilot.session)).toBe(false);
  });
});

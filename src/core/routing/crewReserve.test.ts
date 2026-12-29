import type { AccountView } from "@shared/accounts";
import type { QuotaProviderView, QuotaSnapshotView } from "@shared/quota";
import type { ComputerSignIns } from "@shared/signIns";
import { describe, expect, it } from "vitest";
import { choiceOver } from "../../../tests/helpers/accountSelectors";
import { SpentStart, spentStartCard } from "../orchestrator/spentStarts";
import { type AccountPool, AccountSelector } from "./accountRouter";
import { computerPool, heldReadings } from "./computerPool";
import { spentAllowanceOf } from "./spentAllowance";

const NOW = Date.UTC(2026, 11, 29, 12, 0, 0);
const HOUR = 3_600_000;

function makePool(
  accounts: { id: string; providerId: string; label: string; reserve?: number }[],
  pinned?: string,
): AccountPool {
  return {
    list: (providerId) =>
      accounts
        .filter((a) => !providerId || a.providerId === providerId)
        .map((a) => ({ id: a.id, providerId: a.providerId, label: a.label, enabled: true })),
    pinnedAccount: () => pinned,
    connectedSync: () => true,
    withheldReason: () => undefined,
    markSelected: () => {},
    crewReserve: (id) => accounts.find((a) => a.id === id)?.reserve,
  };
}

function makeSnapshot(
  entries: {
    id: string;
    provider: QuotaProviderView["provider"];
    pct: number;
    resetsAt?: number;
  }[],
): QuotaSnapshotView {
  return {
    generatedAt: new Date(NOW).toISOString(),
    fetchedAt: NOW,
    providers: entries.map((entry) => ({
      provider: entry.provider,
      label: entry.provider === "codex" ? "Codex" : "Claude",
      accountId: entry.id,
      accountLabel: entry.id,
      status: "ok",
      stale: false,
      measuredAt: NOW,
      windows: [
        {
          id: "seven_day",
          label: "Weekly",
          percentRemaining: entry.pct,
          resetsAtMs: entry.resetsAt ?? NOW + 2 * HOUR,
        },
      ],
    })),
  };
}

describe("AccountSelector first-mate reserve (#1167)", () => {
  const decisions = {
    recordAccount: () => 0,
    latestRouting: () => undefined,
  };

  it("changes nothing when reserve is unset (default)", async () => {
    const selector = new AccountSelector({
      pool: makePool([{ id: "flag", providerId: "openai-codex", label: "First Mate Codex" }]),
      quota: { latest: () => makeSnapshot([{ id: "flag", provider: "codex", pct: 10 }]) },
      flagshipAccountId: () => "flag",
      decisions,
      now: () => NOW,
    });
    const pick = await selector.pickForSpawn("t1", "openai-codex", { model: "gpt-5.4" });
    expect(pick.accountId).toBe("flag");
  });

  it("skips a reserved account for crew (even when pinned or alone), shifts crew to a sibling, and never blocks non-crew/first mate", async () => {
    const recorded: { accountId: string | null; reasons: readonly string[] }[] = [];
    const selector = new AccountSelector({
      pool: makePool(
        [
          { id: "flag", providerId: "openai-codex", label: "First Mate Codex", reserve: 20 },
          { id: "crew", providerId: "openai-codex", label: "Crew Codex" },
        ],
        "flag",
      ),
      quota: {
        latest: () =>
          makeSnapshot([
            { id: "flag", provider: "codex", pct: 18 },
            { id: "crew", provider: "codex", pct: 60 },
          ]),
      },
      flagshipAccountId: () => "flag",
      decisions: {
        recordAccount: (entry) =>
          recorded.push({ accountId: entry.accountId, reasons: entry.reasons }),
        latestRouting: () => undefined,
      },
      now: () => NOW,
    });

    // Crew skips pinned flagship account at 18% <= 20% reserve and picks sibling "crew".
    const crewPick = await selector.pickForSpawn("t1", "openai-codex", { model: "gpt-5.4" });
    crewPick.record();
    expect(crewPick.accountId).toBe("crew");
    expect(recorded.at(-1)?.reasons.join("\n")).toContain("20% reserve for the first mate");

    // Non-crew pick (crew === undefined) is NOT blocked by crew reserve and uses pinned "flag".
    const nonCrewPick = await selector.pickForSpawn("fm", "openai-codex");
    expect(nonCrewPick.accountId).toBe("flag");

    // When the reserved account is the ONLY account of that provider, crew gets undefined.
    const solo = new AccountSelector({
      pool: makePool([
        { id: "flag", providerId: "openai-codex", label: "First Mate Codex", reserve: 20 },
      ]),
      quota: { latest: () => makeSnapshot([{ id: "flag", provider: "codex", pct: 15 }]) },
      flagshipAccountId: () => "flag",
      decisions,
      now: () => NOW,
    });
    expect(
      (await solo.pickForSpawn("t2", "openai-codex", { model: "gpt-5.4" })).accountId,
    ).toBeUndefined();
    expect(solo.crewAccount("openai-codex", "gpt-5.4")).toBeUndefined();
    // Run-out failover never moves a crew task onto a reserved account either.
    expect(solo.runOutTarget("openai-codex", "other", "gpt-5.4", null)).toBeUndefined();
    // Once allowance rises above the reserve (e.g. after reset), crew uses it again.
    const afterReset = new AccountSelector({
      pool: makePool([
        { id: "flag", providerId: "openai-codex", label: "First Mate Codex", reserve: 20 },
      ]),
      quota: { latest: () => makeSnapshot([{ id: "flag", provider: "codex", pct: 95 }]) },
      flagshipAccountId: () => "flag",
      decisions,
      now: () => NOW,
    });
    expect(
      (await afterReset.pickForSpawn("t3", "openai-codex", { model: "gpt-5.4" })).accountId,
    ).toBe("flag");
  });

  it("projects reserved accounts as 0% for crew catalog via heldReadings and names the reserve and reset on SpentStart cards", () => {
    const resetsAt = NOW + 2 * HOUR;
    const raw = makeSnapshot([{ id: "flag", provider: "codex", pct: 15, resetsAt }]).providers;
    const view: AccountView = {
      id: "flag",
      providerId: "openai-codex",
      kind: "subscription_oauth",
      label: "First Mate Codex",
      enabled: true,
      connected: true,
      pinned: true,
      crewReservePercent: 20,
      createdAt: NOW - HOUR,
    };
    const laid = heldReadings(raw, [view], NOW);
    expect(laid[0]?.windows[0]).toMatchObject({ percentRemaining: 0, resetsAtMs: resetsAt });

    const spent = spentAllowanceOf(
      ["openai-codex"],
      [
        {
          provider: "openai-codex",
          id: "gpt-5.4",
          label: "GPT-5.4",
          effectivePercentRemaining: 0,
          resetsAtMs: resetsAt,
        },
      ],
      [{ provider: "openai-codex", id: "gpt-5.4" }],
      laid,
      undefined,
      { "openai-codex": 20 },
    );
    expect(spent?.reserves).toEqual({ "openai-codex": 20 });
    expect(spent?.resetsAt).toBe(resetsAt);

    const card = spentStartCard(
      {
        deviceId: "local",
        who: "This computer",
        where: "this computer",
        bucket: "high",
        spent: spent as NonNullable<typeof spent>,
      },
      ["T-1 Build feature"],
      NOW,
    );
    expect(card.body).toContain("20% reserve");
    expect(card.body).toContain("It resets at");

    // Single reserved provider message does not repeat the reserve phrase twice.
    const singleErr = new SpentStart({
      deviceId: "local",
      who: "This computer",
      where: "this computer",
      bucket: "high",
      spent: spent as NonNullable<typeof spent>,
    });
    expect(singleErr.message.match(/reserve/g)).toHaveLength(1);

    // Mixed spent + reserved providers: lead says spent, suffix names only the reserved provider.
    const mixedErr = new SpentStart({
      deviceId: "local",
      who: "This computer",
      where: "this computer",
      bucket: "high",
      spent: {
        providers: ["anthropic-claude", "openai-codex"],
        resetsAt,
        room: [],
        withRoom: [],
        reserves: { "openai-codex": 20 },
      },
    });
    expect(mixedErr.message).toContain("allowance for hard tasks is spent");
    expect(mixedErr.message).toContain("Codex is held back at your first mate's 20% reserve");
    expect(mixedErr.message).not.toContain("Claude is held back");
  });

  it("blocks crew at 0% when keepGoingOnCredits is active and invalidates servingState on model-scope reserve crossings", async () => {
    const resetsAt = NOW + 2 * HOUR;
    const atZeroCredits: QuotaSnapshotView = {
      generatedAt: new Date(NOW).toISOString(),
      fetchedAt: NOW,
      providers: [
        {
          provider: "claude",
          label: "Claude",
          accountId: "flag",
          accountLabel: "flag",
          status: "ok",
          stale: false,
          measuredAt: NOW,
          keepGoingOnCredits: true,
          credits: { state: "available" },
          windows: [
            { id: "seven_day", label: "Weekly", percentRemaining: 0, resetsAtMs: resetsAt },
          ],
        },
      ],
    };
    const blocked = new AccountSelector({
      pool: makePool([
        { id: "flag", providerId: "anthropic-claude", label: "Flagship", reserve: 20 },
      ]),
      quota: { latest: () => atZeroCredits },
      flagshipAccountId: () => "flag",
      decisions,
      now: () => NOW,
    });
    expect(
      (await blocked.pickForSpawn("t-zero", "anthropic-claude", { model: "claude-opus-5-5" }))
        .accountId,
    ).toBeUndefined();

    // servingState invalidates when a per-model window (seven_day_opus) crosses the reserve while seven_day stays 80%.
    let opusLeft = 40;
    const scopedSelector = new AccountSelector({
      pool: makePool([
        { id: "flag", providerId: "anthropic-claude", label: "Flagship", reserve: 20 },
      ]),
      quota: {
        latest: () => ({
          generatedAt: new Date(NOW).toISOString(),
          fetchedAt: NOW,
          providers: [
            {
              provider: "claude",
              label: "Claude",
              accountId: "flag",
              accountLabel: "flag",
              status: "ok",
              stale: false,
              measuredAt: NOW,
              windows: [
                { id: "seven_day", label: "Weekly", percentRemaining: 80, resetsAtMs: resetsAt },
                {
                  id: "seven_day_opus",
                  label: "Opus",
                  percentRemaining: opusLeft,
                  resetsAtMs: resetsAt,
                },
              ],
            },
          ],
        }),
      },
      flagshipAccountId: () => "flag",
      decisions,
      now: () => NOW,
    });
    const before = scopedSelector.servingState();
    opusLeft = 10;
    const after = scopedSelector.servingState();
    expect(after).not.toBe(before);
  });

  it("populates reservedProviders on remote work-computer pools so SpentStart carries reserve wording", async () => {
    const resetsAt = NOW + 2 * HOUR;
    const codexAccount: AccountView = {
      id: "remote-codex",
      label: "Work Codex",
      providerId: "openai-codex",
      kind: "subscription_oauth",
      enabled: true,
      connected: true,
      pinned: true,
      createdAt: 1,
      crewReservePercent: 20,
    };
    const signIns: ComputerSignIns = {
      providers: [],
      accounts: [codexAccount],
      quota: {
        generatedAt: new Date(NOW).toISOString(),
        fetchedAt: NOW,
        providers: [
          {
            provider: "codex",
            label: "Codex",
            accountId: codexAccount.id,
            accountLabel: codexAccount.label,
            status: "ok",
            stale: false,
            measuredAt: NOW,
            windows: [
              { id: "seven_day", label: "Weekly", percentRemaining: 15, resetsAtMs: resetsAt },
            ],
          },
        ],
      },
      served: [
        {
          accountId: codexAccount.id,
          models: [{ provider: "openai-codex", id: "gpt-5.4" }],
        },
      ],
    };
    const pool = computerPool(
      "Linux box",
      signIns,
      [{ provider: "openai-codex", id: "gpt-5.4", name: "GPT-5.4" }],
      NOW,
      choiceOver("linux-box", signIns, () => NOW),
    );
    expect(pool.reservedProviders).toEqual({ "openai-codex": 20 });

    const { freshDatabase } = await import("../../../tests/helpers/database");
    const { SettingsStore } = await import("../storage/settingsStore");
    const { DecisionStore } = await import("../storage/decisionStore");
    const { Router } = await import("./router");
    const db = freshDatabase();
    const settings = new SettingsStore(db);
    const router = new Router({
      quota: {
        snapshot: () => undefined,
        refresh: async () => undefined,
      } as unknown as ConstructorParameters<typeof Router>[0]["quota"],
      settings,
      decisions: new DecisionStore(db),
      availableModels: () => [],
    });
    const prepared = await router.prepare({ pool: { ...pool, deviceId: "linux-box" } });
    const preview = router.preview(
      "build feature",
      { kind: "implement", intelligence: "high" },
      prepared,
    );
    expect(preview.result.choice).toBeUndefined();
    expect(preview.result.spent?.reserves).toEqual({ "openai-codex": 20 });
    const spent = preview.result.spent;
    if (!spent) throw new Error("expected spent allowance");
    const err = new SpentStart({
      deviceId: "linux-box",
      who: "Linux box",
      where: "Linux box",
      bucket: "high",
      spent,
    });
    expect(err.message).toContain("held at your first mate's 20% reserve");
  });
});

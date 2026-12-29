import { threadWait, threadWaitWords } from "@shared/threadWait";
import type { WorkPosture } from "@shared/workPosture";
import { workPostureLabel } from "@shared/workPostureWords";
import { describe, expect, it, vi } from "vitest";
import type { TaskRecord } from "../storage/taskRecords";
import { AccountHolds, type AccountServeability } from "./idleAccountHolds";
import { renderWake, type TypedWake } from "./wakes";

const NOW = Date.UTC(2026, 11, 29, 12, 0, 0);
const HOUR = 3_600_000;

describe("crew task held back by first-mate reserve (#1167)", () => {
  it("reports reserve hold and reset time in threadWaitWords and workPostureLabel", () => {
    const resetsAt = NOW + 2 * HOUR;
    const posture: WorkPosture = {
      state: "paused",
      reason: "access",
      hold: {
        class: "no_headroom",
        provider: "Codex",
        resetsAt,
        reservePercent: 20,
      },
    };
    expect(workPostureLabel(posture)).toBe("Held for first mate");

    const wait = threadWait(
      {
        author: "crewmate",
        awaiting: "answer",
        taskId: "t1",
      },
      posture,
    );
    expect(wait).toEqual({ on: "account", hold: posture.hold });
    const words = threadWaitWords(wait as NonNullable<typeof wait>, "crewmate 3", NOW);
    expect(words).toContain("Codex");
    expect(words).toContain("20% reserve");
    expect(words).toMatch(/resets\s+/i);
    expect(words).toContain("crewmate 3");
  });

  it("holds bound crew lanes on AccountHolds, wakes First Mate once with reserve reason, and resumes on reset/removal", () => {
    const resetsAt = NOW + 2 * HOUR;
    let reserved: { resetsAt?: number; reservePercent: number } | undefined = {
      resetsAt,
      reservePercent: 20,
    };
    const woken = new Set<string>();
    const notices: TypedWake[] = [];
    const delivered: string[] = [];
    const endedOutage: string[] = [];
    const task: TaskRecord = {
      id: "t1",
      key: "T-1",
      title: "Fix tests",
      kind: "work",
      status: "open",
      accountId: "acct-codex",
      deviceId: null,
      model: "openai-codex/gpt-5.4",
    } as unknown as TaskRecord;

    const serveability: AccountServeability = {
      cutOff: () => undefined,
      providerName: () => "Codex",
      crewReserved: (accountId) => (accountId === "acct-codex" ? reserved : undefined),
    };

    const holds = new AccountHolds({
      now: () => NOW,
      tasks: {
        listActive: () => [task],
        get: (id: string) => (id === "t1" ? task : undefined),
      } as unknown as ConstructorParameters<typeof AccountHolds>[0]["tasks"],
      inbox: {
        woken: (_ref: string, once: string) => woken.has(once),
        wokenNames: (_ref: string, prefix: string) =>
          [...woken].filter((name) => name.startsWith(prefix)),
        holds: {
          endOutage: (id: string) => {
            endedOutage.push(id);
            return true;
          },
        },
      } as unknown as ConstructorParameters<typeof AccountHolds>[0]["inbox"],
      serveability,
      recordSort: (_id, _title, wake, _who, _reason, _rule, effect) => {
        if (typeof wake !== "string" && wake.once) woken.add(wake.once);
        effect();
      },
      notifyOp: (wake) => notices.push(wake),
      deliverLane: (id) => delivered.push(id),
      accountBack: vi.fn(),
    });

    // Held while reserve is active.
    expect(holds.cutOffHolds(task)).toBe(true);
    expect(holds.heldBy(task)).toEqual({
      account: "acct-codex",
      cutOff: { class: "no_headroom", since: NOW, resetsAt, reservePercent: 20 },
    });

    // First Mate hears once with reserve + reset details.
    holds.checkCutOffs();
    expect(notices).toHaveLength(1);
    const wakeText = renderWake(notices[0] as NonNullable<(typeof notices)[0]>);
    expect(wakeText).toContain("20% reserve");
    expect(wakeText).toContain("first mate keeps going");

    // Repeat check does NOT spam duplicate wake.
    holds.checkCutOffs();
    expect(notices).toHaveLength(1);

    // Once allowance resets or reserve is cleared, lane unholds and resumes automatically!
    reserved = undefined;
    expect(holds.cutOffHolds(task)).toBe(false);
    holds.checkCutOffs();
    expect(notices).toHaveLength(2);
    expect(notices[1]?.facts.kind).toBe("provider-back");
    expect(delivered).toEqual(["t1"]);
    expect(endedOutage).toEqual(["t1"]);
  });

  it("does not emit duplicate cut-off or provider-back wakes across restarts or jittering resetsAt", () => {
    const resetsAt = NOW + 2 * HOUR;
    let reserved: { resetsAt?: number; reservePercent: number } | undefined = {
      resetsAt,
      reservePercent: 20,
    };
    const woken = new Set<string>();
    const notices: TypedWake[] = [];
    const task: TaskRecord = {
      id: "t1",
      key: "T-1",
      title: "Fix tests",
      kind: "work",
      status: "open",
      accountId: "acct-codex",
      deviceId: null,
      model: "openai-codex/gpt-5.4",
    } as unknown as TaskRecord;

    const makeHolds = (clock: number) =>
      new AccountHolds({
        now: () => clock,
        tasks: {
          listActive: () => [task],
          get: (id: string) => (id === "t1" ? task : undefined),
        } as unknown as ConstructorParameters<typeof AccountHolds>[0]["tasks"],
        inbox: {
          woken: (_ref: string, once: string) => woken.has(once),
          wokenNames: (_ref: string, prefix: string) =>
            [...woken].filter((name) => name.startsWith(prefix)),
          holds: { endOutage: () => true },
        } as unknown as ConstructorParameters<typeof AccountHolds>[0]["inbox"],
        serveability: {
          cutOff: () => undefined,
          providerName: () => "Codex",
          crewReserved: (accountId) => (accountId === "acct-codex" ? reserved : undefined),
        },
        recordSort: (_id, _title, wake, _who, _reason, _rule, effect) => {
          if (typeof wake !== "string" && wake.once) woken.add(wake.once);
          effect();
        },
        notifyOp: (wake) => notices.push(wake),
        deliverLane: vi.fn(),
        accountBack: vi.fn(),
      });

    // Run 1 before restart: sends 1 cut-off wake.
    makeHolds(NOW).checkCutOffs();
    expect(notices).toHaveLength(1);

    // Run 2 after restart 30m later inside same window: 0 duplicate wakes!
    makeHolds(NOW + 30 * 60_000).checkCutOffs();
    expect(notices).toHaveLength(1);

    // Codex poll jittering resetsAt +/- seconds inside the same episode: still 0 duplicate wakes!
    reserved = { resetsAt: resetsAt + 1_500, reservePercent: 20 };
    makeHolds(NOW + 45 * 60_000).checkCutOffs();
    reserved = { resetsAt: resetsAt - 2_000, reservePercent: 20 };
    makeHolds(NOW + 46 * 60_000).checkCutOffs();
    expect(notices).toHaveLength(1);

    // Run 3 after reset: exactly 1 provider-back wake!
    reserved = undefined;
    makeHolds(resetsAt + 1_000).checkCutOffs();
    expect(notices).toHaveLength(2);
    expect(notices[1]?.facts.kind).toBe("provider-back");
  });

  it("wakes and auto-resumes cleanly across same-window re-entry and undated (no resetsAt) cycles", () => {
    const resetsAt = NOW + 2 * HOUR;
    let clock = NOW;
    let reserved: { resetsAt?: number; reservePercent: number } | undefined = {
      resetsAt,
      reservePercent: 20,
    };
    const woken = new Set<string>();
    const notices: TypedWake[] = [];
    const delivered: string[] = [];
    const endedOutage: string[] = [];
    const task: TaskRecord = {
      id: "t1",
      key: "T-1",
      title: "Fix tests",
      kind: "work",
      status: "open",
      accountId: "acct-codex",
      deviceId: null,
      model: "openai-codex/gpt-5.4",
    } as unknown as TaskRecord;

    const holds = new AccountHolds({
      now: () => clock,
      tasks: {
        listActive: () => [task],
        get: (id: string) => (id === "t1" ? task : undefined),
      } as unknown as ConstructorParameters<typeof AccountHolds>[0]["tasks"],
      inbox: {
        woken: (_ref: string, once: string) => woken.has(once),
        wokenNames: (_ref: string, prefix: string) =>
          [...woken].filter((name) => name.startsWith(prefix)),
        holds: {
          endOutage: (id: string) => {
            endedOutage.push(id);
            return true;
          },
        },
      } as unknown as ConstructorParameters<typeof AccountHolds>[0]["inbox"],
      serveability: {
        cutOff: () => undefined,
        providerName: () => "Codex",
        crewReserved: (accountId) => (accountId === "acct-codex" ? reserved : undefined),
      },
      recordSort: (_id, _title, wake, _who, _reason, _rule, effect) => {
        if (typeof wake !== "string" && wake.once) woken.add(wake.once);
        effect();
      },
      notifyOp: (wake) => notices.push(wake),
      deliverLane: (id) => delivered.push(id),
      accountBack: vi.fn(),
    });

    // Episode 1 enters, then exits in the same window (e.g. user lowers reserve).
    holds.checkCutOffs();
    expect(notices.map((n) => n.facts.kind)).toEqual(["provider-cut-off"]);
    reserved = undefined;
    clock += 10_000;
    holds.checkCutOffs();
    expect(notices.map((n) => n.facts.kind)).toEqual(["provider-cut-off", "provider-back"]);
    expect(delivered).toEqual(["t1"]);

    // Episode 2 re-enters within the SAME window (same resetsAt!), then exits on reset.
    reserved = { resetsAt, reservePercent: 25 };
    clock += 10_000;
    holds.checkCutOffs();
    expect(notices.map((n) => n.facts.kind)).toEqual([
      "provider-cut-off",
      "provider-back",
      "provider-cut-off",
    ]);
    reserved = undefined;
    clock = resetsAt + 1_000;
    holds.checkCutOffs();
    expect(notices.map((n) => n.facts.kind)).toEqual([
      "provider-cut-off",
      "provider-back",
      "provider-cut-off",
      "provider-back",
    ]);
    expect(delivered).toEqual(["t1", "t1"]);
    expect(endedOutage).toEqual(["t1", "t1"]);

    // Cycle 3 & 4 with resetsAt === undefined (undated reserve): both wake and auto-resume cleanly.
    reserved = { reservePercent: 20 };
    clock += 10_000;
    holds.checkCutOffs();
    reserved = undefined;
    clock += 10_000;
    holds.checkCutOffs();
    reserved = { reservePercent: 20 };
    clock += 10_000;
    holds.checkCutOffs();
    reserved = undefined;
    clock += 10_000;
    holds.checkCutOffs();
    expect(notices.map((n) => n.facts.kind)).toEqual([
      "provider-cut-off",
      "provider-back",
      "provider-cut-off",
      "provider-back",
      "provider-cut-off",
      "provider-back",
      "provider-cut-off",
      "provider-back",
    ]);
    expect(delivered).toEqual(["t1", "t1", "t1", "t1"]);
  });
});

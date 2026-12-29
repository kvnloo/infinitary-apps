import * as m from "@shared/i18n/messages.generated";
import { CLAUDE_PROVIDER_ID } from "@shared/providers";
import { describe, expect, it, vi } from "vitest";
import { computerSelectors } from "../../../tests/helpers/accountSelectors";
import {
  fakeCrewmate,
  fakeCrewTimersEachTest,
  intentOf,
  reboot,
  setup,
  tick,
} from "../../../tests/helpers/crewHarness";
import { PI_CONTROL_PROFILE } from "../pi/controlProfile";
import { accountLimits } from "../placed/accountLimits";
import type { CrewMachines } from "../placed/crewMachines";
import type { SessionSpec } from "../session/session";
import { claudeSwitchCard } from "./hostCards";

fakeCrewTimersEachTest();

// Work on a computer that runs work whose Claude account ran out moves to
// another of that computer's own Claude accounts, on the same model,
// carrying the conversation: on the captain's click on the switch card, and
// by itself when the account actually runs out (INF-8296's approved plan,
// "First mate and crew", built on computers that run work at the
// captain's answer on the review of INF-8491).
async function idleOnTheMinisSpentAccount(
  proUseOn?: string[],
  resumeOn?: string,
  statesNoAccount = false,
) {
  const fable = { provider: CLAUDE_PROVIDER_ID, id: "claude-fable-5-1" };
  const crewmate = fakeCrewmate({ model: fable });
  const h = setup(crewmate, { routeResult: { choice: fable, bucket: "premium", rule: "R0" } });
  const { taskId } = await h.supervisor.intake.commission({
    title: "Skill packs",
    intent: intentOf("build it on fable"),
  });
  await tick();
  crewmate.finishPrompt();
  await tick();
  await h.supervisor.disposeAll();
  h.tasks.placement.setDevice(taskId, "mac-mini");
  const boot = fakeCrewmate({ model: fable });
  const opened: SessionSpec[] = [];
  const factory = {
    backend: "claude" as const,
    controlProfile: PI_CONTROL_PROFILE,
    open: async (spec: SessionSpec) => {
      opened.push(spec);
      return boot;
    },
  };
  const row = (id: string) => ({
    id,
    providerId: CLAUDE_PROVIDER_ID,
    kind: "subscription_oauth" as const,
    label: `${id}@example.com`,
    enabled: true,
    connected: true,
    pinned: false,
    createdAt: 1,
    claudeLogin: "own-folder" as const,
  });
  const machines = {
    computers: () => [],
    folders: () => ({ work: "/Users/kun/work/wt", sessions: "/Users/kun/work/sessions" }),
    factories: () => ({ claude: factory, pi: { ...factory, backend: "pi" as const } }),
    ready: () => true,
    nameOf: () => "Kun's Mac mini",
    placeOf: () => ({ where: "on Kun's Mac mini", name: "Kun's Mac mini" }),
    served: async () => ({ accounts: new Map([[CLAUDE_PROVIDER_ID, "max"]]) }),
    signInsOf: async () => ({
      providers: [],
      quota: null,
      accounts: [
        {
          ...row("max"),
          cutOff: { class: "no_headroom", since: Date.now(), resetsAt: Date.now() + 3_600_000 },
        },
        { ...row("pro"), ...(proUseOn ? { useOn: proUseOn } : {}) },
      ],
      served: [
        { accountId: "max", models: [fable] },
        { accountId: "pro", models: [fable] },
      ],
    }),
    servingAccount: () => undefined,
    // The conversation last ran on the spent account there; an older computer's state names none.
    accountOf: () => (statesNoAccount ? undefined : "max@mac-mini"),
    cutOffOf: () => undefined,
    knows: () => false,
  } as unknown as CrewMachines;
  const fresh = reboot(
    h,
    vi.fn(async () => boot),
    {
      ...(h.router ? { router: h.router as unknown as import("../routing/router").Router } : {}),
      machines,
      ...(proUseOn ? { accounts: limitedAccounts(proUseOn, resumeOn) } : {}),
    },
  );
  return { h, fresh, taskId, opened, fable, boot };
}

// The real Use on reader over the computer's own accounts as it said them,
// with the task in the project "skill-packs".
function limitedAccounts(proUseOn: string[], resumeOn?: string) {
  const limits = accountLimits({
    home: () => [],
    there: () => [
      { id: "max", providerId: CLAUDE_PROVIDER_ID, enabled: true },
      { id: "pro", providerId: CLAUDE_PROVIDER_ID, enabled: true, useOn: proUseOn },
    ],
  });
  return {
    selectForSpawn: () => undefined,
    reselectForResume: () =>
      resumeOn ? { accountId: resumeOn, changed: true } : { changed: false },
    labelOf: () => undefined,
    allowsTask: (accountId: string) => limits.allows(accountId, "skill-packs"),
  };
}

describe("the Claude switch card's Move for work on a computer that runs work", () => {
  it("reopens an idle task there on the computer's other account, and keeps no account of this Mac's on it", async () => {
    const { h, fresh, taskId, opened, fable } = await idleOnTheMinisSpentAccount();
    fresh.cards.hostCards.raiseHostCard(
      claudeSwitchCard({
        from: { id: "max@mac-mini", label: "max@example.com" },
        to: { id: "pro@mac-mini", label: "pro@example.com" },
        tasks: [{ id: taskId, title: "Skill packs" }],
        where: "on Kun's Mac mini",
      }),
    );
    await tick();
    fresh.cardActions.act("card-claude-switch-max@mac-mini", "move");
    await vi.waitFor(() =>
      expect(opened.at(-1)?.binding).toMatchObject({ backend: "claude", accountId: "pro" }),
    );
    expect(opened.at(-1)).toMatchObject({ machine: "mac-mini", model: fable });
    expect(h.tasks.get(taskId)).toMatchObject({ status: "active", accountId: null });
    expect(h.tasks.timeline(taskId).map((event) => [event.actor, event.text])).toContainEqual([
      "captain",
      m.crewmateClaudeSwitched({ account: "pro@example.com" }),
    ]);
    await fresh.disposeAll();
  });

  // The captain's ask (docs/subscriptions-tab.md, "Use on"): no click puts a
  // task on an account whose Use on leaves its project out, on a computer
  // that runs work as on this Mac.
  it("leaves the task on its account there when the other account's Use on leaves its project out", async () => {
    const { h, fresh, taskId, opened } = await idleOnTheMinisSpentAccount(["acme-api"]);
    const openedBefore = opened.length;
    fresh.cards.hostCards.raiseHostCard(
      claudeSwitchCard({
        from: { id: "max@mac-mini", label: "max@example.com" },
        to: { id: "pro@mac-mini", label: "pro@example.com" },
        tasks: [{ id: taskId, title: "Skill packs" }],
        where: "on Kun's Mac mini",
      }),
    );
    await tick();
    fresh.cardActions.act("card-claude-switch-max@mac-mini", "move");
    await tick();
    expect(h.tasks.timeline(taskId).map((event) => event.text)).not.toContain(
      m.crewmateClaudeSwitched({ account: "pro@example.com" }),
    );
    expect(opened.slice(openedBefore).map((spec) => spec.binding)).not.toContainEqual(
      expect.objectContaining({ accountId: "pro" }),
    );
    await expect(fresh.moves.switchAccount(taskId, "pro@mac-mini")).resolves.toMatchObject({
      ok: false,
      said: { m: "crewmateSwitchNotForProject" },
    });
    await fresh.disposeAll();
  });
});

describe("the move by itself of work on a spent Claude account on a computer that runs work", () => {
  it("reopens the conversation on the computer's other account and names the run-out on the task's timeline", async () => {
    const { h, fresh, taskId, opened, fable } = await idleOnTheMinisSpentAccount();
    const moved = await fresh.moves.switchAccount(taskId, "pro@mac-mini", {
      fromLabel: "max@example.com",
    });
    expect(moved.ok).toBe(true);
    expect(opened.at(-1)?.binding).toMatchObject({ backend: "claude", accountId: "pro" });
    expect(opened.at(-1)).toMatchObject({ machine: "mac-mini", model: fable });
    expect(h.tasks.get(taskId)).toMatchObject({ status: "active", accountId: null });
    expect(h.tasks.timeline(taskId).map((event) => [event.actor, event.text])).toContainEqual([
      "host",
      m.crewmateClaudeRanOutMoved({ from: "max@example.com", account: "pro@example.com" }),
    ]);
    await fresh.disposeAll();
  });
});

// INF-11370's review: an account a computer that runs work binds is named
// there by its own id, which names none of this Mac's, so a resume there is
// held only where that computer binds it (`accountLeftOut`, `bindHere`).
describe("a resume on a computer that runs work, read by the real Use on reader", () => {
  it("opens on that computer's account whose Use on allows the task's project", async () => {
    const { fresh, taskId, opened } = await idleOnTheMinisSpentAccount(["skill-packs"], "pro");
    await fresh.sessions.resumeTask(taskId, "lane-resume");
    expect(opened.at(-1)).toMatchObject({
      machine: "mac-mini",
      binding: { backend: "claude", accountId: "pro" },
    });
    await fresh.disposeAll();
  });

  // A computer whose state names no account (an older one, `PlacedState.accountId`)
  // leaves the task's own id there as what each turn reads.
  it("takes the steer that follows on a computer whose state names no account, never letting the conversation go", async () => {
    const { fresh, taskId, opened, boot } = await idleOnTheMinisSpentAccount(
      ["skill-packs"],
      "pro",
      true,
    );
    await fresh.sessions.resumeTask(taskId, "lane-resume");
    const openedAfterResume = opened.length;
    await fresh.steer.steerCrewmate(taskId, "carry on");
    await vi.waitFor(() => expect(boot.promptCalls.length).toBeGreaterThan(0));
    expect(opened.length).toBe(openedAfterResume);
    await fresh.disposeAll();
  });
});

// Outside report #3344: when a reply arrives for a crewmate whose work-computer
// Claude account is spent while another Claude account on that same computer has
// room, fail over immediately (using the real AccountSelector.runOutTarget),
// record the steer before delivering, surface localized refusals via saidLine,
// and never clobber higher-priority queued disconnect/user switches.
describe("replying to a crewmate on a spent Claude account on a work computer (#3344)", () => {
  async function heldOnMini(options: { proUseOn?: string[] } = {}) {
    const fable = { provider: CLAUDE_PROVIDER_ID, id: "claude-fable-5-1" };
    const crewmate = fakeCrewmate({ model: fable });
    const h = setup(crewmate, { routeResult: { choice: fable, bucket: "premium", rule: "R0" } });
    const { taskId } = await h.supervisor.intake.commission({
      title: "Failover reply",
      intent: intentOf("build it on fable"),
    });
    await tick();
    crewmate.finishPrompt();
    await tick();
    await h.supervisor.disposeAll();
    h.tasks.placement.setDevice(taskId, "mac-mini");

    let bound = "max@mac-mini";
    const boot = fakeCrewmate({ model: fable });
    const opened: SessionSpec[] = [];
    const promptOrder: string[] = [];
    const basePrompt = boot.prompt.bind(boot);
    boot.prompt = async (promptText, opts) => {
      promptOrder.push("deliver");
      return basePrompt(promptText, opts);
    };
    const factory = {
      backend: "claude" as const,
      controlProfile: PI_CONTROL_PROFILE,
      open: async (spec: SessionSpec) => {
        opened.push(spec);
        if (spec.binding?.accountId) bound = `${spec.binding.accountId}@mac-mini`;
        return boot;
      },
    };
    const row = (id: string) => ({
      id,
      providerId: CLAUDE_PROVIDER_ID,
      kind: "subscription_oauth" as const,
      label: `${id}@example.com`,
      enabled: true,
      connected: true,
      pinned: false,
      createdAt: 1,
      claudeLogin: "own-folder" as const,
    });
    const spentCutOff = {
      class: "no_headroom" as const,
      since: Date.now() - 60_000,
      resetsAt: Date.now() + 3 * 24 * 60 * 60 * 1000,
    };
    const miniSignIns = {
      providers: [],
      quota: null,
      accounts: [
        { ...row("max"), cutOff: spentCutOff },
        { ...row("pro"), ...(options.proUseOn ? { useOn: options.proUseOn } : {}) },
        row("seat"),
      ],
      served: [
        { accountId: "max", models: [fable] },
        { accountId: "pro", models: [fable] },
        { accountId: "seat", models: [fable] },
      ],
    };
    const selectors = computerSelectors(
      (deviceId) => (deviceId === "mac-mini" ? miniSignIns : null),
      { now: () => Date.now(), projectOf: () => "skill-packs" },
    );
    const machines = {
      computers: () => [],
      folders: () => ({ work: "/Users/kun/work/wt", sessions: "/Users/kun/work/sessions" }),
      factories: () => ({ claude: factory, pi: { ...factory, backend: "pi" as const } }),
      ready: () => true,
      nameOf: () => "Linux box",
      placeOf: () => ({ where: "on Linux box", name: "Linux box" }),
      served: async () => ({ accounts: new Map([[CLAUDE_PROVIDER_ID, "pro"]]) }),
      signInsOf: async () => miniSignIns,
      servingAccount: () => undefined,
      accountOf: () => bound,
      accountPlace: () => ({ provider: "Claude", where: "on Linux box" }),
      cutOffOf: (account: string) => (account === "max@mac-mini" ? spentCutOff : undefined),
      knows: () => true,
    } as unknown as CrewMachines;
    const accounts = {
      selectForSpawn: () => undefined,
      reselectForResume: () => ({ changed: false }),
      labelOf: (id: string) =>
        id.startsWith("max")
          ? "max@example.com"
          : id.startsWith("pro")
            ? "pro@example.com"
            : "seat@example.com",
      ...(options.proUseOn
        ? (() => {
            const proUseOn = options.proUseOn;
            return {
              allowsTask: (accountId: string) => limitedAccounts(proUseOn).allowsTask(accountId),
            };
          })()
        : {}),
      runOutTarget: (id: string, provider: string, fromKey: string, modelId: string) => {
        const at = fromKey.indexOf("@");
        if (at < 0) return undefined;
        const fromId = fromKey.slice(0, at);
        const device = fromKey.slice(at + 1);
        const target = selectors
          .at(device)
          .runOutTarget(provider, fromId, modelId, selectors.at(device).projectOf(id));
        return target ? `${target}@${device}` : undefined;
      },
    };
    const events: import("@shared/events").FmEvent[] = [];
    const fresh = reboot(
      h,
      vi.fn(async () => boot),
      {
        ...(h.router ? { router: h.router as unknown as import("../routing/router").Router } : {}),
        machines,
        accounts,
        broadcastEvent: (event) => events.push(event),
      },
    );
    return { h, fresh, taskId, opened, boot, events, promptOrder, fable };
  }

  it("moves automatically via real runOutTarget, records the steer before delivering, and delivers the reply", async () => {
    const { h, fresh, taskId, opened, boot, promptOrder } = await heldOnMini();
    expect(fresh.facts.laneHeld(taskId)).toBe(true);
    const origRecordSteer = h.tasks.turns.recordSteer.bind(h.tasks.turns);
    h.tasks.turns.recordSteer = (...args) => {
      promptOrder.push("recordSteer");
      return origRecordSteer(...args);
    };

    const outcome = await fresh.steer.steerCrewmate(taskId, "Please check the deploy logs.");
    expect(outcome).toBe("mid-turn");
    expect(opened.at(-1)?.binding).toMatchObject({ backend: "claude", accountId: "pro" });
    await vi.waitFor(() =>
      expect(boot.promptCalls.some((call) => call.includes("Please check the deploy logs."))).toBe(
        true,
      ),
    );
    expect(promptOrder.slice(0, 2)).toEqual(["recordSteer", "deliver"]);
    const timeline = h.tasks.timeline(taskId).map((event) => [event.actor, event.text]);
    expect(timeline).toContainEqual([
      "host",
      m.crewmateClaudeRanOutMoved({ from: "max@example.com", account: "pro@example.com" }),
    ]);
    await fresh.disposeAll();
  });

  it("emits localized refusal via saidLine without doubled phrasing when switchAccount refuses failover", async () => {
    const { fresh, taskId, events } = await heldOnMini();
    // Simulate a refusal from switchAccount (e.g. target account lacks project access when checked).
    const origSwitch = fresh.moves.switchAccount.bind(fresh.moves);
    fresh.moves.switchAccount = async (id, to, ranOut) => {
      if (to === "pro@mac-mini") {
        return {
          ok: false,
          said: {
            m: "crewmateSwitchNotForProject",
            a: { task: 'SCR-1 "Failover reply"' },
          } as never,
        };
      }
      return origSwitch(id, to, ranOut);
    };

    const outcome = await fresh.steer.steerCrewmate(taskId, "Please check the deploy logs.");
    expect(outcome).toBe("recorded-held");
    const notes = events.filter(
      (event): event is Extract<import("@shared/events").FmEvent, { type: "firstmate_note" }> =>
        event.type === "firstmate_note" && event.taskId === taskId,
    );
    expect(notes).toHaveLength(1);
    expect(notes[0]?.said).toEqual({
      m: "crewmateSwitchNotForProject",
      a: { task: 'SCR-1 "Failover reply"' },
    });
    expect(notes[0]?.text).not.toContain("This task could not move off");
    await fresh.disposeAll();
  });

  it("does not overwrite a queued disconnect or user account switch when automatic run-out syncs mid-turn", async () => {
    const { fresh, taskId, boot, fable } = await heldOnMini();
    // Open a live runtime bound on max@mac-mini and put its turn into busy state.
    const runtime = await fresh.sessions.resumeTask(taskId, "lane-resume", {
      model: fable,
      accountId: "max",
      thinkingLevel: "high",
      providerName: "Claude",
    });
    runtime.turn.begin([]);
    expect(runtime.turn.busy).toBe(true);

    // Queue a disconnect switch onto seat@mac-mini.
    const disc = await fresh.moves.switchAccount(taskId, "seat@mac-mini", {
      fromLabel: "max@example.com",
      disconnect: true,
      queueIfBusy: true,
    });
    expect(disc.ok).toBe(true);
    expect(runtime.turn.queuedAccountSwitch).toMatchObject({
      fallbackAccountId: "seat@mac-mini",
      disconnect: true,
    });

    // An automatic run-out sync targeting pro@mac-mini must NOT overwrite the disconnect switch.
    const auto = await fresh.moves.switchAccount(taskId, "pro@mac-mini", {
      fromLabel: "max@example.com",
      queueIfBusy: true,
    });
    expect(auto.ok).toBe(true);
    expect(runtime.turn.queuedAccountSwitch).toMatchObject({
      fallbackAccountId: "seat@mac-mini",
      disconnect: true,
    });

    // Also verify a user-initiated queued switch (no fromLabel) is not overwritten by auto run-out.
    runtime.turn.takeAccountSwitch();
    const userQueued = await fresh.moves.switchAccount(taskId, "seat@mac-mini", {
      queueIfBusy: true,
    });
    expect(userQueued.ok).toBe(true);
    await fresh.moves.switchAccount(taskId, "pro@mac-mini", {
      fromLabel: "max@example.com",
      queueIfBusy: true,
    });
    expect(runtime.turn.queuedAccountSwitch).toMatchObject({
      fallbackAccountId: "seat@mac-mini",
    });
    expect(runtime.turn.queuedAccountSwitch?.fromLabel).toBeUndefined();

    boot.finishPrompt();
    await fresh.disposeAll();
  });
});

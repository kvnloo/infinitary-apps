import type { AccountView } from "@shared/accounts";
import { ANTIGRAVITY_PROVIDER_ID } from "@shared/antigravity";
import { CLAUDE_PROVIDER_ID } from "@shared/providers";
import type { QuotaProviderView, QuotaSnapshotView } from "@shared/quota";
import { describe, expect, it, type vi } from "vitest";
import { computerSelectors, homeAttachment } from "../../../tests/helpers/accountSelectors";
import {
  fakeCrewmate,
  fakeCrewTimersEachTest,
  intentOf,
  setup,
  tick,
  workComputer,
} from "../../../tests/helpers/crewHarness";
import { fakeBinding } from "../../../tests/helpers/fakeSession";
import { accountKeyOn } from "../placed/placedAccounts";
import { buildModelsCatalog } from "../quota/catalog";
import type { QuotaService } from "../quota/quotaService";
import { heldReadings } from "../routing/computerPool";
import { ModelSlots } from "../routing/modelSlots";
import { PlacedWorkScores } from "../routing/placedWork";
import { Router } from "../routing/router";
import { DecisionStore } from "../storage/decisionStore";
import { SettingsStore } from "../storage/settingsStore";
import { seedTask } from "../tasks/seedTask";
import { spentStartCardId } from "./spentStarts";

fakeCrewTimersEachTest();

const GEMINI = { provider: ANTIGRAVITY_PROVIDER_ID, id: "gemini-4-carbon" };
const CLAUDE = { provider: CLAUDE_PROVIDER_ID, id: "claude-opus-5-5" };
const HAIKU = { provider: CLAUDE_PROVIDER_ID, id: "claude-haiku-5-5" };
const AG_ACCOUNT = "acct-ag";
const CLAUDE_ACCOUNT = "acct-claude";
const HOUR = 60 * 60 * 1000;

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

type WorldOptions = {
  claudeAtHigh?: boolean;
  haikuAtLow?: boolean;
  geminiAtPremium?: boolean;
  pauseAt?: "worktree" | "bind" | "install";
};

function buildWorld(opts: WorldOptions = {}) {
  const {
    claudeAtHigh = true,
    haikuAtLow = false,
    geminiAtPremium = false,
    pauseAt = "worktree",
  } = opts;
  const now = () => Date.now();
  const shortReset = now() + 2 * HOUR + 40 * 60 * 1000;
  const weeklyReset = now() + 5 * 24 * HOUR;

  let agCutOff: AccountView["cutOff"];
  let agModelHolds: AccountView["modelHolds"];

  const accountsList = (): AccountView[] => [
    {
      id: AG_ACCOUNT,
      label: "Antigravity",
      providerId: ANTIGRAVITY_PROVIDER_ID,
      kind: "subscription_oauth",
      enabled: true,
      connected: true,
      pinned: true,
      createdAt: 1,
      ...(agCutOff ? { cutOff: agCutOff } : {}),
      ...(agModelHolds ? { modelHolds: agModelHolds } : {}),
    },
    ...(claudeAtHigh || haikuAtLow
      ? [
          {
            id: CLAUDE_ACCOUNT,
            label: "Claude",
            providerId: CLAUDE_PROVIDER_ID,
            kind: "subscription_oauth" as const,
            enabled: true,
            connected: true,
            pinned: true,
            createdAt: 2,
          },
        ]
      : []),
  ];

  const rawProviders = (): QuotaProviderView[] => [
    {
      provider: "antigravity",
      label: "Antigravity",
      accountId: AG_ACCOUNT,
      accountLabel: "Antigravity",
      status: "ok",
      stale: false,
      windows: [
        {
          id: "model:gemini:7d",
          label: "weekly (Gemini)",
          // Higher than Claude so Gemini wins initial routing before the refusal lands.
          percentRemaining: 90,
          resetsAtMs: weeklyReset,
        },
      ],
    },
    ...(claudeAtHigh || haikuAtLow
      ? [
          {
            provider: "claude",
            label: "Claude",
            accountId: CLAUDE_ACCOUNT,
            accountLabel: "Claude",
            status: "ok" as const,
            stale: false,
            windows: [
              {
                id: "seven_day",
                label: "weekly",
                percentRemaining: 50,
                resetsAtMs: weeklyReset,
              },
            ],
          },
        ]
      : []),
  ];

  const snapshot = (): QuotaSnapshotView => ({
    generatedAt: new Date(now()).toISOString(),
    fetchedAt: now(),
    providers: rawProviders(),
  });

  const available = () => [
    GEMINI,
    ...(claudeAtHigh ? [CLAUDE] : []),
    ...(haikuAtLow ? [HAIKU] : []),
  ];

  const served = () => [
    { accountId: AG_ACCOUNT, models: [GEMINI] },
    ...(claudeAtHigh || haikuAtLow
      ? [
          {
            accountId: CLAUDE_ACCOUNT,
            models: [...(claudeAtHigh ? [CLAUDE] : []), ...(haikuAtLow ? [HAIKU] : [])],
          },
        ]
      : []),
  ];

  const gate = deferred<void>();
  const gateHit = deferred<void>();
  let gated = false;

  const crew = fakeCrewmate();
  const openedModels: { provider: string; id: string; accountId?: string }[] = [];

  const selectors = computerSelectors(() => null, {
    home: () => ({ accounts: accountsList(), quota: snapshot(), served: served() }),
    now,
  });

  const h = setup(crew, {
    accountlessServes: () => false,
    accounts: homeAttachment(selectors),
    serveability: {
      cutOff: (accountId) => accountsList().find((a) => a.id === accountId)?.cutOff,
      modelHeld: (accountId, model) =>
        accountsList()
          .find((a) => a.id === accountId)
          ?.modelHolds?.find((hold) => hold.model === model && hold.resetsAt > now()),
      providerName: (accountId) =>
        accountId === AG_ACCOUNT
          ? "Antigravity"
          : accountId === CLAUDE_ACCOUNT
            ? "Claude"
            : "provider",
    },
    realRouter: (db) => {
      const settings = new SettingsStore(db);
      const slots = new ModelSlots({
        settings,
        accounts: () => [
          {
            accountId: AG_ACCOUNT,
            accountLabel: "Antigravity",
            providerId: GEMINI.provider,
            models: [GEMINI],
          },
          ...(claudeAtHigh || haikuAtLow
            ? [
                {
                  accountId: CLAUDE_ACCOUNT,
                  accountLabel: "Claude",
                  providerId: CLAUDE.provider,
                  models: [...(claudeAtHigh ? [CLAUDE] : []), ...(haikuAtLow ? [HAIKU] : [])],
                },
              ]
            : []),
        ],
        quotaModels: () => undefined,
      });
      slots.reconcile();
      for (const slot of ["premium", "high", "medium", "low"] as const) {
        slots.setSlotMembership(
          `${GEMINI.provider}/${GEMINI.id}`,
          slot,
          geminiAtPremium ? slot === "premium" : slot === "high" || slot === "medium",
        );
        if (claudeAtHigh) {
          slots.setSlotMembership(
            `${CLAUDE.provider}/${CLAUDE.id}`,
            slot,
            slot === "high" || slot === "medium",
          );
        }
        if (haikuAtLow) {
          slots.setSlotMembership(`${HAIKU.provider}/${HAIKU.id}`, slot, slot === "low");
        }
      }
      const catalogModels = [
        { ...GEMINI, name: "Gemini 4 Carbon" },
        ...(claudeAtHigh ? [{ ...CLAUDE, name: "Claude Opus 5.5" }] : []),
        ...(haikuAtLow ? [{ ...HAIKU, name: "Claude Haiku 5.5" }] : []),
      ];
      return new Router({
        decisions: new DecisionStore(db),
        settings,
        quota: {
          latest: () => snapshot(),
          latestModels: () =>
            buildModelsCatalog(catalogModels, rawProviders(), new Date(now()).toISOString(), now()),
        } as unknown as QuotaService,
        placedWork: new PlacedWorkScores(db, settings),
        availableModels: available,
        layHeld: (rows) => heldReadings(rows, accountsList(), now()),
        slots,
        crewAccount: (provider, model, placed, taskId) =>
          selectors.at(null).crewAccount(provider, model, placed, taskId),
        servesProject: (provider, taskId, modelId, placed) =>
          selectors.at(null).servesProject(provider, taskId, modelId, placed),
      });
    },
    ...(pauseAt === "bind"
      ? {
          bind: async (accountId) => {
            if (!gated) {
              gated = true;
              gateHit.resolve();
              await gate.promise;
            }
            return fakeBinding(accountId);
          },
        }
      : {}),
    open: async (spec) => {
      if (spec.model) {
        openedModels.push({
          provider: spec.model.provider,
          id: spec.model.id,
          ...(spec.binding.accountId ? { accountId: spec.binding.accountId } : {}),
        });
        crew.modelRef = () => spec.model;
      }
      return crew;
    },
  });

  if (pauseAt === "worktree") {
    const createMock = h.workspace.createTaskWorktree as unknown as ReturnType<
      typeof vi.fn<
        (
          taskId: string,
        ) => Promise<{ taskId: string; cwd: string; branch: string; repoDir: string }>
      >
    >;
    const origImpl = createMock.getMockImplementation();
    createMock.mockImplementation(async (taskId: string) => {
      if (!gated) {
        gated = true;
        gateHit.resolve();
        await gate.promise;
      }
      if (!origImpl) throw new Error("expected mock worktree creator");
      return origImpl(taskId);
    });
  } else if (pauseAt === "install") {
    const installMock = h.workspace.installDependencies as ReturnType<typeof vi.fn>;
    installMock.mockImplementation(async () => {
      if (!gated) {
        gated = true;
        gateHit.resolve();
        await gate.promise;
      }
      return { outcome: "skipped" as const, ms: 0 };
    });
  }

  return {
    ...h,
    crew,
    openedModels,
    shortReset,
    gate,
    gateHit,
    holdGeminiModel: () => {
      agModelHolds = [{ model: GEMINI.id, since: now(), resetsAt: shortReset, limit: "Gemini" }];
    },
    holdAntigravityAccount: () => {
      agCutOff = { class: "no_headroom", since: now(), resetsAt: shortReset };
    },
  };
}

describe("a start checks spent-allowance holds again before opening (#3313)", () => {
  it("re-routes to another model with room when a per-model hold arrives during preparation", async () => {
    const w = buildWorld({ claudeAtHigh: true, pauseAt: "worktree" });
    const start = await w.supervisor.intake.commission({
      title: "Fix flaky sync",
      intent: intentOf("fix flaky sync"),
      shape: { intelligence: "high" },
    });
    await w.gateHit.promise;
    // Gemini was chosen before the refusal; now another turn hits Gemini's 5h limit.
    w.holdGeminiModel();
    w.gate.resolve();
    await start.started;
    await tick();

    expect(w.openedModels).toEqual([
      { provider: CLAUDE.provider, id: CLAUDE.id, accountId: CLAUDE_ACCOUNT },
    ]);
    expect(w.crew.promptCalls).toHaveLength(1);
    expect(w.tasks.get(start.taskId)?.model).toBe(`${CLAUDE.provider}/${CLAUDE.id}`);
  });

  it("stops and raises the spent-start card with the reset when a per-model hold leaves no model at that level", async () => {
    const w = buildWorld({ claudeAtHigh: false, haikuAtLow: true, pauseAt: "worktree" });
    const start = await w.supervisor.intake.commission({
      title: "Fix flaky sync",
      intent: intentOf("fix flaky sync"),
      shape: { intelligence: "high" },
    });
    await w.gateHit.promise;
    w.holdGeminiModel();
    w.gate.resolve();
    await start.started;
    await tick();

    expect(w.openedModels).toEqual([]);
    expect(w.crew.promptCalls).toEqual([]);
    const card = w.cards().find((c) => c.id === spentStartCardId("local", "high"));
    expect(card).toBeDefined();
    expect(card?.body).toContain("Fix flaky sync");
    expect(w.supervisor.starts.spent.cardsUp()[0]?.resetsAt).toBe(w.shortReset);
  });

  it("re-routes to another model when a whole-account no_headroom cut-off arrives during preparation", async () => {
    const w = buildWorld({ claudeAtHigh: true, pauseAt: "worktree" });
    const start = await w.supervisor.intake.commission({
      title: "Whole-account cut-off recovery",
      intent: intentOf("whole-account cut-off recovery"),
      shape: { intelligence: "high" },
    });
    await w.gateHit.promise;
    w.holdAntigravityAccount();
    w.gate.resolve();
    await start.started;
    await tick();

    expect(w.openedModels).toEqual([
      { provider: CLAUDE.provider, id: CLAUDE.id, accountId: CLAUDE_ACCOUNT },
    ]);
    expect(w.crew.promptCalls).toHaveLength(1);
  });

  it("stops with SpentStart (not generic missing-account error) when a whole-account cut-off leaves no model", async () => {
    const w = buildWorld({ claudeAtHigh: false, haikuAtLow: false, pauseAt: "worktree" });
    const start = await w.supervisor.intake.commission({
      title: "Wait for whole-account reset",
      intent: intentOf("wait for whole-account reset"),
      shape: { intelligence: "high" },
    });
    await w.gateHit.promise;
    w.holdAntigravityAccount();
    w.gate.resolve();
    await start.started;
    await tick();

    expect(w.openedModels).toEqual([]);
    expect(w.crew.promptCalls).toEqual([]);
    expect(w.cards().find((c) => c.id === spentStartCardId("local", "high"))).toBeDefined();
    expect(w.supervisor.starts.spent.cardsUp()[0]?.resetsAt).toBe(w.shortReset);
  });

  it("catches a hold that arrives during openCrewmate right before factory.open and re-routes cleanly", async () => {
    const w = buildWorld({ claudeAtHigh: true, pauseAt: "bind" });
    const start = await w.supervisor.intake.commission({
      title: "Late hold during bind",
      intent: intentOf("late hold during bind"),
      shape: { intelligence: "high" },
    });
    await w.gateHit.promise;
    w.holdGeminiModel();
    w.gate.resolve();
    await start.started;
    await tick();

    // factory.open was never called for Gemini; attempt 2 opened directly on Claude.
    expect(w.openedModels).toEqual([
      { provider: CLAUDE.provider, id: CLAUDE.id, accountId: CLAUDE_ACCOUNT },
    ]);
    expect(w.crew.promptCalls).toHaveLength(1);
  });

  it("holds a premium-ask task for reset instead of silently downgrading when its premium model becomes held mid-prepare", async () => {
    const w = buildWorld({ claudeAtHigh: true, geminiAtPremium: true, pauseAt: "worktree" });
    const start = await w.supervisor.intake.commission({
      title: "Deep architecture audit",
      intent: intentOf("deep architecture audit"),
      shape: { intelligence: "premium", premium_ask: true },
    });
    await w.gateHit.promise;
    w.holdGeminiModel();
    w.gate.resolve();
    await start.started;
    await tick();

    expect(w.openedModels).toEqual([]);
    expect(w.crew.promptCalls).toEqual([]);
    const record = w.tasks.get(start.taskId);
    expect(record?.gate?.kind).toBe("quota-reset");
  });

  it("does not silently swap a captain-named model when it becomes held mid-prepare", async () => {
    const w = buildWorld({ claudeAtHigh: true, pauseAt: "worktree" });
    const start = await w.supervisor.intake.commission({
      title: "Run specifically on Gemini",
      intent: intentOf("run specifically on gemini"),
      shape: { intelligence: "high", override_model_id: `${GEMINI.provider}/${GEMINI.id}` },
    });
    await w.gateHit.promise;
    w.holdGeminiModel();
    w.gate.resolve();
    await start.started;
    await tick();

    expect(w.openedModels).toEqual([]);
    expect(w.crew.promptCalls).toEqual([]);
    expect(w.cards().find((c) => c.id === spentStartCardId("local", "high"))).toBeDefined();
  });

  it("holds the first turn on the lane instead of prompting if a hold arrives while dependencies install", async () => {
    const w = buildWorld({ claudeAtHigh: true, pauseAt: "install" });
    const start = await w.supervisor.intake.commission({
      title: "Hold during install",
      intent: intentOf("hold during install"),
      shape: { intelligence: "high" },
    });
    await w.gateHit.promise;
    w.holdGeminiModel();
    w.gate.resolve();
    await start.started;
    await tick();

    // Session opened before the hold arrived, but zero prompts were sent to the held model.
    expect(w.openedModels).toEqual([
      { provider: GEMINI.provider, id: GEMINI.id, accountId: AG_ACCOUNT },
    ]);
    expect(w.crew.promptCalls).toEqual([]);
    expect(w.inbox.pending(start.taskId).length).toBeGreaterThan(0);
  });

  it("re-routes a deferred start when a model hold arrives between routeTask and startTask", async () => {
    const w = buildWorld({ claudeAtHigh: true, pauseAt: "worktree" });
    const shape = { kind: "implement" as const, intelligence: "high" as const };
    w.gate.resolve();
    const taskId = "deferred-review";
    seedTask(w.tasks, {
      id: taskId,
      title: "Deferred review",
      prompt: "review code",
      status: "idle",
      kind: "work",
      shape,
    });
    const routed = await w.supervisor.placement.routeTask(taskId, "review code", shape, null);
    expect(routed?.choice).toEqual(GEMINI);
    expect(routed?.modelHeldAtRoute).toBeUndefined();

    // A sibling task hits a model hold AFTER routeTask() returned, BEFORE startTask() runs.
    w.holdGeminiModel();

    await w.supervisor.starts.startTask({
      taskId,
      title: "Deferred review",
      brief: "review code",
      repoId: null,
      routed,
      fresh: true,
    });
    await tick();

    expect(w.openedModels).toEqual([
      { provider: CLAUDE.provider, id: CLAUDE.id, accountId: CLAUDE_ACCOUNT },
    ]);
  });

  it("re-routes a remote work-computer start using facts.serveability() when machines reports a hold mid-prepare", async () => {
    const now = () => Date.now();
    const shortReset = now() + 2 * HOUR;
    const weeklyReset = now() + 5 * 24 * HOUR;
    const REMOTE = "linux-box";
    let remoteModelHeld: { since: number; resetsAt: number; limit?: string } | undefined;

    const remoteAccounts = (): AccountView[] => [
      {
        id: AG_ACCOUNT,
        label: "Antigravity",
        providerId: ANTIGRAVITY_PROVIDER_ID,
        kind: "subscription_oauth",
        enabled: true,
        connected: true,
        pinned: true,
        createdAt: 1,
        ...(remoteModelHeld
          ? {
              modelHolds: [
                {
                  model: GEMINI.id,
                  since: remoteModelHeld.since,
                  resetsAt: remoteModelHeld.resetsAt,
                  ...(remoteModelHeld.limit ? { limit: remoteModelHeld.limit } : {}),
                },
              ],
            }
          : {}),
      },
      {
        id: CLAUDE_ACCOUNT,
        label: "Claude",
        providerId: CLAUDE_PROVIDER_ID,
        kind: "subscription_oauth",
        enabled: true,
        connected: true,
        pinned: true,
        createdAt: 2,
      },
    ];
    const remoteQuota = (): QuotaSnapshotView => ({
      generatedAt: new Date(now()).toISOString(),
      fetchedAt: now(),
      providers: [
        {
          provider: "antigravity",
          label: "Antigravity",
          accountId: AG_ACCOUNT,
          accountLabel: "Antigravity",
          status: "ok",
          stale: false,
          windows: [
            {
              id: "model:gemini:7d",
              label: "weekly",
              percentRemaining: 90,
              resetsAtMs: weeklyReset,
            },
          ],
        },
        {
          provider: "claude",
          label: "Claude",
          accountId: CLAUDE_ACCOUNT,
          accountLabel: "Claude",
          status: "ok",
          stale: false,
          windows: [
            { id: "seven_day", label: "weekly", percentRemaining: 50, resetsAtMs: weeklyReset },
          ],
        },
      ],
    });
    const remoteServed = () => [
      { accountId: AG_ACCOUNT, models: [GEMINI] },
      { accountId: CLAUDE_ACCOUNT, models: [CLAUDE] },
    ];
    const poolNow = () => {
      const readings = heldReadings(remoteQuota().providers, remoteAccounts(), now());
      return {
        available: [GEMINI, CLAUDE],
        catalog: buildModelsCatalog(
          [
            { ...GEMINI, name: "Gemini" },
            { ...CLAUDE, name: "Claude" },
          ],
          readings,
          new Date(now()).toISOString(),
          now(),
        ).models,
        readings,
        note: "Linux box",
        place: "Linux box",
        deviceId: REMOTE,
      };
    };

    const gate = deferred<void>();
    const gateHit = deferred<void>();
    const crew = fakeCrewmate();
    const openedModels: { provider: string; id: string; accountId?: string }[] = [];
    const selectors = computerSelectors(
      (deviceId) =>
        deviceId === REMOTE
          ? {
              providers: [],
              accounts: remoteAccounts(),
              quota: remoteQuota(),
              served: remoteServed(),
            }
          : null,
      { now },
    );

    const h = setup(crew, {
      accountlessServes: () => false,
      accounts: homeAttachment(selectors),
      // Home-only serveability returns undefined for every remote account key.
      serveability: {
        cutOff: () => undefined,
        modelHeld: () => undefined,
        providerName: () => "Home",
      },
      machines: workComputer(REMOTE, "Linux box", {
        folders: () => true,
        install: async () => ({ outcome: "skipped", ms: 0 }),
        signInsOf: async () => ({
          providers: [],
          accounts: remoteAccounts(),
          quota: remoteQuota(),
          served: remoteServed(),
        }),
        served: async () => poolNow(),
        cutOffOf: () => undefined,
        modelHeldOf: (key: string, model: string) =>
          key === accountKeyOn(REMOTE, AG_ACCOUNT) && model === GEMINI.id
            ? remoteModelHeld
            : undefined,
        accountPlace: () => ({ provider: "Antigravity", where: "on Linux box" }),
        knows: () => true,
        servingAccount: () => undefined,
        prepare: async () => {
          gateHit.resolve();
          await gate.promise;
          return { cwd: "/remote/wt", branch: "fm/task-remote", cloned: false };
        },
        factories: () => {
          const open = async (spec: {
            model?: { provider: string; id: string };
            binding: { accountId?: string };
          }) => {
            if (spec.model) {
              openedModels.push({
                provider: spec.model.provider,
                id: spec.model.id,
                ...(spec.binding.accountId ? { accountId: spec.binding.accountId } : {}),
              });
              crew.modelRef = () => spec.model;
            }
            return crew;
          };
          return { pi: { open }, claude: { open } };
        },
      }),
      realRouter: (db) => {
        const settings = new SettingsStore(db);
        const slots = new ModelSlots({
          settings,
          accounts: () => [
            {
              accountId: AG_ACCOUNT,
              accountLabel: "Antigravity",
              providerId: GEMINI.provider,
              models: [GEMINI],
            },
            {
              accountId: CLAUDE_ACCOUNT,
              accountLabel: "Claude",
              providerId: CLAUDE.provider,
              models: [CLAUDE],
            },
          ],
          quotaModels: () => undefined,
        });
        slots.reconcile();
        for (const slot of ["premium", "high", "medium", "low"] as const) {
          slots.setSlotMembership(
            `${GEMINI.provider}/${GEMINI.id}`,
            slot,
            slot === "high" || slot === "medium",
          );
          slots.setSlotMembership(
            `${CLAUDE.provider}/${CLAUDE.id}`,
            slot,
            slot === "high" || slot === "medium",
          );
        }
        return new Router({
          decisions: new DecisionStore(db),
          settings,
          quota: {
            latest: () => undefined,
            latestModels: () => undefined,
          } as unknown as QuotaService,
          placedWork: new PlacedWorkScores(db, settings),
          availableModels: () => [],
          slots,
        });
      },
      bind: async (accountId) => fakeBinding(accountId),
    });

    const taskId = "remote-held-mid-prepare";
    const shape = { kind: "implement" as const, intelligence: "high" as const };
    seedTask(h.tasks, {
      id: taskId,
      title: "Remote start",
      prompt: "do remote work",
      status: "idle",
      kind: "work",
      deviceId: REMOTE,
      shape,
    });
    const routed = await h.supervisor.placement.routeTask(taskId, "do remote work", shape, REMOTE);
    expect(routed?.choice).toEqual(GEMINI);

    const startPromise = h.supervisor.starts.startTask({
      taskId,
      title: "Remote start",
      brief: "do remote work",
      repoId: null,
      routed,
      fresh: true,
    });
    await gateHit.promise;
    remoteModelHeld = { since: now(), resetsAt: shortReset, limit: "Gemini" };
    gate.resolve();
    await startPromise;
    await tick();

    expect(openedModels).toEqual([
      { provider: CLAUDE.provider, id: CLAUDE.id, accountId: CLAUDE_ACCOUNT },
    ]);
  });
});

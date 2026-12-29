import type { AccountView } from "@shared/accounts";
import type { DeviceView } from "@shared/devices";
import { PROTOCOL_VERSION } from "@shared/ipc";
import { UNMANAGED } from "@shared/managedPolicy";
import type { ComputerSignIns } from "@shared/signIns";
import { describe, expect, it, vi } from "vitest";
import { computerPortOf } from "../computers/computers";
import type { CoreServices } from "../coreServices";
import { DeviceSignIns } from "../devices/deviceSignIns";
import { accountHandlers } from "./accountHandlers";

const MINI: DeviceView = { id: "mini", kind: "work", name: "Mac mini", pairedAt: 1 };

const MINI_ACCOUNT: AccountView = {
  id: "acct-mini-1",
  providerId: "anthropic-claude",
  kind: "subscription_oauth",
  label: "Work Claude",
  enabled: true,
  pinned: false,
  connected: true,
  createdAt: 1,
  cutOff: { class: "refused", since: 1 },
};

const MINI_SIGN_INS: ComputerSignIns = {
  providers: [],
  accounts: [MINI_ACCOUNT],
  quota: null,
  forges: { signIns: [], hosts: [], servers: [], githubCli: false },
  custom: [],
  served: [],
};

function setupHandlers(changes: string[]) {
  const asked: Array<{ deviceId: string; channel: string; args: unknown[] }> = [];
  const tryAgain = vi.fn(() => true);
  const emitted: string[] = [];
  const reconcileCutOffs = vi.fn();
  const sweepGates = vi.fn(async () => {});

  const signIns = new DeviceSignIns({
    devices: () => [MINI],
    work: {
      ask: async (deviceId, channel, args) => {
        asked.push({ deviceId, channel, args: args as unknown[] });
        if (channel === "inf:sign-ins:list") return MINI_SIGN_INS;
        return { ok: true };
      },
      inReach: () => true,
      version: () => ({ contract: PROTOCOL_VERSION, takesWork: true, changes }),
      onWorkDevice: () => () => {},
    },
    emit: () => {},
    broadcastEvent: () => {},
  });

  const computerPort = computerPortOf(
    {
      providers: () => [],
      forges: {} as never,
      vault: { tryAgain } as never,
      homeQuota: {
        quota: { latest: () => undefined },
        setKeepGoingOnCredits: () => {},
        setAllowanceReader: async () => {},
        checkReader: async () => ({ ok: true, windows: [] }),
        refusedForLimit: () => [],
      },
      upkeep: {
        served: {
          forget: () => {},
          refresh: () => {},
          read: () => undefined,
          reads: () => false,
          speeds: () => undefined,
          speedExpiresAt: () => undefined,
          persistentUntil: () => undefined,
          servedSpeed: () => undefined,
          noteServedSpeed: () => {},
        },
        settings: {
          getRoutingSettings: () => ({ pins: [] }) as never,
          setRoutingSettings: () => {},
          getFirstmateAccount: () => null,
          setFirstmateAccount: () => {},
        },
        slots: { forgetProvider: () => {}, reconcile: () => {} },
        firstmate: {
          disconnectAccount: async () => {},
          boundAccount: () => null,
          isBusy: () => false,
        },
        sessions: { disconnectAccount: async () => {}, accountHasActiveTurns: () => false },
        emit: (channel) => {
          emitted.push(channel);
        },
      },
      firstRun: () => ({ reconcile: () => {} }),
      checkModels: async () => ({ outcome: "none" }),
      now: () => 1,
      copies: {} as never,
      folders: {} as never,
      policy: { current: () => UNMANAGED },
    },
    {
      signIns,
      policies: { of: () => null },
      reachOf: () => "in-reach",
      versions: { version: () => undefined },
      copies: { copiesOn: () => ({}) as never },
      orders: { ask: async () => ({}) },
    },
  );

  const services = {
    computerPort,
    supervisor: {
      reconcileCutOffs,
      watch: { sweepGates },
    },
  } as unknown as CoreServices;
  const handlers = accountHandlers(services);
  return {
    handlers,
    signIns,
    asked,
    tryAgain,
    emitted,
    reconcileCutOffs,
    sweepGates,
  };
}

describe("inf:accounts:resume-refused (#3321)", () => {
  it("clears the refusal hold on the home computer, updates models, and reconciles cut-offs and gates", async () => {
    const { handlers, signIns, tryAgain, emitted, reconcileCutOffs, sweepGates } = setupHandlers([
      "computer-account-refusal",
    ]);
    try {
      await expect(
        handlers["inf:accounts:resume-refused"]("acct-home-1", undefined),
      ).resolves.toEqual({
        ok: true,
      });
      expect(tryAgain).toHaveBeenCalledWith("acct-home-1");
      expect(emitted).toContain("inf:models:changed");
      expect(reconcileCutOffs).toHaveBeenCalledTimes(1);
      expect(sweepGates).toHaveBeenCalledTimes(1);
    } finally {
      signIns.dispose();
    }
  });

  it("exposes accountRefusal on DeviceSignIns and resumes a refused account on a work computer", async () => {
    const { handlers, signIns, asked, reconcileCutOffs, sweepGates } = setupHandlers([
      "computer-account-refusal",
    ]);
    try {
      await signIns.refresh("mini");
      expect(signIns.view()[0]?.accountRefusal).toBe(true);

      await expect(handlers["inf:accounts:resume-refused"]("acct-mini-1", "mini")).resolves.toEqual(
        {
          ok: true,
        },
      );
      expect(asked).toContainEqual({
        deviceId: "mini",
        channel: "inf:sign-ins:try-again",
        args: [{ accountId: "acct-mini-1" }],
      });
      expect(reconcileCutOffs).toHaveBeenCalledTimes(1);
      expect(sweepGates).toHaveBeenCalledTimes(1);
    } finally {
      signIns.dispose();
    }
  });

  it("omits accountRefusal and asks to update when a work computer lacks refusal support", async () => {
    const { handlers, signIns } = setupHandlers([]);
    try {
      await signIns.refresh("mini");
      expect(signIns.view()[0]?.accountRefusal).toBeUndefined();
      await expect(handlers["inf:accounts:resume-refused"]("acct-mini-1", "mini")).rejects.toThrow(
        "Update Infinitary on Mac mini to resume its accounts from here.",
      );
    } finally {
      signIns.dispose();
    }
  });
});

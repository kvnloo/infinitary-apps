import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AwakeHold } from "@core/placed/stayAwake";
import type { AwakePower } from "@shared/awake";
import { afterEach, describe, expect, it, vi } from "vitest";
import { electronAwakePort } from "./awakeHold";
import type { DesktopInhibitor } from "./host/desktopSleepInhibit";
import { LINUX_HOLD_LOOK_MS } from "./linuxAwakeHold";
import { MAC_POWER_LOOK_MS } from "./macPowerSource";

/**
 * INF-14680: on Linux the captain chose "the desktop's own blocker;
 * systemd's idle lock where none exists"; where neither is, the row says
 * Infinitary cannot keep the computer awake. A real child stands in for
 * `systemd-inhibit`, so the pipe, the exit and the stop are the real ones; a
 * real desktop service is asked in `desktopSleepInhibit.linux.integration.test.ts`.
 */
const folders: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function inhibitOnPath(script: string): { env: NodeJS.ProcessEnv; said: string; pid: string } {
  const folder = mkdtempSync(join(tmpdir(), "awake-"));
  folders.push(folder);
  const said = join(folder, "args");
  const pid = join(folder, "pid");
  const path = join(folder, "systemd-inhibit");
  writeFileSync(
    path,
    `#!/bin/sh\nprintf '%s\\n' "$@" > '${said}'\necho $$ > '${pid}'\n${script}\n`,
  );
  chmodSync(path, 0o755);
  return { env: { PATH: `${folder}:/usr/bin:/bin` }, said, pid };
}

const electron = {
  powerSaveBlocker: {} as never,
  powerMonitor: { isOnBatteryPower: () => false, on: () => {} } as never,
};

/** Node answers ESRCH only once it has collected the child, as it tells of its exit. */
const runs = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** A desktop a person signs in to and out of: it takes a block only while signed in. */
class Desktop implements DesktopInhibitor {
  blocks = 0;
  constructor(public signedIn: boolean) {}
  async take() {
    if (!this.signedIn) return undefined;
    this.blocks += 1;
    return {
      standing: async () => this.signedIn,
      release: async () => {
        this.blocks -= 1;
      },
    };
  }
}

function linux(desktop: Desktop, env: NodeJS.ProcessEnv, log?: (line: string) => void) {
  return electronAwakePort({
    electron,
    platform: "linux",
    packaged: true,
    env,
    childEnv: () => env,
    desktop,
    ...(log ? { log } : {}),
  });
}

const NO_INHIBIT = { PATH: "/nonexistent" };
const childOf = (pid: string) =>
  vi.waitFor(() => {
    const id = Number(readFileSync(pid, "utf8"));
    expect(id).toBeGreaterThan(0);
    return id;
  });

describe("the Linux hold", () => {
  it("holds idle sleep alone through systemd-inhibit where no desktop runs, until stopped", async () => {
    const { env, said, pid } = inhibitOnPath('exec "$5"');
    const port = linux(new Desktop(false), env);
    expect(port.can()).toBe(true);
    expect(port.start()).toBe(true);
    const child = await childOf(pid);
    expect(runs(child)).toBe(true);
    expect(readFileSync(said, "utf8").split("\n")).toEqual([
      "--what=idle",
      "--who=Infinitary",
      "--why=Your crew is working on this computer",
      "--mode=block",
      "cat",
      "",
    ]);
    port.stop();
    await vi.waitFor(() => expect(runs(child)).toBe(false));
    // A stop is not a failure: the next work holds again.
    expect(port.can()).toBe(true);
  });

  it("takes the desktop's own block where one runs, never systemd's beside it", async () => {
    const { env, pid } = inhibitOnPath('exec "$5"');
    const desktop = new Desktop(true);
    const port = linux(desktop, env);
    expect(port.start()).toBe(true);
    await vi.waitFor(() => expect(desktop.blocks).toBe(1));
    expect(existsSync(pid)).toBe(false);
    port.stop();
    await vi.waitFor(() => expect(desktop.blocks).toBe(0));
    // Work that ends before the desktop answers leaves no block behind.
    port.start();
    port.stop();
    await vi.waitFor(() => expect(desktop.blocks).toBe(0));
  });

  it("moves to the desktop's block within a minute of a sign-in, and back to systemd's after a sign-out", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { env, pid } = inhibitOnPath('exec "$5"');
    const desktop = new Desktop(false);
    const port = linux(desktop, env);
    port.start();
    const before = await childOf(pid);
    desktop.signedIn = true;
    vi.advanceTimersByTime(LINUX_HOLD_LOOK_MS);
    await vi.waitFor(() => expect(runs(before)).toBe(false));
    expect(desktop.blocks).toBe(1);

    desktop.signedIn = false;
    rmSync(pid);
    vi.advanceTimersByTime(LINUX_HOLD_LOOK_MS);
    const after = await childOf(pid);
    expect(runs(after)).toBe(true);
    port.stop();
    await vi.waitFor(() => expect(runs(after)).toBe(false));
  });

  it("says it cannot hold once systemd-inhibit ends on its own, and tells the hold to look again", async () => {
    const { env } = inhibitOnPath("echo 'Failed to inhibit: Access denied' >&2; exit 1");
    const lines: string[] = [];
    let told = 0;
    const port = linux(new Desktop(false), env, (line) => lines.push(line));
    port.onPower(() => {
      told += 1;
    });
    expect(port.start()).toBe(true);
    await vi.waitFor(() => expect(port.can()).toBe(false));
    expect(told).toBe(1);
    expect(port.start()).toBe(false);
    expect(lines.join("\n")).toContain("Access denied");
  });

  it("cannot hold with neither a desktop nor systemd-inhibit, until someone signs in", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const desktop = new Desktop(false);
    const port = linux(desktop, NO_INHIBIT);
    let told = 0;
    port.onPower(() => {
      told += 1;
    });
    await vi.waitFor(() => expect(port.can()).toBe(false));
    expect(port.start()).toBe(false);
    expect(told).toBe(1);
    desktop.signedIn = true;
    vi.advanceTimersByTime(LINUX_HOLD_LOOK_MS);
    await vi.waitFor(() => expect(port.can()).toBe(true));
    expect(told).toBe(2);
    expect(port.start()).toBe(true);
    await vi.waitFor(() => expect(desktop.blocks).toBe(1));
    port.stop();
    await vi.waitFor(() => expect(desktop.blocks).toBe(0));
  });

  it("reads the power stand-in only outside the packaged app", () => {
    const env = { INFINITARY_STAND_IN_POWER: "battery", PATH: "/nonexistent" };
    const run = (packaged: boolean) =>
      electronAwakePort({
        electron,
        platform: "darwin",
        packaged,
        env,
        childEnv: () => env,
      }).power();
    expect(run(false)).toBe("battery");
    expect(run(true)).toBe("plugged");
  });
});

describe("macOS 27 battery power fallback (#3366)", () => {
  function macElectron() {
    let nextId = 1;
    const active = new Set<number>();
    return {
      active,
      electron: {
        powerSaveBlocker: {
          start: () => {
            const id = nextId++;
            active.add(id);
            return id;
          },
          stop: (id: number) => {
            active.delete(id);
          },
          isStarted: (id: number) => active.has(id),
        },
        // Simulates Chromium 150 on macOS 27: always reports plugged in and never fires events.
        powerMonitor: {
          isOnBatteryPower: () => false,
          on: () => {},
        },
      } as unknown as Parameters<typeof electronAwakePort>[0]["electron"],
    };
  }

  it("drops the macOS idle-sleep hold on battery and tracks unplug/plug transitions on macOS 27", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let currentPower: AwakePower = "battery";
    const macPowerRead = vi.fn(async () => currentPower);
    const { active, electron } = macElectron();
    const port = electronAwakePort({
      electron,
      platform: "darwin",
      packaged: true,
      env: {},
      childEnv: () => ({}),
      systemVersion: "27.2.1",
      chromeVersion: "150.0.7871.250",
      macPowerRead,
    });
    const hold = new AwakeHold(port);
    try {
      hold.setWorking(true);
      await vi.waitFor(() => expect(hold.reading().power).toBe("battery"));
      // Default rule sleeps on battery, so NoIdleSleepAssertion must be dropped.
      expect(hold.held()).toBe(false);
      expect(active.size).toBe(0);

      // A standing direction that explicitly allows staying awake on battery still works.
      hold.setRule({ plugged: "keep", battery: "keep" });
      expect(hold.held()).toBe(true);
      expect(active.size).toBe(1);

      // A standing direction asking for sleep on battery takes effect because battery is seen.
      hold.setRule({ plugged: "keep", battery: "sleep" });
      expect(hold.held()).toBe(false);
      expect(active.size).toBe(0);

      // Plugging in the charger restores the hold on the next poll.
      currentPower = "plugged";
      vi.advanceTimersByTime(MAC_POWER_LOOK_MS);
      await vi.waitFor(() => expect(hold.reading().power).toBe("plugged"));
      expect(hold.held()).toBe(true);
      expect(active.size).toBe(1);

      // Unplugging again releases the hold.
      currentPower = "battery";
      vi.advanceTimersByTime(MAC_POWER_LOOK_MS);
      await vi.waitFor(() => expect(hold.reading().power).toBe("battery"));
      expect(hold.held()).toBe(false);
      expect(active.size).toBe(0);
    } finally {
      hold.dispose();
    }
    // Disposing the hold detaches the last power listener and stops polling.
    const callsAfterDispose = macPowerRead.mock.calls.length;
    vi.advanceTimersByTime(MAC_POWER_LOOK_MS * 3);
    await Promise.resolve();
    expect(macPowerRead).toHaveBeenCalledTimes(callsAfterDispose);
  });

  it("stays inactive on macOS < 27, on fixed Chromium 156+, and when STAND_IN_POWER is set", async () => {
    const macPowerRead = vi.fn(async (): Promise<AwakePower> => "battery");
    const { electron } = macElectron();
    for (const options of [
      { packaged: true, env: {}, systemVersion: "26.4.0", chromeVersion: "150.0.7871.250" },
      { packaged: true, env: {}, systemVersion: "27.2.1", chromeVersion: "156.0.8078.159" },
      {
        packaged: false,
        env: { INFINITARY_STAND_IN_POWER: "plugged" },
        systemVersion: "27.2.1",
        chromeVersion: "150.0.7871.250",
      },
    ]) {
      const port = electronAwakePort({
        electron,
        platform: "darwin",
        ...options,
        childEnv: () => options.env,
        macPowerRead,
      });
      const stop = port.onPower(() => {});
      await Promise.resolve();
      expect(port.power()).toBe("plugged");
      stop();
    }
    expect(macPowerRead).not.toHaveBeenCalled();
  });
});

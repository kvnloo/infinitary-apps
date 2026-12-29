import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AwakePower } from "@shared/awake";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../../tests/helpers/deferred";
import { scratchDir } from "../../tests/helpers/scratchDirs";
import {
  MAC_POWER_LOOK_MS,
  type MacPowerCalls,
  MacPowerWatcher,
  needsMacPowerFallback,
  parseMacPowerSourceType,
  parsePmsetBatteryOutput,
  readNativeMacPower,
  readPmsetPower,
} from "./macPowerSource";

afterEach(() => {
  vi.useRealTimers();
});

describe("needsMacPowerFallback (#3366)", () => {
  it("activates only on macOS 27+ running Chromium older than 156.0.8078.159", () => {
    expect(
      needsMacPowerFallback({
        platform: "darwin",
        systemVersion: "27.2.1",
        chromeVersion: "150.0.7871.250",
      }),
    ).toBe(true);
    expect(
      needsMacPowerFallback({
        platform: "darwin",
        systemVersion: "27.0.0",
        chromeVersion: "152.0.7977.169",
      }),
    ).toBe(true);
    expect(
      needsMacPowerFallback({
        platform: "darwin",
        systemVersion: "28.0.0",
        chromeVersion: "156.0.8078.158",
      }),
    ).toBe(true);

    // Chromium 156.0.8078.159+ carries commit 940a000d0a.
    expect(
      needsMacPowerFallback({
        platform: "darwin",
        systemVersion: "27.2.1",
        chromeVersion: "156.0.8078.159",
      }),
    ).toBe(false);
    expect(
      needsMacPowerFallback({
        platform: "darwin",
        systemVersion: "27.2.1",
        chromeVersion: "157.0.0.0",
      }),
    ).toBe(false);

    // Older macOS, non-macOS, or plain Node without Electron versions stay on stock powerMonitor.
    expect(
      needsMacPowerFallback({
        platform: "darwin",
        systemVersion: "26.4.0",
        chromeVersion: "150.0.7871.250",
      }),
    ).toBe(false);
    expect(
      needsMacPowerFallback({
        platform: "darwin",
        systemVersion: "15.3.1",
        chromeVersion: "150.0.7871.250",
      }),
    ).toBe(false);
    expect(
      needsMacPowerFallback({
        platform: "linux",
        systemVersion: "27.2.1",
        chromeVersion: "150.0.7871.250",
      }),
    ).toBe(false);
    expect(
      needsMacPowerFallback({
        platform: "win32",
        systemVersion: "27.2.1",
        chromeVersion: "150.0.7871.250",
      }),
    ).toBe(false);
    expect(
      needsMacPowerFallback({
        platform: "darwin",
        systemVersion: undefined,
        chromeVersion: "150.0.7871.250",
      }),
    ).toBe(false);
    expect(
      needsMacPowerFallback({
        platform: "darwin",
        systemVersion: "27.2.1",
        chromeVersion: undefined,
      }),
    ).toBe(false);
  });
});

describe("power source parsers (#3366)", () => {
  it("maps IOKit power source names and pmset -g batt output", () => {
    expect(parseMacPowerSourceType("Battery Power")).toBe("battery");
    expect(parseMacPowerSourceType("UPS Power")).toBe("battery");
    expect(parseMacPowerSourceType("AC Power")).toBe("plugged");
    expect(parseMacPowerSourceType("Unknown")).toBeUndefined();
    expect(parseMacPowerSourceType(undefined)).toBeUndefined();

    expect(
      parsePmsetBatteryOutput(
        "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1234)\t84%; discharging; 5:12 remaining present: true\n",
      ),
    ).toBe("battery");
    expect(
      parsePmsetBatteryOutput(
        "Now drawing from 'AC Power'\n -InternalBattery-0 (id=1234)\t84%; charging; 0:45 remaining present: true\n",
      ),
    ).toBe("plugged");
    // Desktop Macs (e.g. Mac Studio) print only the header line with no battery row.
    expect(parsePmsetBatteryOutput("Now drawing from 'AC Power'\n")).toBe("plugged");
    expect(parsePmsetBatteryOutput("Now drawing from 'UPS Power'\n")).toBe("battery");
    expect(parsePmsetBatteryOutput("")).toBeUndefined();
  });
});

describe("readNativeMacPower (#3366)", () => {
  function fakeCalls(options: {
    blob?: unknown;
    source?: unknown;
    label?: string;
    copyOk?: number;
    throwOnSource?: boolean;
  }): { calls: MacPowerCalls; released: unknown[] } {
    const released: unknown[] = [];
    const calls: MacPowerCalls = {
      copyPowerSourcesInfo: {
        async: (cb: unknown) => {
          (cb as (err: unknown, val: unknown) => void)(
            null,
            "blob" in options ? options.blob : { id: 1 },
          );
        },
      },
      providingPowerSourceType: {
        async: (_blob: unknown, cb: unknown) => {
          if (options.throwOnSource) {
            (cb as (err: unknown) => void)(new Error("iokit boom"));
            return;
          }
          (cb as (err: unknown, val: unknown) => void)(
            null,
            "source" in options ? options.source : { cf: "str" },
          );
        },
      },
      stringGetCString: {
        async: (_str: unknown, buf: unknown, _size: unknown, _enc: unknown, cb: unknown) => {
          if (options.label && Buffer.isBuffer(buf)) {
            buf.write(`${options.label}\0`, "utf8");
          }
          (cb as (err: unknown, val: number) => void)(null, options.copyOk ?? 1);
        },
      },
      release: {
        async: (cf: unknown, cb: unknown) => {
          released.push(cf);
          (cb as (err: unknown) => void)(null);
        },
      },
    };
    return { calls, released };
  }

  it("reads Battery Power, AC Power, and UPS Power and always releases the IOKit snapshot", async () => {
    for (const [label, expected] of [
      ["Battery Power", "battery"],
      ["AC Power", "plugged"],
      ["UPS Power", "battery"],
    ] as const) {
      const { calls, released } = fakeCalls({ label });
      expect(await readNativeMacPower(calls)).toBe(expected);
      expect(released).toHaveLength(1);
    }
  });

  it("releases the snapshot even when the source is null, copy fails, or a call errors", async () => {
    const nullSource = fakeCalls({ source: null });
    expect(await readNativeMacPower(nullSource.calls)).toBeUndefined();
    expect(nullSource.released).toHaveLength(1);

    const badCopy = fakeCalls({ label: "Battery Power", copyOk: 0 });
    expect(await readNativeMacPower(badCopy.calls)).toBeUndefined();
    expect(badCopy.released).toHaveLength(1);

    const errored = fakeCalls({ throwOnSource: true });
    await expect(readNativeMacPower(errored.calls)).rejects.toThrow("iokit boom");
    expect(errored.released).toHaveLength(1);

    const nullBlob = fakeCalls({ blob: null });
    expect(await readNativeMacPower(nullBlob.calls)).toBeUndefined();
    expect(nullBlob.released).toEqual([]);
  });
});

describe("readPmsetPower (#3366)", () => {
  function fakePmset(body: string): string {
    const file = join(scratchDir("infinitary-pmset-"), "pmset");
    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
    return file;
  }

  it("reads battery and AC output from pmset and handles failures cleanly", async () => {
    const onBattery = fakePmset("printf \"Now drawing from 'Battery Power'\\n\"");
    expect(await readPmsetPower(() => process.env, onBattery)).toBe("battery");

    const onAc = fakePmset("printf \"Now drawing from 'AC Power'\\n\"");
    expect(await readPmsetPower(() => process.env, onAc)).toBe("plugged");

    const failing = fakePmset("exit 1");
    expect(await readPmsetPower(() => process.env, failing)).toBeUndefined();
    expect(await readPmsetPower(() => process.env, "/nonexistent/pmset")).toBeUndefined();
  });
});

describe("MacPowerWatcher (#3366)", () => {
  it("tracks transitions, retains last known state across transient failures, logs once per streak, and stops cleanly", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let next: AwakePower | undefined = "battery";
    const reads = vi.fn(async () => next);
    const changes: AwakePower[] = [];
    const logs: string[] = [];
    const watcher = new MacPowerWatcher({
      read: reads,
      changed: () => changes.push(watcher.power()),
      log: (line) => logs.push(line),
    });

    watcher.start();
    await vi.waitFor(() => expect(watcher.power()).toBe("battery"));
    expect(changes).toEqual(["battery"]);

    // Transient failures must not falsely flip battery back to plugged in, and log only once.
    next = undefined;
    vi.advanceTimersByTime(MAC_POWER_LOOK_MS);
    await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(2));
    vi.advanceTimersByTime(MAC_POWER_LOOK_MS);
    await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(3));
    expect(watcher.power()).toBe("battery");
    expect(changes).toEqual(["battery"]);
    expect(logs).toHaveLength(1);

    // Plugging back in notifies once and clears the failure streak.
    next = "plugged";
    vi.advanceTimersByTime(MAC_POWER_LOOK_MS);
    await vi.waitFor(() => expect(watcher.power()).toBe("plugged"));
    expect(changes).toEqual(["battery", "plugged"]);

    // Stopping cancels polling completely.
    const countBeforeStop = reads.mock.calls.length;
    watcher.stop();
    vi.advanceTimersByTime(MAC_POWER_LOOK_MS * 3);
    await Promise.resolve();
    expect(reads).toHaveBeenCalledTimes(countBeforeStop);
  });

  it("re-reads immediately when refresh arrives while a read is already in flight", async () => {
    const first = deferred<AwakePower | undefined>();
    let calls = 0;
    const changes: AwakePower[] = [];
    const watcher = new MacPowerWatcher({
      read: () => {
        calls += 1;
        return calls === 1 ? first.promise : Promise.resolve("battery");
      },
      changed: () => changes.push(watcher.power()),
    });

    watcher.start();
    await vi.waitFor(() => expect(calls).toBe(1));
    watcher.refresh();
    first.resolve("plugged");
    await vi.waitFor(() => expect(watcher.power()).toBe("battery"));
    expect(calls).toBe(2);
    expect(changes).toEqual(["battery"]);
    watcher.stop();
  });
});

import type { AwakePort } from "@core/placed/stayAwake";
import { hostSystemVersion } from "@core/platform";
import type { AwakePower } from "@shared/awake";
import { settingFrom } from "@shared/envSettings";
import { type DesktopInhibitor, desktopInhibitor } from "./host/desktopSleepInhibit";
import { LinuxHold } from "./linuxAwakeHold";
import { MacPowerWatcher, needsMacPowerFallback, readMacPowerSource } from "./macPowerSource";

/** What a Linux computer's list of holds shows, which reads no catalog. */
// i18n-exempt: the system's own list of holds
const HOLD_WORDS = { app: "Infinitary", reason: "Your crew is working on this computer" };

type Electron = Pick<typeof import("electron"), "powerSaveBlocker" | "powerMonitor">;

/**
 * This computer's own way to stay awake (docs/helper.md, "Staying awake
 * while it works"), for the app and for work mode alike.
 *
 * On a Mac and a Windows PC it is Electron's `prevent-app-suspension`
 * blocker: macOS lists it under `pmset -g assertions` as the process's
 * NoIdleSleepAssertion (counted under PreventUserIdleSystemSleep) and Windows
 * under `powercfg /requests` as EXECUTION. Neither keeps the display on nor
 * stops a closed lid's sleep. Windows documents an execution request as
 * holding off idle sleep only where the PC sleeps by S3, so a Modern Standby
 * laptop may still sleep.
 *
 * On macOS 27 under Chromium older than 156.0.8078.159, Electron's
 * `powerMonitor.isOnBatteryPower()` reads moved `IOPMPowerSource` keys and
 * always answers plugged in without firing `on-battery` or `on-ac` (#3366),
 * so a Mac power watcher reads IOKit's providing power source instead.
 *
 * On Linux it is the desktop's own block on idle sleep, or `systemd-inhibit`
 * where no desktop offers one (`LinuxHold`).
 *
 * `INFINITARY_STAND_IN_POWER` (`plugged` or `battery`) stands in for the
 * power source in a run that is not the packaged app, so a journey on a
 * plugged-in runner reads battery.
 */
export function electronAwakePort(options: {
  electron: Electron;
  platform: NodeJS.Platform;
  packaged: boolean;
  env: NodeJS.ProcessEnv;
  /** The environment a child gets (`hostEnv`). */
  childEnv: () => NodeJS.ProcessEnv;
  log?: (line: string) => void;
  /**
   * Electron's power readings work only once the app is ready, which work
   * mode may not be when it starts: they are heard from then, and power reads
   * plugged in before.
   */
  ready?: Promise<unknown>;
  /** A test's stand-in for the Linux desktop's own block; absent asks the session bus. */
  desktop?: DesktopInhibitor;
  /** System version override for tests; defaults to Electron's `getSystemVersion()`. */
  systemVersion?: string;
  /** Chromium version override for tests; defaults to `process.versions.chrome`. */
  chromeVersion?: string;
  /** Test stand-in for macOS 27's IOKit/`pmset` power-source reader. */
  macPowerRead?: () => Promise<AwakePower | undefined>;
  /** Test stand-in for the macOS 27 power-source poll interval. */
  macPowerLookMs?: number;
}): AwakePort {
  const { electron, platform } = options;
  const listeners = new Set<() => void>();
  const tell = () => {
    for (const listener of listeners) listener();
  };
  const standIn = options.packaged ? undefined : settingFrom(options.env, "STAND_IN_POWER");
  const useMacPower =
    standIn !== "battery" &&
    standIn !== "plugged" &&
    needsMacPowerFallback({
      platform,
      systemVersion: options.systemVersion ?? hostSystemVersion(),
      chromeVersion: options.chromeVersion ?? process.versions.chrome,
    });
  const macPower = useMacPower
    ? new MacPowerWatcher({
        read: options.macPowerRead ?? (() => readMacPowerSource(options.childEnv)),
        changed: tell,
        ...(options.macPowerLookMs !== undefined ? { intervalMs: options.macPowerLookMs } : {}),
        ...(options.log ? { log: options.log } : {}),
      })
    : undefined;
  let ready = options.ready === undefined;
  const power = (): AwakePower => {
    if (standIn === "battery" || standIn === "plugged") return standIn;
    if (ready && electron.powerMonitor.isOnBatteryPower()) return "battery";
    return macPower ? macPower.power() : "plugged";
  };
  const onMonitor = () => {
    macPower?.refresh();
    tell();
  };
  const hear = () => {
    ready = true;
    electron.powerMonitor.on("on-ac", onMonitor);
    electron.powerMonitor.on("on-battery", onMonitor);
  };
  if (options.ready)
    void options.ready.then(() => {
      hear();
      tell();
    });
  else hear();
  const hearing = (listener: () => void) => {
    const first = listeners.size === 0;
    listeners.add(listener);
    if (first) macPower?.start();
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) macPower?.stop();
    };
  };

  if (platform !== "linux") {
    let blocker: number | undefined;
    return {
      can: () => true,
      start: () => {
        blocker = electron.powerSaveBlocker.start("prevent-app-suspension");
        return electron.powerSaveBlocker.isStarted(blocker);
      },
      stop: () => {
        if (blocker !== undefined) electron.powerSaveBlocker.stop(blocker);
        blocker = undefined;
      },
      power,
      onPower: hearing,
    };
  }

  const hold = new LinuxHold({
    desktop: options.desktop ?? desktopInhibitor(options.env, HOLD_WORDS),
    childEnv: options.childEnv,
    words: HOLD_WORDS,
    changed: tell,
    ...(options.log ? { log: options.log } : {}),
  });
  return {
    can: () => hold.can(),
    start: () => hold.start(),
    stop: () => hold.stop(),
    power,
    onPower: hearing,
  };
}

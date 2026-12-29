import { execFile } from "node:child_process";
import type { AwakePower } from "@shared/awake";
import { majorVersion } from "@shared/platform";
import koffi from "koffi";

/**
 * How often macOS 27's power source is checked while Electron's
 * `powerMonitor` cannot see the battery (#3366): Chromium 150 reads
 * `AppleRawCurrentCapacity` and `AppleRawMaxCapacity` as top-level
 * `IOPMPowerSource` keys, which moved on macOS 27, so `isOnBatteryPower()`
 * always returns false and `on-battery`/`on-ac` never fire.
 */
export const MAC_POWER_LOOK_MS = 10_000;

/** A power-source read that has not answered by then fails cleanly, never pinning a worker thread. */
export const MAC_POWER_READ_MS = 1_000;

/** First macOS major version where Chromium 150's IOPMPowerSource read broke (#3366). */
const MACOS_BROKEN_POWER_MONITOR_MAJOR = 27;

/** Chromium commit 940a000d0a ("Update BatteryLevelProvider for macOS 27") landed in 156.0.8078.159. */
const CHROMIUM_MACOS27_POWER_FIX = [156, 0, 8078, 159] as const;

/** `kCFStringEncodingUTF8` from CoreFoundation/CFString.h. */
const CF_STRING_ENCODING_UTF8 = 0x0800_0100;

/** Buffer size for IOKit power-source names ("AC Power", "Battery Power", "UPS Power"). */
const POWER_SOURCE_NAME_BYTES = 64;

function parseFourPartVersion(
  version: string | undefined,
): readonly [number, number, number, number] | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(version?.trim() ?? "");
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])];
}

function versionAtLeast(
  actual: readonly [number, number, number, number],
  target: readonly [number, number, number, number],
): boolean {
  for (let i = 0; i < 4; i++) {
    const a = actual[i] ?? 0;
    const b = target[i] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
}

/**
 * Whether this Electron process runs on macOS 27+ with a Chromium build older
 * than 156.0.8078.159, where `powerMonitor.isOnBatteryPower()` falsely reports
 * plugged in and never emits `on-battery` or `on-ac` (#3366).
 */
export function needsMacPowerFallback(input: {
  platform: NodeJS.Platform;
  systemVersion?: string;
  chromeVersion?: string;
}): boolean {
  if (input.platform !== "darwin") return false;
  const macMajor = majorVersion(input.systemVersion);
  if (macMajor === null || macMajor < MACOS_BROKEN_POWER_MONITOR_MAJOR) return false;
  const chrome = parseFourPartVersion(input.chromeVersion);
  if (!chrome) return false;
  return !versionAtLeast(chrome, CHROMIUM_MACOS27_POWER_FIX);
}

/** Maps IOKit's `IOPSGetProvidingPowerSourceType` string to Infinitary's power state. */
export function parseMacPowerSourceType(type: string | undefined): AwakePower | undefined {
  const value = type?.trim();
  // i18n-exempt: macOS IOKit kIOPM*PowerKey identifiers, never shown
  if (value === "Battery Power" || value === "UPS Power") return "battery";
  // i18n-exempt: macOS IOKit kIOPMACPowerKey identifier, never shown
  if (value === "AC Power") return "plugged";
  return undefined;
}

/** Parses `/usr/bin/pmset -g batt` output into Infinitary's power state. */
export function parsePmsetBatteryOutput(output: string): AwakePower | undefined {
  // i18n-exempt: macOS pmset -g batt fixed ASCII header, never shown
  const match = /Now drawing from '([^']+)'/.exec(output);
  return parseMacPowerSourceType(match?.[1]);
}

type NativeCall = { async: (...args: unknown[]) => void };

/** The IOKit and CoreFoundation calls `readNativeMacPower` makes on Koffi's worker threads. */
export type MacPowerCalls = {
  copyPowerSourcesInfo: NativeCall;
  providingPowerSourceType: NativeCall;
  stringGetCString: NativeCall;
  release: NativeCall;
};

function onWorker<T>(fn: NativeCall, ...args: unknown[]): Promise<T> {
  return new Promise((resolve, reject) => {
    try {
      fn.async(...args, (error: unknown, value: T) => (error ? reject(error) : resolve(value)));
    } catch (error) {
      reject(error);
    }
  });
}

function bind(): MacPowerCalls {
  const iokit = koffi.load("/System/Library/Frameworks/IOKit.framework/IOKit");
  const cf = koffi.load("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation");
  return {
    // i18n-exempt: C declarations koffi binds, read by no one
    copyPowerSourcesInfo: iokit.func("void *IOPSCopyPowerSourcesInfo()"),
    // i18n-exempt: C declarations koffi binds, read by no one
    providingPowerSourceType: iokit.func("void *IOPSGetProvidingPowerSourceType(void *snapshot)"),
    // i18n-exempt: C declarations koffi binds, read by no one
    stringGetCString: cf.func(
      "uint8_t CFStringGetCString(void *str, void *buf, int64 bufSize, uint32_t encoding)",
    ),
    // i18n-exempt: C declarations koffi binds, read by no one
    release: cf.func("void CFRelease(void *cf)"),
  };
}

/** Reads the providing power source from IOKit without spawning a subprocess. */
export async function readNativeMacPower(native: MacPowerCalls): Promise<AwakePower | undefined> {
  const blob = await onWorker<unknown>(native.copyPowerSourcesInfo);
  if (!blob) return undefined;
  try {
    // IOPSGetProvidingPowerSourceType returns a borrowed CFStringRef owned by the snapshot.
    const source = await onWorker<unknown>(native.providingPowerSourceType, blob);
    if (!source) return undefined;
    const buffer = Buffer.alloc(POWER_SOURCE_NAME_BYTES);
    const ok = await onWorker<number>(
      native.stringGetCString,
      source,
      buffer,
      buffer.length,
      CF_STRING_ENCODING_UTF8,
    );
    if (!ok) return undefined;
    const nul = buffer.indexOf(0);
    const text = buffer.subarray(0, nul < 0 ? buffer.length : nul).toString("utf8");
    return parseMacPowerSourceType(text);
  } finally {
    await onWorker<void>(native.release, blob).catch(() => undefined);
  }
}

/** At most one native IOKit call at a time, bounded so a stuck call never pins worker threads. */
function boundedRead(
  read: () => Promise<AwakePower | undefined>,
  timeoutMs = MAC_POWER_READ_MS,
): () => Promise<AwakePower | undefined> {
  let out = false;
  return () => {
    if (out) return Promise.resolve(undefined);
    out = true;
    const reading = read().then(
      (value) => {
        out = false;
        return value;
      },
      () => {
        out = false;
        return undefined;
      },
    );
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), timeoutMs);
      timer.unref();
    });
    return Promise.race([reading, limit]).finally(() => clearTimeout(timer));
  };
}

let sharedNative: (() => Promise<AwakePower | undefined>) | null | undefined;

function macNativePowerReader(): (() => Promise<AwakePower | undefined>) | null {
  if (sharedNative !== undefined) return sharedNative;
  try {
    const calls = bind();
    sharedNative = boundedRead(() => readNativeMacPower(calls));
  } catch {
    sharedNative = null;
  }
  return sharedNative;
}

/** Fallback when IOKit cannot bind: reads `/usr/bin/pmset -g batt` asynchronously. */
export function readPmsetPower(
  childEnv: () => NodeJS.ProcessEnv,
  pmsetPath = "/usr/bin/pmset",
): Promise<AwakePower | undefined> {
  return new Promise((resolve) => {
    execFile(
      pmsetPath,
      ["-g", "batt"],
      { env: childEnv(), timeout: MAC_POWER_READ_MS },
      (error, stdout) => {
        if (error) return resolve(undefined);
        resolve(parsePmsetBatteryOutput(stdout));
      },
    );
  });
}

/** Reads macOS power source through IOKit first, falling back to `pmset -g batt`. */
export async function readMacPowerSource(
  childEnv: () => NodeJS.ProcessEnv,
): Promise<AwakePower | undefined> {
  const native = macNativePowerReader();
  if (native) {
    const answer = await native();
    if (answer !== undefined) return answer;
  }
  return readPmsetPower(childEnv);
}

/**
 * Watches macOS's power source while Electron's `powerMonitor` cannot see the
 * battery on macOS 27 (#3366). Starts polling when the first listener attaches
 * and stops when the last detaches, keeping the last known reading across
 * transient read failures.
 */
export class MacPowerWatcher {
  private current: AwakePower = "plugged";
  private active = false;
  private looking = false;
  private lookAgain = false;
  private loggedFailure = false;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly options: {
      read: () => Promise<AwakePower | undefined>;
      changed: () => void;
      intervalMs?: number;
      log?: (line: string) => void;
    },
  ) {}

  power(): AwakePower {
    return this.current;
  }

  start(): void {
    if (this.active) return;
    this.active = true;
    const intervalMs = this.options.intervalMs ?? MAC_POWER_LOOK_MS;
    this.timer = setInterval(() => void this.look(), intervalMs);
    this.timer.unref?.();
    void this.look();
  }

  stop(): void {
    this.active = false;
    this.lookAgain = false;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  refresh(): void {
    if (!this.active) return;
    void this.look();
  }

  private async look(): Promise<void> {
    if (this.looking) {
      this.lookAgain = true;
      return;
    }
    this.looking = true;
    try {
      const next = await this.options.read().catch(() => undefined);
      if (next === undefined) {
        if (!this.loggedFailure) {
          this.loggedFailure = true;
          // i18n-exempt: a log line
          this.options.log?.("could not read macOS power source; keeping last reading");
        }
        return;
      }
      this.loggedFailure = false;
      if (next !== this.current) {
        this.current = next;
        if (this.active) this.options.changed();
      }
    } finally {
      this.looking = false;
      if (this.lookAgain && this.active) {
        this.lookAgain = false;
        void this.look();
      }
    }
  }
}

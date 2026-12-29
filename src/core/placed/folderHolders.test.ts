/**
 * The folder-holder stop signals a program only once its birth reads equal
 * to the one recorded with it (INF-3504, filed from INF-3457's test-run
 * cleanup; docs/leftover-programs.md, "At the close"). A failed read of the
 * process table proves nothing about who holds the number now, so the
 * program is left as it is and counts as surviving, never as ended.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { endHolder, endHolders, type FolderHolder } from "./folderHolders";
import type { ProcessReading } from "./processResources";

// INF-2570's Nov 3 leftovers: a VM process holding a closed task's folder.
const HOLDER: FolderHolder = {
  pid: 4242,
  started: "Tue Nov  3 21:25:01 2026",
  name: "qemu-system-aarch64",
};
const LISTED: ProcessReading = {
  pid: HOLDER.pid,
  parent: 1,
  group: HOLDER.pid,
  started: HOLDER.started,
  residentBytes: 2_147_483_648,
};

/** Each process table read in turn; null is a read that failed. */
function tableReads(...reads: (ProcessReading[] | null)[]): () => Promise<ProcessReading[] | null> {
  let next = 0;
  return async () => reads[Math.min(next++, reads.length - 1)] ?? null;
}

function recordSignals(): (string | number | undefined)[] {
  const sent: (string | number | undefined)[] = [];
  vi.spyOn(process, "kill").mockImplementation((_pid, name) => {
    sent.push(name);
    return true;
  });
  return sent;
}

const noWait = async () => {};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ending a folder holder", () => {
  it("sends no end request while the process table cannot be read", async () => {
    const sent = recordSignals();
    const outcome = await endHolder(HOLDER, {
      processes: tableReads(null),
      graceMs: 0,
      wait: noWait,
    });
    expect(sent).toEqual([]);
    expect(outcome.outcome).toBe("survived");
  });

  it("sends no kill once the table stops reading after the end request", async () => {
    const sent = recordSignals();
    // The first read confirms its birth; the program ignores the end request,
    // and every read after it fails.
    const outcome = await endHolder(HOLDER, {
      processes: tableReads([LISTED], null),
      graceMs: 0,
      wait: noWait,
    });
    expect(sent).toEqual(["SIGTERM"]);
    expect(outcome.outcome).toBe("survived");
  });
});

describe("endHolders batching (#3422)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("shares one process-table read per step across many holders", async () => {
    const killed: [number, string | number | undefined][] = [];
    vi.spyOn(process, "kill").mockImplementation(((
      pid: number,
      signal?: NodeJS.Signals | number,
    ) => {
      killed.push([pid, signal]);
      return true;
    }) as typeof process.kill);
    const holders: FolderHolder[] = [
      { pid: 41001, started: "linux:10", name: "worker-a" },
      { pid: 41002, started: "linux:11", name: "worker-b" },
      { pid: 41003, started: "linux:12", name: "worker-c" },
    ];
    let reads = 0;
    const rows = (pids: readonly number[]): ProcessReading[] =>
      pids.map((pid, idx) => ({
        pid,
        parent: 1,
        group: pid,
        started: `linux:${10 + (pid - 41001)}`,
        residentBytes: 0,
        bornMs: idx,
      }));
    const processes = async () => {
      reads++;
      // Read 1: all alive before SIGTERM; Read 2: 41001 & 41002 exited, 41003 still alive;
      // Read 3: 41003 still alive before SIGKILL; Read 4: all gone after SIGKILL.
      if (reads === 1) return rows([41001, 41002, 41003]);
      if (reads <= 3) return rows([41003]);
      return [];
    };
    const outcomes = await endHolders(holders, { processes, graceMs: 0, wait: noWait });
    expect(outcomes).toEqual([
      { pid: 41001, name: "worker-a", outcome: "ended", started: "linux:10" },
      { pid: 41002, name: "worker-b", outcome: "ended", started: "linux:11" },
      { pid: 41003, name: "worker-c", outcome: "killed", started: "linux:12" },
    ]);
    expect(reads).toBe(4);
    expect(killed).toEqual([
      [41001, "SIGTERM"],
      [41002, "SIGTERM"],
      [41003, "SIGTERM"],
      [41003, "SIGKILL"],
    ]);
  });
});

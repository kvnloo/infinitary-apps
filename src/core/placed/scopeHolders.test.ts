import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { leftoversKept, leftoversLine } from "@shared/leftoverPrograms";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { resetCrewGroups } from "../crewGroups";
import { sweepLeftovers } from "../tasks/leftoverPrograms";
import { taskStopsCommand } from "../tasks/taskStops";
import type { FolderHolder } from "./folderHolders";
import type { ProcessReading } from "./processResources";
import { findScopeHolders, readScopePids, type ScopeProcessInfo } from "./scopeHolders";

function row(
  pid: number,
  parent: number,
  started: string,
  extra: Partial<ProcessReading> = {},
): ProcessReading {
  return {
    pid,
    parent,
    group: pid,
    started,
    residentBytes: 0,
    bornMs: 10_000,
    ...extra,
  };
}

function writeScope(sliceDir: string, unit: string, pids: readonly number[]): string {
  const dir = join(sliceDir, `${unit}.scope`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "cgroup.procs"), `${pids.join("\n")}\n`);
  return dir;
}

describe("findScopeHolders (#3422)", () => {
  it("reads pids recursively across scopes and nested cgroups", async () => {
    const sliceDir = scratchDir("scope-pids-");
    const scopeA = writeScope(sliceDir, "infinitary-task-t1-aaaa", [1001, 1002]);
    mkdirSync(join(scopeA, "nested"), { recursive: true });
    writeFileSync(join(scopeA, "nested", "cgroup.procs"), "1003\n1\n");
    writeScope(sliceDir, "infinitary-task-t1-bbbb", [1004]);

    const pids = await readScopePids(sliceDir);
    expect([...pids].sort((a, b) => a - b)).toEqual([1001, 1002, 1003, 1004]);
  });

  it("finds reparented /tmp orphans while keeping infinitary-keeper, kept jobs, other tasks, and shared runtimes alone", async () => {
    const root = scratchDir("scope-exceptions-");
    const sliceDir = join(root, "infinitary-crew-t1.slice");
    const workDir = join(root, "work");
    const tempDir = join(root, "temp");
    const keptDir = join(root, "kept", "t1-s1");
    const outsideDir = join(root, "outside");
    for (const dir of [workDir, tempDir, keptDir, outsideDir]) mkdirSync(dir, { recursive: true });

    // Scope holds:
    // - 2001/2002: infinitary-keeper outer & inner (subreaper)
    // - 2003: orphaned /tmp program under inner -> MUST END
    // - 2004: kept job under inner holding keptDir -> MUST STAY
    // - 2005: child worker spawned by kept job 2004 (works in /tmp) -> MUST STAY
    // - 2006: program belonging to another live task (ownedElsewhere) -> MUST STAY
    // - 2007: child of 2006 -> MUST STAY
    // - 2008: shared VM writing outside task folders -> marked shared (MUST STAY)
    // - 2009: task-owned VM writing only inside tempDir -> MUST END
    writeScope(
      sliceDir,
      "infinitary-task-t1-abcd",
      [2001, 2002, 2003, 2004, 2005, 2006, 2007, 2008, 2009],
    );

    const rows: ProcessReading[] = [
      row(9000, 1, "linux:1"),
      row(2001, 1, "linux:10"),
      row(2002, 2001, "linux:11"),
      row(2003, 2002, "linux:12"),
      row(2004, 2002, "linux:13"),
      row(2005, 2004, "linux:14"),
      row(2006, 2002, "linux:15", { group: 7777 }),
      row(2007, 2006, "linux:16", { group: 8888 }),
      row(2008, 2002, "linux:17"),
      row(2009, 2002, "linux:18"),
    ];
    const info: Record<number, ScopeProcessInfo> = {
      2001: { name: "infinitary-keep", keeper: true, paths: [], written: [] },
      2002: { name: "infinitary-keep", keeper: true, paths: [], written: [] },
      2003: { name: "orphan-tool", keeper: false, paths: ["/tmp/scratch"], written: [] },
      2004: {
        name: "backup-daemon",
        keeper: false,
        paths: [join(keptDir, "run.log")],
        written: [],
      },
      2005: { name: "backup-worker", keeper: false, paths: ["/tmp"], written: [] },
      2006: { name: "other-heavy", keeper: false, paths: ["/tmp"], written: [] },
      2007: { name: "other-child", keeper: false, paths: ["/tmp"], written: [] },
      2008: {
        name: "qemu-system-x86",
        keeper: false,
        paths: [outsideDir],
        written: [join(outsideDir, "shared.img")],
      },
      2009: {
        name: "qemu-system-x86",
        keeper: false,
        paths: [tempDir],
        written: [join(tempDir, "task.img")],
      },
    };

    const reading = await findScopeHolders(sliceDir, {
      appPid: 9000,
      startedAt: 5_000,
      taskFolders: [workDir, tempDir],
      keptFolders: [keptDir],
      ownedElsewhere: (r) => r.group === 7777,
      readPass: async () => ({ rows }),
      inspectProcess: async (pid) =>
        info[pid] ?? { name: undefined, keeper: false, paths: [], written: [] },
    });

    expect(reading).toEqual({
      status: "checked",
      holders: [
        { pid: 2003, started: "linux:12", name: "orphan-tool" },
        { pid: 2008, started: "linux:17", name: "qemu-system-x86", shared: true },
        { pid: 2009, started: "linux:18", name: "qemu-system-x86" },
      ],
    });
  });

  it("returns unreadable when the scope has live pids but the process table fails", async () => {
    const sliceDir = scratchDir("scope-unreadable-");
    writeScope(sliceDir, "infinitary-task-t1-aaaa", [3001]);
    const reading = await findScopeHolders(sliceDir, {
      readPass: async () => ({ rows: null, failed: "proc unavailable" }),
    });
    expect(reading).toEqual({ status: "unreadable", why: "proc unavailable" });
  });
});

describe("sweepLeftovers with Linux systemd scopes (#3422)", () => {
  afterEach(() => {
    resetCrewGroups();
    vi.restoreAllMocks();
  });

  it("catches forked follow-up scope orphans and reports surviving scope programs on the timeline", async () => {
    const root = scratchDir("scope-sweep-follow-");
    const taskDir = join(root, "crewmates", "task-1");
    const sliceDir = join(root, "cgroup", "infinitary-crew-task_1.slice");
    mkdirSync(taskDir, { recursive: true });
    writeScope(sliceDir, "infinitary-task-task_1-1111", [5001, 5002]);

    let pass = 0;
    const endedBatches: number[][] = [];
    const scopeRows: Record<number, ProcessReading[]> = {
      // Pass 1: 5001 (spawner) and 5002 (stubborn survivor)
      1: [row(9000, 1, "linux:1"), row(5001, 1, "linux:50"), row(5002, 1, "linux:51")],
      // Pass 2: 5001 died and left forked child 5003; 5002 still alive
      2: [row(9000, 1, "linux:1"), row(5002, 1, "linux:51"), row(5003, 1, "linux:52")],
      // Pass 3: 5003 ended, 5002 still alive; 5004 spawned right at the end
      3: [row(9000, 1, "linux:1"), row(5002, 1, "linux:51"), row(5004, 1, "linux:53")],
      // Final survival check after MAX_SCOPE_PASSES: 5005 still in scope!
      4: [row(9000, 1, "linux:1"), row(5002, 1, "linux:51"), row(5005, 1, "linux:54")],
    };
    const allNames: Record<number, string> = {
      5001: "spawner",
      5002: "stubborn",
      5003: "child-1",
      5004: "child-2",
      5005: "straggler",
    };

    const report = await sweepLeftovers({
      taskId: "task-1",
      taskFolder: taskDir,
      folders: [],
      scopeDir: sliceDir,
      holders: { appPid: 9000 },
      scopeOptions: {
        readPass: async () => {
          pass++;
          return { rows: scopeRows[Math.min(pass, 4)] ?? [] };
        },
        inspectProcess: async (pid) => ({
          name: allNames[pid],
          keeper: false,
          paths: ["/tmp/scratch"],
          written: [],
        }),
      },
      endHolders: async (holders: readonly FolderHolder[]) => {
        endedBatches.push(holders.map((h) => h.pid));
        const nextRows = scopeRows[Math.min(endedBatches.length + 1, 4)] ?? [];
        writeScope(
          sliceDir,
          "infinitary-task-task_1-1111",
          nextRows.filter((r) => r.pid !== 9000).map((r) => r.pid),
        );
        return holders.map((h) => ({
          pid: h.pid,
          name: h.name,
          outcome: h.pid === 5002 ? "survived" : "killed",
          started: h.started,
        }));
      },
    });

    expect(endedBatches).toEqual([[5001, 5002], [5003], [5004]]);
    expect(report.holders).toBe("checked");
    expect(report.keptInFile).toBe(true);
    expect(leftoversKept(report).programs).toEqual([
      { pid: 5002, name: "stubborn", outcome: "survived", started: "linux:51" },
      { pid: 5005, name: "straggler", outcome: "survived", started: "linux:54" },
    ]);
    expect(leftoversLine(report)).toContain("stubborn (5002) is still running");
    expect(leftoversLine(report)).toContain("straggler (5005) is still running");
  });

  it("skips scope sweep when a carried-on task handed stops to an open successor", async () => {
    const root = scratchDir("scope-handed-stops-");
    const oldDir = join(root, "crewmates", "task-old");
    const newDir = join(root, "crewmates", "task-new");
    const sliceDir = join(root, "cgroup", "infinitary-crew-task_old.slice");
    mkdirSync(oldDir, { recursive: true });
    mkdirSync(newDir, { recursive: true });
    taskStopsCommand(oldDir, Date.now).add({ label: "dev server", command: "true" });
    writeScope(sliceDir, "infinitary-task-task_old-1111", [6001]);

    const ended: number[] = [];
    const report = await sweepLeftovers({
      taskId: "task-old",
      taskFolder: oldDir,
      folders: [],
      handTo: { folder: newDir, key: "INF-99" },
      scopeDir: sliceDir,
      holders: { appPid: 9000 },
      scopeOptions: {
        readPass: async () => ({ rows: [row(9000, 1, "linux:1"), row(6001, 1, "linux:60")] }),
        inspectProcess: async () => ({
          name: "dev-server",
          keeper: false,
          paths: ["/tmp"],
          written: [],
        }),
      },
      endHolders: async (holders) => {
        ended.push(...holders.map((h) => h.pid));
        return [];
      },
    });

    expect(ended).toEqual([]);
    expect(report.handed).toBe(1);
    expect(report.handedTo).toBe("INF-99");
    expect(report.programs).toEqual([]);
  });

  it("still sweeps scope orphans on a carried-on task with no handed stops, while leaving handed keeps running", async () => {
    const root = scratchDir("scope-handed-keeps-");
    const oldDir = join(root, "crewmates", "task-old");
    const newDir = join(root, "crewmates", "task-new");
    const sliceDir = join(root, "cgroup", "infinitary-crew-task_old.slice");
    mkdirSync(oldDir, { recursive: true });
    mkdirSync(newDir, { recursive: true });
    const keep = taskStopsCommand(oldDir, Date.now).keep({
      label: "kept job",
      check: "true",
      remove: "true",
    }).kept;
    const keepFolder = keep?.folder ?? "";
    writeScope(sliceDir, "infinitary-task-task_old-1111", [7001, 7002]);

    const ended: number[] = [];
    const report = await sweepLeftovers({
      taskId: "task-old",
      taskFolder: oldDir,
      folders: [],
      handTo: { folder: newDir, key: "INF-100" },
      scopeDir: sliceDir,
      holders: { appPid: 9000 },
      scopeOptions: {
        readPass: async () => ({
          rows: [row(9000, 1, "linux:1"), row(7001, 1, "linux:70"), row(7002, 1, "linux:71")],
        }),
        inspectProcess: async (pid) =>
          pid === 7001
            ? {
                name: "kept-daemon",
                keeper: false,
                paths: [join(keepFolder, "out.log")],
                written: [],
              }
            : { name: "stray", keeper: false, paths: ["/tmp"], written: [] },
      },
      endHolders: async (holders) => {
        ended.push(...holders.map((h) => h.pid));
        writeScope(sliceDir, "infinitary-task-task_old-1111", [7001]);
        return holders.map((h) => ({
          pid: h.pid,
          name: h.name,
          outcome: "ended" as const,
          started: h.started,
        }));
      },
    });

    expect(ended).toEqual([7002]);
    expect(report.handedKeeps).toBe(1);
    expect(report.programs).toEqual([
      { pid: 7002, name: "stray", outcome: "ended", started: "linux:71" },
    ]);
  });

  it("protects an already-kept job folder on disk after a placed task returns with an empty stops.json", async () => {
    const root = scratchDir("scope-returned-keep-");
    const taskDir = join(root, "work", "tasks", "task-returned");
    const sliceDir = join(root, "cgroup", "infinitary-crew-task_returned.slice");
    mkdirSync(taskDir, { recursive: true });
    // Create the kept folder as if the task registered a keep before moving off this machine.
    const keep = taskStopsCommand(taskDir, Date.now).keep({
      label: "kept daemon",
      check: "true",
      remove: "true",
    }).kept;
    const keepFolder = keep?.folder ?? "";
    // Simulate the earlier move-off consuming stops.json (so stops.json is now empty on disk).
    await sweepLeftovers({
      taskId: "task-returned",
      taskFolder: taskDir,
      folders: [],
      keeps: "keep",
      scopeDir: "",
    });
    writeScope(sliceDir, "infinitary-task-task_returned-2222", [7101, 7102]);

    // Task returns and closes without keptFolders passed in (matching placedLeftovers).
    const ended: number[] = [];
    const report = await sweepLeftovers({
      taskId: "task-returned",
      taskFolder: taskDir,
      folders: [],
      keeps: "remove",
      scopeDir: sliceDir,
      holders: { appPid: 9000 },
      scopeOptions: {
        readPass: async () => ({
          rows: [row(9000, 1, "linux:1"), row(7101, 1, "linux:71"), row(7102, 1, "linux:72")],
        }),
        inspectProcess: async (pid) =>
          pid === 7101
            ? {
                name: "kept-daemon",
                keeper: false,
                paths: [join(keepFolder, "kept-daemon")],
                written: [],
              }
            : { name: "stray", keeper: false, paths: ["/tmp"], written: [] },
      },
      endHolders: async (holders) => {
        ended.push(...holders.map((h) => h.pid));
        writeScope(sliceDir, "infinitary-task-task_returned-2222", [7101]);
        return holders.map((h) => ({
          pid: h.pid,
          name: h.name,
          outcome: "ended" as const,
          started: h.started,
        }));
      },
    });

    expect(ended).toEqual([7102]);
    expect(report.programs).toEqual([
      { pid: 7102, name: "stray", outcome: "ended", started: "linux:72" },
    ]);
  });

  it("does not protect a kept folder whose remove command ran cleanly on discard", async () => {
    const root = scratchDir("scope-removed-keep-");
    const taskDir = join(root, "work", "tasks", "task-drop");
    const sliceDir = join(root, "cgroup", "infinitary-crew-task_drop.slice");
    mkdirSync(taskDir, { recursive: true });
    const keep = taskStopsCommand(taskDir, Date.now).keep({
      label: "removed daemon",
      check: "true",
      remove: "true",
    }).kept;
    const keepFolder = keep?.folder ?? "";
    writeScope(sliceDir, "infinitary-task-task_drop-3333", [7201]);

    const ended: number[] = [];
    const report = await sweepLeftovers({
      taskId: "task-drop",
      taskFolder: taskDir,
      folders: [],
      keeps: "remove",
      scopeDir: sliceDir,
      holders: { appPid: 9000 },
      scopeOptions: {
        readPass: async () => ({
          rows: [row(9000, 1, "linux:1"), row(7201, 1, "linux:73")],
        }),
        inspectProcess: async () => ({
          name: "lingering-daemon",
          keeper: false,
          paths: [join(keepFolder, "daemon.log")],
          written: [],
        }),
      },
      endHolders: async (holders) => {
        ended.push(...holders.map((h) => h.pid));
        writeScope(sliceDir, "infinitary-task-task_drop-3333", []);
        return holders.map((h) => ({
          pid: h.pid,
          name: h.name,
          outcome: "ended" as const,
          started: h.started,
        }));
      },
    });

    expect(ended).toEqual([7201]);
    expect(report.removed).toEqual([{ label: "removed daemon", outcome: "ran" }]);
  });

  it.runIf(process.platform !== "win32" && process.getuid?.() !== 0)(
    "reports unreadable instead of checked when cgroup.procs or a nested scope denies permission",
    async () => {
      const root = scratchDir("scope-eacces-");
      const sliceDir = join(root, "infinitary-crew-denied.slice");
      const nestedDir = join(sliceDir, "infinitary-task-denied-1111.scope");
      mkdirSync(nestedDir, { recursive: true });
      const procsFile = join(nestedDir, "cgroup.procs");
      writeFileSync(procsFile, "4242\n");
      chmodSync(procsFile, 0o000);
      try {
        await expect(readScopePids(sliceDir)).rejects.toMatchObject({ code: "EACCES" });
        const fileReading = await findScopeHolders(sliceDir);
        expect(fileReading.status).toBe("unreadable");
      } finally {
        chmodSync(procsFile, 0o600);
      }

      chmodSync(nestedDir, 0o000);
      try {
        await expect(readScopePids(sliceDir)).rejects.toMatchObject({ code: "EACCES" });
        const dirReading = await findScopeHolders(sliceDir);
        expect(dirReading.status).toBe("unreadable");
      } finally {
        chmodSync(nestedDir, 0o700);
      }
    },
  );
});

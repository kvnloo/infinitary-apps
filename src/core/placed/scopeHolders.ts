import type { Dirent } from "node:fs";
import { readdir, readFile, readlink } from "node:fs/promises";
import { basename, join } from "node:path";
import { cutText } from "@shared/textCut";
import {
  BIRTH_PRECISION_MS,
  type FolderHolder,
  type HolderOptions,
  type HoldersReading,
  ownFamily,
} from "./folderHolders";
import { procOpenFiles, procWrittenFiles } from "./openFiles";
import { type ProcessReading, readProcessPass } from "./processResources";
import { isRuntime, mayBeShared } from "./sharedRuntimes";
import { prefixesOf, under } from "./workingFolders";

/**
 * Programs still living inside a closed task's Linux systemd scopes
 * (docs/leftover-programs.md, "Programs in its systemd scopes"; #3422).
 *
 * On Linux, every program the app starts for a task runs in a transient scope
 * inside `infinitary-crew-<task>.slice` (`src/core/crewGroups.ts`). A program
 * that lost its parent and works in `/tmp` rather than the task's own folders
 * still sits in that slice. Reading `cgroup.procs` under the slice finds it
 * regardless of which folder it uses, while preserving the same exceptions as
 * the folder sweep: the app's own family, the app's own `infinitary-keeper`
 * subreapers, jobs the person asked to keep, runs owned by another open task,
 * and virtual machines or container runtimes other work may share.
 *
 * Only each program's short name (`comm`), its executable file name when
 * checking the keeper, its open/written file paths against known folders, and
 * its process-table row are read; never arguments or environment.
 */

const KEEPER_COMM = "infinitary-keep";
const KEEPER_EXE = "infinitary-keeper";
const MAX_CGROUP_DEPTH = 8;
const INSPECT_BATCH = 32;

export type ScopeProcessInfo = {
  /** Program short name (`/proc/<pid>/comm`); undefined when the process exited (`ENOENT`). */
  name: string | undefined;
  /** Whether this process is one of the app's `infinitary-keeper` subreapers. */
  keeper: boolean;
  /** Executable, working folder, and open files when `keptFolders` are present (paths stripped of ` (deleted)`). */
  paths: readonly string[];
  /** Files open for writing when the program is a VM/container runtime. */
  written: readonly string[];
};

export type ScopeHoldersOptions = HolderOptions & {
  /** Folders of jobs the person asked to keep running: their holders and descendants stay. */
  keptFolders?: readonly string[];
  /** The task's working copy and temp folder, to tell a task-owned runtime from a shared one. */
  taskFolders?: readonly string[];
  /** Test seam: read the process table instead of calling `readProcessPass`. */
  readPass?: () => Promise<{ rows: ProcessReading[] | null; failed?: string }>;
  /** Test seam: inspect one process instead of reading `/proc/<pid>`. */
  inspectProcess?: (pid: number, needPaths: boolean) => Promise<ScopeProcessInfo>;
};

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * Reads every living pid listed in `cgroup.procs` under a task's cgroup slice
 * directory (every transient `*.scope` and any nested sub-cgroup). Missing
 * folders (`ENOENT`/`ENOTDIR`) are ignored because systemd `--collect` removes
 * scopes as soon as they empty; any other error propagates so callers report
 * the sweep as unreadable instead of falsely clean.
 */
export async function readScopePids(scopeDir: string): Promise<Set<number>> {
  const pids = new Set<number>();
  const walk = async (dir: string, depth: number): Promise<void> => {
    let text: string | undefined;
    try {
      text = await readFile(join(dir, "cgroup.procs"), "utf8");
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    if (text !== undefined) {
      for (const line of text.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const pid = Number(trimmed);
        if (Number.isSafeInteger(pid) && pid > 1) pids.add(pid);
      }
    }
    if (depth >= MAX_CGROUP_DEPTH) return;
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      await walk(join(dir, entry.name), depth + 1);
    }
  };
  await walk(scopeDir, 0);
  return pids;
}

async function inspectProc(pid: number, needPaths: boolean): Promise<ScopeProcessInfo> {
  let comm: string;
  try {
    comm = (await readFile(`/proc/${pid}/comm`, "utf8")).trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { name: undefined, keeper: false, paths: [], written: [] };
    }
    comm = "";
  }
  let exe: string | undefined;
  if (comm === KEEPER_COMM || needPaths) {
    const link = await readlink(`/proc/${pid}/exe`).catch(() => undefined);
    exe = link?.replace(/ \(deleted\)$/, "");
  }
  if (comm === KEEPER_COMM) {
    const exeName = exe ? basename(exe) : undefined;
    if (exeName === undefined || exeName === KEEPER_EXE) {
      return { name: comm, keeper: true, paths: [], written: [] };
    }
  }
  const paths: string[] = [];
  if (needPaths) {
    if (exe) paths.push(exe);
    const cwd = await readlink(`/proc/${pid}/cwd`).catch(() => undefined);
    if (cwd) paths.push(cwd.replace(/ \(deleted\)$/, ""));
    for (const file of await procOpenFiles(pid)) paths.push(file.replace(/ \(deleted\)$/, ""));
  }
  const written = isRuntime(comm) ? await procWrittenFiles(pid) : [];
  return { name: comm, keeper: false, paths, written };
}

function hasAncestorIn(
  pid: number,
  byPid: ReadonlyMap<number, ProcessReading>,
  stopAt: ReadonlySet<number>,
  matches: (row: ProcessReading) => boolean,
): boolean {
  let current = byPid.get(pid)?.parent;
  const seen = new Set<number>([pid]);
  while (current !== undefined && current > 1 && !seen.has(current)) {
    if (stopAt.has(current)) return false;
    const row = byPid.get(current);
    if (!row) return false;
    if (matches(row)) return true;
    seen.add(current);
    current = row.parent;
  }
  return false;
}

/**
 * Lists the programs still inside `scopeDir` that belong to no live exception
 * (app family, `infinitary-keeper`, kept jobs, another open task's heavy-run
 * group, or pre-start programs). Shared VM/container runtimes are returned
 * marked `shared: true` so the caller leaves them alone, matching
 * `findFolderHolders`.
 */
export async function findScopeHolders(
  scopeDir: string,
  options: ScopeHoldersOptions = {},
): Promise<HoldersReading> {
  let pids: Set<number>;
  try {
    pids = await readScopePids(scopeDir);
  } catch (error) {
    return {
      status: "unreadable",
      why: error instanceof Error ? error.message : String(error),
    };
  }
  if (pids.size === 0) return { status: "checked", holders: [] };

  const pass = options.readPass ? await options.readPass() : await readProcessPass();
  const rows = pass.rows;
  if (!rows) {
    // i18n-exempt: a reading's cause, printed only by this repository's test runs
    return { status: "unreadable", why: pass.failed ?? "the process table could not be read" };
  }

  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const family = ownFamily(rows, options.appPid ?? process.pid, options.protectDescendants ?? true);
  const liveRows: ProcessReading[] = [];
  for (const pid of pids) {
    const row = byPid.get(pid);
    if (!row || row.exited || row.pid <= 1) continue;
    if (family.has(row.pid)) continue;
    if (
      options.startedAt !== undefined &&
      row.bornMs !== undefined &&
      row.bornMs + BIRTH_PRECISION_MS < options.startedAt
    ) {
      continue;
    }
    liveRows.push(row);
  }
  if (liveRows.length === 0) return { status: "checked", holders: [] };

  const taskPrefixes = await prefixesOf(options.taskFolders ?? []);
  const keptPrefixes = await prefixesOf(options.keptFolders ?? []);
  const needPaths = keptPrefixes.length > 0;
  const inspect = options.inspectProcess ?? inspectProc;

  const infoByPid = new Map<number, ScopeProcessInfo>();
  for (let start = 0; start < liveRows.length; start += INSPECT_BATCH) {
    const batch = liveRows.slice(start, start + INSPECT_BATCH);
    const results = await Promise.all(
      batch.map(async (row) => [row.pid, await inspect(row.pid, needPaths)] as const),
    );
    for (const [pid, info] of results) infoByPid.set(pid, info);
  }

  const keepers = new Set<number>();
  const exempt = new Set<number>();
  const shared = new Set<number>();
  for (const row of liveRows) {
    const info = infoByPid.get(row.pid);
    if (!info || info.name === undefined) continue;
    if (info.keeper) {
      keepers.add(row.pid);
      continue;
    }
    if (options.ownedElsewhere?.(row)) {
      exempt.add(row.pid);
      continue;
    }
    if (needPaths && info.paths.some((file) => under(file, keptPrefixes))) {
      exempt.add(row.pid);
      continue;
    }
    if (isRuntime(info.name)) {
      const inside = info.written.filter((file) => under(file, taskPrefixes)).length;
      const writes = { inside: inside > 0, outside: inside < info.written.length };
      if (mayBeShared(info.name, writes)) shared.add(row.pid);
    }
  }

  const holders: FolderHolder[] = [];
  for (const row of liveRows) {
    const info = infoByPid.get(row.pid);
    if (!info || info.name === undefined || keepers.has(row.pid)) continue;
    if (
      exempt.has(row.pid) ||
      hasAncestorIn(
        row.pid,
        byPid,
        keepers,
        (ancestor) => exempt.has(ancestor.pid) || options.ownedElsewhere?.(ancestor) === true,
      )
    ) {
      continue;
    }
    const isShared =
      shared.has(row.pid) || hasAncestorIn(row.pid, byPid, keepers, (a) => shared.has(a.pid));
    holders.push({
      pid: row.pid,
      started: row.started,
      name: cutText(info.name, 64),
      ...(isShared ? { shared: true } : {}),
    });
  }

  return { status: "checked", holders };
}

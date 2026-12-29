import { readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { COMMITS_UNDER_READ } from "@shared/work";
import { branchWorkGoesInto } from "@shared/workingBranch";
import { changeCountFrom } from "../batches/countFrom";
import type { TaskRecord } from "../storage/taskRecords";
import { TaskGraph } from "../tasks/taskGraph";
import { TaskService } from "../tasks/taskService";
import type { ChangeLineCount } from "../workspace/workspaceService";
import type { CrewSupervisorOptions } from "./crewSupervisorOptions";

/**
 * How many background change line counts may run at once across open cards:
 * keeps a refresh pass over many open cards from spawning an unbounded storm
 * of git processes.
 */
export const LINE_READ_CONCURRENCY = 4;

const COMMIT_SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/i;

type CountedSnapshot = {
  head: string;
  inputsKey: string;
  baseTip: string | undefined;
};

export type ChangeLineBatchInputs = {
  offered: string | undefined;
  workingBranch: string;
  batchBases: string[];
  ownEarlier: ReturnType<typeof changeCountFrom>["ownEarlier"];
  startedOn: string | undefined;
  approvals: ReturnType<TaskGraph["approvedBeside"]>;
  inputsKey: string;
};

export type ChangeLineTarget = {
  /** Identifies where the task's working copy lives so a move invalidates the cache. */
  placeKey: string;
  /** Local repository details for zero-spawn ref checks; absent for remote computers. */
  local?: { repoDir: string; branch: string };
  /** Reads the current head and line count once a concurrency slot is acquired. */
  read: (
    current: TaskRecord,
    inputs: ChangeLineBatchInputs,
    alreadyCounted: (head: string) => boolean,
  ) => Promise<{
    head: string;
    reading:
      | Pick<
          ChangeLineCount,
          "base" | "added" | "deleted" | "generated" | "projectFiles" | "projectSettings"
        >
      | null
      | undefined;
  } | null>;
  /** Whether the task moved to another place or version since `record`. */
  moved: (current: TaskRecord) => boolean;
};

/** Whether a task's change is already closed or merged, so its saved count is final. */
function isSettledForLines(record: TaskRecord): boolean {
  return (
    TaskService.isClosed(record) ||
    record.delivery?.ci === "merged" ||
    TaskGraph.mergedAt(record) !== undefined
  );
}

/**
 * The repository's per-worktree `gitDir` (where `HEAD` lives) and shared
 * `commonDir` (where `refs/` and `packed-refs` live), read without spawning
 * git. Undefined when `repoDir` is not a standard loose/packed-refs git
 * repository (including reftable repos or missing paths).
 */
async function gitDirs(
  repoDir: string,
): Promise<{ gitDir: string; commonDir: string } | undefined> {
  const dotGit = join(repoDir, ".git");
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(dotGit);
  } catch {
    return undefined;
  }
  let gitDir: string;
  if (info.isDirectory()) {
    gitDir = dotGit;
  } else if (info.isFile()) {
    const text = await readFile(dotGit, "utf8").catch(() => "");
    const match = /^gitdir:\s*(.+)$/m.exec(text);
    const raw = match?.[1]?.trim();
    if (!raw) return undefined;
    gitDir = resolve(repoDir, raw);
  } else {
    return undefined;
  }
  const commonText = await readFile(join(gitDir, "commondir"), "utf8").catch(() => "");
  const commonDir = commonText.trim() ? resolve(gitDir, commonText.trim()) : gitDir;
  const reftable = await stat(join(commonDir, "reftable")).catch(() => undefined);
  if (reftable) return undefined;
  return { gitDir, commonDir };
}

/** Reads the symbolic target of a loose ref (e.g. `refs/heads/main`), if symbolic. */
async function readSymbolicRef(commonDir: string, ref: string): Promise<string | undefined> {
  const text = await readFile(join(commonDir, ref), "utf8").catch(() => "");
  const match = /^ref:\s*(.+)$/.exec(text.trim());
  return match?.[1]?.trim();
}

/** Resolves a git ref to its commit SHA via loose files and `packed-refs`, without spawning git. */
async function readGitRef(commonDir: string, ref: string, depth = 0): Promise<string | undefined> {
  if (depth > 5) return undefined;
  const loose = await readFile(join(commonDir, ref), "utf8").catch(() => undefined);
  if (loose !== undefined) {
    const trimmed = loose.trim();
    const sym = /^ref:\s*(.+)$/.exec(trimmed);
    const target = sym?.[1]?.trim();
    if (target) return readGitRef(commonDir, target, depth + 1);
    return COMMIT_SHA_RE.test(trimmed) ? trimmed : undefined;
  }
  const packed = await readFile(join(commonDir, "packed-refs"), "utf8").catch(() => undefined);
  if (!packed) return undefined;
  for (const line of packed.split("\n")) {
    if (!line || line.startsWith("#") || line.startsWith("^")) continue;
    const space = line.indexOf(" ");
    if (space <= 0) continue;
    const sha = line.slice(0, space);
    const name = line.slice(space + 1).trim();
    if (name === ref && COMMIT_SHA_RE.test(sha)) return sha;
  }
  return undefined;
}

/**
 * The default/working review base ref and its current commit SHA (`ref=sha`),
 * mirroring `reviewDiffBase` + `defaultBranchName` without spawning git.
 */
async function readBaseRefTip(
  repoDir: string,
  workingBranch?: string,
): Promise<string | undefined> {
  const dirs = await gitDirs(repoDir);
  if (!dirs) return undefined;
  const { gitDir, commonDir } = dirs;
  const pick = async (name: string): Promise<string | undefined> => {
    const remote = `refs/remotes/origin/${name}`;
    const remoteSha = await readGitRef(commonDir, remote);
    if (remoteSha) return `${remote}=${remoteSha}`;
    const local = `refs/heads/${name}`;
    const localSha = await readGitRef(commonDir, local);
    if (localSha) return `${local}=${localSha}`;
    return undefined;
  };
  const explicit = workingBranch?.trim();
  if (explicit) return pick(explicit);
  const originHead = await readSymbolicRef(commonDir, "refs/remotes/origin/HEAD");
  if (originHead?.startsWith("refs/remotes/origin/")) {
    const found = await pick(originHead.slice("refs/remotes/origin/".length));
    if (found) return found;
  }
  for (const name of ["main", "master"]) {
    const found = await pick(name);
    if (found) return found;
  }
  // In a linked worktree HEAD lives in gitDir, while refs/ lives in commonDir.
  const headTarget = await readSymbolicRef(gitDir, "HEAD");
  if (headTarget?.startsWith("refs/heads/")) {
    const sha = await readGitRef(commonDir, headTarget);
    if (sha) return `${headTarget}=${sha}`;
  }
  return undefined;
}

/** Reads `refs/heads/<branch>` without spawning git. */
async function readBranchTip(repoDir: string, branch: string): Promise<string | undefined> {
  const dirs = await gitDirs(repoDir);
  if (!dirs) return undefined;
  return readGitRef(dirs.commonDir, `refs/heads/${branch}`);
}

/**
 * Schedules background change line counts for open settle cards while:
 * 1. Reusing a saved count without spawning git whenever neither the offered
 *    version nor its base inputs moved (and immediately skipping already-merged
 *    or closed tasks that already hold a matching count).
 * 2. Bounding concurrent background line-count work across tasks.
 */
export class ChangeLineReads {
  /** Tasks whose pre-check, queued wait, or git count is currently in flight. */
  private readonly active = new Set<string>();
  /** The input snapshot each active task started with, to detect mid-flight changes. */
  private readonly activeInputs = new Map<string, string>();
  /** Active tasks that should be checked again once their current run settles. */
  private readonly recheck = new Set<string>();
  /** Last completed count inputs per task, to skip unchanged repeat refreshes. */
  private readonly counted = new Map<string, CountedSnapshot>();
  /** FIFO waiters for a concurrency slot. */
  private readonly waiters: (() => void)[] = [];
  /** Number of line-count workers currently holding a concurrency slot. */
  private running = 0;

  constructor(
    private readonly options: CrewSupervisorOptions,
    private readonly now: () => number,
    private readonly concurrency: number = LINE_READ_CONCURRENCY,
  ) {}

  schedule(
    record: TaskRecord,
    target: ChangeLineTarget,
    reschedule: (current: TaskRecord) => void,
  ): void {
    const offered = record.delivery?.headSha;
    const kept = record.delivery?.changeLines;
    const settled = isSettledForLines(record);
    // A finished or merged task with a matching saved count never needs git again.
    if (settled && kept && (offered === undefined || kept.head === offered)) return;

    const snapshot = this.snapshotOf(record, target.placeKey);
    const last = this.counted.get(record.id);
    // For remote computers we cannot inspect local git refs, so only settled
    // remote tasks skip repeat refreshes via the in-memory cache; open remote
    // cards still refresh (bounded by concurrency) to observe remote base moves.
    if (!target.local && settled && last && last.inputsKey === snapshot.inputsKey) return;

    if (this.active.has(record.id)) {
      if (this.activeInputs.get(record.id) !== snapshot.inputsKey || offered === undefined)
        this.recheck.add(record.id);
      return;
    }

    this.active.add(record.id);
    this.activeInputs.set(record.id, snapshot.inputsKey);
    void this.run(record, target, snapshot)
      .catch(() => {
        // An unreadable change keeps no reading: the strip shows no Lines cell.
      })
      .finally(() => {
        this.active.delete(record.id);
        this.activeInputs.delete(record.id);
        const wanted = this.recheck.delete(record.id);
        const current = this.options.tasks.get(record.id);
        if (current && (wanted || target.moved(current))) reschedule(current);
      });
  }

  private snapshotOf(record: TaskRecord, placeKey: string): ChangeLineBatchInputs {
    const repo = record.repoId ? this.options.repos.get(record.repoId) : undefined;
    const batch = repo?.batch;
    const offered = record.delivery?.headSha;
    const { bases: batchBases, ownEarlier } = batch
      ? changeCountFrom(batch, record.id, offered)
      : { bases: [], ownEarlier: [] };
    const startedOn = this.options.tasks.graph?.startedOn?.(record)?.head;
    const workingBranch = branchWorkGoesInto(record, repo) ?? "";
    const approvals = this.options.tasks.graph?.approvedBeside?.(record, COMMITS_UNDER_READ) ?? [];
    const inputsKey = JSON.stringify([
      placeKey,
      record.repoDir,
      record.branch ?? "",
      offered ?? "",
      workingBranch,
      startedOn ?? "",
      batchBases,
      ownEarlier,
      approvals,
    ]);
    return { offered, workingBranch, batchBases, ownEarlier, startedOn, approvals, inputsKey };
  }

  private async run(
    record: TaskRecord,
    target: ChangeLineTarget,
    snapshot: ChangeLineBatchInputs,
  ): Promise<void> {
    const last = this.counted.get(record.id);
    let baseTip: string | undefined;
    if (target.local) {
      const headHint =
        snapshot.offered ?? (await readBranchTip(target.local.repoDir, target.local.branch));
      baseTip = await readBaseRefTip(target.local.repoDir, snapshot.workingBranch || undefined);
      if (
        last &&
        last.inputsKey === snapshot.inputsKey &&
        baseTip !== undefined &&
        last.baseTip === baseTip &&
        headHint !== undefined &&
        last.head === headHint
      )
        return;

      const kept = record.delivery?.changeLines;
      if (
        !last &&
        kept &&
        headHint !== undefined &&
        kept.head === headHint &&
        baseTip?.endsWith(`=${kept.base}`) &&
        snapshot.batchBases.length === 0 &&
        !snapshot.startedOn &&
        snapshot.approvals.length === 0
      ) {
        this.counted.set(record.id, { head: headHint, inputsKey: snapshot.inputsKey, baseTip });
        return;
      }
    }

    await this.acquireSlot();
    try {
      const current = this.options.tasks.get(record.id);
      if (!current || target.moved(current)) return;
      const nowSettled = isSettledForLines(current);
      const currentKept = current.delivery?.changeLines;
      if (
        nowSettled &&
        currentKept &&
        (current.delivery?.headSha === undefined || currentKept.head === current.delivery.headSha)
      )
        return;

      const result = await target.read(
        current,
        snapshot,
        (head) =>
          last !== undefined &&
          last.head === head &&
          last.inputsKey === snapshot.inputsKey &&
          baseTip !== undefined &&
          last.baseTip === baseTip,
      );
      if (!result?.reading) return;
      const after = this.options.tasks.get(record.id);
      if (!after || target.moved(after)) return;
      const afterSnapshot = this.snapshotOf(after, target.placeKey);
      if (afterSnapshot.inputsKey === snapshot.inputsKey)
        this.counted.set(record.id, { head: result.head, inputsKey: snapshot.inputsKey, baseTip });
      this.saveIfChanged(after, result.head, result.reading);
    } finally {
      this.releaseSlot();
    }
  }

  private saveIfChanged(
    current: TaskRecord,
    head: string,
    reading: Pick<
      ChangeLineCount,
      "base" | "added" | "deleted" | "generated" | "projectFiles" | "projectSettings"
    >,
  ): void {
    const kept = current.delivery?.changeLines;
    if (
      kept?.head === head &&
      kept.base === reading.base &&
      kept.added === reading.added &&
      kept.deleted === reading.deleted &&
      kept.generated?.added === reading.generated?.added &&
      kept.generated?.deleted === reading.generated?.deleted &&
      JSON.stringify(kept.projectFiles ?? []) === JSON.stringify(reading.projectFiles ?? []) &&
      JSON.stringify(kept.projectSettings ?? []) === JSON.stringify(reading.projectSettings ?? [])
    )
      return;
    this.options.tasks.delivery.recordChangeEvidence(current.id, {
      changeLines: { ...reading, head, at: this.now() },
    });
  }

  private async acquireSlot(): Promise<void> {
    if (this.running < this.concurrency) {
      this.running += 1;
      return;
    }
    await new Promise<void>((resolveSlot) => {
      this.waiters.push(resolveSlot);
    });
  }

  private releaseSlot(): void {
    const next = this.waiters.shift();
    if (next) {
      // Transfer this running slot directly to the next waiter so running never overshoots.
      next();
      return;
    }
    this.running -= 1;
  }
}

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { freshDatabase } from "../../../tests/helpers/database";
import { mergeApproval } from "../../../tests/helpers/mergeApproval";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { seedDelivery } from "../../../tests/helpers/taskDelivery";
import { seedTask } from "../tasks/seedTask";
import { TaskService } from "../tasks/taskService";
import { LINE_READ_CONCURRENCY } from "./changeLineReads";
import type { CrewSupervisorOptions } from "./crewSupervisorOptions";
import { SettleFacts } from "./settleCardFacts";

const flushMicrotasks = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};

const settleIo = () => new Promise<void>((resolve) => setTimeout(resolve, 30));

const linesCell = (strip: string | undefined) =>
  strip?.match(/<span data-fact="lines"[^>]*>(.*?<\/span>)<\/span>/)?.[1]?.replace(/<[^>]*>/g, "");

/** Creates a minimal loose-refs git metadata tree on disk without spawning git. */
function makeGitRepo(refs: Record<string, string>, head = "ref: refs/heads/main"): string {
  const dir = scratchDir("change-line-reads-");
  const dotGit = join(dir, ".git");
  mkdirSync(join(dotGit, "refs", "heads"), { recursive: true });
  writeFileSync(join(dotGit, "HEAD"), `${head}\n`);
  for (const [ref, sha] of Object.entries(refs)) {
    const target = join(dotGit, ref);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, `${sha}\n`);
  }
  return dir;
}

it("reuses saved counts without invoking workspace git when rev and base are unchanged, and recounts when either moves", async () => {
  const db = freshDatabase();
  const tasks = new TaskService({ db, strict: true });

  const baseHead = "0".repeat(40);
  const nextBaseHead = "8".repeat(40);
  const stagingHead = "9".repeat(40);
  const openHead = "1".repeat(40);
  const nextHead = "2".repeat(40);
  const mergedHead = "3".repeat(40);

  const repoDir = makeGitRepo({
    "refs/heads/main": baseHead,
    "refs/heads/staging": stagingHead,
    "refs/heads/inf/open": openHead,
  });

  seedTask(tasks, {
    id: "merged-task",
    title: "Already merged",
    status: "completed",
    repoId: "proj",
    repoDir,
    branch: "inf/merged",
    worktreeDir: join(repoDir, "wt-merged"),
  });
  seedDelivery(tasks, "merged-task", {
    mode: "queue-pr",
    ci: "merged",
    headSha: mergedHead,
    changeLines: { head: mergedHead, base: baseHead, added: 9, deleted: 1, at: 1_000 },
  });

  seedTask(tasks, {
    id: "base-task",
    title: "Sibling task",
    status: "idle",
    repoId: "proj",
    repoDir,
    branch: "inf/base",
    worktreeDir: join(repoDir, "wt-base"),
  });
  seedTask(tasks, {
    id: "open-task",
    title: "Open card",
    status: "idle",
    repoId: "proj",
    repoDir,
    branch: "inf/open",
    worktreeDir: join(repoDir, "wt-open"),
  });
  seedDelivery(tasks, "open-task", { mode: "queue-pr", headSha: openHead });

  let added = 4;
  let workingBranch = "main";
  const workspace = {
    commitsUnder: vi.fn(async () => []),
    taskReviewBase: vi.fn(async () => workingBranch),
    branchHead: vi.fn(async () => openHead),
    changeLines: vi.fn(async (_repoDir: string, head: string) => ({
      base: baseHead,
      added: head === nextHead ? 11 : added,
      deleted: 0,
    })),
  };
  const repos = { get: () => ({ id: "proj", name: "proj", workingBranch }) };
  const facts = new SettleFacts({ tasks, workspace, repos } as unknown as CrewSupervisorOptions, {
    now: () => 5_000,
    taskDelivery: () => "queue-pr",
    reviewOpen: () => false,
  });

  // Merged task with saved lines never invokes workspace/git.
  for (let i = 0; i < 4; i++) expect(linesCell(facts.strip("merged-task"))).toBe("+9 −1");
  await settleIo();
  expect(workspace.changeLines).not.toHaveBeenCalled();
  expect(workspace.commitsUnder).not.toHaveBeenCalled();

  // Open task counts once, then repeat refreshes invoke zero workspace/git calls
  // while refs/heads/main and offered head are unchanged.
  facts.strip("open-task");
  await expect.poll(() => linesCell(facts.strip("open-task"))).toBe("+4 −0");
  expect(workspace.changeLines).toHaveBeenCalledTimes(1);

  workspace.changeLines.mockClear();
  workspace.commitsUnder.mockClear();
  for (let i = 0; i < 5; i++) expect(linesCell(facts.strip("open-task"))).toBe("+4 −0");
  await settleIo();
  expect(workspace.changeLines).not.toHaveBeenCalled();
  expect(workspace.commitsUnder).not.toHaveBeenCalled();

  // Advancing refs/heads/main on disk triggers a fresh count.
  added = 6;
  writeFileSync(join(repoDir, ".git", "refs", "heads", "main"), `${nextBaseHead}\n`);
  await expect.poll(() => linesCell(facts.strip("open-task"))).toBe("+6 −0");
  expect(workspace.changeLines).toHaveBeenCalledTimes(1);

  // Moving base inputs (approval change) triggers a fresh count.
  added = 7;
  seedDelivery(tasks, "base-task", {
    mergeAuthorization: mergeApproval("proj", ["4".repeat(40)]),
  });
  await expect.poll(() => linesCell(facts.strip("open-task"))).toBe("+7 −0");
  expect(workspace.changeLines).toHaveBeenCalledTimes(2);

  // Moving base branch triggers a fresh count.
  added = 8;
  workingBranch = "staging";
  await expect.poll(() => linesCell(facts.strip("open-task"))).toBe("+8 −0");
  expect(workspace.changeLines).toHaveBeenCalledTimes(3);

  // Moving offered head triggers a fresh count.
  seedDelivery(tasks, "open-task", { headSha: nextHead });
  await expect.poll(() => linesCell(facts.strip("open-task"))).toBe("+11 −0");
  expect(workspace.changeLines).toHaveBeenCalledTimes(4);
});

it("does not permanently skip recounts when the local base ref tip cannot be read (e.g. reftable)", async () => {
  const db = freshDatabase();
  const tasks = new TaskService({ db, strict: true });

  const repoDir = scratchDir("change-line-reftable-");
  mkdirSync(join(repoDir, ".git", "reftable"), { recursive: true });

  const head = "5".repeat(40);
  seedTask(tasks, {
    id: "reftable-task",
    title: "Reftable repo task",
    status: "idle",
    repoId: "proj",
    repoDir,
    branch: "inf/reftable",
    worktreeDir: join(repoDir, "wt"),
  });
  seedDelivery(tasks, "reftable-task", { mode: "queue-pr", headSha: head });

  let added = 3;
  const workspace = {
    commitsUnder: vi.fn(async () => []),
    taskReviewBase: vi.fn(async () => "main"),
    branchHead: vi.fn(async () => head),
    changeLines: vi.fn(async () => ({ base: "0".repeat(40), added, deleted: 0 })),
  };
  const facts = new SettleFacts(
    {
      tasks,
      workspace,
      repos: { get: () => ({ id: "proj", name: "proj", defaultBranch: "main" }) },
    } as unknown as CrewSupervisorOptions,
    { now: () => 5_000, taskDelivery: () => "queue-pr", reviewOpen: () => false },
  );

  facts.strip("reftable-task");
  await expect.poll(() => linesCell(facts.strip("reftable-task"))).toBe("+3 −0");
  expect(workspace.changeLines).toHaveBeenCalledTimes(1);

  // Because baseTip is undefined on reftable repos, repeat refreshes still recount.
  added = 9;
  facts.strip("reftable-task");
  await expect.poll(() => linesCell(facts.strip("reftable-task"))).toBe("+9 −0");
  expect(workspace.changeLines).toHaveBeenCalledTimes(2);
});

it("reads linked worktree HEAD from gitDir rather than commonDir when falling back to HEAD", async () => {
  const db = freshDatabase();
  const tasks = new TaskService({ db, strict: true });

  const customTip1 = "1".repeat(40);
  const customTip2 = "2".repeat(40);
  const otherTip = "3".repeat(40);
  const openHead = "4".repeat(40);

  // Main repo HEAD points to refs/heads/other; linked worktree HEAD points to refs/heads/custom.
  const mainRepo = makeGitRepo(
    {
      "refs/heads/custom": customTip1,
      "refs/heads/other": otherTip,
    },
    "ref: refs/heads/other",
  );
  const wtGitDir = join(mainRepo, ".git", "worktrees", "wt1");
  mkdirSync(wtGitDir, { recursive: true });
  writeFileSync(join(wtGitDir, "commondir"), "../..\n");
  writeFileSync(join(wtGitDir, "HEAD"), "ref: refs/heads/custom\n");

  const wtDir = scratchDir("change-line-wt-");
  writeFileSync(join(wtDir, ".git"), `gitdir: ${wtGitDir}\n`);

  seedTask(tasks, {
    id: "wt-task",
    title: "Linked worktree task",
    status: "idle",
    repoId: "proj",
    repoDir: wtDir,
    branch: "inf/wt",
    worktreeDir: wtDir,
  });
  seedDelivery(tasks, "wt-task", { mode: "queue-pr", headSha: openHead });

  let added = 4;
  const workspace = {
    commitsUnder: vi.fn(async () => []),
    taskReviewBase: vi.fn(async () => "custom"),
    branchHead: vi.fn(async () => openHead),
    changeLines: vi.fn(async () => ({ base: customTip1, added, deleted: 0 })),
  };
  const facts = new SettleFacts(
    { tasks, workspace, repos: { get: () => undefined } } as unknown as CrewSupervisorOptions,
    { now: () => 5_000, taskDelivery: () => "queue-pr", reviewOpen: () => false },
  );

  facts.strip("wt-task");
  await expect.poll(() => linesCell(facts.strip("wt-task"))).toBe("+4 −0");
  expect(workspace.changeLines).toHaveBeenCalledTimes(1);

  // Changing mainRepo's unrelated HEAD branch (other) must NOT invalidate the linked worktree's base.
  writeFileSync(join(mainRepo, ".git", "refs", "heads", "other"), `${"7".repeat(40)}\n`);
  facts.strip("wt-task");
  await settleIo();
  expect(workspace.changeLines).toHaveBeenCalledTimes(1);

  // Advancing refs/heads/custom (pointed to by wtGitDir/HEAD) triggers a fresh count.
  added = 12;
  writeFileSync(join(mainRepo, ".git", "refs", "heads", "custom"), `${customTip2}\n`);
  facts.strip("wt-task");
  await expect.poll(() => linesCell(facts.strip("wt-task"))).toBe("+12 −0");
  expect(workspace.changeLines).toHaveBeenCalledTimes(2);
});

it("keeps recounting open remote cards when the remote base advances, while skipping settled remote cards", async () => {
  const db = freshDatabase();
  const tasks = new TaskService({ db, strict: true });

  const openHead = "a".repeat(40);
  const mergedHead = "b".repeat(40);

  seedTask(tasks, {
    id: "remote-open",
    title: "Remote open",
    status: "idle",
    deviceId: "remote-mac",
    repoId: "proj",
    repoDir: "/remote/proj",
    branch: "inf/remote-open",
    worktreeDir: "/remote/wt-open",
  });
  seedDelivery(tasks, "remote-open", { mode: "queue-pr", headSha: openHead });

  seedTask(tasks, {
    id: "remote-merged",
    title: "Remote merged",
    status: "completed",
    deviceId: "remote-mac",
    repoId: "proj",
    repoDir: "/remote/proj",
    branch: "inf/remote-merged",
    worktreeDir: "/remote/wt-merged",
  });
  seedDelivery(tasks, "remote-merged", {
    mode: "queue-pr",
    ci: "merged",
    headSha: mergedHead,
    changeLines: { head: mergedHead, base: "0".repeat(40), added: 8, deleted: 3, at: 1_000 },
  });

  let remoteAdded = 4;
  let remoteBase = "1".repeat(40);
  const machines = {
    revision: vi.fn(async () => ({
      headSha: openHead,
      changeLines: { base: remoteBase, added: remoteAdded, deleted: 0 },
    })),
  };
  const workspace = {
    commitsUnder: vi.fn(async () => []),
    taskReviewBase: vi.fn(async () => undefined),
    branchHead: vi.fn(async () => null),
    changeLines: vi.fn(async () => null),
  };
  const facts = new SettleFacts(
    {
      tasks,
      workspace,
      machines,
      repos: { get: () => undefined },
    } as unknown as CrewSupervisorOptions,
    { now: () => 5_000, taskDelivery: () => "queue-pr", reviewOpen: () => false },
  );

  // Settled remote card with saved lines never asks the remote machine.
  expect(linesCell(facts.strip("remote-merged"))).toBe("+8 −3");
  await settleIo();
  expect(machines.revision).not.toHaveBeenCalled();

  // Open remote card reads once, and recounts on a later refresh when remote base advances.
  facts.strip("remote-open");
  await expect.poll(() => tasks.get("remote-open")?.delivery?.changeLines?.added).toBe(4);
  expect(machines.revision).toHaveBeenCalledTimes(1);

  remoteAdded = 6;
  remoteBase = "2".repeat(40);
  facts.strip("remote-open");
  await expect.poll(() => tasks.get("remote-open")?.delivery?.changeLines?.added).toBe(6);
  expect(machines.revision).toHaveBeenCalledTimes(2);
  expect(linesCell(facts.strip("remote-open"))).toBe("+6 −0");
});

it("does not poison cache on a transient null reading for a settled task without saved lines", async () => {
  const db = freshDatabase();
  const tasks = new TaskService({ db, strict: true });

  const baseHead = "0".repeat(40);
  const mergedHead = "c".repeat(40);
  const repoDir = makeGitRepo({ "refs/heads/main": baseHead, "refs/heads/inf/done": mergedHead });

  seedTask(tasks, {
    id: "settled-transient",
    title: "Merged without saved lines",
    status: "completed",
    repoId: "proj",
    repoDir,
    branch: "inf/done",
    worktreeDir: join(repoDir, "wt"),
  });
  seedDelivery(tasks, "settled-transient", {
    mode: "queue-pr",
    ci: "merged",
    headSha: mergedHead,
  });

  let call = 0;
  const workspace = {
    commitsUnder: vi.fn(async () => []),
    taskReviewBase: vi.fn(async () => "main"),
    branchHead: vi.fn(async () => mergedHead),
    changeLines: vi.fn(async () => {
      call += 1;
      if (call === 1) return null;
      return { base: baseHead, added: 5, deleted: 2 };
    }),
  };
  const facts = new SettleFacts(
    {
      tasks,
      workspace,
      repos: { get: () => ({ id: "proj", name: "proj", defaultBranch: "main" }) },
    } as unknown as CrewSupervisorOptions,
    { now: () => 5_000, taskDelivery: () => "queue-pr", reviewOpen: () => false },
  );

  // First refresh transiently returns null — must not poison cache.
  facts.strip("settled-transient");
  await expect.poll(() => workspace.changeLines.mock.calls.length).toBe(1);
  await flushMicrotasks();
  expect(linesCell(facts.strip("settled-transient"))).toBeUndefined();

  // Next refresh retries and persists the reading.
  await expect.poll(() => linesCell(facts.strip("settled-transient"))).toBe("+5 −2");
  expect(workspace.changeLines).toHaveBeenCalledTimes(2);

  // Once saved on the settled task, further refreshes spawn zero calls.
  facts.strip("settled-transient");
  await settleIo();
  expect(workspace.changeLines).toHaveBeenCalledTimes(2);
});

it("bounds concurrent background line-count refreshes to the concurrency limit", async () => {
  const db = freshDatabase();
  const tasks = new TaskService({ db, strict: true });
  const totalTasks = 10;

  let active = 0;
  let peak = 0;
  const gates: (() => void)[] = [];

  const workspace = {
    commitsUnder: vi.fn(async () => []),
    taskReviewBase: vi.fn(async () => undefined),
    branchHead: vi.fn(async () => null),
    changeLines: vi.fn(async (_repoDir: string, head: string) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise<void>((resolve) => {
        gates.push(resolve);
      });
      active -= 1;
      return { base: "0".repeat(40), added: Number(head.slice(-2)), deleted: 0 };
    }),
  };

  for (let i = 0; i < totalTasks; i++) {
    const id = `task-${i}`;
    const head = `${"a".repeat(38)}${String(i + 10)}`;
    seedTask(tasks, {
      id,
      title: `Task ${i}`,
      status: "idle",
      repoId: "proj",
      repoDir: "/nonexistent/fake-repo",
      branch: `inf/t-${i}`,
      worktreeDir: `/nonexistent/wt-${i}`,
    });
    seedDelivery(tasks, id, { mode: "queue-pr", headSha: head });
  }

  const facts = new SettleFacts(
    { tasks, workspace, repos: { get: () => undefined } } as unknown as CrewSupervisorOptions,
    { now: () => 5_000, taskDelivery: () => "queue-pr", reviewOpen: () => false },
  );

  // Trigger two full refresh passes synchronously over all 10 open cards.
  for (let i = 0; i < totalTasks; i++) facts.strip(`task-${i}`);
  for (let i = 0; i < totalTasks; i++) facts.strip(`task-${i}`);

  await expect.poll(() => gates.length).toBe(LINE_READ_CONCURRENCY);
  await flushMicrotasks();
  expect(active).toBe(LINE_READ_CONCURRENCY);
  expect(peak).toBe(LINE_READ_CONCURRENCY);

  while (gates.length > 0 || workspace.changeLines.mock.calls.length < totalTasks) {
    const release = gates.shift();
    if (release) release();
    await flushMicrotasks();
    expect(peak).toBeLessThanOrEqual(LINE_READ_CONCURRENCY);
  }

  await expect
    .poll(() => tasks.get(`task-${totalTasks - 1}`)?.delivery?.changeLines?.added)
    .toBe(totalTasks - 1 + 10);
  expect(peak).toBe(LINE_READ_CONCURRENCY);
  expect(workspace.changeLines).toHaveBeenCalledTimes(totalTasks);
});

import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Card } from "@shared/cards";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scratchDir } from "../../tests/helpers/scratchDirs";
import { type CoreDispatcherOptions, createCoreDispatcher } from "./dispatcher";
import type { HostCapabilities } from "./host";

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = scratchDir(prefix);
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

function dispatcherFor(options: {
  card: Pick<Card, "id" | "taskId" | "attachment">;
  task: { id: string; repoId: string; worktreeDir?: string; deviceId?: string };
  repoPath: string;
}) {
  const openPage = vi.fn(async () => ({
    ok: true as const,
    handle: { session: "run-1", generation: 1 },
  }));
  const workingCopy = vi.fn((taskId: string) =>
    taskId === options.task.id && !options.task.deviceId ? options.task.worktreeDir : undefined,
  );
  const services = {
    policy: { current: () => ({ effective: {} }) },
    supervisor: {
      cards: {
        snapshot: () => [options.card],
      },
    },
    tasks: {
      get: (id: string) => (id === options.task.id ? options.task : undefined),
    },
    repos: {
      get: (id: string) =>
        id === options.task.repoId ? { id, path: options.repoPath } : undefined,
    },
    browsers: { openPage, workingCopy },
  } as unknown as CoreDispatcherOptions["services"];
  const host = {
    app: { platform: "darwin" },
  } as unknown as HostCapabilities;
  const dispatch = createCoreDispatcher({
    services,
    host,
    emit: () => {},
  });
  return { dispatch, openPage, workingCopy };
}

describe("inf:cards:open-page (#3371)", () => {
  it("opens the task working copy with project fallback before merge and falls back to the main project folder after removal", async () => {
    const projectDir = tempDir("infinitary-disp-main-");
    const worktreeDir = tempDir("infinitary-disp-wt-");
    mkdirSync(join(projectDir, "game"), { recursive: true });
    mkdirSync(join(worktreeDir, "game"), { recursive: true });
    writeFileSync(join(projectDir, "game", "index.html"), "<h1>old</h1>");
    writeFileSync(join(worktreeDir, "game", "index.html"), "<h1>proposed</h1>");

    const { dispatch, openPage } = dispatcherFor({
      card: {
        id: "card-1",
        taskId: "t1",
        attachment: { kind: "page", label: "Play", taskId: "t1", path: "game/index.html" },
      },
      task: { id: "t1", repoId: "r1", worktreeDir },
      repoPath: projectDir,
    });

    // Before merge: opens from worktreeDir with projectDir fallback.
    expect(await dispatch("inf:cards:open-page", ["card-1"])).toEqual({
      browser: { session: "run-1", generation: 1 },
    });
    expect(openPage).toHaveBeenLastCalledWith("t1", {
      folder: worktreeDir,
      fallbackFolder: projectDir,
      path: "game/index.html",
    });

    // After merge: working copy is gone, so open-page falls back cleanly to projectDir.
    rmSync(worktreeDir, { recursive: true, force: true });
    expect(await dispatch("inf:cards:open-page", ["card-1"])).toEqual({
      browser: { session: "run-1", generation: 1 },
    });
    expect(openPage).toHaveBeenLastCalledWith("t1", {
      folder: projectDir,
      path: "game/index.html",
    });
  });

  it("refuses a symlink in the working copy instead of falling back to the main project folder", async () => {
    const projectDir = tempDir("infinitary-disp-main-");
    const worktreeDir = tempDir("infinitary-disp-wt-");
    const outsideDir = tempDir("infinitary-disp-outside-");
    mkdirSync(join(projectDir, "game"), { recursive: true });
    mkdirSync(join(worktreeDir, "game"), { recursive: true });
    writeFileSync(join(projectDir, "game", "index.html"), "<h1>safe</h1>");
    writeFileSync(join(outsideDir, "secret.html"), "<h1>secret</h1>");
    symlinkSync(join(outsideDir, "secret.html"), join(worktreeDir, "game", "index.html"));

    const { dispatch, openPage } = dispatcherFor({
      card: {
        id: "card-1",
        taskId: "t1",
        attachment: { kind: "page", label: "Play", taskId: "t1", path: "game/index.html" },
      },
      task: { id: "t1", repoId: "r1", worktreeDir },
      repoPath: projectDir,
    });

    const answer = await dispatch("inf:cards:open-page", ["card-1"]);
    expect(answer).toEqual({
      refusal: expect.stringContaining("goes through a link in the project folder"),
    });
    expect(openPage).not.toHaveBeenCalled();
  });

  it("ignores a remote task's working copy and opens from the local project folder when browsers reports none", async () => {
    const projectDir = tempDir("infinitary-disp-main-");
    const worktreeDir = tempDir("infinitary-disp-wt-");
    mkdirSync(join(projectDir, "game"), { recursive: true });
    mkdirSync(join(worktreeDir, "game"), { recursive: true });
    writeFileSync(join(projectDir, "game", "index.html"), "<h1>local</h1>");
    writeFileSync(join(worktreeDir, "game", "index.html"), "<h1>same-path-local</h1>");

    const { dispatch, openPage } = dispatcherFor({
      card: {
        id: "card-1",
        taskId: "t1",
        attachment: { kind: "page", label: "Play", taskId: "t1", path: "game/index.html" },
      },
      task: { id: "t1", repoId: "r1", worktreeDir, deviceId: "work-linux" },
      repoPath: projectDir,
    });

    expect(await dispatch("inf:cards:open-page", ["card-1"])).toEqual({
      browser: { session: "run-1", generation: 1 },
    });
    expect(openPage).toHaveBeenLastCalledWith("t1", {
      folder: projectDir,
      path: "game/index.html",
    });
  });
});

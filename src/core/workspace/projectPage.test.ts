import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import {
  projectFile,
  projectFileOrFallback,
  projectPageFile,
  resolveProjectPage,
} from "./projectPage";

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = scratchDir(prefix);
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

describe("resolveProjectPage (#3371)", () => {
  it("opens the task working copy before merge and names the project folder as fallback", () => {
    const projectDir = tempDir("infinitary-page-main-");
    const worktreeDir = tempDir("infinitary-page-wt-");
    mkdirSync(join(projectDir, "game"), { recursive: true });
    mkdirSync(join(worktreeDir, "game"), { recursive: true });
    writeFileSync(join(projectDir, "game", "index.html"), "<h1>old</h1>");
    writeFileSync(join(worktreeDir, "game", "index.html"), "<h1>new</h1>");

    const resolved = resolveProjectPage(worktreeDir, projectDir, "game/index.html");
    expect(resolved).toEqual({
      file: expect.stringMatching(/game\/index\.html$/),
      folder: worktreeDir,
      fallbackFolder: projectDir,
    });
    if ("refusal" in resolved) throw new Error(resolved.refusal);
    expect(resolved.file).toContain(worktreeDir);
  });

  it("falls back to the main project folder once the working copy is gone, empty, or identical", () => {
    const projectDir = tempDir("infinitary-page-main-");
    const goneWorktree = join(tempDir("infinitary-page-parent-"), "removed-wt");
    mkdirSync(join(projectDir, "game"), { recursive: true });
    writeFileSync(join(projectDir, "game", "index.html"), "<h1>merged</h1>");

    for (const worktreeDir of [goneWorktree, "", undefined, projectDir]) {
      const resolved = resolveProjectPage(worktreeDir, projectDir, "game/index.html");
      expect(resolved).toEqual({
        file: expect.stringMatching(/game\/index\.html$/),
        folder: projectDir,
      });
      if ("refusal" in resolved) throw new Error(resolved.refusal);
      expect(resolved.fallbackFolder).toBeUndefined();
    }
  });

  it("falls back to the main project folder when the working copy lacks the file", () => {
    const projectDir = tempDir("infinitary-page-main-");
    const worktreeDir = tempDir("infinitary-page-wt-");
    mkdirSync(join(projectDir, "game"), { recursive: true });
    writeFileSync(join(projectDir, "game", "index.html"), "<h1>main</h1>");

    const resolved = resolveProjectPage(worktreeDir, projectDir, "game/index.html");
    expect(resolved).toEqual({
      file: expect.stringMatching(/game\/index\.html$/),
      folder: projectDir,
    });
  });

  it("refuses symlinks, non-files, traversal, and non-HTML paths in the working copy without falling back", () => {
    const projectDir = tempDir("infinitary-page-main-");
    const worktreeDir = tempDir("infinitary-page-wt-");
    const outsideDir = tempDir("infinitary-page-outside-");
    mkdirSync(join(projectDir, "game"), { recursive: true });
    mkdirSync(join(worktreeDir, "game"), { recursive: true });
    writeFileSync(join(projectDir, "game", "index.html"), "<h1>safe main</h1>");
    writeFileSync(join(outsideDir, "secret.html"), "<h1>secret</h1>");
    symlinkSync(join(outsideDir, "secret.html"), join(worktreeDir, "game", "index.html"));

    const linkedFile = resolveProjectPage(worktreeDir, projectDir, "game/index.html");
    expect(linkedFile).toEqual({
      refusal: expect.stringContaining("goes through a link in the project folder"),
    });

    // Symlinked intermediate directory in working copy also refuses without fallback.
    mkdirSync(join(projectDir, "linked"), { recursive: true });
    writeFileSync(join(projectDir, "linked", "index.html"), "<h1>safe main</h1>");
    symlinkSync(outsideDir, join(worktreeDir, "linked"));
    const linkedDir = resolveProjectPage(worktreeDir, projectDir, "linked/index.html");
    expect(linkedDir).toEqual({
      refusal: expect.stringContaining("goes through a link in the project folder"),
    });

    // Directory named like an HTML file refuses without fallback.
    mkdirSync(join(projectDir, "dir"), { recursive: true });
    writeFileSync(join(projectDir, "dir", "index.html"), "<h1>safe main</h1>");
    mkdirSync(join(worktreeDir, "dir", "index.html"), { recursive: true });
    const dirFile = resolveProjectPage(worktreeDir, projectDir, "dir/index.html");
    expect(dirFile).toEqual({
      refusal: expect.stringContaining("is not a file"),
    });

    // Traversal, .git, and non-HTML paths always refuse.
    for (const bad of ["../outside.html", ".git/index.html", "game/script.js"]) {
      expect(resolveProjectPage(worktreeDir, projectDir, bad)).toEqual({
        refusal: expect.stringContaining("Only an HTML file inside"),
      });
    }
  });

  it("distinguishes missing folder from missing file and still refuses symlinks in the project folder", () => {
    const projectDir = tempDir("infinitary-page-main-");
    const outsideDir = tempDir("infinitary-page-outside-");
    writeFileSync(join(outsideDir, "secret.html"), "<h1>secret</h1>");
    symlinkSync(join(outsideDir, "secret.html"), join(projectDir, "index.html"));

    expect(projectFile(join(projectDir, "no-such-folder"), "index.html")).toMatchObject({
      missing: true,
      missingFolder: true,
    });
    const missingFile = projectFile(projectDir, "missing.html");
    expect(missingFile).toMatchObject({ missing: true });
    expect("missingFolder" in missingFile ? missingFile.missingFolder : undefined).toBeUndefined();
    const linked = projectPageFile(projectDir, "index.html");
    expect(linked).toEqual({
      refusal: expect.stringContaining("goes through a link"),
    });
    expect("missing" in linked ? linked.missing : undefined).toBeUndefined();
  });

  it("allows valid ..-prefixed filenames inside the folder while still refusing .. traversal (#3371)", () => {
    const projectDir = tempDir("infinitary-page-main-");
    const worktreeDir = tempDir("infinitary-page-wt-");
    writeFileSync(join(worktreeDir, "..draft.html"), "<h1>draft</h1>");

    const allowed = resolveProjectPage(worktreeDir, projectDir, "..draft.html");
    expect(allowed).toEqual({
      file: expect.stringMatching(/\.\.draft\.html$/),
      folder: worktreeDir,
      fallbackFolder: projectDir,
    });
    expect(resolveProjectPage(worktreeDir, projectDir, "../outside.html")).toEqual({
      refusal: expect.stringContaining("Only an HTML file inside"),
    });
  });

  it("refuses a broken/unreadable working copy root (such as ELOOP) without falling back to the main project folder (#3371)", () => {
    const projectDir = tempDir("infinitary-page-main-");
    const loopParent = tempDir("infinitary-page-loop-");
    mkdirSync(join(projectDir, "game"), { recursive: true });
    writeFileSync(join(projectDir, "game", "index.html"), "<h1>main</h1>");
    const loopA = join(loopParent, "a");
    const loopB = join(loopParent, "b");
    symlinkSync(loopB, loopA);
    symlinkSync(loopA, loopB);

    const resolved = resolveProjectPage(loopA, projectDir, "game/index.html");
    expect(resolved).toEqual({ refusal: expect.stringContaining("is not on") });

    const served = projectFileOrFallback(loopA, "game/index.html", projectDir);
    expect(served).toEqual({ refusal: expect.stringContaining("is not on") });
    expect("missingFolder" in served ? served.missingFolder : undefined).toBeUndefined();
  });
});

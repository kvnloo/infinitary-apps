import { describe, expect, it, vi } from "vitest";
import type { ForgeCheck } from "./forge";
import { checkEndingNoChecks, repoWorkflowPath } from "./noChecks";

describe("repoWorkflowPath", () => {
  it("extracts repo-relative .github/workflows paths and ignores external or dynamic workflows", () => {
    expect(repoWorkflowPath(".github/workflows/sub-ci.yml")).toBe(".github/workflows/sub-ci.yml");
    expect(repoWorkflowPath(".github/workflows/sub-ci.yaml@refs/heads/feat")).toBe(
      ".github/workflows/sub-ci.yaml",
    );
    expect(repoWorkflowPath("dynamic/github-code-scanning/codeql")).toBeUndefined();
    expect(repoWorkflowPath("org/other-repo/.github/workflows/ci.yml@main")).toBeUndefined();
    expect(repoWorkflowPath(".github/workflows/../secrets.yml")).toBeUndefined();
    expect(repoWorkflowPath(undefined)).toBeUndefined();
  });
});

describe("checkEndingNoChecks (#3330)", () => {
  const check = (
    name: string,
    workflowPath?: string,
    state: ForgeCheck["state"] = "success",
  ): ForgeCheck => ({
    name,
    state,
    ...(workflowPath ? { workflowPath } : {}),
  });

  it("preserves noChecks when every check that ran is from a workflow absent from the default branch", async () => {
    const workflowOnBranch = vi.fn(async () => false);
    const ran = await checkEndingNoChecks({ workflowOnBranch }, [
      check("sub-lint", ".github/workflows/sub-ci.yml"),
      check("sub-test", ".github/workflows/sub-ci.yml"),
    ]);
    expect(ran).toBeUndefined();
    // Deduplicates repeated workflow paths in one check reading.
    expect(workflowOnBranch).toHaveBeenCalledTimes(1);
    expect(workflowOnBranch).toHaveBeenCalledWith(".github/workflows/sub-ci.yml", undefined);
  });

  it("ends noChecks when a workflow exists on the default or working branch", async () => {
    const workflowOnBranch = vi.fn(async (path: string) => path === ".github/workflows/ci.yml");
    const ran = await checkEndingNoChecks(
      { workflowOnBranch },
      [
        check("pr-only", ".github/workflows/sub-ci.yml"),
        check("build", ".github/workflows/ci.yml"),
      ],
      "dev",
    );
    expect(ran?.name).toBe("build");
    expect(workflowOnBranch).toHaveBeenCalledWith(".github/workflows/sub-ci.yml", "dev");
    expect(workflowOnBranch).toHaveBeenCalledWith(".github/workflows/ci.yml", "dev");
  });

  it("ends noChecks immediately without querying branches for non-local checks (statuses, external apps, dynamic/org workflows)", async () => {
    const workflowOnBranch = vi.fn(async () => false);
    const ran = await checkEndingNoChecks({ workflowOnBranch }, [
      check("pr-only", ".github/workflows/sub-ci.yml"),
      check("CodeQL", "dynamic/github-code-scanning/codeql"),
    ]);
    expect(ran?.name).toBe("CodeQL");
    expect(workflowOnBranch).not.toHaveBeenCalled();

    const statusRan = await checkEndingNoChecks({ workflowOnBranch }, [
      check("pr-only", ".github/workflows/sub-ci.yml"),
      check("vercel"),
    ]);
    expect(statusRan?.name).toBe("vercel");
    expect(workflowOnBranch).not.toHaveBeenCalled();
  });

  it("does not prematurely clear noChecks when the default-branch workflow lookup fails transiently", async () => {
    const workflowOnBranch = vi.fn(async () => undefined);
    const ran = await checkEndingNoChecks({ workflowOnBranch }, [
      check("sub-lint", ".github/workflows/sub-ci.yml"),
    ]);
    expect(ran).toBeUndefined();
  });
});

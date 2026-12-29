import { describe, expect, it, vi } from "vitest";
import type { BatchHostForge } from "../../../tests/helpers/batchHost";
import { home, REPO, TASK } from "../../../tests/helpers/ownBatchChangeHome";
import { insertTask } from "../../../tests/helpers/prCiHarness";

// Same harness as ownBatchChange.test.ts; kept in its own file for file-size headroom.
vi.mock("../utilityQos", async (importOriginal) =>
  (await import("../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);

describe("batch no-checks record with unmerged PR workflows (#3330)", () => {
  it("keeps the project's no-checks record when an unrelated unmerged PR runs a workflow absent from main, so a later zero-check batch merges cleanly", async () => {
    const at = home();
    at.forge.states = [];
    at.repos.configure(REPO, { requireChecks: false });
    at.forge.workflowOnBranch = async () => false;

    // An unrelated unmerged PR runs a path-filtered workflow that is not on main.
    const prHead = "99887766554433221100ffeeddccbbaa99887766";
    insertTask(at.tasks, {
      id: "unmerged-pr",
      repoId: REPO,
      repoDir: at.tasks.get(TASK)?.repoDir ?? "",
      branch: "feat/sub-workflow",
    });
    at.forge.change = {
      number: 50,
      url: "https://github.com/octo/meter/pull/50",
      branch: "feat/sub-workflow",
      headSha: prHead,
      title: "Add path-filtered workflow for sub/",
    };
    at.forge.atHead[prHead] = [
      {
        name: "sub-lint",
        state: "success",
        workflowPath: ".github/workflows/sub-ci.yml",
      },
    ];
    await at.service.checkTool.checkForCrew("unmerged-pr");
    expect(at.repos.get(REPO)?.noChecks).toBeDefined();

    // Now an approved unrelated change outside sub/ enters a batch with zero checks and merges after 1 minute.
    at.forge.change = null;
    await at.confirmed();
    const guard = at.guard();
    expect(await at.service.merges.merge(TASK, guard)).toMatchObject({ ok: false, stop: "queue" });
    await at.pass();
    (at.forge.batch as NonNullable<BatchHostForge["batch"]>).readiness = "clean";
    at.advance(60_000);
    await at.pass();
    expect(await at.service.merges.merge(TASK, guard)).toMatchObject({
      ok: true,
      line: "Merged with batch #31 on GitHub",
    });
    expect(at.heard.settled).toEqual([[TASK]]);
  });

  it("keeps the project's no-checks record when a batch itself runs a workflow absent from main, while still holding that batch on its check", async () => {
    const at = home();
    at.forge.states = [];
    at.repos.configure(REPO, { requireChecks: false });
    at.forge.workflowOnBranch = async () => false;
    await at.confirmed();
    expect(await at.service.merges.merge(TASK, at.guard())).toMatchObject({
      ok: false,
      stop: "queue",
    });
    await at.pass();
    at.forge.report(
      [
        {
          name: "sub-lint",
          state: "pending",
          workflowPath: ".github/workflows/sub-ci.yml",
        },
      ],
      "clean",
    );
    await at.pass();
    // The check holds the batch, but does not prematurely clear the repo's noChecks record before merging to main.
    expect(at.forge.calls.filter((call) => call.startsWith("putIn"))).toEqual([]);
    expect(at.repos.get(REPO)?.noChecks).toBeDefined();
  });
});

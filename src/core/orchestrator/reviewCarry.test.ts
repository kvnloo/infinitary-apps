import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ChangePresentation, ChangePresentationDraft } from "@shared/changePresentation";
import { acceptedValidation, type LiveValidation } from "@shared/liveValidation";
import { beforeEach, describe, expect, it } from "vitest";
import { freshDatabase } from "../../../tests/helpers/database";
import { insertTask, setup } from "../../../tests/helpers/prCiHarness";
import { storyFixture } from "../../../tests/helpers/savedStory";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { seedDelivery } from "../../../tests/helpers/taskDelivery";
import { ForgeWriteError } from "../forge";
import { readPipelineAttestation } from "../forge/pipelineAttestation";
import { presentationMarkdownText } from "../forge/presentationText";
import { stageChangePresentation } from "../pi/changePresentation";
import { recordValidation } from "../tasks/liveValidation";
import { seedTask } from "../tasks/seedTask";
import { TaskService } from "../tasks/taskService";
import { readChangeReading } from "../workspace/changeReading";
import { carryPassedReview, reviewCoversHead, sameFilesOf } from "./reviewCarry";

// INF-7520's approved plan, point 6: a version whose files are the same as
// the reviewed one keeps both its code review and its accepted live proof;
// one changed byte keeps neither; an update from main with the same change
// reading keeps only the code review while the proof waits for a reviewer.
// Review INF-7550 finding 1: the reviewed tree squashed onto a moved main
// (the PR #913 mistake in docs/delivery-rigor.md) keeps neither.

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();

const TASK = "reworded";
let repo: string;
let tasks: TaskService;
let reviewed: string;

/** A passed review and an accepted complete live proof run, both at `head`. */
function acceptedProofAt(head: string): LiveValidation {
  const at = { head, deviceId: null, at: 1 };
  let state = recordValidation(
    undefined,
    {
      kind: "plan",
      previousRevision: 0,
      reason: "The chart labels change shows on the chart page.",
      scenarios: [
        {
          id: "bar-labels",
          source: "Label the chart's bars",
          importance: "required",
          action: "Open the chart page",
          expected: "Each bar shows its value",
          adverse: "A bar has no label",
          environment: "The app with a sample chart",
          signal: "A picture of the labeled bars",
          boundary: "The chart page",
        },
      ],
    },
    at,
  );
  state = recordValidation(
    state,
    {
      kind: "run",
      id: "run-1",
      head,
      scenarioRevision: state.scenarioRevision,
      completion: "complete",
      verdict: "go",
      reason: "Every bar showed its value.",
      observations: [
        {
          scenario: "bar-labels",
          result: "pass",
          live: true,
          actual: "Each of the five bars showed its value.",
          evidence: ["labels"],
          standIns: [],
          unproven: [],
          attempted: [],
        },
      ],
      evidence: [
        {
          id: "labels",
          description: "The chart page with labeled bars",
          file: "labels.png",
          digest: "c".repeat(64),
          bytes: 1,
        },
      ],
    },
    at,
  );
  const revision = state.runs.at(-1)?.revision ?? 0;
  return recordValidation(
    state,
    {
      kind: "review",
      head,
      revision,
      code: "clear",
      coverage: "complete",
      coverageReason: "The run covers the one scenario.",
      effects: [],
      omitted: [],
      verdict: "go",
      reason: "The picture shows every bar labeled.",
    },
    {
      ...at,
      reviewer: "reviewer",
      assignment: { head, revision, scenarioRevision: state.scenarioRevision, effects: [] },
    },
  );
}

async function offer(head: string) {
  const record = tasks.get(TASK);
  if (!record) throw new Error("the task is seeded");
  const covered = await carryPassedReview({ tasks, taskId: TASK, record, repoDir: repo, head });
  const delivery = tasks.get(TASK)?.delivery;
  return {
    covered,
    delivery,
    proof: acceptedValidation(delivery?.liveValidation, head, sameFilesOf(delivery)),
  };
}

beforeEach(async () => {
  repo = scratchDir("review-carry-");
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "chart.ts"), "export const labels = false;\nexport const bars = 5;\n");
  writeFileSync(join(repo, "readme.md"), "Chart\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "chore: start the chart");
  git(repo, "checkout", "-q", "-b", "task");
  writeFileSync(join(repo, "chart.ts"), "export const labels = true;\nexport const bars = 5;\n");
  git(repo, "commit", "-q", "-am", "feat(chart): label the bars");
  reviewed = git(repo, "rev-parse", "HEAD");
  tasks = new TaskService({ db: freshDatabase(), strict: true });
  seedTask(tasks, { id: TASK, title: "Label the chart's bars", status: "idle", repoDir: repo });
  seedDelivery(tasks, TASK, {
    reviewVerdict: "pass",
    reviewSha: reviewed,
    reviewChange: (await readChangeReading(repo, reviewed)) ?? undefined,
    liveValidation: acceptedProofAt(reviewed),
  });
});

describe("a version offered after a passed review and accepted proof", () => {
  it("keeps both when only its commit subject changed", async () => {
    git(repo, "commit", "-q", "--amend", "-m", "fix(chart): label the bars");
    const reworded = git(repo, "rev-parse", "HEAD");
    expect(reworded).not.toBe(reviewed);

    const { covered, delivery, proof } = await offer(reworded);

    expect(covered).toBe(true);
    expect(reviewCoversHead(delivery, reworded)).toBe(true);
    expect(delivery?.versionTrees?.[reworded]).toBe(git(repo, "rev-parse", `${reviewed}^{tree}`));
    expect(proof).toMatchObject({ ready: true, reason: "The picture shows every bar labeled." });
  });

  it("keeps neither when one byte of its files changed", async () => {
    writeFileSync(join(repo, "chart.ts"), "export const labels = true;\nexport const bars = 6;\n");
    git(repo, "commit", "-q", "--amend", "-am", "feat(chart): label the bars");
    const edited = git(repo, "rev-parse", "HEAD");

    const { covered, delivery, proof } = await offer(edited);

    expect(covered).toBe(false);
    expect(reviewCoversHead(delivery, edited)).toBe(false);
    expect(proof.ready).toBe(false);
    expect(proof.missing).toBe(
      "The latest run is at another version and no review at this version judged it; the crewmate runs the scenarios again, or the reviewer reviews that the earlier run still reaches this version.",
    );
  });

  it("keeps neither when the reviewed files are squashed onto a moved main with a soft reset", async () => {
    git(repo, "checkout", "-q", "main");
    writeFileSync(join(repo, "readme.md"), "Chart\n\nA bar chart of the week.\n");
    git(repo, "commit", "-q", "-am", "docs: describe the chart");
    git(repo, "checkout", "-q", "task");
    git(repo, "reset", "-q", "--soft", "main");
    git(repo, "commit", "-q", "-m", "feat(chart): label the bars");
    const squashed = git(repo, "rev-parse", "HEAD");
    expect(git(repo, "rev-parse", `${squashed}^{tree}`)).toBe(
      git(repo, "rev-parse", `${reviewed}^{tree}`),
    );

    const { covered, delivery, proof } = await offer(squashed);

    expect(covered).toBe(false);
    expect(reviewCoversHead(delivery, squashed)).toBe(false);
    expect(proof.ready).toBe(false);
  });

  it("keeps only the code review after an update from main, and the proof waits for a review", async () => {
    git(repo, "checkout", "-q", "main");
    writeFileSync(join(repo, "readme.md"), "Chart\n\nA bar chart of the week.\n");
    git(repo, "commit", "-q", "-am", "docs: describe the chart");
    git(repo, "checkout", "-q", "task");
    git(repo, "rebase", "-q", "main");
    const updated = git(repo, "rev-parse", "HEAD");
    expect(await readChangeReading(repo, updated)).toBe(await readChangeReading(repo, reviewed));

    const { covered, delivery, proof } = await offer(updated);

    expect(covered).toBe(true);
    expect(reviewCoversHead(delivery, updated)).toBe(true);
    expect(proof.ready).toBe(false);
    expect(proof.missing).toBe(
      "The latest run is at another version and no review at this version judged it; the crewmate runs the scenarios again, or the reviewer reviews that the earlier run still reaches this version.",
    );
  });

  describe("carrying accepted live validation into an awaiting story on identical files (#3357)", () => {
    async function seedIdenticalCommitCase() {
      const at = setup();
      const { repo: seededRepo } = await at.repos.setup({ kind: "init", name: "pr-ab12cd34" });
      at.repos.configure(seededRepo.id, { delivery: "direct-pr" });
      insertTask(at.tasks, {
        id: "ab12cd34",
        branch: "fm/task-ab12cd34",
        repoId: seededRepo.id,
        repoDir: seededRepo.path,
        worktreeDir: seededRepo.path,
      });
      const repoDir = seededRepo.path;
      const base = git(repoDir, "rev-parse", "HEAD");
      git(repoDir, "checkout", "-q", "-b", "fm/task-ab12cd34");
      writeFileSync(join(repoDir, "app.ts"), "export const v = 2;\n");
      git(repoDir, "add", "app.ts");
      git(repoDir, "commit", "-q", "-m", "feat: update version");
      const headA = git(repoDir, "rev-parse", "HEAD");

      const scenarios = [
        {
          id: "live-one",
          source: "Check value",
          importance: "required" as const,
          action: "Read the value",
          expected: "Shows 2",
          adverse: "Shows 1",
          environment: "Live app",
          signal: "Rendered text",
          boundary: "Main view",
        },
        {
          id: "live-two",
          source: "Reload value",
          importance: "required" as const,
          action: "Reload view",
          expected: "Still shows 2",
          adverse: "Resets to 1",
          environment: "Live app",
          signal: "Rendered text after reload",
          boundary: "Main view",
        },
      ];
      const ctx = { head: headA, deviceId: null, at: 100 };
      let liveValidation = recordValidation(
        undefined,
        { kind: "plan", previousRevision: 0, reason: "Cover both flows.", scenarios },
        ctx,
      );
      liveValidation = recordValidation(
        liveValidation,
        {
          kind: "run",
          id: "run-1",
          head: headA,
          scenarioRevision: liveValidation.scenarioRevision,
          completion: "complete",
          verdict: "go",
          reason: "Both scenarios passed live.",
          observations: scenarios.map((item) => ({
            scenario: item.id,
            result: "pass" as const,
            live: true,
            actual: "Observed value 2 live.",
            evidence: ["shot"],
            standIns: [],
            unproven: [],
            attempted: [],
          })),
          evidence: [
            {
              id: "shot",
              description: "Live view showing 2",
              file: "shot.png",
              digest: "a".repeat(64),
              bytes: 1,
            },
          ],
        },
        ctx,
      );
      liveValidation = recordValidation(
        liveValidation,
        {
          kind: "review",
          head: headA,
          revision: 1,
          code: "clear",
          coverage: "complete",
          coverageReason: "Both required scenarios verified.",
          effects: [],
          omitted: [],
          verdict: "go",
          reason: "Looks good.",
        },
        {
          ...ctx,
          reviewer: "reviewer",
          assignment: {
            head: headA,
            revision: 1,
            scenarioRevision: liveValidation.scenarioRevision,
            effects: [],
          },
        },
      );
      const readingA = (await readChangeReading(repoDir, headA)) ?? undefined;

      // Reword the commit message to produce commit B with identical files.
      git(repoDir, "commit", "-q", "--amend", "-m", "feat: update version (reworded)");
      const headB = git(repoDir, "rev-parse", "HEAD");
      expect(headB).not.toBe(headA);

      seedDelivery(at.tasks, "ab12cd34", {
        reviewVerdict: "pass",
        reviewSha: headA,
        reviewChange: readingA,
        liveValidation,
      });
      at.forge.change = null;
      at.forge.opened = {
        number: 99,
        url: "https://github.com/x/y/pull/99",
        headSha: headB,
        title: "feat: update version",
      };
      at.forge.checksReadRecord = async () => true;
      Object.assign(at.forge, {
        openChange: async (input: {
          branch: string;
          title: string;
          body: string;
          base?: string;
        }) => {
          if (at.forge.fail.openChange) throw at.forge.fail.openChange;
          at.forge.change = {
            ...at.forge.opened,
            branch: input.branch,
            title: input.title,
            body: input.body,
            ...(input.base ? { base: input.base } : {}),
          };
          return at.forge.change;
        },
        branchHead: async () => headB,
        attachments: {
          destination: async () => ({
            host: "github.com",
            projectId: 1422452335,
            fullName: "example-studio/evidence-sample",
            visibility: "public" as const,
          }),
          upload: async () => ({ url: "https://github.com/user-attachments/assets/unused" }),
          download: async () => {
            throw new Error("unused");
          },
        },
      });
      at.readHead.mockResolvedValue(headB);

      const draft: ChangePresentationDraft = {
        base,
        head: headB,
        publishable: true,
        title: "feat: update version",
        squash: { subject: "feat: update version", body: "Updates version to 2." },
        why: ["Keep version in sync."],
        whatChanged: ["Updated exported version constant."],
        before: ["Exported 1."],
        after: ["Exports 2."],
        noPicture: "Non-visual change.",
        views: [],
        checked: [{ check: "Live output", result: "Observed value 2 live." }],
        verification: ["Checked live output."],
        validationRows: scenarios.map((item) => ({
          id: item.id,
          scenario: item.action,
          evidence: "Observed value 2 live.",
        })),
        risk: Object.fromEntries(
          Object.keys(storyFixture().risk).map((dimension) => [
            dimension,
            { level: "low" as const, why: `Low ${dimension} risk.` },
          ]),
        ) as ChangePresentation["risk"],
        requiredActions: [],
        unfinished: [],
        projectText: "",
      };
      const staged = await stageChangePresentation(draft, {
        taskId: "ab12cd34",
        worktree: repoDir,
        dir: at.paths,
      });
      return { at, repoDir, base, headA, headB, scenarios, draft, staged };
    }

    it("refreshes an awaiting saved story when open_change carries a passed review to identical files", async () => {
      const { at, headA, headB, draft, staged } = await seedIdenticalCommitCase();

      const prepared = await at.service.publication.prepareStory("ab12cd34", staged);
      expect(prepared.revision).toBe(1);
      const savedBefore = at.tasks.delivery.changePresentation("ab12cd34")?.revisions[0];
      expect(savedBefore?.liveValidation?.label).toBe("Awaiting live validation");
      expect(savedBefore?.liveValidation?.verdict).toBeUndefined();

      const answer = await at.service.publication.open("ab12cd34", {
        title: draft.title,
        presentation: 1,
      });
      expect(answer).toContain("Opened pull request #99");

      const body = at.forge.change?.body ?? "";
      expect(body).not.toContain("Awaiting live validation");
      expect(body).toContain(
        presentationMarkdownText(
          `2 of 2 scenarios driven live in the product (carried over from ${headA.slice(0, 7)}; identical files).`,
        ),
      );
      expect(readPipelineAttestation(body)).toEqual({
        head: headB,
        liveValidation: { verdict: "go", live: 2, total: 2 },
      });

      const ledger = at.tasks.delivery.changePresentation("ab12cd34");
      expect(ledger?.published?.revision).toBe(2);
      expect(ledger?.published?.refreshOf).toBe(1);

      const completion = await at.service.publication.completionPresentation("ab12cd34", 1);
      expect(completion.revision).toBe(2);
      expect(completion.body).not.toContain("Awaiting live validation");
      expect(completion.body).toContain(
        `2 of 2 scenarios driven live in the product (carried over from ${headA.slice(0, 7)}; identical files).`,
      );
    });

    it("rolls back the refreshed awaiting revision on a failed forge write so retrying presentation 1 succeeds", async () => {
      const { at, headA, headB, draft, staged } = await seedIdenticalCommitCase();
      const prepared = await at.service.publication.prepareStory("ab12cd34", staged);
      expect(prepared.revision).toBe(1);

      at.forge.fail.openChange = new ForgeWriteError("failed", "transient", "temporary outage");
      const failed = await at.service.publication.open("ab12cd34", {
        title: draft.title,
        presentation: 1,
      });
      expect(failed).toContain("temporary outage");
      expect(at.tasks.delivery.changePresentation("ab12cd34")?.revisions).toHaveLength(1);

      delete at.forge.fail.openChange;
      const retried = await at.service.publication.open("ab12cd34", {
        title: draft.title,
        presentation: 1,
      });
      expect(retried).toContain("Opened pull request #99");
      const body = at.forge.change?.body ?? "";
      expect(body).toContain(
        presentationMarkdownText(
          `2 of 2 scenarios driven live in the product (carried over from ${headA.slice(0, 7)}; identical files).`,
        ),
      );
      expect(readPipelineAttestation(body)).toEqual({
        head: headB,
        liveValidation: { verdict: "go", live: 2, total: 2 },
      });
    });

    it("refuses direct publish of an awaiting story without refreshAwaiting once proof is accepted", async () => {
      const { at, repoDir, headB, draft, staged } = await seedIdenticalCommitCase();
      const prepared = await at.service.publication.prepareStory("ab12cd34", staged);
      expect(prepared.revision).toBe(1);

      const record = at.tasks.get("ab12cd34");
      if (!record) throw new Error("task missing");
      await carryPassedReview({
        tasks: at.tasks,
        taskId: "ab12cd34",
        record,
        repoDir,
        head: headB,
      });
      await expect(
        at.presentations.publish("ab12cd34", 1, at.forge, "fm/task-ab12cd34", draft.title),
      ).rejects.toThrow("Live validation was accepted");
    });

    it("lets show_merge_card (MergeCardSteps) accept a refreshed awaiting revision and return its resolved revision", async () => {
      const { at, headA, headB, draft, staged } = await seedIdenticalCommitCase();
      const prepared = await at.service.publication.prepareStory("ab12cd34", staged);
      expect(prepared.revision).toBe(1);
      // Let step 4 reach publication.open with shown=1 while open() carries the passed review and refreshes rev 1 -> rev 2.
      seedDelivery(at.tasks, "ab12cd34", {
        override: {
          words: "Go on to the merge card",
          holds: ["proof"],
          until: "version",
          head: headB,
          at: 150,
        },
      });

      const walked = await at.service.mergeCard.walk("ab12cd34");
      expect(walked.stop).toBeUndefined();
      expect(walked.ready).toMatchObject({
        revision: 2,
        head: headB,
        title: draft.title,
      });

      const body = at.forge.change?.body ?? "";
      expect(body).not.toContain("Awaiting live validation");
      expect(body).toContain(
        presentationMarkdownText(
          `2 of 2 scenarios driven live in the product (carried over from ${headA.slice(0, 7)}; identical files).`,
        ),
      );
    });

    it("tracks refreshOf and observedSquashSource per commit on multi-commit PRs", async () => {
      const { at, repoDir, base, headA, headB, scenarios, draft, staged } =
        await seedIdenticalCommitCase();
      // Commit A (headB): existing PR with contributorDescriptionHash records it on rev 2 (refreshOf: 1).
      expect((await at.service.publication.prepareStory("ab12cd34", staged)).revision).toBe(1);
      at.forge.change = {
        ...at.forge.opened,
        branch: "fm/task-ab12cd34",
        title: draft.title,
        body: "",
        contributorDescriptionHash: "hash-commit-a",
      };
      Object.assign(at.forge, {
        updateChangeBody: async (_number: number, body: string, title?: string) => {
          if (!at.forge.change) throw new Error("PR missing");
          at.forge.change = {
            ...at.forge.change,
            body,
            ...(title ? { title } : {}),
          };
        },
      });
      const firstOpen = await at.service.publication.open("ab12cd34", {
        title: draft.title,
        presentation: 1,
      });
      expect(firstOpen).toContain("pull request #99");
      expect(at.tasks.delivery.changePresentation("ab12cd34")?.published).toMatchObject({
        revision: 2,
        refreshOf: 1,
        contributorDescriptionHash: "hash-commit-a",
      });
      expect(headA).not.toBe(headB);

      // Commit B (headC -> reworded headD): fresh code commit + live validation + reword.
      writeFileSync(join(repoDir, "app.ts"), "export const v = 3;\n");
      git(repoDir, "add", "app.ts");
      git(repoDir, "commit", "-q", "-m", "feat: bump version to 3");
      const headC = git(repoDir, "rev-parse", "HEAD");
      const ctxC = { head: headC, deviceId: null, at: 200 };
      let liveValidationC = recordValidation(
        undefined,
        { kind: "plan", previousRevision: 0, reason: "Cover v3.", scenarios },
        ctxC,
      );
      liveValidationC = recordValidation(
        liveValidationC,
        {
          kind: "run",
          id: "run-2",
          head: headC,
          scenarioRevision: liveValidationC.scenarioRevision,
          completion: "complete",
          verdict: "go",
          reason: "Both v3 scenarios passed live.",
          observations: scenarios.map((item) => ({
            scenario: item.id,
            result: "pass" as const,
            live: true,
            actual: "Observed value 3 live.",
            evidence: ["shot"],
            standIns: [],
            unproven: [],
            attempted: [],
          })),
          evidence: [
            {
              id: "shot",
              description: "Live view showing 3",
              file: "shot.png",
              digest: "b".repeat(64),
              bytes: 1,
            },
          ],
        },
        ctxC,
      );
      liveValidationC = recordValidation(
        liveValidationC,
        {
          kind: "review",
          head: headC,
          revision: 1,
          code: "clear",
          coverage: "complete",
          coverageReason: "Both v3 scenarios verified.",
          effects: [],
          omitted: [],
          verdict: "go",
          reason: "Looks good.",
        },
        {
          ...ctxC,
          reviewer: "reviewer",
          assignment: {
            head: headC,
            revision: 1,
            scenarioRevision: liveValidationC.scenarioRevision,
            effects: [],
          },
        },
      );
      const readingC = (await readChangeReading(repoDir, headC)) ?? undefined;
      git(repoDir, "commit", "-q", "--amend", "-m", "feat: bump version to 3 (reworded)");
      const headD = git(repoDir, "rev-parse", "HEAD");
      expect(headD).not.toBe(headC);

      seedDelivery(at.tasks, "ab12cd34", {
        reviewVerdict: "pass",
        reviewSha: headC,
        reviewChange: readingC,
        liveValidation: liveValidationC,
      });
      if (!at.forge.change) throw new Error("PR missing");
      at.forge.change = {
        ...at.forge.change,
        headSha: headD,
        contributorDescriptionHash: "hash-commit-b",
      };
      Object.assign(at.forge, { branchHead: async () => headD });
      at.readHead.mockResolvedValue(headD);

      const draft2 = {
        ...draft,
        base,
        head: headD,
        title: "feat: bump version to 3",
        whatChanged: ["Updated version constant to 3."],
        after: ["The app shows 3."],
      };
      const staged2 = await stageChangePresentation(draft2, {
        taskId: "ab12cd34",
        worktree: repoDir,
        dir: at.paths,
      });
      const prepared2 = await at.service.publication.prepareStory("ab12cd34", staged2);
      expect(prepared2.revision).toBe(3);
      expect(
        at.tasks.delivery.changePresentation("ab12cd34")?.revisions.find((r) => r.revision === 3)
          ?.liveValidation?.verdict,
      ).toBeUndefined();

      const secondOpen = await at.service.publication.open("ab12cd34", {
        title: draft2.title,
        presentation: 3,
      });
      expect(secondOpen).toContain("pull request #99");

      const ledger = at.tasks.delivery.changePresentation("ab12cd34");
      expect(ledger?.published).toMatchObject({
        revision: 4,
        refreshOf: 3,
        contributorDescriptionHash: "hash-commit-b",
      });
      const completion = await at.service.publication.completionPresentation("ab12cd34", 3);
      expect(completion.revision).toBe(4);
      expect(completion.body).toContain(
        `2 of 2 scenarios driven live in the product (carried over from ${headC.slice(0, 7)}; identical files).`,
      );
    });
  });
});

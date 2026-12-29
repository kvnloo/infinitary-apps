import { tmpdir } from "node:os";
import type { StagedChangePresentation } from "@shared/changePresentation";
import type { HostedPresentationDestination } from "@shared/presentationDestination";
import { describe, expect, it, vi } from "vitest";
import { insertTask, setup } from "../../../tests/helpers/prCiHarness";
import { RequestsHost } from "../../../tests/helpers/requestsHost";
import { original, storyFixture } from "../../../tests/helpers/savedStory";
import { ForgeWriteError } from "../forge";
import { seedProject } from "../workspace/seedProject";
import { squashReading } from "./storySquash";

// Outside issue #3382: once a published pull request is closed without merging and a fresh pull
// request opens on the same branch and base (for example through a project push pipeline),
// open_change and the merge card follow the replacement on a ledger of its own while keeping the
// closed record intact. Still-open, merged, different-base, pinned, contributor-review and
// already-owned requests keep refusing.

const ID = "ab12cd34";
const BRANCH = `fm/task-${ID}`;
const TITLE = "fix: ship it";
const DESTINATION = storyFixture().destination as HostedPresentationDestination;

function staged(
  said: string,
  fields: Partial<StagedChangePresentation> = {},
): StagedChangePresentation {
  const { taskId: _task, revision: _revision, destination: _to, ...story } = storyFixture();
  return {
    ...story,
    version: 2,
    title: TITLE,
    checked: [{ check: "Checks", result: "Passed." }],
    whatChanged: [said],
    squash: { subject: TITLE, body: said },
    ...fields,
  } as StagedChangePresentation;
}

function world() {
  const host = new RequestsHost(original, DESTINATION);
  const at = setup({ forge: host });
  at.readHead.mockResolvedValue(original);
  vi.spyOn(at.service.publication, "presentationHead").mockResolvedValue(original);
  vi.spyOn(at.service.publication, "presentationBranch").mockResolvedValue(BRANCH);
  const dir = tmpdir();
  seedProject(at.db, { id: "meter", name: "meter", path: dir, delivery: "direct-pr" });
  insertTask(at.tasks, { id: ID, repoId: "meter", repoDir: dir, worktreeDir: undefined });
  const prepare = async (
    said: string,
    fields?: Partial<StagedChangePresentation>,
  ): Promise<number> => {
    const prepared = await at.service.publication.prepareStory(ID, staged(said, fields));
    if (prepared.revision === undefined) throw new Error(prepared.said);
    return prepared.revision;
  };
  const offer = (
    presentation: number,
    more: { title?: string; base?: string; recovery?: { retryOpening: true } } = {},
  ) =>
    at.service.publication.open(ID, {
      title: more.title ?? TITLE,
      presentation,
      ...(more.base ? { base: more.base } : {}),
      ...(more.recovery ? { recovery: more.recovery } : {}),
    });
  const writes = () =>
    host.calls.filter((call) => /^(openChange|updateChangeBody|close) /.test(call));
  return { at, host, prepare, offer, writes };
}

describe("publishing after a closed pull request is replaced on the same branch (#3382)", () => {
  it("publishes the story and shows the merge card on the replacement pull request after check_change picks it up", async () => {
    const { at, host, prepare, offer } = world();
    await offer(await prepare("First pull request story"));
    expect(host.requests.map(({ number, base }) => [number, base])).toEqual([[24, "main"]]);

    // Close PR A unmerged and let a push pipeline open PR B on the same branch and base.
    host.settle(24, false);
    host.hold({
      number: 25,
      branch: BRANCH,
      base: "main",
      title: TITLE,
      body: "Opened by the project push pipeline.",
    });

    // check_change picks up PR B as the task's current change, as in issue #3382.
    await at.service.checks.run(ID, "crewmate");
    expect(at.tasks.get(ID)?.delivery?.prNumber).toBe(25);

    // merge-card prepares a new story revision and publishes it onto PR B, keeping B's own words.
    const walk = await at.service.mergeCard.walk(ID, staged("Replacement pull request story"));
    expect(walk.stop).toBeUndefined();
    expect(walk.ready?.revision).toBe(2);
    expect(host.held(25).body).toContain("Opened by the project push pipeline.");
    expect(host.held(25).body).toContain("Replacement pull request story");
    expect(host.held(24).body).toContain("First pull request story");
    expect(host.held(24).body).not.toContain("Replacement pull request story");

    // Reconciling the squash message over B's pipeline text and completion validation target PR B cleanly.
    const reading = squashReading(host.held(25));
    expect(
      await at.service.publication.open(ID, {
        title: TITLE,
        presentation: 2,
        recovery: { squash: { reading, subject: TITLE, body: "Replacement pull request story" } },
      }),
    ).toContain("pull request #25");
    await expect(at.service.publication.completionPresentation(ID, 2)).resolves.toMatchObject({
      revision: 2,
    });
    const rev3 = await prepare("Follow-up on replacement pull request");
    expect(await offer(rev3)).toContain("pull request #25");
    expect(host.held(25).body).toContain("Opened by the project push pipeline.");
    expect(host.held(25).body).toContain("Follow\\-up on replacement pull request");
  });

  it("publishes a reused story revision onto the replacement pull request during merge-card walk even before check_change runs", async () => {
    const { at, host, prepare, offer } = world();
    await offer(await prepare("Shared story words"));
    expect(at.tasks.get(ID)?.delivery?.prNumber).toBe(24);

    host.settle(24, false);
    host.hold({ number: 25, branch: BRANCH, base: "main", title: TITLE, body: "" });

    // No new story words and no prior check_change: merge-card must still publish rev 1 onto #25.
    const walk = await at.service.mergeCard.walk(ID);
    expect(walk.stop).toBeUndefined();
    expect(walk.ready?.revision).toBe(1);
    expect(at.tasks.get(ID)?.delivery?.prNumber).toBe(25);
    expect(host.held(25).body).toContain("Shared story words");
    await expect(at.service.publication.completionPresentation(ID, 1)).resolves.toMatchObject({
      revision: 1,
    });
  });

  it("follows a replacement pull request after an uncertain write on the closed pull request", async () => {
    const { at, host, prepare, offer } = world();
    await offer(await prepare("First story"));
    const rev2 = await prepare("Stuck update");
    const update = host.updateChangeBody.bind(host);
    host.updateChangeBody = async () => {
      throw new ForgeWriteError("uncertain", "transient", "Timed out on #24.");
    };
    expect(await offer(rev2)).toContain("Timed out on #24.");
    host.updateChangeBody = update;

    // The person closes stuck PR #24 and opens #25 instead.
    host.settle(24, false);
    host.hold({ number: 25, branch: BRANCH, base: "main", title: TITLE, body: "" });

    expect(await offer(rev2)).toContain("pull request #25");
    expect(at.tasks.get(ID)?.delivery?.prNumber).toBe(25);
    expect(host.held(25).body).toContain("Stuck update");
  });

  it("recovers cleanly after a pre-flight refusal, definite failure, or uncertain write on the replacement pull request", async () => {
    const { at, host, prepare, offer } = world();
    await offer(await prepare("Original story"));
    host.settle(24, false);
    host.hold({
      number: 25,
      branch: BRANCH,
      base: "main",
      title: "fix: pipeline title",
      body: "",
    });

    // 1. Pre-flight title mismatch refuses without splitting storage; matching title then succeeds.
    const rev2 = await prepare("Second story");
    expect(await offer(rev2)).toContain("The app has no record of setting that title");
    expect(at.tasks.delivery.presentationsOn(ID, BRANCH)).toHaveLength(1);

    // 2. Definite write failure on #25 while delivery.prNumber is still 24 lets a retry succeed.
    const rev3 = await prepare("Matched title story", { title: "fix: pipeline title" });
    const update = host.updateChangeBody.bind(host);
    host.updateChangeBody = async () => {
      throw new ForgeWriteError("failed", "transient", "Temporary host error.");
    };
    expect(await offer(rev3, { title: "fix: pipeline title" })).toContain("Temporary host error.");
    host.updateChangeBody = update;

    expect(await offer(rev3, { title: "fix: pipeline title" })).toContain("pull request #25");
    expect(at.tasks.get(ID)?.delivery?.prNumber).toBe(25);
    expect(host.held(25).body).toContain("Matched title story");

    // 3. Chained replacement (#25 closed -> #26 opened) where the first write to #26 lands on the
    // host before timing out uncertain recovers cleanly on retry even while prNumber still names #25.
    host.settle(25, false);
    host.hold({
      number: 26,
      branch: BRANCH,
      base: "main",
      title: "fix: pipeline title",
      body: "",
    });
    host.updateChangeBody = async (change, body, title) => {
      await update(change, body, title);
      throw new ForgeWriteError("uncertain", "transient", "Connection dropped after write.");
    };
    expect(await offer(rev3, { title: "fix: pipeline title" })).toContain(
      "Connection dropped after write.",
    );
    host.updateChangeBody = update;

    expect(await offer(rev3, { title: "fix: pipeline title" })).toContain("pull request #26");
    expect(at.tasks.get(ID)?.delivery?.prNumber).toBe(26);
    expect(host.held(26).body).toContain("Matched title story");
  });

  it("follows a replacement onto main while leaving another base's open pull request untouched", async () => {
    const { host, prepare, offer } = world();
    await offer(await prepare("Main story"), { base: "main" });
    await offer(1, { base: "staging" });
    expect(host.requests.map(({ number, base }) => [number, base])).toEqual([
      [24, "main"],
      [25, "staging"],
    ]);

    host.settle(24, false);
    host.hold({ number: 26, branch: BRANCH, base: "main", title: TITLE, body: "" });

    const rev2 = await prepare("Updated main story");
    expect(await offer(rev2, { base: "main" })).toContain("pull request #26");
    expect(host.held(26).body).toContain("Updated main story");
    expect(host.held(25).body).toContain("Main story");
    expect(host.held(25).body).not.toContain("Updated main story");
  });

  it("still refuses when the recorded pull request is still open, merged, on another base, pinned, unprovable, a contributor comment, or already owned", async () => {
    // (a) Recorded PR still open + another PR returned: refuses and writes nothing.
    {
      const { host, prepare, offer, writes } = world();
      await offer(await prepare("Published on #24"));
      host.hold({ number: 25, branch: BRANCH, base: "staging", title: TITLE, body: "" });
      const changeFor = host.changeFor.bind(host);
      host.changeFor = async (branch) => changeFor(branch, { number: 25 });
      const before = writes();

      expect(await offer(await prepare("Should refuse while #24 is open"))).toContain(
        "is still open",
      );
      expect(writes()).toEqual(before);
    }

    // (b) Recorded PR merged + open PR on same branch and base: refuses and writes nothing.
    {
      const { host, prepare, offer, writes } = world();
      await offer(await prepare("Published on #24"));
      host.settle(24, true);
      host.hold({ number: 25, branch: BRANCH, base: "main", title: TITLE, body: "" });
      const before = writes();

      expect(await offer(await prepare("Should refuse after merge"))).toContain(
        "Another pull request is open for this branch.",
      );
      expect(writes()).toEqual(before);
    }

    // (c) Recorded PR closed on main, only open PR targets staging (different base): refuses.
    {
      const { host, prepare, offer, writes } = world();
      await offer(await prepare("Published on #24"));
      host.settle(24, false);
      host.hold({ number: 25, branch: BRANCH, base: "staging", title: TITLE, body: "" });
      const before = writes();

      expect(await offer(await prepare("Should refuse different base"))).toContain(
        "Another pull request is open for this branch.",
      );
      expect(writes()).toEqual(before);
    }

    // (d) Recorded PR closed and no replacement PR is open: stops with no longer open.
    {
      const { host, prepare, offer, writes } = world();
      await offer(await prepare("Published on #24"));
      host.settle(24, false);
      const before = writes();

      expect(await offer(await prepare("No replacement"))).toContain(
        "The published pull request is no longer open.",
      );
      expect(writes()).toEqual(before);
    }

    // (e) Pinned selectedRequest for closed PR #24: refuses.
    {
      const { at, host, prepare, offer, writes } = world();
      await offer(await prepare("Published on #24"));
      host.settle(24, false);
      host.hold({ number: 25, branch: BRANCH, base: "main", title: TITLE, body: "" });
      const before = writes();

      expect(
        await at.service.publication.open(
          ID,
          { title: TITLE, presentation: await prepare("Pinned #24") },
          24,
        ),
      ).toContain("is not the open request");
      expect(writes()).toEqual(before);
    }

    // (f) Host without pull() cannot prove #24 closed: refuses.
    {
      const { host, prepare, offer, writes } = world();
      await offer(await prepare("Published on #24"));
      host.settle(24, false);
      host.hold({ number: 25, branch: BRANCH, base: "main", title: TITLE, body: "" });
      Object.defineProperty(host, "pull", { value: undefined, configurable: true });
      const before = writes();

      expect(await offer(await prepare("Unprovable close"))).toContain(
        "Another pull request is open for this branch.",
      );
      expect(writes()).toEqual(before);
    }

    // (g) Contributor fork review comment (storyInComment): refuses.
    {
      const { host, prepare, offer, writes } = world();
      await offer(await prepare("Published on #24"));
      host.settle(24, false);
      host.hold({ number: 25, branch: BRANCH, base: "main", title: TITLE, body: "" });
      Object.defineProperty(host, "storyInComment", { value: true, configurable: true });
      const before = writes();

      expect(await offer(await prepare("Contributor review"))).toContain(
        "Another pull request is open for this branch.",
      );
      expect(writes()).toEqual(before);
    }

    // (h) Replacement number already owned by another confirmed ledger (e.g. retargeted onto main): refuses.
    {
      const { host, prepare, offer, writes } = world();
      await offer(await prepare("Staging story"), { base: "staging" });
      await offer(1, { base: "main" });
      host.settle(25, false);
      host.held(24).base = "main";
      const before = writes();

      expect(await offer(await prepare("Must not hijack #24"))).toContain(
        "Another pull request is open for this branch.",
      );
      expect(writes()).toEqual(before);
    }
  });

  it("rolls back a replacement ledger on a definite write failure so closing the replacement never opens a new PR or touches another base", async () => {
    // (a) No other PR open after replacement #25 closes: stops with no longer open, zero openChange.
    {
      const { at, host, prepare, offer, writes } = world();
      await offer(await prepare("First story on #24"));
      host.settle(24, false);
      host.hold({ number: 25, branch: BRANCH, base: "main", title: TITLE, body: "" });
      const rev2 = await prepare("Replacement story");

      const realUpdate = host.updateChangeBody.bind(host);
      host.updateChangeBody = async () => {
        throw new ForgeWriteError("failed", "transient", "transient definite failure");
      };
      expect(await offer(rev2)).toContain("transient definite failure");
      host.updateChangeBody = realUpdate;

      // No unnumbered replacement ledger was left behind.
      expect(at.tasks.delivery.presentationsOn(ID, BRANCH)).toHaveLength(1);

      // Now replacement #25 closes before retry: retry refuses without opening a brand-new PR.
      host.settle(25, false);
      const before = writes();
      expect(await offer(rev2)).toContain("The published pull request is no longer open.");
      expect(writes()).toEqual(before);
    }

    // (b) Another PR #28 on staging is open when replacement #25 closes: refuses without touching #28.
    {
      const { host, prepare, offer, writes } = world();
      await offer(await prepare("First story on #24"));
      host.settle(24, false);
      host.hold({ number: 25, branch: BRANCH, base: "main", title: TITLE, body: "" });
      const rev2 = await prepare("Replacement main story");

      const realUpdate = host.updateChangeBody.bind(host);
      host.updateChangeBody = async () => {
        throw new ForgeWriteError("failed", "transient", "definite failure");
      };
      expect(await offer(rev2)).toContain("definite failure");
      host.updateChangeBody = realUpdate;

      host.settle(25, false);
      host.hold({
        number: 28,
        branch: BRANCH,
        base: "staging",
        title: TITLE,
        body: "Staging body",
      });
      const before = writes();
      expect(await offer(rev2)).toContain("Another pull request is open for this branch.");
      expect(writes()).toEqual(before);
      expect(host.held(28).body).toBe("Staging body");
    }
  });

  it("keeps the closed ledger intact when explicit --base fails pre-flight rename check before replacement closes", async () => {
    const { at, host, prepare, offer, writes } = world();
    await offer(await prepare("First story on #24"));
    host.settle(24, false);
    host.hold({
      number: 25,
      branch: BRANCH,
      base: "main",
      title: "Human renamed title",
      body: "",
    });
    const rev2 = await prepare("Updated main story");

    // Pre-flight renameFor refuses before mutating any ledger.
    const refused = await offer(rev2, { base: "main" });
    expect(refused).toContain("Human renamed title");
    expect(at.tasks.delivery.presentationsOn(ID, BRANCH)).toHaveLength(1);

    // If #25 then closes, retrying with explicit --base reports no longer open instead of a stale revision error.
    host.settle(25, false);
    const before = writes();
    expect(await offer(rev2, { base: "main" })).toContain(
      "The published pull request is no longer open.",
    );
    expect(writes()).toEqual(before);
  });

  it("recovers cleanly when reconciling an uncertain replacement write precedes a pre-flight failure on a newer revision", async () => {
    const { at, host, prepare, offer } = world();
    await offer(await prepare("First story on #24"));
    host.settle(24, false);
    host.hold({ number: 25, branch: BRANCH, base: "main", title: TITLE, body: "" });

    // Rev 2 writes to #25 and stops uncertain (actually landed on GitHub, delivery.prNumber still 24).
    const rev2 = await prepare("Uncertain story rev 2");
    const realUpdate = host.updateChangeBody.bind(host);
    host.updateChangeBody = async (change, body, rename) => {
      await realUpdate(change, body, rename);
      throw new ForgeWriteError("uncertain", "transient", "network dropped after write");
    };
    expect(await offer(rev2)).toContain("network dropped after write");
    host.updateChangeBody = realUpdate;
    expect(at.tasks.get(ID)?.delivery?.prNumber).toBe(24);

    // Meanwhile a person renames #25 and the crewmate prepares rev 3 on the task (still pointing at #24).
    host.held(25).title = "Renamed externally";
    const rev3 = await prepare("Newer story rev 3");

    // Calling open_change(rev 3) reconciles and confirms rev 2 on #25, then renameFor refuses rev 3
    // WITHOUT stranding rev 3 on #25 while delivery.prNumber is still 24.
    expect(await offer(rev3)).toContain("Renamed externally");
    expect(at.tasks.get(ID)?.delivery?.prNumber).toBe(24);

    // Once the title matches again, retrying open_change(rev 3) publishes cleanly onto #25.
    host.held(25).title = TITLE;
    expect(await offer(rev3)).not.toContain("newest for");
    expect(at.tasks.get(ID)?.delivery?.prNumber).toBe(25);
    expect(host.held(25).body).toContain("Newer story rev 3");
    expect(host.held(25).body).not.toContain("Uncertain story rev 2");
  });
});

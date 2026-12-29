import type { ChangePresentationRecord } from "@shared/changePresentation";
import type { Forge, ForgeChange, WhichChange } from "../forge";
import { type StoryRequest, storyKeptFor, storyNumberOf } from "../storage/changeProjection";
import type { PresentationLedger } from "./changePresentations";
import type { PublicationOpening } from "./publicationOpening";
import { shownRevision } from "./storyRevisions";

/** A host change known to carry its request number. */
export type NumberedForgeChange = ForgeChange & { number: number };

/** The revision a publication sends, the story record it writes and the open request it looks for. */
export type StoryOffer = {
  revision: number;
  at: StoryRequest;
  which: WhichChange | undefined;
  /**
   * When an explicit-base publication (`onto`) meets a closed unmerged PR whose ledger does not
   * yet hold `revision` (the revision sits on another base's ledger), names that source ledger so
   * `publishLocked` reads `story` without splitting storage before pre-flight checks (#3382).
   */
  sourceAt?: StoryRequest;
};

/**
 * Which of the branch's requests a publication is for. One that names the base it opens `onto`
 * is for that pair alone (#354): the stories its other requests carry stay with them, and this
 * one takes a record of its own. A story whose own request was onto that base and closed still
 * answers, so the publication says it is no longer open instead of opening another. One that
 * names no base is for the branch's current story, and its request by number.
 */
export async function offerStory(
  tasks: PresentationLedger,
  taskId: string,
  named: number,
  forge: Forge,
  branch: string,
  opening: PublicationOpening | undefined,
): Promise<StoryOffer> {
  const onto = opening?.onto;
  if (!onto) {
    const current = tasks.delivery.presentationFor(taskId, branch);
    const hasNamed = (entry: ChangePresentationRecord) =>
      shownRevision(entry, named) !== undefined || entry.revisions.at(-1)?.revision === named;
    const base = opening?.base ?? current?.published?.base ?? current?.publication?.base;
    // A retry after an uncertain write onto a replacement pull request finds that numbered ledger
    // even while the task's current number still names the closed one (#3382).
    const ledger =
      current && hasNamed(current)
        ? current
        : (tasks.delivery
            .presentationsOn(taskId, branch)
            .find(
              (entry) =>
                entry !== current &&
                hasNamed(entry) &&
                entry.publication !== undefined &&
                entry.publication.state !== "confirmed" &&
                (base === undefined ||
                  entry.publication.base === undefined ||
                  entry.publication.base === base),
            ) ?? current);
    const number = ledger && storyNumberOf(ledger);
    const known = number ?? opening?.selectedRequest ?? opening?.known;
    return {
      // INF-2509: the revision the author named stands for the host's republication of it.
      revision: (ledger && shownRevision(ledger, named)) ?? named,
      at: number !== undefined ? { number } : { base: ledger?.publication?.base ?? opening?.base },
      which: known !== undefined ? { number: known } : undefined,
    };
  }
  const which = { base: onto.base };
  const stories = tasks.delivery.presentationsOn(taskId, branch);
  const kept = storyKeptFor(stories, onto);
  const revision =
    [...(kept ? [kept] : []), ...stories]
      .map((ledger) => shownRevision(ledger, named))
      .find((shown) => shown !== undefined) ?? named;
  if (!kept || storyNumberOf(kept) === undefined)
    for (const ledger of stories) {
      const number = storyNumberOf(ledger);
      const sent = ledger.published ?? ledger.publication;
      if (number === undefined && !sent) continue;
      // The host may have moved a stacked request onto another base since the app opened it.
      const pull = number !== undefined && forge.pull ? await forge.pull(number) : undefined;
      const base = pull ? pull.base : sent?.base;
      if (base === undefined || base === onto.base) {
        let sourceAt: StoryRequest | undefined;
        if (
          ledger.revisions.at(-1)?.revision !== revision &&
          pull &&
          pull.number === number &&
          pull.state === "closed" &&
          !pull.merged &&
          (pull.branch === undefined || pull.branch === branch) &&
          !forge.storyInComment &&
          onto.number !== undefined &&
          onto.number !== number
        ) {
          const sibling = stories.find(
            (other) => other !== ledger && other.revisions.at(-1)?.revision === revision,
          );
          if (sibling) {
            const siblingNumber = storyNumberOf(sibling);
            sourceAt =
              siblingNumber !== undefined
                ? { number: siblingNumber }
                : { base: sibling.published?.base ?? sibling.publication?.base };
          }
        }
        return {
          revision,
          at: number !== undefined ? { number } : onto,
          which,
          ...(sourceAt ? { sourceAt } : {}),
        };
      }
    }
  tasks.delivery.offerPresentation(taskId, branch, revision, onto);
  return { revision, at: onto, which };
}

/**
 * An open pull request that replaced a closed, unmerged one on the same branch and base (#3382).
 * Answers it only when the host proves the named request closed without merging, an open request
 * on that same base now stands in its place as the one being published to, and no other base's
 * story ledger already owns that request.
 */
export type ClosedReplacement = {
  nextAt: StoryRequest & { number: number };
  change: NumberedForgeChange;
  owned?: ChangePresentationRecord;
};

export async function closedReplacement(
  tasks: PresentationLedger,
  taskId: string,
  branch: string,
  ledger: ChangePresentationRecord,
  knownNumber: number,
  existing: ForgeChange,
  forge: Forge,
  opening: PublicationOpening | undefined,
): Promise<ClosedReplacement | undefined> {
  if (forge.storyInComment || existing.number === undefined || !forge.pull) return undefined;
  const bound = [ledger.published, ledger.publication, ledger.reconciled].every(
    (other) => !other?.number || other.number === knownNumber,
  );
  if (!bound) return undefined;
  const prior = await forge.pull(knownNumber);
  if (prior.number !== knownNumber || prior.state !== "closed" || prior.merged) return undefined;
  if (prior.branch !== undefined && prior.branch !== branch) return undefined;
  const priorBase = prior.base || ledger.published?.base || ledger.publication?.base;
  if (!priorBase) return undefined;
  if (opening?.onto?.base && opening.onto.base !== priorBase) return undefined;
  if (existing.base !== undefined && existing.base !== priorBase) return undefined;
  const replacement = await forge.changeFor(branch, { base: priorBase });
  const replacementNumber = replacement?.number;
  if (
    !replacement ||
    replacementNumber === undefined ||
    replacementNumber !== existing.number ||
    replacementNumber === knownNumber ||
    (replacement.base !== undefined && replacement.base !== priorBase)
  )
    return undefined;
  if (opening?.selectedRequest !== undefined && replacementNumber !== opening.selectedRequest)
    return undefined;
  const owned = tasks.delivery
    .presentationsOn(taskId, branch)
    .find((other) => storyNumberOf(other) === replacementNumber);
  if (owned) {
    const ownedBase = owned.published?.base ?? owned.publication?.base;
    if (ownedBase !== undefined && ownedBase !== priorBase) return undefined;
    if (ownedBase === undefined && (owned.published || owned.reconciled)) return undefined;
  }
  return {
    nextAt: { number: replacementNumber, base: replacement.base ?? priorBase },
    change: { ...replacement, number: replacementNumber },
    ...(owned ? { owned } : {}),
  };
}

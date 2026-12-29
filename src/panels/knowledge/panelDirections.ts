import type {
  PanelKnowledgeCollection,
  PanelKnowledgeDirectionRow,
  PanelKnowledgeDirections,
  PanelProject,
} from "@infinitary/contracts";
import { EVERYWHERE } from "./words";

/** The first mate's private direction scope (`PRIVATE_SCOPE`). */
export const CAPTAIN_SCOPE = "captain";

/** The panel keeps a compact four-line height (`KnowledgeBrowser.prompt.md`). */
export const PANEL_DIRECTION_LIMIT = 4;

/**
 * The repository scopes a focused project owns, in the board's repository
 * order and filtered to collections the Knowledge service knows.
 *
 * A board from a current home carries each repository's id directly (`repo.id`
 * and `repos[].id`), which matches a direction's repository `scope` even when
 * two repositories share a name. Older homes omit `id`; for those, a
 * repository falls back to its name only when a single non-private collection
 * carries that name. Scratch (`repo: null`, no `repos`) owns no repository
 * scopes and therefore matches only Everywhere and First mate only.
 */
export function projectRepoScopes(
  project: PanelProject,
  collections: readonly PanelKnowledgeCollection[],
): string[] {
  const members = project.repos?.length ? project.repos : project.repo ? [project.repo] : [];
  if (members.length === 0) return [];
  const known = new Set<string>();
  const byName = new Map<string, string[]>();
  for (const collection of collections) {
    if (collection.private) continue;
    known.add(collection.scope);
    const list = byName.get(collection.name) ?? [];
    list.push(collection.scope);
    byName.set(collection.name, list);
  }
  const scopes: string[] = [];
  const seen = new Set<string>();
  const add = (scope: string) => {
    if (seen.has(scope)) return;
    seen.add(scope);
    scopes.push(scope);
  };
  for (const member of members) {
    if (member.id) {
      if (known.has(member.id)) add(member.id);
      continue;
    }
    const matching = byName.get(member.name);
    if (matching?.length === 1 && matching[0]) add(matching[0]);
  }
  return scopes;
}

/**
 * The focused project in the board, or null when the window is on All projects
 * or names a project the board no longer lists.
 */
export function focusedProjectOf(
  projects: readonly PanelProject[] | null,
  focusedProjectId: string | null | undefined,
): PanelProject | null {
  if (!focusedProjectId || !projects) return null;
  return projects.find((project) => project.id === focusedProjectId) ?? null;
}

/**
 * Whether two board pushes carry the same project ids and repository
 * memberships. The Knowledge panel reads nothing else from `tasks.board`, so
 * task updates skip re-rendering it while projects stay put.
 */
export function sameProjectRepos(
  before: readonly PanelProject[] | null,
  after: readonly PanelProject[],
): boolean {
  if (before === null || before.length !== after.length) return false;
  for (let i = 0; i < before.length; i++) {
    const a = before[i];
    const b = after[i];
    if (!a || !b || a.id !== b.id) return false;
    if ((a.repo?.id ?? "") !== (b.repo?.id ?? "") || (a.repo?.name ?? "") !== (b.repo?.name ?? ""))
      return false;
    const aRepos = a.repos ?? [];
    const bRepos = b.repos ?? [];
    if (aRepos.length !== bRepos.length) return false;
    for (let j = 0; j < aRepos.length; j++) {
      if (
        (aRepos[j]?.id ?? "") !== (bRepos[j]?.id ?? "") ||
        (aRepos[j]?.name ?? "") !== (bRepos[j]?.name ?? "")
      )
        return false;
    }
  }
  return true;
}

/** Captain instructions before agent advice, each group newest first (`StandingDirections.page`). */
export function compareDirections(
  a: PanelKnowledgeDirectionRow,
  b: PanelKnowledgeDirectionRow,
): number {
  return (
    Number(b.origin === "captain-turn") - Number(a.origin === "captain-turn") ||
    b.updatedAt - a.updatedAt ||
    a.id.localeCompare(b.id)
  );
}

export type FocusedDirectionGroups = {
  /** Ready only when every requested scope has answered. */
  ready: boolean;
  /** The first unavailable read among the requested scopes, if any. */
  unavailable: Extract<PanelKnowledgeDirections, { state: "unavailable" }> | null;
  /** Directions belonging to the focused project's repositories, up to the panel cap. */
  projectRows: PanelKnowledgeDirectionRow[];
  /** Everywhere and First mate only directions, up to the remaining panel cap. */
  generalRows: PanelKnowledgeDirectionRow[];
  /** Total active directions governing the focused project (project + Everywhere + First mate only). */
  total: number;
};

/**
 * Merges the focused project's repository scopes and the two general scopes
 * (`everywhere` and `captain`) into the two groups the panel renders, keeping
 * the compact four-line height and reserving one line for the general group
 * whenever both groups hold directions so general rules stay visible.
 */
export function groupFocusedDirections(
  projectScopes: readonly string[],
  byScope: ReadonlyMap<string, PanelKnowledgeDirections>,
): FocusedDirectionGroups {
  const allScopes = [...projectScopes, EVERYWHERE, CAPTAIN_SCOPE];
  for (const scope of allScopes) {
    const read = byScope.get(scope);
    if (read?.state === "unavailable") {
      return { ready: true, unavailable: read, projectRows: [], generalRows: [], total: 0 };
    }
  }
  for (const scope of allScopes) {
    if (!byScope.has(scope)) {
      return { ready: false, unavailable: null, projectRows: [], generalRows: [], total: 0 };
    }
  }
  const projectMerged = mergeScopes(projectScopes, byScope);
  const generalMerged = mergeScopes([EVERYWHERE, CAPTAIN_SCOPE], byScope);
  const reserveGeneral = generalMerged.rows.length > 0 ? 1 : 0;
  const projectRows = projectMerged.rows.slice(0, PANEL_DIRECTION_LIMIT - reserveGeneral);
  const generalRows = generalMerged.rows.slice(0, PANEL_DIRECTION_LIMIT - projectRows.length);
  return {
    ready: true,
    unavailable: null,
    projectRows,
    generalRows,
    total: projectMerged.total + generalMerged.total,
  };
}

function mergeScopes(
  scopes: readonly string[],
  byScope: ReadonlyMap<string, PanelKnowledgeDirections>,
): { rows: PanelKnowledgeDirectionRow[]; total: number } {
  const seen = new Set<string>();
  const rows: PanelKnowledgeDirectionRow[] = [];
  let total = 0;
  for (const scope of scopes) {
    const read = byScope.get(scope);
    if (read?.state !== "ready") continue;
    total += read.total;
    for (const row of read.rows) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      rows.push(row);
    }
  }
  rows.sort(compareDirections);
  return { rows, total };
}

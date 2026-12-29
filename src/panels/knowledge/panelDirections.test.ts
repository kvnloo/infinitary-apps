import type {
  PanelKnowledgeCollection,
  PanelKnowledgeDirectionRow,
  PanelKnowledgeDirections,
  PanelProject,
} from "@infinitary/contracts";
import { describe, expect, it } from "vitest";
import {
  CAPTAIN_SCOPE,
  compareDirections,
  focusedProjectOf,
  groupFocusedDirections,
  projectRepoScopes,
  sameProjectRepos,
} from "./panelDirections";
import { EVERYWHERE } from "./words";

function project(overrides: Partial<PanelProject> & { id: string }): PanelProject {
  return {
    key: overrides.id.toUpperCase(),
    name: overrides.id,
    repo: null,
    archived: false,
    counts: { needsYou: 0, waitingOnYou: 0, open: 0, active: 0, doneRecent: 0 },
    ...overrides,
  };
}

function row(
  overrides: Partial<PanelKnowledgeDirectionRow> & { id: string; scope: string },
): PanelKnowledgeDirectionRow {
  return {
    kind: "direction",
    text: `Direction ${overrides.id}`,
    scopeName: overrides.scope,
    origin: "captain-turn",
    authority: "instruction",
    revision: 1,
    updatedAt: 1000,
    ...overrides,
  };
}

function ready(
  scope: string,
  rows: PanelKnowledgeDirectionRow[],
  total = rows.length,
): PanelKnowledgeDirections {
  return { state: "ready", scope, rows, total, page: 0 };
}

const COLLECTIONS: PanelKnowledgeCollection[] = [
  { scope: "captain", name: "", private: true, concepts: 0, findings: 0, directions: 1 },
  { scope: "repo-api", name: "api", private: false, concepts: 0, findings: 0, directions: 2 },
  { scope: "repo-web", name: "web", private: false, concepts: 0, findings: 0, directions: 1 },
  { scope: "repo-dup-1", name: "app", private: false, concepts: 0, findings: 0, directions: 1 },
  { scope: "repo-dup-2", name: "app", private: false, concepts: 0, findings: 0, directions: 1 },
];

describe("projectRepoScopes", () => {
  it("matches single-repo and multi-repo projects by repository id", () => {
    const single = project({
      id: "p-api",
      repo: { id: "repo-api", name: "api" },
      repos: [{ id: "repo-api", name: "api" }],
    });
    expect(projectRepoScopes(single, COLLECTIONS)).toEqual(["repo-api"]);

    const multi = project({
      id: "p-suite",
      repo: { id: "repo-api", name: "api" },
      repos: [
        { id: "repo-api", name: "api" },
        { id: "repo-web", name: "web" },
      ],
    });
    expect(projectRepoScopes(multi, COLLECTIONS)).toEqual(["repo-api", "repo-web"]);
  });

  it("distinguishes duplicate repository names by id and does not fall back on an unknown id", () => {
    const first = project({
      id: "p-dup-1",
      repo: { id: "repo-dup-1", name: "app" },
      repos: [{ id: "repo-dup-1", name: "app" }],
    });
    expect(projectRepoScopes(first, COLLECTIONS)).toEqual(["repo-dup-1"]);

    const unregistered = project({
      id: "p-ghost",
      repo: { id: "repo-missing", name: "api" },
      repos: [{ id: "repo-missing", name: "api" }],
    });
    expect(projectRepoScopes(unregistered, COLLECTIONS)).toEqual([]);
  });

  it("falls back to a unique collection name on older homes without repo ids, refusing ambiguity", () => {
    const olderUnique = project({
      id: "p-old",
      repo: { name: "api" },
    });
    expect(projectRepoScopes(olderUnique, COLLECTIONS)).toEqual(["repo-api"]);

    const olderAmbiguous = project({
      id: "p-ambig",
      repo: { name: "app" },
    });
    expect(projectRepoScopes(olderAmbiguous, COLLECTIONS)).toEqual([]);
  });

  it("returns no repository scopes for Scratch", () => {
    const scratch = project({ id: "scratch", repo: null });
    expect(projectRepoScopes(scratch, COLLECTIONS)).toEqual([]);
  });
});

describe("focusedProjectOf and sameProjectRepos", () => {
  const projects = [
    project({
      id: "p1",
      repo: { id: "repo-api", name: "api" },
      repos: [{ id: "repo-api", name: "api" }],
    }),
  ];

  it("resolves known focused projects and returns null for All projects or missing ids", () => {
    expect(focusedProjectOf(projects, null)).toBeNull();
    expect(focusedProjectOf(projects, undefined)).toBeNull();
    expect(focusedProjectOf(projects, "p-gone")).toBeNull();
    expect(focusedProjectOf(null, "p1")).toBeNull();
    expect(focusedProjectOf(projects, "p1")?.id).toBe("p1");
  });

  it("ignores task count churn while detecting repository membership changes", () => {
    const sameReposNewCounts = [
      project({
        id: "p1",
        repo: { id: "repo-api", name: "api" },
        repos: [{ id: "repo-api", name: "api" }],
        counts: { needsYou: 1, waitingOnYou: 3, open: 5, active: 2, doneRecent: 10 },
      }),
    ];
    expect(sameProjectRepos(projects, sameReposNewCounts)).toBe(true);

    const addedRepo = [
      project({
        id: "p1",
        repo: { id: "repo-api", name: "api" },
        repos: [
          { id: "repo-api", name: "api" },
          { id: "repo-web", name: "web" },
        ],
      }),
    ];
    expect(sameProjectRepos(projects, addedRepo)).toBe(false);
  });
});

describe("groupFocusedDirections", () => {
  it("waits until every scope answers and surfaces unavailability immediately", () => {
    const partial = new Map<string, PanelKnowledgeDirections>([
      ["repo-api", ready("repo-api", [row({ id: "d1", scope: "repo-api" })])],
      [EVERYWHERE, ready(EVERYWHERE, [])],
    ]);
    expect(groupFocusedDirections(["repo-api"], partial).ready).toBe(false);

    const failed = new Map<string, PanelKnowledgeDirections>([
      ["repo-api", { state: "unavailable", reason: "Knowledge could not be read." }],
    ]);
    const out = groupFocusedDirections(["repo-api"], failed);
    expect(out.ready).toBe(true);
    expect(out.unavailable?.reason).toBe("Knowledge could not be read.");
  });

  it("merges multi-repo project scopes in canonical order and sums totals across pages", () => {
    const byScope = new Map<string, PanelKnowledgeDirections>([
      [
        "repo-api",
        ready(
          "repo-api",
          [
            row({ id: "d-api-agent", scope: "repo-api", origin: "agent", updatedAt: 9000 }),
            row({ id: "d-api-cap", scope: "repo-api", origin: "captain-turn", updatedAt: 2000 }),
          ],
          24,
        ),
      ],
      [
        "repo-web",
        ready(
          "repo-web",
          [row({ id: "d-web-cap", scope: "repo-web", origin: "captain-turn", updatedAt: 3000 })],
          7,
        ),
      ],
      [
        EVERYWHERE,
        ready(EVERYWHERE, [row({ id: "d-every", scope: EVERYWHERE, updatedAt: 5000 })], 2),
      ],
      [
        CAPTAIN_SCOPE,
        ready(CAPTAIN_SCOPE, [row({ id: "d-cap", scope: CAPTAIN_SCOPE, updatedAt: 4000 })], 3),
      ],
    ]);

    const out = groupFocusedDirections(["repo-api", "repo-web"], byScope);
    expect(out.ready).toBe(true);
    expect(out.total).toBe(24 + 7 + 2 + 3);
    expect(out.projectRows.map((r) => r.id)).toEqual(["d-web-cap", "d-api-cap", "d-api-agent"]);
    expect(out.generalRows.map((r) => r.id)).toEqual(["d-every"]);
  });

  it("keeps the compact 4-line cap while reserving one line for general directions when both exist", () => {
    const makeRows = (scope: string, n: number) =>
      Array.from({ length: n }, (_, i) => row({ id: `${scope}-${i}`, scope, updatedAt: 100 - i }));

    // 5 project + 5 general -> 3 project + 1 general
    const bothFull = groupFocusedDirections(
      ["repo-api"],
      new Map([
        ["repo-api", ready("repo-api", makeRows("repo-api", 5))],
        [EVERYWHERE, ready(EVERYWHERE, makeRows(EVERYWHERE, 3))],
        [CAPTAIN_SCOPE, ready(CAPTAIN_SCOPE, makeRows(CAPTAIN_SCOPE, 2))],
      ]),
    );
    expect(bothFull.projectRows).toHaveLength(3);
    expect(bothFull.generalRows).toHaveLength(1);
    expect(bothFull.total).toBe(10);

    // 1 project + 4 general -> 1 project + 3 general
    const fewProject = groupFocusedDirections(
      ["repo-api"],
      new Map([
        ["repo-api", ready("repo-api", makeRows("repo-api", 1))],
        [EVERYWHERE, ready(EVERYWHERE, makeRows(EVERYWHERE, 2))],
        [CAPTAIN_SCOPE, ready(CAPTAIN_SCOPE, makeRows(CAPTAIN_SCOPE, 2))],
      ]),
    );
    expect(fewProject.projectRows).toHaveLength(1);
    expect(fewProject.generalRows).toHaveLength(3);

    // 5 project + 0 general -> 4 project + 0 general
    const projectOnly = groupFocusedDirections(
      ["repo-api"],
      new Map([
        ["repo-api", ready("repo-api", makeRows("repo-api", 5))],
        [EVERYWHERE, ready(EVERYWHERE, [])],
        [CAPTAIN_SCOPE, ready(CAPTAIN_SCOPE, [])],
      ]),
    );
    expect(projectOnly.projectRows).toHaveLength(4);
    expect(projectOnly.generalRows).toHaveLength(0);

    // 0 project + 5 general -> 0 project + 4 general
    const generalOnly = groupFocusedDirections(
      [],
      new Map([
        [EVERYWHERE, ready(EVERYWHERE, makeRows(EVERYWHERE, 3))],
        [CAPTAIN_SCOPE, ready(CAPTAIN_SCOPE, makeRows(CAPTAIN_SCOPE, 2))],
      ]),
    );
    expect(generalOnly.projectRows).toHaveLength(0);
    expect(generalOnly.generalRows).toHaveLength(4);
    expect(generalOnly.total).toBe(5);
  });

  it("orders captain instructions before agent advice and newest first", () => {
    const items = [
      row({ id: "b", scope: "repo-api", origin: "agent", updatedAt: 5000 }),
      row({ id: "a", scope: "repo-api", origin: "captain-turn", updatedAt: 1000 }),
      row({ id: "c", scope: "repo-api", origin: "captain-turn", updatedAt: 3000 }),
    ];
    expect(items.sort(compareDirections).map((item) => item.id)).toEqual(["c", "a", "b"]);
  });
});

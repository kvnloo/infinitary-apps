import type {
  PanelKnowledgeCollection,
  PanelKnowledgeDirectionRow,
  PanelProject,
  PanelProps,
} from "@infinitary/contracts";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import KnowledgePanel from "../../src/panels/knowledge/panel";

// The panels' builds read their stylesheets as text (src/panels/stylesheet.d.ts).
vi.mock("../../src/panels/knowledge/panel.css", () => ({ default: "" }));

/**
 * The Knowledge panel's Directions follow the window's project focus (#3404,
 * docs/project-focus.md): All projects shows every direction flat as before;
 * focusing a project narrows the panel to that project's repositories on top
 * and Everywhere + First mate only in their own group underneath, with both
 * the collapsed count and the bottom link following the filter.
 */

const PROJECTS: PanelProject[] = [
  {
    id: "proj-harbor",
    key: "HRB",
    name: "Harbor",
    repo: { id: "repo-harbor", name: "harbor" },
    repos: [{ id: "repo-harbor", name: "harbor" }],
    archived: false,
    counts: { needsYou: 0, waitingOnYou: 0, open: 1, active: 0, doneRecent: 0 },
  },
  {
    id: "proj-suite",
    key: "SUI",
    name: "Suite",
    repo: { id: "repo-api", name: "api" },
    repos: [
      { id: "repo-api", name: "api" },
      { id: "repo-web", name: "web" },
    ],
    archived: false,
    counts: { needsYou: 0, waitingOnYou: 0, open: 2, active: 0, doneRecent: 0 },
  },
  {
    id: "proj-dock",
    key: "DCK",
    name: "Dock",
    repo: { id: "repo-dock", name: "dock" },
    repos: [{ id: "repo-dock", name: "dock" }],
    archived: false,
    counts: { needsYou: 0, waitingOnYou: 0, open: 0, active: 0, doneRecent: 0 },
  },
  {
    id: "proj-scratch",
    key: "SCR",
    name: "Scratch",
    repo: null,
    archived: false,
    counts: { needsYou: 0, waitingOnYou: 0, open: 0, active: 0, doneRecent: 0 },
  },
];

const ROWS: PanelKnowledgeDirectionRow[] = [
  {
    id: "d-everywhere",
    kind: "direction",
    text: "Keep new secrets in Infinitary's Secrets.",
    scope: "everywhere",
    scopeName: "Everywhere",
    origin: "captain-turn",
    authority: "instruction",
    revision: 1,
    updatedAt: Date.parse("2026-12-01T12:00:00Z"),
  },
  {
    id: "d-harbor",
    kind: "direction",
    text: "Do not publish a Harbor release until I approve its release card.",
    scope: "repo-harbor",
    scopeName: "harbor",
    origin: "captain-turn",
    authority: "instruction",
    revision: 1,
    updatedAt: Date.parse("2026-12-01T11:00:00Z"),
  },
  {
    id: "d-api",
    kind: "direction",
    text: "Run database migrations in dry-run mode before applying.",
    scope: "repo-api",
    scopeName: "api",
    origin: "captain-turn",
    authority: "instruction",
    revision: 1,
    updatedAt: Date.parse("2026-12-01T10:30:00Z"),
  },
  {
    id: "d-web",
    kind: "direction",
    text: "Keep the web bundle under 300 KB gzipped.",
    scope: "repo-web",
    scopeName: "web",
    origin: "captain-turn",
    authority: "instruction",
    revision: 1,
    updatedAt: Date.parse("2026-12-01T10:00:00Z"),
  },
  {
    id: "d-captain",
    kind: "direction",
    text: "Write every card in plain words, with no technical terms.",
    scope: "captain",
    scopeName: "First mate only",
    origin: "captain-turn",
    authority: "instruction",
    revision: 1,
    updatedAt: Date.parse("2026-12-01T09:00:00Z"),
  },
];

const COLLECTIONS: PanelKnowledgeCollection[] = [
  { scope: "captain", name: "", private: true, concepts: 0, findings: 0, directions: 1 },
  { scope: "repo-api", name: "api", private: false, concepts: 0, findings: 0, directions: 1 },
  { scope: "repo-dock", name: "dock", private: false, concepts: 0, findings: 0, directions: 0 },
  { scope: "repo-harbor", name: "harbor", private: false, concepts: 0, findings: 0, directions: 1 },
  { scope: "repo-web", name: "web", private: false, concepts: 0, findings: 0, directions: 1 },
];

type Harness = {
  host: HTMLElement;
  root: Root;
  rerender: (focusedProjectId: string | null) => void;
  summaries: unknown[];
  shown: boolean[];
};

let mounted: Harness | null = null;

afterEach(() => {
  mounted?.root.unmount();
  mounted?.host.remove();
  mounted = null;
  document.documentElement.lang = "en";
});

function mountPanel({
  focusedProjectId,
  rows = ROWS,
  collections = COLLECTIONS,
  lang = "en",
}: {
  focusedProjectId: string | null;
  rows?: PanelKnowledgeDirectionRow[];
  collections?: PanelKnowledgeCollection[];
  lang?: string;
}): Harness {
  document.documentElement.lang = lang;
  const host = document.createElement("div");
  host.style.width = "320px";
  host.style.height = "480px";
  document.body.append(host);
  const root = createRoot(host);
  const summaries: unknown[] = [];
  const shown: boolean[] = [];

  const reads = {
    subscribe: (name: string, ...rest: unknown[]) => {
      const listener = rest.find((each) => typeof each === "function") as (v: unknown) => void;
      const args = rest.find((each) => typeof each === "object" && each !== null) as
        | { scope?: string }
        | undefined;
      if (name === "knowledge.collections") {
        queueMicrotask(() => listener({ state: "ready", collections }));
      } else if (name === "tasks.board") {
        queueMicrotask(() => listener({ seq: 1, at: 1, projects: PROJECTS, tasks: [] }));
      } else if (name === "knowledge.directions") {
        const scope = args?.scope ?? "all";
        const filtered = scope === "all" ? rows : rows.filter((row) => row.scope === scope);
        queueMicrotask(() =>
          listener({
            state: "ready",
            scope,
            rows: filtered,
            total: filtered.length,
            page: 0,
          }),
        );
      }
      return () => {};
    },
  };

  const makeProps = (focus: string | null): PanelProps =>
    ({
      id: "knowledge",
      reads,
      rail: {
        collapsed: false,
        kept: null,
        keep: async () => {},
        show: (visible: boolean) => shown.push(visible),
        summarize: (parts: unknown) => summaries.push(parts),
      },
      asks: { subscribe: () => () => {}, onFocus: () => () => {} },
      cards: { emit: async () => "" },
      view: { focusedProjectId: focus },
    }) as unknown as PanelProps;

  const rerender = (nextFocus: string | null) => {
    flushSync(() => root.render(<KnowledgePanel {...makeProps(nextFocus)} />));
  };
  rerender(focusedProjectId);

  mounted = { host, root, rerender, summaries, shown };
  return mounted;
}

const directionIds = (root: ParentNode) =>
  [...root.querySelectorAll<HTMLElement>("[data-knowledge-direction]")].map(
    (el) => el.dataset.knowledgeDirection,
  );

test("All projects keeps the flat list and full count without a general group", async () => {
  const { host, summaries } = mountPanel({ focusedProjectId: null });
  await expect
    .poll(() => host.querySelector('[data-knowledge-open="directions"]')?.textContent)
    .toBe("All 5 directions");
  expect(host.querySelector('[data-knowledge-panel-group="general"]')).toBeNull();
  expect(directionIds(host)).toEqual(["d-everywhere", "d-harbor", "d-api", "d-web"]);
  expect(summaries.at(-1)).toEqual([{ text: "5 directions" }]);
});

test("focusing a single-repo project shows its directions on top and general rules grouped below", async () => {
  const { host, summaries } = mountPanel({ focusedProjectId: "proj-harbor" });
  await expect
    .poll(() => host.querySelector('[data-knowledge-open="directions"]')?.textContent)
    .toBe("All 3 directions");

  const general = host.querySelector<HTMLElement>('[data-knowledge-panel-group="general"]');
  expect(general).not.toBeNull();
  expect(general?.dataset.separated).toBe("true");
  expect(general?.querySelector(".fm-knowledge-panel-group-label")?.textContent).toBe(
    "Also applies here",
  );

  // Harbor's direction sits on top; api and web are filtered out; Everywhere + First mate only sit in the lower group.
  expect(directionIds(host)).toEqual(["d-harbor", "d-everywhere", "d-captain"]);
  expect(general ? directionIds(general) : []).toEqual(["d-everywhere", "d-captain"]);
  expect(summaries.at(-1)).toEqual([{ text: "3 directions" }]);
});

test("focusing a multi-repo project shows directions from every repository in that project", async () => {
  const { host, summaries } = mountPanel({ focusedProjectId: "proj-suite" });
  await expect
    .poll(() => host.querySelector('[data-knowledge-open="directions"]')?.textContent)
    .toBe("All 4 directions");

  const general = host.querySelector<HTMLElement>('[data-knowledge-panel-group="general"]');
  expect(general?.dataset.separated).toBe("true");
  expect(directionIds(host)).toEqual(["d-api", "d-web", "d-everywhere", "d-captain"]);
  expect(general ? directionIds(general) : []).toEqual(["d-everywhere", "d-captain"]);
  expect(host.querySelector('[data-knowledge-direction="d-harbor"]')).toBeNull();
  expect(summaries.at(-1)).toEqual([{ text: "4 directions" }]);
});

test("focusing Scratch hides repository rules and shows general directions without a top divider", async () => {
  const { host, summaries } = mountPanel({ focusedProjectId: "proj-scratch" });
  await expect
    .poll(() => host.querySelector('[data-knowledge-open="directions"]')?.textContent)
    .toBe("All 2 directions");

  const general = host.querySelector<HTMLElement>('[data-knowledge-panel-group="general"]');
  expect(general).not.toBeNull();
  expect(general?.dataset.separated).toBeUndefined();
  expect(directionIds(host)).toEqual(["d-everywhere", "d-captain"]);
  expect(summaries.at(-1)).toEqual([{ text: "2 directions" }]);
});

test("focusing a project with zero matching directions keeps the panel visible with a 0 count", async () => {
  const harborOnly = ROWS.filter((row) => row.scope === "repo-harbor");
  const collections = COLLECTIONS.map((c) => ({
    ...c,
    directions: c.scope === "repo-harbor" ? 1 : 0,
  }));
  const { host, summaries, shown } = mountPanel({
    focusedProjectId: "proj-dock",
    rows: harborOnly,
    collections,
  });
  await expect.poll(() => host.textContent).toContain("No directions for this project.");
  expect(shown.at(-1)).toBe(true);
  expect(summaries.at(-1)).toEqual([{ text: "0 directions" }]);
  expect(host.querySelector('[data-knowledge-open="directions"]')).toBeNull();
});

test("switching project focus updates rows and counts without leaving stale directions behind", async () => {
  const { host, rerender, summaries } = mountPanel({ focusedProjectId: "proj-harbor" });
  await expect.poll(() => directionIds(host)).toEqual(["d-harbor", "d-everywhere", "d-captain"]);

  rerender("proj-suite");
  await expect
    .poll(() => directionIds(host))
    .toEqual(["d-api", "d-web", "d-everywhere", "d-captain"]);
  expect(summaries.at(-1)).toEqual([{ text: "4 directions" }]);

  rerender(null);
  await expect
    .poll(() => host.querySelector('[data-knowledge-open="directions"]')?.textContent)
    .toBe("All 5 directions");
  expect(host.querySelector('[data-knowledge-panel-group="general"]')).toBeNull();
});

test("group label translates in other languages", async () => {
  const { host } = mountPanel({ focusedProjectId: "proj-harbor", lang: "de" });
  await expect
    .poll(() => host.querySelector(".fm-knowledge-panel-group-label")?.textContent)
    .toBe("Gilt auch hier");
});

test("keyboard navigation moves seamlessly across project directions, general directions, and links", async () => {
  const { host } = mountPanel({ focusedProjectId: "proj-harbor" });
  await expect.poll(() => directionIds(host)).toEqual(["d-harbor", "d-everywhere", "d-captain"]);

  const first = host.querySelector<HTMLElement>('[data-knowledge-stop="direction:d-harbor"]');
  expect(first?.tabIndex).toBe(0);
  first?.focus();

  const pressDown = () => {
    flushSync(() => {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
      );
    });
  };

  pressDown();
  expect(document.activeElement?.getAttribute("data-knowledge-stop")).toBe(
    "direction:d-everywhere",
  );
  pressDown();
  expect(document.activeElement?.getAttribute("data-knowledge-stop")).toBe("direction:d-captain");
  pressDown();
  expect(document.activeElement?.getAttribute("data-knowledge-stop")).toBe("directions");
});

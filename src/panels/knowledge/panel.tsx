import type {
  PanelKnowledgeCollections,
  PanelKnowledgeDirectionRow,
  PanelKnowledgeDirections,
  PanelProject,
  PanelProps,
} from "@infinitary/contracts";
import { Empty, focusWithRing, useOverflowTitle, useRestLabel } from "@infinitary/ui";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import * as m from "./messages.generated";
import styles from "./panel.css";
import {
  CAPTAIN_SCOPE,
  focusedProjectOf,
  groupFocusedDirections,
  PANEL_DIRECTION_LIMIT,
  projectRepoScopes,
  sameProjectRepos,
} from "./panelDirections";
import { directionScopeName, EVERYWHERE } from "./words";

type DirectionsBatch = {
  key: string;
  byScope: Map<string, PanelKnowledgeDirections>;
};

const EMPTY_BY_SCOPE: ReadonlyMap<string, PanelKnowledgeDirections> = new Map();

/** Accepted direction-first rail; the host supplies its one Knowledge heading. */
export default function KnowledgePanel({ reads, cards, rail, asks, view }: PanelProps) {
  const [collections, setCollections] = useState<PanelKnowledgeCollections | null>(null);
  const [projects, setProjects] = useState<readonly PanelProject[] | null>(null);
  const [batch, setBatch] = useState<DirectionsBatch | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  // The list's stop, kept for the page born again after this one is let go.
  const [stop, setStop] = useState<string | null>(() =>
    typeof rail?.kept === "string" ? rail.kept : null,
  );
  useEffect(() => {
    void rail?.keep(stop);
  }, [rail, stop]);
  useEffect(() => reads.subscribe("knowledge.collections", setCollections), [reads]);
  useEffect(
    () =>
      reads.subscribe("tasks.board", { closed: false }, (board) =>
        setProjects((prev) => (sameProjectRepos(prev, board.projects) ? prev : board.projects)),
      ),
    [reads],
  );

  const focusedProjectId = view?.focusedProjectId ?? null;
  const focusedProject = useMemo(
    () => focusedProjectOf(projects, focusedProjectId),
    [projects, focusedProjectId],
  );

  const scopeSpec = useMemo(() => {
    if (!focusedProjectId) return { kind: "all" as const };
    if (projects === null) return null;
    if (!focusedProject) return { kind: "all" as const };
    if (collections?.state !== "ready") return null;
    return {
      kind: "focused" as const,
      projectScopes: projectRepoScopes(focusedProject, collections.collections),
    };
  }, [focusedProjectId, projects, focusedProject, collections]);

  const scopeListKey =
    scopeSpec === null
      ? null
      : scopeSpec.kind === "all"
        ? "all"
        : `focused:${JSON.stringify([...scopeSpec.projectScopes, EVERYWHERE, CAPTAIN_SCOPE])}`;

  useEffect(() => {
    if (scopeListKey === null) return;
    const scopes: string[] =
      scopeListKey === "all" ? ["all"] : JSON.parse(scopeListKey.slice("focused:".length));
    let cancelled = false;
    const unsubscribes = scopes.map((scope) =>
      reads.subscribe("knowledge.directions", { scope }, (value) => {
        if (cancelled) return;
        setBatch((prev) => {
          const next =
            prev && prev.key === scopeListKey
              ? new Map(prev.byScope)
              : new Map<string, PanelKnowledgeDirections>();
          next.set(scope, value);
          return { key: scopeListKey, byScope: next };
        });
      }),
    );
    return () => {
      cancelled = true;
      for (const unsubscribe of unsubscribes) unsubscribe();
    };
  }, [reads, scopeListKey]);

  const activeByScope =
    scopeListKey !== null && batch?.key === scopeListKey ? batch.byScope : EMPTY_BY_SCOPE;

  const isFocused = scopeSpec?.kind === "focused";
  let directionsReady = false;
  let directionsUnavailable: Extract<PanelKnowledgeDirections, { state: "unavailable" }> | null =
    null;
  let projectRows: PanelKnowledgeDirectionRow[] = [];
  let generalRows: PanelKnowledgeDirectionRow[] = [];
  let total = 0;

  if (scopeSpec?.kind === "all") {
    const allRead = activeByScope.get("all") ?? null;
    directionsReady = allRead !== null;
    if (allRead?.state === "unavailable") {
      directionsUnavailable = allRead;
    } else if (allRead?.state === "ready") {
      projectRows = allRead.rows.slice(0, PANEL_DIRECTION_LIMIT);
      total = allRead.total;
    }
  } else if (scopeSpec?.kind === "focused") {
    const grouped = groupFocusedDirections(scopeSpec.projectScopes, activeByScope);
    directionsReady = grouped.ready;
    directionsUnavailable = grouped.unavailable;
    projectRows = grouped.projectRows;
    generalRows = grouped.generalRows;
    total = grouped.total;
  }

  const unavailable = collections?.state === "unavailable" ? collections : directionsUnavailable;
  const concepts =
    collections?.state === "ready"
      ? (collections.collections.find((item) => item.private)?.concepts ?? 0)
      : 0;
  const findings =
    collections?.state === "ready"
      ? (collections.collections.find((item) => item.private)?.findings ?? 0)
      : 0;
  const otherProjectDirections =
    collections?.state === "ready" &&
    collections.collections.some((item) => (item.directions ?? 0) > 0);
  const hasGraph = concepts + findings > 0;
  const hasSomething = total > 0 || hasGraph;
  const hasAnyKnowledge = hasSomething || otherProjectDirections;
  const ready = Boolean(unavailable) || (collections !== null && directionsReady);

  useEffect(() => {
    if (!rail || !ready) return;
    rail.show(Boolean(unavailable) || hasAnyKnowledge, m.knowledgePanelNothingRecorded());
    // A short part beside the title, never a line in its place. A rail
    // wide holds the title and one count: directions lead, concepts stand
    // in while there are none.
    rail.summarize(
      unavailable
        ? [{ text: m.knowledgePanelUnreadableSummary() }]
        : total > 0
          ? [{ text: m.knowledgePanelDirectionCount({ count: total }) }]
          : hasGraph
            ? [{ text: m.knowledgePanelConceptCount({ count: concepts }) }]
            : isFocused && hasAnyKnowledge
              ? [{ text: m.knowledgePanelDirectionCount({ count: 0 }) }]
              : null,
    );
  }, [rail, ready, unavailable, hasAnyKnowledge, total, hasGraph, concepts, isFocused]);

  const held = [...projectRows, ...generalRows];
  const keys = [
    ...held.map((row) => `direction:${row.id}`),
    ...(total > 0 ? ["directions"] : []),
    ...(hasGraph ? ["graph"] : []),
  ];
  const current = stop && keys.includes(stop) ? stop : keys[0];
  const open = (tab: "directions" | "graph", direction?: string) => {
    void cards
      .emit({
        id: "browser",
        view: "browser",
        title: m.knowledgePanelBrowserTitle(),
        width: "wide",
        height: "fill",
        data: {
          tab,
          scope: "all",
          ...(direction ? { direction } : {}),
          focus: direction ? "inspector" : "pane",
        },
      })
      .catch(() => {});
  };
  useEffect(
    () =>
      asks.onFocus(() => {
        const row = listRef.current?.querySelector<HTMLElement>('[tabindex="0"]');
        if (row) focusWithRing(row);
      }),
    [asks],
  );
  const onKey = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.defaultPrevented) return;
    const at = keys.indexOf(current ?? "");
    const next =
      event.key === "ArrowDown"
        ? Math.min(keys.length - 1, at + 1)
        : event.key === "ArrowUp"
          ? Math.max(0, at - 1)
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? keys.length - 1
              : -1;
    if (next < 0) return;
    event.preventDefault();
    const key = keys[next];
    if (!key) return;
    setStop(key);
    const row = listRef.current?.querySelector<HTMLElement>(
      `[data-knowledge-stop="${CSS.escape(key)}"]`,
    );
    if (row) focusWithRing(row);
  };
  return (
    <div className="fm-knowledge-panel" data-knowledge-panel="">
      <style>{styles}</style>
      {unavailable ? (
        <p className="fm-knowledge-panel-said" data-knowledge-unavailable="">
          {unavailable.reason}
        </p>
      ) : !ready ? null : !hasSomething ? (
        <Empty>
          {isFocused && hasAnyKnowledge ? m.knowledgePanelProjectEmpty() : m.knowledgePanelEmpty()}
        </Empty>
      ) : (
        <div ref={listRef} className="fm-knowledge-panel-list">
          {isFocused && total === 0 ? <Empty>{m.knowledgePanelProjectEmpty()}</Empty> : null}
          {projectRows.map((row) => (
            <DirectionLine
              key={row.id}
              row={row}
              tabIndex={current === `direction:${row.id}` ? 0 : -1}
              onKeyDown={onKey}
              onFocus={() => setStop(`direction:${row.id}`)}
              onClick={() => open("directions", row.id)}
            />
          ))}
          {generalRows.length > 0 ? (
            <div
              className="fm-knowledge-panel-group"
              data-knowledge-panel-group="general"
              data-separated={projectRows.length > 0 ? "true" : undefined}
            >
              <div className="fm-knowledge-panel-group-label">
                {m.knowledgePanelAlsoAppliesHere()}
              </div>
              {generalRows.map((row) => (
                <DirectionLine
                  key={row.id}
                  row={row}
                  tabIndex={current === `direction:${row.id}` ? 0 : -1}
                  onKeyDown={onKey}
                  onFocus={() => setStop(`direction:${row.id}`)}
                  onClick={() => open("directions", row.id)}
                />
              ))}
            </div>
          ) : null}
          <div className="fm-knowledge-panel-links">
            {total > 0 ? (
              <button
                type="button"
                data-knowledge-stop="directions"
                data-knowledge-open="directions"
                tabIndex={current === "directions" ? 0 : -1}
                onFocus={() => setStop("directions")}
                onKeyDown={onKey}
                onClick={() => open("directions")}
              >
                {m.knowledgePanelAllDirections({ count: total })}
              </button>
            ) : null}
            {hasGraph ? (
              <button
                type="button"
                data-knowledge-stop="graph"
                data-knowledge-open="graph"
                tabIndex={current === "graph" ? 0 : -1}
                onFocus={() => setStop("graph")}
                onKeyDown={onKey}
                onClick={() => open("graph")}
              >
                {m.knowledgePanelGraphLink({ count: concepts })}
              </button>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}

function DirectionLine({
  row,
  tabIndex,
  onFocus,
  onKeyDown,
  onClick,
}: {
  row: PanelKnowledgeDirectionRow;
  tabIndex: number;
  onFocus: () => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void;
  onClick: () => void;
}) {
  const fit = useOverflowTitle(row.text);
  const rest = useRestLabel(fit.title, { fact: true });
  // An Everywhere direction reaches everyone, so it needs no tag (#395's plan).
  const tagged = row.scope !== EVERYWHERE;
  return (
    <button
      {...rest}
      type="button"
      className="fm-knowledge-panel-row"
      data-knowledge-stop={`direction:${row.id}`}
      data-knowledge-direction={row.id}
      tabIndex={tabIndex}
      aria-label={
        tagged
          ? m.knowledgePanelDirectionScopedLabel({ text: row.text, scope: directionScopeName(row) })
          : m.knowledgePanelDirectionLabel({ text: row.text })
      }
      onFocus={(event) => {
        rest.onFocus(event);
        onFocus();
      }}
      onKeyDown={(event) => {
        rest.onKeyDown(event);
        onKeyDown(event);
      }}
      onClick={onClick}
    >
      <span ref={fit.ref} className="fm-knowledge-panel-name">
        {row.text}
      </span>
      {tagged ? (
        <span className="fm-knowledge-panel-tag" data-knowledge-direction-scope={row.scope}>
          {directionScopeName(row)}
        </span>
      ) : null}
    </button>
  );
}

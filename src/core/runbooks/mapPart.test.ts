import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cardDataNames } from "@shared/cardPictures";
import { describe, expect, it } from "vitest";
import { fillMapPart, MAP_DATA, mapPartNaming } from "../../../tests/helpers/architectureMap";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { MAX_CARD_BODY_LENGTH } from "../pi/cardBodyFile";
import { verifyCardImages } from "../pi/cardImages";
import { lintCrewmateCard } from "../pi/cardLint";

const part = readFileSync(
  join(
    __dirname,
    "../../../resources/runbooks/architecture/skills/advanced-architecture/parts/map.html",
  ),
  "utf8",
);

// The approved Advanced architecture plan: "what changed since ..." gives a
// card with the change view, and the runbook's skill has a crewmate copy the
// map part into that card's body and fill only its data block. A part the
// card checks refuse, or one too large to leave room for a project's maps,
// would leave the crewmate no card to show.
it("the map part filled with a project's maps and comparisons is a card body a crewmate's card goes through", () => {
  const body = fillMapPart(part, JSON.stringify(MAP_DATA));
  expect(body.length).toBeLessThanOrEqual(MAX_CARD_BODY_LENGTH);
  expect(
    lintCrewmateCard({ title: "What changed in the core since the release", body, actions: [] }),
  ).toBeUndefined();
});

// The captain, on the map grown too large for a card: "the actual data should
// live in a file, and the renderer loads from the file". The skill has the
// crewmate name a JSON file in the data block, and the host keeps its copy.
it("the map part naming its data file is a card body a crewmate's card goes through, holding the part alone", async () => {
  const base = scratchDir("fm-map-card-");
  const worktree = join(base, "worktree");
  mkdirSync(worktree, { recursive: true });
  writeFileSync(join(worktree, "map-data.json"), JSON.stringify(MAP_DATA));
  const { body } = await verifyCardImages(mapPartNaming(part, "map-data.json"), {
    worktree,
    dir: join(base, "crewmates", "t1", "cards"),
    taskId: "t1",
  });
  expect(cardDataNames(body)).toHaveLength(1);
  expect(body.length).toBeLessThanOrEqual(MAX_CARD_BODY_LENGTH);
  expect(
    lintCrewmateCard({ title: "What changed in the core since the release", body, actions: [] }),
  ).toBeUndefined();
});

type Move = { from: string; to: string; why: string; by?: string };
type MapEdgeView = {
  a: { key: string };
  b: { key: string };
  st: string;
  same: boolean;
  label: string;
  mv?: unknown[];
};
type MapMachineModel = {
  name: string;
  st: string;
  tst: string[][];
  goneTr: string[][];
  cs: [number[], number[]];
  ch: number[];
};

const mapModelScript = readFileSync(join(__dirname, "parts/map.js"), "utf8");

/** Evaluate the real map.js model, comparison and view builder against a JSON payload. */
async function evaluateMapModel(data: unknown): Promise<{
  compare: (index: number) => void;
  viewOf: (ref: MapMachineModel) => { edges: MapEdgeView[] };
  machByName: Record<string, MapMachineModel>;
  bad: string[];
}> {
  const block = {
    textContent: JSON.stringify(data),
    getAttribute: () => null,
    hasAttribute: () => false,
  };
  const stub = {
    tabIndex: 0,
    classList: { toggle: () => {} },
    querySelector: (selector: string) => (selector === "script[data-map]" ? block : stub),
  };
  const documentStub = { getElementById: () => stub };
  const matchMediaStub = () => ({ matches: false });
  const factory = new Function(
    "document",
    "window",
    "matchMedia",
    `return ${mapModelScript}\nreturn { compare, viewOf, machByName, bad };\n})();`,
  ) as (
    doc: unknown,
    win: unknown,
    mm: unknown,
  ) => Promise<{
    compare: (index: number) => void;
    viewOf: (ref: MapMachineModel) => { edges: MapEdgeView[] };
    machByName: Record<string, MapMachineModel>;
    bad: string[];
  }>;
  return factory(documentStub, {}, matchMediaStub);
}

function parallelMapData(
  nowMoves: Move[],
  wasMoves: Move[],
  options?: { nowStates?: string[]; wasStates?: string[]; names?: Record<string, string> },
) {
  const nowStates = options?.nowStates ?? ["running", "idle"];
  const wasStates = options?.wasStates ?? ["running", "idle"];
  const baseParts = [
    { name: "Runner", path: "runner", about: "Runs turns" },
    { name: "Timer", path: "timer", about: "Stops timed-out turns" },
  ];
  const makeMap = (states: string[], moves: Move[]) => ({
    name: "Core",
    parts: baseParts,
    links: [],
    machines: [{ name: "Turn", in: "Runner", states, moves }],
  });
  return {
    maps: { "": makeMap(nowStates, nowMoves) },
    counts: {},
    compare: [
      {
        label: "Compare",
        files: [],
        was: { "": makeMap(wasStates, wasMoves) },
        ...(options?.names ? { names: { Turn: options.names } } : {}),
      },
    ],
  };
}

// Issue #3418: parallel transitions between the same (from, to) states must
// match one to one rather than pairing every move against the first old move.
describe("map comparison for parallel state machine moves", () => {
  it("marks unchanged parallel moves (including reordered) as unchanged", async () => {
    const was: Move[] = [
      { from: "running", to: "idle", why: "turn ends", by: "Runner" },
      { from: "running", to: "idle", why: "user stops", by: "Timer" },
    ];
    for (const now of [was, [...was].reverse()]) {
      const model = await evaluateMapModel(parallelMapData(now, was));
      expect(model.bad).toEqual([]);
      model.compare(0);
      const turn = model.machByName.Turn;
      expect(turn?.st).toBe("");
      expect(turn?.tst).toEqual([[""], [""]]);
      expect(turn?.goneTr).toEqual([]);
      expect(turn?.cs).toEqual([
        [0, 0, 0],
        [0, 0, 0],
      ]);
      const edge = model.viewOf(turn as MapMachineModel).edges.find((e) => !e.mv);
      expect(edge).toMatchObject({ st: "", same: true });
    }
  });

  it("pairs a single changed why among parallel moves without marking the unchanged sibling changed", async () => {
    const was: Move[] = [
      { from: "running", to: "idle", why: "turn ends", by: "Runner" },
      { from: "running", to: "idle", why: "user stops", by: "Timer" },
    ];
    const now: Move[] = [
      { from: "running", to: "idle", why: "turn ends", by: "Runner" },
      { from: "running", to: "idle", why: "timed out", by: "Timer" },
    ];
    const model = await evaluateMapModel(parallelMapData(now, was));
    model.compare(0);
    const turn = model.machByName.Turn;
    expect(turn?.st).toBe("~");
    expect(turn?.tst).toEqual([[""], ["~", "user stops"]]);
    expect(turn?.goneTr).toEqual([]);
    expect(turn?.cs[1]).toEqual([0, 0, 1]);
    const edge = model.viewOf(turn as MapMachineModel).edges.find((e) => !e.mv);
    expect(edge).toMatchObject({ st: "~", same: false, label: "timed out · was user stops" });
  });

  it("pairs reordered changed parallel moves by their maker (by)", async () => {
    const was: Move[] = [
      { from: "running", to: "idle", why: "turn ends", by: "Runner" },
      { from: "running", to: "idle", why: "user stops", by: "Timer" },
    ];
    const now: Move[] = [
      { from: "running", to: "idle", why: "timed out", by: "Timer" },
      { from: "running", to: "idle", why: "turn finished", by: "Runner" },
    ];
    const model = await evaluateMapModel(parallelMapData(now, was));
    model.compare(0);
    const turn = model.machByName.Turn;
    expect(turn?.tst).toEqual([
      ["~", "user stops"],
      ["~", "turn ends"],
    ]);
    expect(turn?.goneTr).toEqual([]);
    expect(turn?.cs[1]).toEqual([0, 0, 2]);
  });

  it("reports adding a second parallel move as added and marks the shared edge changed", async () => {
    const was: Move[] = [{ from: "running", to: "idle", why: "turn ends", by: "Runner" }];
    const now: Move[] = [
      { from: "running", to: "idle", why: "turn ends", by: "Runner" },
      { from: "running", to: "idle", why: "user stops", by: "Timer" },
    ];
    const model = await evaluateMapModel(parallelMapData(now, was));
    model.compare(0);
    const turn = model.machByName.Turn;
    expect(turn?.st).toBe("~");
    expect(turn?.tst).toEqual([[""], ["+"]]);
    expect(turn?.goneTr).toEqual([]);
    expect(turn?.cs[1]).toEqual([1, 0, 0]);
    const edge = model.viewOf(turn as MapMachineModel).edges.find((e) => !e.mv);
    expect(edge).toMatchObject({ st: "~", same: false, label: "user stops" });
  });

  it("reports removing one of two parallel moves in goneTr without marking the surviving edge removed", async () => {
    const was: Move[] = [
      { from: "running", to: "idle", why: "turn ends", by: "Runner" },
      { from: "running", to: "idle", why: "user stops", by: "Timer" },
    ];
    const now: Move[] = [{ from: "running", to: "idle", why: "turn ends", by: "Runner" }];
    const model = await evaluateMapModel(parallelMapData(now, was));
    model.compare(0);
    const turn = model.machByName.Turn;
    expect(turn?.st).toBe("~");
    expect(turn?.tst).toEqual([[""]]);
    expect(turn?.goneTr).toEqual([["running", "idle", "user stops", "Timer"]]);
    expect(turn?.cs[1]).toEqual([0, 1, 0]);
    const edge = model.viewOf(turn as MapMachineModel).edges.find((e) => !e.mv);
    expect(edge).toMatchObject({ st: "~", same: false, label: "turn ends" });
  });

  it("handles duplicate identical parallel moves accurately when one is added or removed", async () => {
    const one: Move[] = [{ from: "running", to: "idle", why: "retry", by: "Runner" }];
    const two: Move[] = [
      { from: "running", to: "idle", why: "retry", by: "Runner" },
      { from: "running", to: "idle", why: "retry", by: "Runner" },
    ];
    const added = await evaluateMapModel(parallelMapData(two, one));
    added.compare(0);
    expect(added.machByName.Turn?.tst).toEqual([[""], ["+"]]);
    expect(added.machByName.Turn?.goneTr).toEqual([]);

    const removed = await evaluateMapModel(parallelMapData(one, two));
    removed.compare(0);
    expect(removed.machByName.Turn?.tst).toEqual([[""]]);
    expect(removed.machByName.Turn?.goneTr).toEqual([["running", "idle", "retry", "Runner"]]);
  });

  it("keeps unchanged parallel moves unchanged across a renamed state", async () => {
    const was: Move[] = [
      { from: "running", to: "idle", why: "turn ends", by: "Runner" },
      { from: "running", to: "idle", why: "user stops", by: "Timer" },
    ];
    const now: Move[] = [
      { from: "working", to: "idle", why: "user stops", by: "Timer" },
      { from: "working", to: "idle", why: "turn ends", by: "Runner" },
    ];
    const model = await evaluateMapModel(
      parallelMapData(now, was, {
        nowStates: ["working", "idle"],
        wasStates: ["running", "idle"],
        names: { working: "running" },
      }),
    );
    model.compare(0);
    const turn = model.machByName.Turn;
    expect(turn?.tst).toEqual([[""], [""]]);
    expect(turn?.goneTr).toEqual([]);
    expect(turn?.cs).toEqual([
      [0, 0, 1],
      [0, 0, 0],
    ]);
  });
});

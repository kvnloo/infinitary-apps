import type { CardFile } from "@shared/cardFiles";
import { ElementType, parseDocument } from "htmlparser2";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CardFiles, CardFilesCount } from "./CardFiles";
import { CARD_FILE_WORDS, cardFilesSaveCountWords } from "./cardFileWords";

type Node = {
  type: string;
  name?: string;
  data?: string;
  attribs?: Record<string, string>;
  children?: Node[];
};

function walk(node: Node, visit: (node: Node) => void): void {
  visit(node);
  for (const child of node.children ?? []) walk(child, visit);
}

function textOf(node: Node): string {
  let text = "";
  walk(node, (n) => {
    if (n.type === ElementType.Text) text += n.data ?? "";
  });
  return text;
}

function find(root: Node, match: (node: Node) => boolean): Node[] {
  const found: Node[] = [];
  walk(root, (node) => {
    if (match(node)) found.push(node);
  });
  return found;
}

const makeFile = (n: number, ext = "txt"): CardFile => ({
  id: `t1-${String(n).padStart(32, "0")}`,
  name: `attachment-${n}.${ext}`,
  bytes: 1024 * n,
  sha256: String(n).padStart(64, "0"),
  path: `/cards/t1-${String(n).padStart(32, "0")}.file`,
});

const THREE_FILES: CardFile[] = [makeFile(1, "docx"), makeFile(2, "txt"), makeFile(3, "png")];

describe("CardFiles folded row clarity (#3361)", () => {
  it("labels the folded named-row Save button with the file count and uses the plural Files label", () => {
    const doc = parseDocument(
      renderToStaticMarkup(
        <CardFilesCount
          files={THREE_FILES}
          hidden={3}
          named
          open={false}
          saved={undefined}
          saving={false}
          busy={false}
          onToggle={() => {}}
          onPress={() => {}}
        />,
      ),
    ) as unknown as Node;

    const buttons = find(doc, (n) => n.name === "button").map((b) => textOf(b).trim());
    expect(buttons).toEqual([CARD_FILE_WORDS.showAll, cardFilesSaveCountWords(3)]);
    expect(buttons[1]).toBe("Save 3 files");
    expect(textOf(doc)).toContain(CARD_FILE_WORDS.filesLabel);
    for (const file of THREE_FILES) expect(textOf(doc)).toContain(file.name);
  });

  it("keeps Saving and Open folder states on the folded named row", () => {
    const savingDoc = parseDocument(
      renderToStaticMarkup(
        <CardFilesCount
          files={THREE_FILES}
          hidden={3}
          named
          open={false}
          saved={undefined}
          saving
          busy
          onToggle={() => {}}
          onPress={() => {}}
        />,
      ),
    ) as unknown as Node;
    expect(find(savingDoc, (n) => n.name === "button").map((b) => textOf(b).trim())).toEqual([
      CARD_FILE_WORDS.showAll,
      CARD_FILE_WORDS.saving,
    ]);

    const savedDoc = parseDocument(
      renderToStaticMarkup(
        <CardFilesCount
          files={THREE_FILES}
          hidden={3}
          named
          open={false}
          saved={{ savedAs: "Task folder", saved: 3, failed: [] }}
          saving={false}
          busy={false}
          onToggle={() => {}}
          onPress={() => {}}
        />,
      ),
    ) as unknown as Node;
    expect(find(savedDoc, (n) => n.name === "button").map((b) => textOf(b).trim())).toEqual([
      CARD_FILE_WORDS.showAll,
      CARD_FILE_WORDS.openFolder,
    ]);
  });

  it("keeps Save all when individual rows sit above the counting row or when opened", () => {
    const foldedWithRows = parseDocument(
      renderToStaticMarkup(
        <CardFilesCount
          files={[1, 2, 3, 4, 5].map((n) => makeFile(n))}
          hidden={2}
          named={false}
          open={false}
          saved={undefined}
          saving={false}
          busy={false}
          onToggle={() => {}}
          onPress={() => {}}
        />,
      ),
    ) as unknown as Node;
    expect(find(foldedWithRows, (n) => n.name === "button").map((b) => textOf(b).trim())).toEqual([
      CARD_FILE_WORDS.showAll,
      CARD_FILE_WORDS.saveAll,
    ]);

    const opened = parseDocument(
      renderToStaticMarkup(
        <CardFilesCount
          files={THREE_FILES}
          hidden={0}
          named={false}
          open
          saved={undefined}
          saving={false}
          busy={false}
          onToggle={() => {}}
          onPress={() => {}}
        />,
      ),
    ) as unknown as Node;
    expect(find(opened, (n) => n.name === "button").map((b) => textOf(b).trim())).toEqual([
      CARD_FILE_WORDS.showFewer,
      CARD_FILE_WORDS.saveAll,
    ]);
  });

  it("keeps per-file Save rows on cards whose body fits and folds at five", () => {
    const three = parseDocument(
      renderToStaticMarkup(<CardFiles cardId="c1" files={THREE_FILES} folderName="Send forms" />),
    ) as unknown as Node;
    expect(find(three, (n) => n.attribs?.["data-card-file"] !== undefined)).toHaveLength(3);
    expect(find(three, (n) => n.attribs?.["data-card-files-count"] !== undefined)).toHaveLength(0);

    const five = parseDocument(
      renderToStaticMarkup(
        <CardFiles cardId="c2" files={[1, 2, 3, 4, 5].map((n) => makeFile(n))} folderName="Pack" />,
      ),
    ) as unknown as Node;
    expect(find(five, (n) => n.attribs?.["data-card-file"] !== undefined)).toHaveLength(3);
    const count = find(five, (n) => n.attribs?.["data-card-files-count"] !== undefined);
    expect(count).toHaveLength(1);
    expect(textOf(count[0] as Node)).toContain(CARD_FILE_WORDS.filesLabel);
    expect(textOf(count[0] as Node)).toContain(CARD_FILE_WORDS.saveAll);
  });
});

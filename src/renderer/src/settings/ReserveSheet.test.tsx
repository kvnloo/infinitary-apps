import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ReserveSheet, ReserveTag, reserveItem } from "./ReserveSheet";

describe("ReserveSheet and ReserveTag (#1167)", () => {
  it("hides ReserveTag when unset and renders a quiet reserved tag when set", () => {
    expect(renderToStaticMarkup(<ReserveTag percent={undefined} />)).toBe("");
    const html = renderToStaticMarkup(<ReserveTag percent={20} />);
    expect(html).toContain("data-reserve-tag");
    expect(html).toContain("20% reserved");
  });

  it("shows unset detail or configured percentage in the row menu item", () => {
    const unset = reserveItem("acct-1", undefined);
    if ("separator" in unset) throw new Error("expected menu item");
    expect(unset.label).toBe("Reserve for first mate");
    expect(unset.detail).toContain("Keep part");

    const configured = reserveItem("acct-1", 15);
    if ("separator" in configured) throw new Error("expected menu item");
    expect(configured.detail).toBe("Keep 15% for first mate");
  });

  it("renders Save without Remove when unset, and shows Remove reserve when set", () => {
    const unsetHtml = renderToStaticMarkup(
      <ReserveSheet account={{ id: "acct-1", label: "Work Codex" }} save={async () => {}} />,
    );
    expect(unsetHtml).toContain("Reserve for first mate on Work Codex");
    expect(unsetHtml).toContain("Save");
    expect(unsetHtml).not.toContain("Remove reserve");

    const setHtml = renderToStaticMarkup(
      <ReserveSheet
        account={{ id: "acct-1", label: "Work Codex", crewReservePercent: 20 }}
        save={async () => {}}
      />,
    );
    expect(setHtml).toContain('value="20"');
    expect(setHtml).toContain("Remove reserve");
  });
});

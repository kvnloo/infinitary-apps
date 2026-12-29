import { typedReservePercent } from "@shared/accountReserve";
import { formatNumber } from "@shared/i18n/format";
import * as m from "@shared/i18n/messages.generated";
import { useId, useState } from "react";
import { create } from "zustand";
import type { RowMenuItem } from "../design";
import { Button, Input } from "../design";
import { useRestLabel } from "../design/core/restLabel";
import { SettingError } from "./settingRows";
import "./budgetSheet.css";

/**
 * Per-account first-mate reserve sheet (#1167): an optional integer percentage
 * (1..99) kept for the first mate on one of the first mate's computer's own
 * accounts. Unset by default so nothing changes unless set.
 */
export const useReserveSheet = create<{ open: string | null }>(() => ({ open: null }));

export function openReserveSheet(accountId: string): void {
  useReserveSheet.setState({ open: accountId });
}

export function closeReserveSheet(): void {
  useReserveSheet.setState({ open: null });
}

/** The row menu item for an account's first-mate reserve. */
export function reserveItem(accountId: string, reservePercent: number | undefined): RowMenuItem {
  return {
    id: "crew-reserve",
    label: m.settingsReserveMenu(),
    detail:
      reservePercent !== undefined
        ? m.settingsReserveMenuSet({ percent: formatNumber(reservePercent) })
        : m.settingsReserveMenuDetail(),
    onSelect: () => openReserveSheet(accountId),
  };
}

const TAG_STYLE = {
  fontFamily: "var(--font-mono)",
  fontSize: 11,
  color: "var(--fg-3)",
  border: "1px solid var(--line-1)",
  borderRadius: "var(--radius-s)",
  padding: "0 6px",
  whiteSpace: "nowrap",
  lineHeight: 1.5,
} as const;

/** Quiet tag beside an account's name when a first-mate reserve is set; hidden when unset. */
export function ReserveTag({ percent }: { percent: number | undefined }) {
  const words =
    percent !== undefined ? m.settingsReserveTagTitle({ percent: formatNumber(percent) }) : "";
  const rest = useRestLabel(words, { fact: true });
  if (percent === undefined) return null;
  return (
    <span
      role="img"
      aria-label={words}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a fact shown on rest is a stop of its own, so the keyboard reads it as the pointer does
      tabIndex={0}
      {...rest}
      data-reserve-tag=""
      style={TAG_STYLE}
    >
      {m.settingsReserveTag({ percent: formatNumber(percent) })}
    </span>
  );
}

export function ReserveSheet({
  account,
  save,
}: {
  account: { id: string; label: string; crewReservePercent?: number };
  save: (percent: number | null) => Promise<unknown>;
}) {
  const [text, setText] = useState(
    account.crewReservePercent !== undefined ? String(account.crewReservePercent) : "",
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [wrong, setWrong] = useState(false);
  const fieldId = useId();

  const send = (percent: number | null) => {
    setSaving(true);
    setError(null);
    save(percent).then(
      () => {
        setSaving(false);
        closeReserveSheet();
      },
      (caught: unknown) => {
        setError(caught instanceof Error ? caught.message : m.settingsSaveFailed());
        setSaving(false);
      },
    );
  };

  return (
    <section
      className="fm-budget-sheet"
      data-reserve-sheet={account.id}
      aria-label={m.settingsReserveTitle({ account: account.label })}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        closeReserveSheet();
      }}
    >
      <div className="fm-budget-title">{m.settingsReserveTitle({ account: account.label })}</div>
      <p className="fm-budget-intro">{m.settingsReserveIntro()}</p>
      <form
        className="fm-budget-form"
        onSubmit={(event) => {
          event.preventDefault();
          const trimmed = text.trim();
          if (trimmed === "") {
            send(null);
            return;
          }
          const percent = typedReservePercent(trimmed);
          if (percent === undefined) {
            setWrong(true);
            setError(m.settingsReservePercentWrong());
            return;
          }
          send(percent);
        }}
      >
        <div className="fm-budget-fields">
          <div className="fm-budget-field">
            <label htmlFor={fieldId}>{m.settingsReservePercent()}</label>
            <Input
              id={fieldId}
              data-reserve-percent={account.id}
              inputMode="numeric"
              autoComplete="off"
              placeholder="20"
              value={text}
              aria-invalid={wrong || undefined}
              onChange={(event) => {
                setText(event.target.value);
                setWrong(false);
                setError(null);
              }}
            />
          </div>
        </div>
        <SettingError error={error} />
        <div className="fm-budget-acts">
          <Button variant="primary" size="sm" type="submit" pending={saving}>
            {m.settingsReserveSave()}
          </Button>
          {account.crewReservePercent !== undefined && (
            <Button
              variant="secondary"
              size="sm"
              type="button"
              disabled={saving}
              onClick={() => send(null)}
            >
              {m.settingsReserveRemove()}
            </Button>
          )}
          <Button
            variant="ghost"
            size="sm"
            type="button"
            disabled={saving}
            onClick={closeReserveSheet}
          >
            {m.settingsReserveCancel()}
          </Button>
        </div>
      </form>
    </section>
  );
}

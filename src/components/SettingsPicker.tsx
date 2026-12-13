import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { Icon } from "@iconify/react";

export type PickerOption = { value: string; label: string; icon?: string };

export function SettingsPicker({
  value,
  options,
  onSelect,
  ariaLabel,
}: {
  value: string;
  options: PickerOption[];
  onSelect: (value: string) => void;
  ariaLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (
        ref.current &&
        event.target instanceof Node &&
        !ref.current.contains(event.target)
      ) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const rows = popRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]');
    const selectedRow = popRef.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]');
    (selectedRow ?? rows?.[0])?.focus();
  }, [open]);

  const selected = options.find((opt) => opt.value === value);

  const onPopKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const rows = Array.from(
      popRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]') ?? [],
    );
    const current = rows.findIndex((row) => row === document.activeElement);
    const focusRow = (index: number) => {
      event.preventDefault();
      rows[(index + rows.length) % rows.length]?.focus();
    };
    if (event.key === "ArrowDown") focusRow(current + 1);
    else if (event.key === "ArrowUp") focusRow(current - 1);
    else if (event.key === "Home") focusRow(0);
    else if (event.key === "End") focusRow(rows.length - 1);
    else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      buttonRef.current?.focus();
    } else if (event.key === "Tab") setOpen(false);
  };

  return (
    <div className="settings-pane__picker" ref={ref}>
      <button
        ref={buttonRef}
        type="button"
        className="settings-pane__picker-btn"
        data-open={open ? "true" : "false"}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        onClick={() => setOpen((current) => !current)}
        onKeyDown={(event) => {
          if (!open && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
            event.preventDefault();
            setOpen(true);
          }
        }}
      >
        <span className="settings-pane__picker-label">
          {selected?.icon && (
            <Icon icon={selected.icon} width={12} height={12} />
          )}
          <span>{selected?.label ?? "—"}</span>
        </span>
        <Icon icon="solar:alt-arrow-down-linear" width={11} height={11} />
      </button>
      {open && (
        <div
          className="settings-pane__picker-pop"
          role="listbox"
          aria-label={ariaLabel}
          ref={popRef}
          onKeyDown={onPopKeyDown}
        >
          {options.map((opt) => {
            const isSelected = opt.value === value;
            return (
              <button
                type="button"
                role="option"
                aria-selected={isSelected}
                key={opt.value}
                className="settings-pane__picker-row"
                data-selected={isSelected ? "true" : "false"}
                onClick={() => {
                  onSelect(opt.value);
                  setOpen(false);
                  buttonRef.current?.focus();
                }}
              >
                <span className="settings-pane__picker-row-label">
                  {opt.icon && (
                    <Icon icon={opt.icon} width={12} height={12} />
                  )}
                  <span>{opt.label}</span>
                </span>
                {isSelected && (
                  <Icon
                    icon="solar:check-read-linear"
                    width={12}
                    height={12}
                  />
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

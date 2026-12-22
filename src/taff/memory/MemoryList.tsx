import { useState, type FormEvent } from "react";
import { Icon } from "@iconify/react";
import { ConfirmDialog } from "../spaces/SpaceDialogs";
import { Dialog } from "../ui/Dialog";
import { useText } from "../useText";
import { MEMORY_TEXT } from "./text";

type Open = { kind: "add" } | { kind: "edit" | "remove"; index: number };

/** List of short facts: edit, delete, add one. `onChange` receives the whole new list and handles its own errors. */
export function MemoryList({ items, empty, onChange }: {
  items: string[];
  empty: string;
  onChange: (items: string[]) => Promise<void>;
}) {
  const t = useText(MEMORY_TEXT);
  const [open, setOpen] = useState<Open | null>(null);
  const close = () => setOpen(null);
  const apply = async (next: string[]) => {
    await onChange(next);
    close();
  };
  return (
    <div className="memory-list">
      {items.length === 0 ? <p className="memory-list__empty">{empty}</p> : (
        <ul>
          {items.map((item, index) => (
            <li key={`${index}-${item}`}>
              <span>{item}</span>
              <button type="button" title={t.edit} aria-label={`${t.edit} : ${item}`} onClick={() => setOpen({ kind: "edit", index })}>
                <Icon icon="solar:pen-linear" width={15} height={15} />
              </button>
              <button type="button" title={t.remove} aria-label={`${t.remove} : ${item}`} onClick={() => setOpen({ kind: "remove", index })}>
                <Icon icon="solar:trash-bin-trash-linear" width={15} height={15} />
              </button>
            </li>
          ))}
        </ul>
      )}
      <button type="button" className="taff-btn" onClick={() => setOpen({ kind: "add" })}>
        <Icon icon="solar:add-circle-linear" width={16} height={16} />
        {t.add}
      </button>
      {open?.kind === "add" && (
        <ItemDialog title={t.addTitle} current="" onClose={close} onSave={(text) => apply([...items, text])} />
      )}
      {open?.kind === "edit" && (
        <ItemDialog title={t.editTitle} current={items[open.index]} onClose={close}
          onSave={(text) => apply(items.map((item, i) => (i === open.index ? text : item)))} />
      )}
      {open?.kind === "remove" && (
        <ConfirmDialog title={t.remove} message={t.removeConfirm(items[open.index])} confirm={t.remove} onClose={close}
          onConfirm={() => apply(items.filter((_, i) => i !== open.index))} />
      )}
    </div>
  );
}

function ItemDialog({ title, current, onSave, onClose }: {
  title: string;
  current: string;
  onSave: (text: string) => Promise<void>;
  onClose: () => void;
}) {
  const t = useText(MEMORY_TEXT);
  const [text, setText] = useState(current);
  const [busy, setBusy] = useState(false);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    void onSave(text.trim());
  };
  return (
    <Dialog title={title} onClose={onClose}>
      <form onSubmit={submit}>
        <input value={text} onChange={(e) => setText(e.target.value)} placeholder={t.itemPlaceholder} maxLength={300} aria-label={title} autoFocus />
        <div className="taff-dialog__actions">
          <button type="button" className="taff-btn" onClick={onClose}>{t.cancel}</button>
          <button type="submit" className="taff-btn taff-btn--main" disabled={busy || !text.trim()}>{t.save}</button>
        </div>
      </form>
    </Dialog>
  );
}

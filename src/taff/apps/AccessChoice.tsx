import { COMPANION_SPACE, FREE_SPACE, type Access, type SpaceChoice } from "./api";
import { spaceName } from "./access";
import type { AppsText } from "./text";

/** Where an application is allowed: every project, or the ticked ones. */
export function AccessChoice({ t, spaces, value, onChange }: {
  t: AppsText;
  spaces: SpaceChoice[];
  value: Access;
  onChange: (value: Access) => void;
}) {
  const toggle = (id: string) =>
    onChange({ everywhere: false, spaces: value.spaces.includes(id) ? value.spaces.filter((s) => s !== id) : [...value.spaces, id] });
  return (
    <fieldset className="taff-apps__access">
      <legend>{t.whereTitle}</legend>
      <label>
        <input type="radio" name="access" checked={value.everywhere} onChange={() => onChange({ everywhere: true, spaces: [] })} />
        {t.everywhere}
      </label>
      <label>
        <input type="radio" name="access" checked={!value.everywhere} onChange={() => onChange({ everywhere: false, spaces: value.spaces })} />
        {t.chosen}
      </label>
      <ul>
        {spaces.map((space) => (
          <li key={space.id}>
            <label>
              <input type="checkbox" disabled={value.everywhere} checked={value.spaces.includes(space.id)} onChange={() => toggle(space.id)} />
              {spaceName(t, space)}
            </label>
          </li>
        ))}
      </ul>
    </fieldset>
  );
}

export const defaultAccess = (projectId: string | null): Access => ({ everywhere: false, spaces: projectId ? [projectId] : [COMPANION_SPACE, FREE_SPACE] });

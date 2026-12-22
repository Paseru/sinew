import { COMPANION_SPACE, FREE_SPACE, type Access, type SpaceChoice } from "./api";
import type { AppsText } from "./text";

export function spaceName(t: AppsText, space: SpaceChoice): string {
  if (space.id === COMPANION_SPACE) return t.companionSpace;
  return space.id === FREE_SPACE ? t.freeSpace : space.name;
}

/** One sentence on where an application is allowed. */
export function accessLabel(t: AppsText, access: Access, spaces: SpaceChoice[]): string {
  if (access.everywhere) return t.accessEverywhere;
  const names = spaces.filter((space) => access.spaces.includes(space.id)).map((space) => spaceName(t, space));
  return names.length > 0 ? t.accessSome(names) : t.accessNowhere;
}

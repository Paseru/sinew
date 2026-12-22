import type { ChatBlock } from "../components/chat/stream";

export const DUNGEON_ROOM_NAMES = ["gate", "hall", "library", "forge", "vault", "tower"] as const;
export type DungeonRoomName = (typeof DUNGEON_ROOM_NAMES)[number];
export type DungeonGrade = "S" | "A" | "B" | "C";
export type DungeonRoom = { number: number; name: DungeonRoomName; grade: DungeonGrade | null };
export type Dungeon = {
  rooms: DungeonRoom[];
  /** The last check of the chat failed: the next room stays shut until a retry passes. Nothing is lost. */
  retry: boolean;
};

/** Rooms shown at once; older ones are counted. */
export const MAX_ROOMS_SHOWN = 8;

const GRADES: readonly string[] = ["S", "A", "B", "C"];

/**
 * One room per verified turn of the conversation, in order, as stored by the backend
 * (`grades` is the grade of each verified turn, `null` while calibrating). A failed check opens
 * nothing and takes nothing away.
 */
export function dungeonFromTurns(grades: readonly (string | null)[], retry: boolean): Dungeon {
  const rooms = grades.map((grade, index): DungeonRoom => {
    const number = index + 1;
    return {
      number,
      name: DUNGEON_ROOM_NAMES[index % DUNGEON_ROOM_NAMES.length],
      grade: grade !== null && GRADES.includes(grade) ? (grade as DungeonGrade) : null,
    };
  });
  return { rooms, retry };
}

/** Was the latest finished check of this live chat red? A stopped or running check changes nothing. */
export function lastCheckFailed(blocks: readonly ChatBlock[]): boolean {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    if (block.kind === "turn-verify" && block.state !== "running") return block.state === "failed";
  }
  return false;
}

/** Changes whenever a check passes or a grade arrives: the moment to read the stored turns again. */
export function settledChecks(blocks: readonly ChatBlock[]): number {
  return blocks.filter(
    (block) => block.kind === "turn-grade" || (block.kind === "turn-verify" && block.state === "passed"),
  ).length;
}

/** The rooms to draw (the latest ones) and how many earlier ones are left out. */
export function shownRooms(dungeon: Dungeon, max = MAX_ROOMS_SHOWN): { rooms: DungeonRoom[]; earlier: number } {
  const earlier = Math.max(0, dungeon.rooms.length - max);
  return { rooms: dungeon.rooms.slice(earlier), earlier };
}

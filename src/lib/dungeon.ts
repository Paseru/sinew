import type { ChatBlock } from "../components/chat/stream";

export const DUNGEON_ROOM_NAMES = ["gate", "hall", "library", "forge", "vault", "tower"] as const;
export type DungeonRoomName = (typeof DUNGEON_ROOM_NAMES)[number];
export type DungeonRoom = { number: number; name: DungeonRoomName; grade: "S" | "A" | "B" | "C" | null };
export type Dungeon = {
  rooms: DungeonRoom[];
  /** The last check failed: the next room stays shut until a retry passes. Nothing is lost. */
  retry: boolean;
};

/** Rooms shown at once; older ones are counted. */
export const MAX_ROOMS_SHOWN = 8;

/**
 * One room per passed verification of the conversation, in order. A grade that follows a passed
 * check is kept on its room. A failed check opens nothing and takes nothing away.
 */
export function dungeonFromBlocks(blocks: readonly ChatBlock[]): Dungeon {
  const rooms: DungeonRoom[] = [];
  let retry = false;
  let gradable = false;
  for (const block of blocks) {
    if (block.kind === "turn-verify") {
      if (block.state === "running") continue;
      retry = block.state === "failed";
      gradable = block.state === "passed";
      if (gradable) {
        const number = rooms.length + 1;
        rooms.push({ number, name: DUNGEON_ROOM_NAMES[(number - 1) % DUNGEON_ROOM_NAMES.length], grade: null });
      }
    } else if (block.kind === "turn-grade" && gradable) {
      gradable = false;
      rooms[rooms.length - 1].grade = block.grade;
    }
  }
  return { rooms, retry };
}

/** The rooms to draw (the latest ones) and how many earlier ones are left out. */
export function shownRooms(dungeon: Dungeon, max = MAX_ROOMS_SHOWN): { rooms: DungeonRoom[]; earlier: number } {
  const earlier = Math.max(0, dungeon.rooms.length - max);
  return { rooms: dungeon.rooms.slice(earlier), earlier };
}

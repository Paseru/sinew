import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export type RoomMessage = {
  n: number;
  at: number;
  mine: boolean;
  name: string;
  /** `claaky`: something Claaky answered, passed on by a person. */
  kind: "text" | "claaky" | "joined";
  text: string;
  note?: string;
};
export type Room = {
  id: string;
  name: string;
  myName: string;
  link: string;
  /** Opened on this computer: leaving closes it for everyone. */
  owner: boolean;
  line: "connecting" | "online" | "offline" | "closed";
  unread: number;
  last: RoomMessage | null;
};

export const roomsApi = {
  list: () => invoke<Room[]>("taff_rooms"),
  messages: (id: string) => invoke<RoomMessage[]>("taff_room_messages", { id }),
  create: (name: string, myName: string) => invoke<string>("taff_room_create", { name, myName }),
  join: (link: string, myName: string) => invoke<string>("taff_room_join", { link, myName }),
  send: (id: string, kind: "text" | "claaky", text: string, note: string | null = null) => invoke<void>("taff_room_send", { id, kind, text, note }),
  seen: (id: string) => invoke<void>("taff_room_seen", { id }),
  leave: (id: string) => invoke<void>("taff_room_leave", { id }),
};

/** The discussions, read again at each change. Null until the first answer. */
export function useRooms(): Room[] | null {
  const [rooms, setRooms] = useState<Room[] | null>(null);
  useEffect(() => {
    const load = () => void roomsApi.list().then(setRooms, console.error);
    load();
    const stop = listen("taff-rooms-changed", load);
    return () => void stop.then((off) => off());
  }, []);
  return rooms;
}

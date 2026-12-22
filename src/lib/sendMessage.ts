import { api } from "./ipc";

const BUSY_RETRY_DELAYS_MS = [160, 320, 640, 1000, 1400];

/** Sends a message, waiting for the previous turn of the same conversation to let go of its slot. */
export async function sendMessageWithBusyRetry(...args: Parameters<typeof api.sendMessage>): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await api.sendMessage(...args);
      return;
    } catch (err) {
      const delayMs = BUSY_RETRY_DELAYS_MS[attempt];
      const busy = String(err).includes("a turn is already running for this conversation");
      if (!busy || delayMs === undefined) throw err;
      await new Promise((resolve) => window.setTimeout(resolve, delayMs));
    }
  }
}

/** Title shown right away for a first message; same cut as the backend. */
export function titleFromOutgoingUserText(text: string): string | null {
  const title = text.trim();
  if (!title) return null;
  const chars = Array.from(title);
  if (chars.length <= 48) return title;
  return `${chars.slice(0, 45).join("")}...`;
}

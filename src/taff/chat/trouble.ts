import type { CHAT_TEXT } from "./text";

export type Trouble = keyof typeof CHAT_TEXT.fr.troubles;

/** What went wrong, in the words of the user. The errors of the backend name their kind (`AppError`). */
export function troubleOf(message: string): Trouble {
  if (/auth error:|missing credentials|login expired/i.test(message)) return "account";
  if (/rate limited:/i.test(message)) return "limit";
  if (/context window exceeded/i.test(message)) return "long";
  if (/tool loop limit/i.test(message)) return "unfinished";
  if (/overloaded|\b5\d\d\b/i.test(message)) return "busy";
  if (/(network|stream|decode) error:/i.test(message)) return "connection";
  return "other";
}

import type { SafetyText } from "./text";

/** "send_email" or "sendEmail" → "Send email". */
export function plainWords(name: string): string {
  const words = name.replace(/([a-z\d])([A-Z])/g, "$1 $2").replace(/[_\-.]+/g, " ").trim().toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** What will happen if the user accepts. The summary of an app action is "App · action". */
export function approvalSentence(tool: string, summary: string | undefined, t: SafetyText): string {
  if (tool.startsWith("mcp__")) {
    const [app, action] = (summary ?? "").split(" · ");
    return app && action ? t.app(t.actions[action] ?? plainWords(action), app) : t.other;
  }
  if (["bash", "bash_input", "python"].includes(tool)) return t.code;
  if (["write_file", "edit_file"].includes(tool)) return t.write;
  if (tool === "plan_request") return t.plan;
  return t.other;
}

export type Detail = { label: string; value: string };

/** Longer than this, a value would push the others out of sight. */
const LONG = 200;

/** The arguments of the action as "label: value" lines. Long texts come last: who receives it must be seen first. */
export function approvalDetails(argsPretty: string | undefined, t: SafetyText): Detail[] {
  let args: unknown;
  try {
    args = JSON.parse(argsPretty ?? "");
  } catch {
    return [];
  }
  const lines = (value: unknown, labels: string[]): Detail[] => {
    if (value === null || value === "") return [];
    if (Array.isArray(value) && value.every((item) => typeof item !== "object")) {
      return value.length ? [{ label: labels.join(" › "), value: value.join(", ") }] : [];
    }
    if (typeof value === "object") {
      return Object.entries(value as object).flatMap(([key, item]) => lines(item, [...labels, t.labels[key] ?? plainWords(key)]));
    }
    return [{ label: labels.join(" › "), value: String(value) }];
  };
  return lines(args, []).sort((a, b) => Number(a.value.length > LONG) - Number(b.value.length > LONG));
}

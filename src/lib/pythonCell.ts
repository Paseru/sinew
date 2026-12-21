/** Python source of an "ipython" tool call, from its pretty-printed JSON arguments. */
export function pythonCodeOf(argsPretty: string | undefined): string | null {
  if (!argsPretty) return null;
  try {
    const parsed = JSON.parse(argsPretty) as { code?: unknown };
    return typeof parsed.code === "string" ? parsed.code : null;
  } catch {
    return null;
  }
}

/** Markdown fenced block for `code`, long enough that backticks inside the code cannot close it. */
export function fencedPython(code: string): string {
  const longestRun = Math.max(0, ...(code.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  return `${fence}python\n${code}\n${fence}`;
}

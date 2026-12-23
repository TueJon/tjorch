/**
 * What an agent or a provider said about a failure, in words. Many wrap the sentence in JSON, some of them more than once.
 * Empty if there is no sentence in it. Whoever wants to see it as it was finds that in `raw` of the turn.
 */
export function inWords(said: string): string {
  const start = said.indexOf("{");
  const end = said.lastIndexOf("}");
  let text = said;
  if (start >= 0 && end > start) {
    try {
      const inner = sentenceIn(JSON.parse(said.slice(start, end + 1)));
      text = [said.slice(0, start).trim().replace(/[:,;—-]+$/, ""), inner].filter(Boolean).join(": ");
    } catch {
      // braces, but no JSON: it is the text itself
    }
  }
  const line = text.trim().split("\n")[0]!.replace(/\s+/g, " ").trim();
  return line.length > 300 ? `${line.slice(0, 299)}…` : line;
}

/** The first sentence under one of the names it is usually found under. */
function sentenceIn(value: unknown): string {
  if (typeof value === "string") return inWords(value);
  if (value === null || typeof value !== "object" || Array.isArray(value)) return "";
  for (const name of ["error", "message", "detail", "details", "result", "reason", "error_description"]) {
    const found = sentenceIn((value as Record<string, unknown>)[name]);
    if (found) return found;
  }
  return "";
}

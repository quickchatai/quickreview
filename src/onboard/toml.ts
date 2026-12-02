/** Split an assignment tail into its value and its trailing `#` comment,
 * ignoring `#` inside quotes. Returns null when the tail cannot be split
 * confidently (an unterminated quote), so the caller leaves the line alone. */
export function splitTail(tail: string): { value: string; gap: string; comment: string } | null {
  let quote: string | null = null;
  for (let i = 0; i < tail.length; i++) {
    const ch = tail[i]!;
    if (quote) {
      if (ch === "\\" && quote.startsWith('"')) i++;
      else if (tail.startsWith(quote, i)) {
        i += quote.length - 1;
        // A multi-line string may close after up to two extra quote characters.
        if (quote.length === 3) {
          let extra = 0;
          while (extra < 2 && tail[i + 1] === quote[0]) {
            i++;
            extra++;
          }
        }
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = tail.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
      i += quote.length - 1;
      continue;
    }
    if (ch === "#") {
      const value = tail.slice(0, i);
      const trimmed = value.replace(/\s+$/, "");
      return { value: trimmed, gap: value.slice(trimmed.length), comment: tail.slice(i) };
    }
  }
  if (quote) return null;
  const trimmed = tail.replace(/\s+$/, "");
  return { value: trimmed, gap: "", comment: "" };
}

/** Resolve the known dotted table path of a config field in a parsed document. */
export function tomlValueAt(document: unknown, section: string, key: string): unknown {
  let table = document;
  for (const part of section === "" ? [] : section.split(".")) {
    if (typeof table !== "object" || table === null || Array.isArray(table)) return undefined;
    table = (table as Record<string, unknown>)[part];
  }
  return typeof table === "object" && table !== null && !Array.isArray(table)
    ? (table as Record<string, unknown>)[key]
    : undefined;
}

/** For each line of a TOML text, whether it begins inside a multi-line
 * value: a multi-line string (`"""…"""` or `'''…'''`), or an array or inline
 * table opened on an earlier line and not yet closed. Such a line is value
 * content: a `[` that leads it opens no table. A line that starts with `[`
 * outside any value is a table header, and its brackets open nothing.
 * Comments and one-line strings are skipped, so a quote or a bracket inside
 * either opens nothing. */
export function linesInMultilineValue(lines: readonly string[]): boolean[] {
  const out: boolean[] = [];
  let quote: string | null = null;
  let depth = 0;
  for (const line of lines) {
    out.push(quote !== null || depth > 0);
    if (quote === null && depth === 0 && /^\s*\[/.test(line)) continue;
    let i = 0;
    while (i < line.length) {
      if (quote !== null) {
        if (quote === '"""' && line[i] === "\\") i += 2;
        else if (line.startsWith(quote, i)) {
          // Up to two more quote characters still close it (`""""`).
          i += 3;
          for (let extra = 0; extra < 2 && line[i] === quote[0]; extra++) i++;
          quote = null;
        } else i++;
        continue;
      }
      const ch = line[i]!;
      if (ch === "#") break;
      if (ch === '"' || ch === "'") {
        if (line.startsWith(ch.repeat(3), i)) {
          quote = ch.repeat(3);
          i += 3;
          continue;
        }
        for (i++; i < line.length && line[i] !== ch; i++) if (ch === '"' && line[i] === "\\") i++;
      } else if (ch === "[" || ch === "{") depth++;
      else if ((ch === "]" || ch === "}") && depth > 0) depth--;
      i++;
    }
  }
  return out;
}

/** Matches `dry_run` as a whole word — assignments, inline tables, whatever
 * shape a patch smuggles it in. The one definition the wizard's edit guard
 * (steps/configfill.ts) and the TUI's proposal guard (tui/proposals.ts) share.
 * A comment merely mentioning dry_run also trips it; that false positive is
 * safe, the false negative is not. */
export const DRY_RUN_TOKEN = /(^|[^0-9A-Za-z_])dry_run([^0-9A-Za-z_]|$)/;

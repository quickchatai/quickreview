// The findings the bot already posted on a PR, read from its review comments
// (the hidden `qcr:f=` markers) through the credential `qcr review` resolved,
// and the filter that keeps a local review from raising them again. Reading is
// best-effort: any failure is a warning and the review goes on without.
import { parseFindingMarker, recordEntries, stripFindingMarkers } from "./findingkey.js";

export interface PostedFinding {
  key: string;
  round_no: number;
  path: string | null;
  line: number | null;
  /** The comment's text without its marker. */
  text: string;
}

export interface BotFindings {
  findings: PostedFinding[];
  warning?: string;
}

const MAX_PAGES = 10;

/** Every marked review comment on the PR that the bot wrote; never throws.
 * A marker is plain text anyone on the PR can type, so a marked comment counts
 * only when its author is a bot account, the configured `botLogin`, or the
 * account the credential itself belongs to (a personal credential posts as its
 * owner): a participant cannot suppress a genuine finding by quoting a marker. */
export async function fetchBotFindings(req: {
  repo: string;
  number: number;
  token: string;
  /** The configured bot account, when the install names one. */
  botLogin?: string;
  fetchFn?: typeof fetch;
  apiBase?: string;
  /** Stops the read: what was not read is not skipped. */
  signal?: AbortSignal;
}): Promise<BotFindings> {
  const fetchFn = req.fetchFn ?? fetch;
  const apiBase = req.apiBase ?? "https://api.github.com";
  const findings: PostedFinding[] = [];
  const seen = new Set<string>();
  let capped = false;
  const marked: Array<{ c: Record<string, unknown>; login: string; bot: boolean }> = [];
  const skipWarning = (why: string): BotFindings => ({
    findings: [],
    warning: `could not read the bot's posted findings on PR #${req.number} (${why}); reviewing without skipping them`,
  });
  try {
    for (let page = 1; page <= MAX_PAGES; page++) {
      const res = await fetchFn(
        `${apiBase}/repos/${req.repo}/pulls/${req.number}/comments?per_page=100&page=${page}`,
        {
          signal: req.signal
            ? AbortSignal.any([req.signal, AbortSignal.timeout(30_000)])
            : AbortSignal.timeout(30_000),
          headers: {
            authorization: `Bearer ${req.token}`,
            accept: "application/vnd.github+json",
            "x-github-api-version": "2022-11-28",
          },
        },
      );
      if (!res.ok) return skipWarning(`GitHub answered ${res.status}`);
      const body: unknown = await res.json();
      if (!Array.isArray(body)) return skipWarning("an unexpected answer");
      for (const c of body as Array<Record<string, unknown>>) {
        const text = typeof c["body"] === "string" ? c["body"] : "";
        const m = parseFindingMarker(text);
        if (!m) continue;
        const user = (
          typeof c["user"] === "object" && c["user"] !== null ? c["user"] : {}
        ) as Record<string, unknown>;
        const login = typeof user["login"] === "string" ? user["login"] : "";
        const bot =
          user["type"] === "Bot" ||
          login.endsWith("[bot]") ||
          (req.botLogin !== undefined && req.botLogin !== "" && login === req.botLogin);
        if (!bot && login === "") continue;
        marked.push({ c, login, bot });
      }
      if (body.length < 100) break;
      if (page === MAX_PAGES) capped = true;
    }
    // A human author counts only when it is the credential's own account.
    let viewer: string | null | undefined;
    for (const { c, login, bot } of marked) {
      if (!bot) {
        viewer ??= await credentialLogin(fetchFn, apiBase, req.token, req.signal);
        if (viewer === null || login !== viewer) continue;
      }
      const text = typeof c["body"] === "string" ? c["body"] : "";
      const m = parseFindingMarker(text)!;
      const id = `${m.round_no}:${m.key}:${String(c["path"])}`;
      if (seen.has(id)) continue;
      seen.add(id);
      findings.push({
        key: m.key,
        round_no: m.round_no,
        path: typeof c["path"] === "string" ? c["path"] : null,
        line: typeof c["line"] === "number" ? c["line"] : null,
        text: stripFindingMarkers(text).trim(),
      });
    }
  } catch (err) {
    return skipWarning(String(err).slice(0, 160));
  }
  return capped
    ? {
        findings,
        warning: `read only the first ${MAX_PAGES * 100} review comments on PR #${req.number}; findings the bot posted beyond them may be raised again`,
      }
    : { findings };
}

/** The login the credential belongs to; null when it has none (an App
 * installation token) or GitHub will not say. */
async function credentialLogin(
  fetchFn: typeof fetch,
  apiBase: string,
  token: string,
  signal: AbortSignal | undefined,
): Promise<string | null> {
  try {
    const res = await fetchFn(`${apiBase}/user`, {
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(30_000)])
        : AbortSignal.timeout(30_000),
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
      },
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { login?: unknown } | null;
    return typeof body?.login === "string" && body.login !== "" ? body.login : null;
  } catch {
    return null;
  }
}

const norm = (s: string | null | undefined): string =>
  (s ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** The finding was already posted: on the same file, its title is the bot's
 * comment's. Keys are per-round handles, so a key match proves nothing. */
const alreadyPosted = (
  f: { path: string | null; title?: string | null },
  posted: readonly PostedFinding[],
): boolean =>
  posted.some((p) => {
    if (p.path === null || p.path !== f.path) return false;
    const t = norm(f.title);
    return t !== "" && norm(p.text).includes(t);
  });

/** `findings` without those the bot already posted; `skipped` counts them. */
export function skipPosted<
  T extends {
    key?: string | null;
    path: string | null;
    title?: string | null;
    line?: number | null;
  },
>(findings: readonly T[], posted: readonly PostedFinding[]): { fresh: T[]; skipped: number } {
  if (posted.length === 0) return { fresh: [...findings], skipped: 0 };
  const fresh = findings.filter((f) => !alreadyPosted(f, posted));
  return { fresh, skipped: findings.length - fresh.length };
}

/** An unfinished review's raw record, less the findings the bot already posted. */
export function rawWithout(record: unknown, posted: readonly PostedFinding[]): unknown {
  // the entries as every reader takes them: `findings`, else the `candidates` alias
  const rec =
    typeof record === "object" && record !== null ? (record as Record<string, unknown>) : null;
  const list = rec === null ? null : recordEntries(rec);
  if (posted.length === 0 || rec === null || list === null) return record;
  const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
  const kept = skipPosted(
    list.map((e: unknown) => {
      // a malformed entry (null, a bare string) is kept as it is, as the other readers keep it
      const o = typeof e === "object" && e !== null ? (e as Record<string, unknown>) : {};
      return {
        e,
        key: str(o["id"]) ?? str(o["key"]),
        path: str(o["path"]),
        title: str(o["title"]),
        line: typeof o["line"] === "number" ? o["line"] : null,
      };
    }),
    posted,
  ).fresh.map((x) => x.e);
  return { ...rec, [Array.isArray(rec["findings"]) ? "findings" : "candidates"]: kept };
}

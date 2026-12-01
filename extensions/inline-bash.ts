/**
 * ADAPTED from the pinned pi package's shipped example:
 * @earendil-works/pi-coding-agent examples/extensions/inline-bash.ts
 * (copied at 0.84.1, byte-identical at 0.84.4, then changed here).
 * Copied rather than referenced in-image because the load path must survive a
 * pi version bump and be guardable host-side like every other /workspace
 * extension. On a pi pin bump (rule 7), diff the example against this file and
 * carry the changes below across. Companion QoL only — never loaded by VM
 * sessions.
 *
 * Changes from the example, each held by tests/inline-bash.test.ts:
 *   - only input typed into pi (`source: "interactive"`) is expanded; text an
 *     extension delivers (an injected wake) or an RPC client sends passes
 *     through as written;
 *   - a `!{` runs to its matching `}`: nested braces and braces inside quotes
 *     (`${HOME}`, `awk '{print $1}'`) belong to the command;
 *   - every non-zero exit is reported as an error, with or without stderr,
 *     and a failed command with no output expands to `[error: exit code N]`;
 *   - each output is spliced in at its own match, literally: no `$&`-style
 *     replacement patterns, and no match against an earlier output.
 *
 * Inline Bash Extension - expands inline bash commands in user prompts.
 *
 * Start pi with this extension:
 *   pi -e ./examples/extensions/inline-bash.ts
 *
 * Then type prompts with inline bash:
 *   What's in !{pwd}?
 *   The current branch is !{git branch --show-current} and status: !{git status --short}
 *   My node version is !{node --version}
 *
 * The !{command} patterns are executed and replaced with their output before
 * the prompt is sent to the agent.
 *
 * Note: Regular !command syntax (whole-line bash) is preserved and works as before.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

interface InlineCommand {
	/** Index of the `!` that opens the match. */
	start: number;
	/** Index just past the `}` that closes it. */
	end: number;
	command: string;
}

/**
 * Index of the `}` that closes a brace opened just before `from`, or -1 when
 * none does. Nested `{…}` count, and braces inside single or double quotes or
 * after a backslash do not.
 */
function closingBrace(text: string, from: number): number {
	let depth = 1;
	let quote: "'" | '"' | null = null;
	for (let i = from; i < text.length; i++) {
		const ch = text[i];
		if (quote === "'") {
			if (ch === "'") quote = null;
		} else if (ch === "\\") {
			i++;
		} else if (quote === '"') {
			if (ch === '"') quote = null;
		} else if (ch === "'" || ch === '"') {
			quote = ch;
		} else if (ch === "{") {
			depth++;
		} else if (ch === "}") {
			depth--;
			if (depth === 0) return i;
		}
	}
	return -1;
}

/** Every `!{command}` in `text`, in order. An empty command, or a `!{` with
 * no matching `}`, stays plain text. */
function findInlineCommands(text: string): InlineCommand[] {
	const found: InlineCommand[] = [];
	let from = 0;
	for (;;) {
		const start = text.indexOf("!{", from);
		if (start === -1) return found;
		const close = closingBrace(text, start + 2);
		if (close === -1 || close === start + 2) {
			from = start + 2;
			continue;
		}
		found.push({ start, end: close + 1, command: text.slice(start + 2, close) });
		from = close + 1;
	}
}

export default function (pi: ExtensionAPI) {
	const TIMEOUT_MS = 30000;

	pi.on("input", async (event, ctx) => {
		const text = event.text;

		// Only text typed into pi is expanded; an extension's or an RPC
		// client's message is passed on as written
		if (event.source !== "interactive") {
			return { action: "continue" };
		}

		// Don't process if it's a whole-line bash command (starts with !)
		// This preserves the existing !command behavior
		if (text.trimStart().startsWith("!") && !text.trimStart().startsWith("!{")) {
			return { action: "continue" };
		}

		// Find all matches first; each output is spliced in at its own match
		const matches = findInlineCommands(text);
		if (matches.length === 0) {
			return { action: "continue" };
		}

		const parts: string[] = [];
		let cursor = 0;
		const expansions: Array<{ command: string; output: string; error?: string }> = [];

		// Execute each command and collect results
		for (const { start, end, command } of matches) {
			parts.push(text.slice(cursor, start));
			cursor = end;
			try {
				const bashResult = await pi.exec("bash", ["-c", command], {
					timeout: TIMEOUT_MS,
				});

				const output = bashResult.stdout || bashResult.stderr || "";
				const trimmed = output.trim();

				if (bashResult.code !== 0) {
					const error = `exit code ${bashResult.code}`;
					expansions.push({ command, output: trimmed, error });
					parts.push(trimmed || `[error: ${error}]`);
				} else {
					expansions.push({ command, output: trimmed });
					parts.push(trimmed);
				}
			} catch (err) {
				const errorMsg = err instanceof Error ? err.message : String(err);
				expansions.push({ command, output: "", error: errorMsg });
				parts.push(`[error: ${errorMsg}]`);
			}
		}
		parts.push(text.slice(cursor));
		const result = parts.join("");

		// Show what was expanded (if UI available)
		if (ctx.hasUI && expansions.length > 0) {
			const summary = expansions
				.map((e) => {
					const status = e.error ? ` (${e.error})` : "";
					const preview = e.output.length > 50 ? `${e.output.slice(0, 50)}...` : e.output;
					return `!{${e.command}}${status} -> "${preview}"`;
				})
				.join("\n");

			ctx.ui.notify(`Expanded ${expansions.length} inline command(s):\n${summary}`, "info");
		}

		return { action: "transform", text: result, images: event.images };
	});
}

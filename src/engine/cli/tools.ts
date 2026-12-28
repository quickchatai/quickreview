// The tools of one session, for the server that hands them to its CLI: pi's own
// definitions behind our fence, the round's own tools, and in front of every call
// the shell guard. They are the ones a pi session has, from the same code, so a
// reviewer can do on any engine what it can do on pi and no more.
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolCallEvent,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  bashGuardConfigFromEnv,
  createBashGuard,
} from "@quickchatai/pi-quickreview/extensions/bash-guard.js";
import { DEFAULT_TOOLS } from "@quickchatai/pi-quickreview/src/pidefaulttools.js";
import {
  runTool,
  sessionTools,
  type HostSessionSpec,
} from "@quickchatai/pi-quickreview/src/engine/pisdk.js";
import type { ToolFence } from "@quickchatai/pi-quickreview/src/engine/toolfence.js";
import type { ServedTool } from "./toolserver.js";

/** The tools that change nothing, which a CLI may run side by side. */
const READ_ONLY: ReadonlySet<string> = new Set([
  "read",
  "grep",
  "find",
  "ls",
  "state_explore",
  "cluster_findings",
  "coverage_gaps",
  "lens",
  "lens_wave",
]);

/** What an extension may listen to besides `tool_call`. A CLI's session has neither
 * moment to tell it of, and the round does without both. */
const NEVER_TOLD: ReadonlySet<string> = new Set(["turn_end", "session_before_compact"]);

type Block = { block: true; reason?: string };
type Handler = (event: ToolCallEvent, ctx: ExtensionContext) => unknown;

/** The tools and the call handlers `spec`'s extensions register, in order. */
async function fromExtensions(
  extensions: NonNullable<HostSessionSpec["extensions"]>,
): Promise<{ tools: ToolDefinition[]; handlers: Handler[] }> {
  const tools: ToolDefinition[] = [];
  const handlers: Handler[] = [];
  const api = {
    on(event: string, handler: Handler): void {
      if (event === "tool_call") handlers.push(handler);
      else if (!NEVER_TOLD.has(event))
        // Never dropped in silence: an extension that rests on it would be dead.
        throw new Error(`an extension listens to ${event}, which this engine cannot tell it`);
    },
    registerTool: (tool: ToolDefinition) => void tools.push(tool),
    appendEntry(): void {},
  } as unknown as ExtensionAPI;
  for (const extension of extensions) await extension(api);
  return { tools, handlers };
}

/**
 * The tools `spec` names, each with pi's name, description and schema. Before one
 * runs, a second shell guard judges the call, whose secret folders also hold
 * `secretDirs` (the known login folders, and the run's own private ones), and then
 * the handlers of the spec's extensions. A name defined twice, or one nobody defines,
 * is an error in the session's making and throws.
 */
export async function toolsFor(
  spec: HostSessionSpec,
  o: { fence: ToolFence; home: string; secretDirs: readonly string[] },
): Promise<ServedTool[]> {
  const names = [...new Set(spec.tools ?? DEFAULT_TOOLS)];
  const guard = bashGuardConfigFromEnv(spec.env, spec.cwd);
  const own = await fromExtensions([
    createBashGuard({ ...guard, secretDirs: [...guard.secretDirs, ...o.secretDirs] }),
    ...(spec.extensions ?? []),
  ]);
  const defined = [
    ...(await sessionTools({
      cwd: spec.cwd,
      env: spec.env,
      names,
      fence: o.fence,
      homeDir: o.home,
      ...(spec.bashEnv ? { bashEnv: spec.bashEnv } : {}),
      ...(spec.inheritFds ? { inheritFds: spec.inheritFds } : {}),
    })),
    ...(spec.customTools ?? []),
    ...own.tools,
  ];
  // The session's folder, and nothing else of a context: the handlers read no more.
  const ctx = { cwd: spec.cwd } as ExtensionContext;
  return names.map((name) => {
    const [tool, ...more] = defined.filter((t) => t.name === name);
    if (tool === undefined) throw new Error(`no tool named ${name} is defined for this session`);
    if (more.length > 0) throw new Error(`the tool ${name} is defined more than once`);
    return {
      name,
      description: tool.description,
      inputSchema: tool.parameters,
      readOnly: READ_ONLY.has(name),
      run: ({ id, args }, signal, update) =>
        runTool(
          tool,
          { id, args },
          {
            signal,
            onUpdate: update,
            async before(input) {
              const event = { type: "tool_call", toolName: name, toolCallId: id, input };
              for (const handler of own.handlers) {
                const answer = (await handler(event as ToolCallEvent, ctx)) as Block | undefined;
                if (answer?.block) return answer;
              }
              return undefined;
            },
          },
        ),
    };
  });
}

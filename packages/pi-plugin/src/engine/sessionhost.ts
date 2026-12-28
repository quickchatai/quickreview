// The session host seam: what the engine asks of whatever makes its sessions.
// pi's host (pisdk.ts) is one; the app's host over a coding agent's own command
// (src/engine/cli/) is another. The wave, the lenses, the validator, the scan's
// cases and the round drive a HostSession and never learn which one it is.

import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ProviderInventory, RouteResult } from "../modelroute.js";
import type { HostSessionSpec } from "./pisdk.js";

/** A host that learns a session's cost only when its turn ends holds the cap
 * itself; the runtime then counts the session's messages and never trips on them. */
export interface OwnCap {
  /** Before each turn: the most it may spend. undefined: no cap. */
  set(capUsd: number | undefined): void;
  /** Did the last turn end because the money ran out? */
  hit(): boolean;
}

/** What the engine uses of a session. pi's AgentSession fits as it is. */
export interface HostSession {
  readonly sessionId: string;
  readonly sessionFile: string | undefined;
  readonly messages: readonly unknown[];
  readonly model: Model<Api> | undefined;
  readonly sessionManager: { getHeader(): unknown };
  /** Resolves when the turn is over and nothing of it runs any more. */
  prompt(text: string): Promise<void>;
  /** Put a message into the running turn. What a host resolves with is its own (pi
   * says how it queued the message) and is not read; one that cannot reach a
   * running turn rejects with port.ts `RuntimeUnsupportedError`. */
  steer(text: string): Promise<unknown>;
  abort(): Promise<void>;
  compact(): Promise<{ tokensBefore: number; usage?: { cost?: unknown } }>;
  abortCompaction(): void;
  getContextUsage(): { tokens: number | null } | undefined;
  getLastAssistantText(): string | undefined;
  /** `cost` null: not known, whatever the tokens say (a turn that was cut may have
   * told of neither). It is null as soon as one turn's cost is: a sum that leaves a
   * turn out is never given. 0 beside tokens says "no price" as well, as pi's does. */
  getSessionStats(): {
    tokens: { input: number; output: number; cacheRead: number };
    cost: number | null;
  };
  subscribe(listener: (event: AgentSessionEvent) => void): () => void;
  dispose(): void;
  readonly ownCap?: OwnCap;
}

/** What the engine uses of a host. PiHost fits as it is. */
export interface SessionHost {
  makeSession(spec: HostSessionSpec): Promise<HostSession>;
  route(): Promise<RouteResult>;
  inventory(): Promise<readonly ProviderInventory[]>;
  readonly modelRuntime: { getModel(provider: string, id: string): { api?: string } | undefined };
  /** Why this host runs nothing more, in a sentence for the person; null while it does.
   * Absent: a host that has no such state (pi's). */
  stopped?(): string | null;
  /** Resolves when one more lens can start, or when waiting would bring nothing (`until`
   * aborted counts too). A host that hands a limit out in parts may have none free until a
   * running lens gives back what it did not use. A pass waits for that before its own time
   * begins, and the part is then kept for the next lens session made. What this resolves
   * with is called when the pass is over, and gives the part back if no session used it.
   * Absent: a host that has nothing to wait for (pi's). */
  lensReady?(until: AbortSignal | undefined): Promise<() => void>;
  dispose(): void | Promise<void>;
}

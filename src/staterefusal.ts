// The refusal a daemon raises when its state cannot be put where its readers
// open it (src/homes.ts `placeDaemonState`): one line naming the path and what
// to do, which the daemon's entry prints as it prints a config refusal
// (src/configrefusal.ts), never a stack. A leaf, so the entry can recognise
// it without loading the homes module.

/** The daemon's state could not be put where its readers open it. */
export class DaemonStateRefusal extends Error {
  override readonly name = "DaemonStateRefusal";
}

// The command-line tools a review can run on. A list, not a map by id: some of those
// ids are also the names of model providers, and no provider's name is a key here.
import type { CliAdapter } from "../contract.js";
import { claude } from "./claude.js";

export const ADAPTERS: readonly CliAdapter[] = [claude];

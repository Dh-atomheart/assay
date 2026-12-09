/**
 * Subagent definitions and prompt composition.
 *
 * Kept as a barrel so the runtime imports one path (`src/subagents/index.ts`)
 * regardless of which piece it needs.
 */

export * from "./definitions.ts";
export * from "./prompt.ts";

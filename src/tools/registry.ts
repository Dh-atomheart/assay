/**
 * The built-in tool registry: the canonical list, lookups by name, and the
 * loadouts the runtime hands to the loop or to a subagent.
 */

import type { Tool, ToolDeclaration, ToolRuntime } from "../core/types.ts";
import { taskTool } from "./agent.ts";
import { bashTool } from "./bash.ts";
import { editTool } from "./edit.ts";
import { globTool } from "./glob.ts";
import { goalTool } from "./goal.ts";
import { grepTool } from "./grep.ts";
import { lsTool } from "./ls.ts";
import { readTool } from "./read.ts";
import { skillTool } from "./skill.ts";
import { todoTool } from "./todo.ts";
import { webFetchTool } from "./webfetch.ts";
import { writeTool } from "./write.ts";

/** Every built-in tool, in the order the system prompt lists them. */
export const allTools: Tool[] = [
	readTool,
	writeTool,
	editTool,
	bashTool,
	grepTool,
	globTool,
	lsTool,
	webFetchTool,
	todoTool,
	taskTool,
	skillTool,
	goalTool,
];

function toDeclaration(tool: Tool): ToolDeclaration {
	return { name: tool.name, description: tool.description, parameters: tool.parameters };
}

/**
 * Build the runtime view of the tools the loop may call.
 *
 * `names` is an allow-list matched case-insensitively; omit it for every
 * tool. `readOnlyOnly` is the plan-mode / explore-subagent loadout.
 */
export function createToolRegistry(names?: string[], opts?: { readOnlyOnly?: boolean }): ToolRuntime[] {
	const wanted = names ? new Set(names.map((name) => name.toLowerCase())) : undefined;
	return allTools
		.filter((tool) => {
			if (opts?.readOnlyOnly === true && !tool.readOnly) return false;
			if (wanted && !wanted.has(tool.name.toLowerCase())) return false;
			return true;
		})
		.map((tool) => ({ tool, declaration: toDeclaration(tool) }));
}

/** Find a built-in tool by name, case-insensitively. */
export function getTool(name: string): Tool | undefined {
	const wanted = name.toLowerCase();
	return allTools.find((tool) => tool.name.toLowerCase() === wanted);
}

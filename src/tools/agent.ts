/**
 * Task — spawn a subagent with an isolated context.
 *
 * The tool's whole value is the boundary: the child gets a composed prompt
 * and a filtered tool set, and only its final report comes back. Everything
 * expensive (searching, reading, dead ends) happens on the child's transcript,
 * not the parent's.
 *
 * The runtime owns execution via `ToolContext.spawnAgent`. When that hook is
 * absent (print-only modes, embedding, tests), the tool fails with an
 * explanation instead of pretending to work.
 */

import type {
	JsonObject,
	SubagentRequest,
	SubagentResult,
	Tool,
	ToolContext,
	ToolResult,
	Usage,
} from "../core/types.ts";
import { EMPTY_USAGE } from "../core/types.ts";
import { findAgentDefinition, loadAgentDefinitions } from "../subagents/definitions.ts";

/** Keeps one runaway child from consuming the parent's whole context. */
const MAX_SUBAGENT_OUTPUT = 30_000;

function errorResult(text: string): ToolResult {
	return { content: [{ type: "text", text }], isError: true };
}

/** Escape the few characters that would break the report's XML-ish wrapper. */
function xmlAttr(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function truncateOutput(output: string): { text: string; truncated: boolean } {
	if (output.length <= MAX_SUBAGENT_OUTPUT) return { text: output, truncated: false };
	const note = `\n\n[Output truncated: showing the first ${MAX_SUBAGENT_OUTPUT} of ${output.length} characters. Re-run with a narrower task if you need the rest.]`;
	return { text: output.slice(0, MAX_SUBAGENT_OUTPUT) + note, truncated: true };
}

export const taskTool: Tool = {
	name: "Task",
	label: "Task",
	description: [
		"Launch a subagent that works in its own context and returns a final report.",
		"The subagent cannot see this conversation, so the prompt must contain the complete task and any context it needs.",
		"Use it for broad searches, independent research, or multi-step work that would otherwise flood this conversation.",
	].join(" "),
	parameters: {
		type: "object",
		properties: {
			description: {
				type: "string",
				description: "Short (3-5 word) description of the task, shown in the UI.",
			},
			prompt: {
				type: "string",
				description:
					"The complete task for the subagent. It has no access to this conversation; include every fact, path, and constraint it needs.",
			},
			subagent_type: {
				type: "string",
				description:
					'Agent definition to run. Defaults to "general-purpose". Built-ins are general-purpose, explore (read-only search), and plan (read-only design).',
			},
			model: {
				type: "string",
				description: "Optional model override for the subagent, e.g. a cheaper model for exploration.",
			},
		},
		required: ["description", "prompt"],
		additionalProperties: false,
	},
	// It runs tools, so it is not read-only; exclusive keeps subagent output
	// from interleaving with edits from the parent.
	readOnly: false,
	concurrency: "exclusive",
	// The child's individual tool calls go through the permission gate.
	requiresPermission: false,
	snippet: "Launch a subagent with isolated context",
	guidelines: [
		"Use Task when a search or side task would put a lot of irrelevant detail into this conversation.",
		"The subagent cannot see this conversation: put all required context in `prompt`.",
		"Use `explore` for read-only searching, `plan` for implementation design, and `general-purpose` for work that needs edits.",
	],
	render: "task",

	validate(args) {
		const description = args.description;
		if (typeof description !== "string" || description.trim().length === 0) {
			throw new Error("`description` must be a non-empty string.");
		}
		const prompt = args.prompt;
		if (typeof prompt !== "string" || prompt.trim().length === 0) {
			throw new Error("`prompt` must be a non-empty string containing the subagent's complete task.");
		}
		if (args.subagent_type !== undefined && typeof args.subagent_type !== "string") {
			throw new Error("`subagent_type` must be a string when provided.");
		}
		if (args.model !== undefined && typeof args.model !== "string") {
			throw new Error("`model` must be a string when provided.");
		}
		return args;
	},

	summarize(args) {
		const description = typeof args.description === "string" ? args.description : "subagent";
		const type = typeof args.subagent_type === "string" ? args.subagent_type : "general-purpose";
		return `${description} (${type})`;
	},

	async execute(args: JsonObject, ctx: ToolContext): Promise<ToolResult> {
		const cwd = ctx.cwd || process.cwd();
		const description =
			typeof args.description === "string" && args.description.trim()
				? args.description.trim()
				: "Subagent task";
		const task = typeof args.prompt === "string" ? args.prompt.trim() : "";

		if (!task) {
			return errorResult("Task requires a non-empty `prompt` describing what the subagent should do.");
		}

		const spawn = ctx.spawnAgent;
		if (!spawn) {
			return errorResult(
				"Subagents are unavailable in this mode: the runtime did not provide a subagent runner. " +
					"Do the work directly with the available tools instead.",
			);
		}

		const requestedType =
			typeof args.subagent_type === "string" && args.subagent_type.trim()
				? args.subagent_type.trim()
				: "general-purpose";
		const definitions = loadAgentDefinitions(cwd);
		const definition = findAgentDefinition(definitions, requestedType);
		if (!definition) {
			const available = definitions.map((entry) => entry.name).join(", ") || "(none)";
			return errorResult(
				`Unknown subagent type "${requestedType}". Available agents: ${available}.`,
			);
		}

		const request: SubagentRequest = {
			description,
			// `prompt` is the task itself. The runtime composes the child's system
			// prompt with buildSubagentPrompt(definition, prompt, cwd) and also
			// seeds the child's first user message from it, so composing here
			// would nest the whole prompt twice.
			prompt: task,
			agentType: definition.name,
		};
		if (definition.tools !== "*") request.allowedTools = [...definition.tools];

		const requestedModel = typeof args.model === "string" ? args.model.trim() : "";
		const model = requestedModel || definition.model;
		if (model) request.model = model;

		ctx.progress?.({
			content: [{ type: "text", text: `Starting ${definition.name} subagent: ${description}` }],
			details: { agent: definition.name },
		});

		let result: SubagentResult;
		try {
			result = await spawn(request);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return errorResult(`Subagent "${definition.name}" failed before returning a report: ${message}`);
		}

		const usage: Usage = result.usage ?? EMPTY_USAGE;
		const turns = Number.isFinite(result.turns) ? result.turns : 0;
		const output = typeof result.output === "string" ? result.output : "";
		const { text: body, truncated } = truncateOutput(output || "(the subagent returned no output)");

		const report = [
			`<subagent-report agent="${xmlAttr(definition.name)}" turns="${turns}">`,
			body,
			"</subagent-report>",
		].join("\n");

		const usageDetails: JsonObject = {
			input: usage.input,
			output: usage.output,
			cacheRead: usage.cacheRead,
			cacheWrite: usage.cacheWrite,
		};
		if (usage.cost !== undefined) usageDetails.cost = usage.cost;

		const details: JsonObject = {
			agent: definition.name,
			description,
			turns,
			truncated,
			usage: usageDetails,
		};
		if (result.isError === true) details.isError = true;

		return {
			content: [{ type: "text", text: report }],
			isError: result.isError === true,
			details,
			usage,
		};
	},
};

/**
 * The Goal tool: close or block the session objective.
 *
 * The round driver only stops when the model says the goal is finished or
 * genuinely blocked (or the round cap is hit). This tool is that signal; it is
 * deliberately not permission-gated — refusing it would trap the loop.
 */

import type { JsonObject, Tool, ToolContext, ToolResult } from "../core/types.ts";

export const goalTool: Tool = {
	name: "Goal",
	label: "Goal",
	description:
		"Close the current session goal: status=\"complete\" when the objective is met, or status=\"blocked\" with a concrete blocker. Use it at the end of a goal round.",
	snippet: 'Goal(status="complete"|"blocked", summary?, blocker?)',
	parameters: {
		type: "object",
		properties: {
			status: { type: "string", enum: ["complete", "blocked"], description: "complete or blocked" },
			summary: { type: "string", description: "One line: what was achieved (complete)" },
			blocker: { type: "string", description: "Why progress cannot continue (blocked)" },
		},
		required: ["status"],
		additionalProperties: false,
	},
	readOnly: false,
	concurrency: "exclusive",
	requiresPermission: false,
	guidelines: ["Only call this when the objective is verified, or when a concrete blocker exists."],
	validate(args: JsonObject) {
		const status = args["status"];
		if (status !== "complete" && status !== "blocked") {
			throw new Error('Goal.status must be "complete" or "blocked".');
		}
		return args;
	},
	async execute(args: JsonObject, ctx: ToolContext): Promise<ToolResult> {
		const status = args["status"];
		if (status !== "complete" && status !== "blocked") {
			return { content: [{ type: "text", text: 'status must be "complete" or "blocked"' }], isError: true };
		}
		const goal = ctx.goal;
		if (goal === undefined || goal.view() === undefined) {
			return { content: [{ type: "text", text: "There is no active goal in this session." }], isError: true };
		}
		const summary = typeof args["summary"] === "string" ? args["summary"].trim() : "";
		const blocker = typeof args["blocker"] === "string" ? args["blocker"].trim() : "";

		if (status === "complete") {
			goal.complete(summary || undefined);
			return {
				content: [{ type: "text", text: `Goal marked complete${summary ? `: ${summary}` : "."}` }],
				details: { status, summary },
			};
		}

		if (blocker === "") {
			return {
				content: [{ type: "text", text: "status=blocked needs a concrete blocker reason." }],
				isError: true,
			};
		}
		goal.block(blocker);
		return {
			content: [{ type: "text", text: `Goal blocked: ${blocker}` }],
			details: { status, blocker },
		};
	},
};

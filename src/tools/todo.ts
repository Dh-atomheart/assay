/**
 * TodoWrite — a session-scoped task list.
 *
 * The list is a plan, not a transcript. It is replaced wholesale on every call
 * (the model sends the complete list), persisted under
 * `.assay/todos/<sessionId>.json` so a resumed session can restore it, and
 * rendered compactly because the model reads the result on every update.
 *
 * Ids are derived from position (`t1`, `t2`, ...) so the UI can diff renders
 * without relying on content text, which changes often.
 */

import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { JsonValue, Tool, ToolContext, ToolResult } from "../core/types.ts";

export type TodoStatus = "pending" | "in_progress" | "completed";

export interface TodoItem {
	id: string;
	content: string;
	status: TodoStatus;
	activeForm: string;
}

const STATUSES: readonly TodoStatus[] = ["pending", "in_progress", "completed"];

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTodoStatus(value: unknown): value is TodoStatus {
	return typeof value === "string" && (STATUSES as readonly string[]).includes(value);
}

/**
 * Validate and normalize model-supplied todos. Throws with a message that
 * tells the model exactly which item is wrong, because the loop turns a
 * thrown error into a recoverable tool result.
 */
function normalizeTodos(input: unknown): TodoItem[] {
	if (!Array.isArray(input)) {
		throw new Error("`todos` must be an array of { content, status, activeForm } objects.");
	}

	const todos = input.map((raw, index): TodoItem => {
		if (!isRecord(raw)) {
			throw new Error(`Todo at index ${index} must be an object.`);
		}

		const content = typeof raw.content === "string" ? raw.content.trim() : "";
		if (!content) {
			throw new Error(`Todo at index ${index} is missing a non-empty \`content\` string.`);
		}

		if (!isTodoStatus(raw.status)) {
			throw new Error(
				`Invalid status at index ${index}: ${JSON.stringify(raw.status)}. Expected one of: ${STATUSES.join(", ")}.`,
			);
		}

		const activeForm = typeof raw.activeForm === "string" ? raw.activeForm.trim() : "";
		if (!activeForm) {
			throw new Error(`Todo at index ${index} is missing a non-empty \`activeForm\` string.`);
		}

		return { id: `t${index + 1}`, content, status: raw.status, activeForm };
	});

	// More than one in-progress item usually means the model is narrating
	// instead of working; reject it so the list stays an honest status.
	const inProgress = todos.filter((todo) => todo.status === "in_progress").length;
	if (inProgress > 1) {
		throw new Error(
			`At most one todo may be "in_progress" (got ${inProgress}). Finish or demote one before starting another.`,
		);
	}

	return todos;
}

/** Keep a hostile session id from escaping the todos directory. */
function safeSessionId(sessionId: string): string {
	const cleaned = sessionId.replace(/[^A-Za-z0-9._-]/g, "_");
	return cleaned || "session";
}

function readTodos(file: string): TodoItem[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(file, "utf8"));
	} catch {
		// Missing or corrupt: treat as an empty list. A broken todo file must
		// never block a run.
		return [];
	}
	if (!Array.isArray(parsed)) return [];

	const todos: TodoItem[] = [];
	for (const raw of parsed) {
		if (!isRecord(raw)) continue;
		const { id, content, status, activeForm } = raw;
		if (typeof id !== "string" || typeof content !== "string" || typeof activeForm !== "string") continue;
		if (!isTodoStatus(status)) continue;
		todos.push({ id, content, status, activeForm });
	}
	return todos;
}

export class TodoStore {
	private readonly file: string;

	/**
	 * `dir` is the directory holding the session's JSON file. The tool passes
	 * `<cwd>/.assay/todos`; tests pass a temp directory.
	 */
	constructor(sessionId: string, dir?: string) {
		const base = dir ?? join(process.cwd(), ".assay", "todos");
		this.file = join(base, `${safeSessionId(sessionId)}.json`);
	}

	/** Absolute path of the backing file (useful for diagnostics and tests). */
	get filePath(): string {
		return this.file;
	}

	list(): TodoItem[] {
		return readTodos(this.file);
	}

	write(items: TodoItem[]): void {
		mkdirSync(dirname(this.file), { recursive: true });
		writeFileSync(this.file, `${JSON.stringify(items, null, 2)}\n`, "utf8");
	}

	clear(): void {
		try {
			unlinkSync(this.file);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "ENOENT") throw error;
		}
	}

	static load(sessionId: string, dir?: string): TodoItem[] {
		return new TodoStore(sessionId, dir).list();
	}
}

function statusMarker(status: TodoStatus): string {
	switch (status) {
		case "completed":
			return "[✓]";
		case "in_progress":
			return "[→]";
		default:
			return "[ ]";
	}
}

function renderTodos(todos: TodoItem[]): string {
	if (todos.length === 0) return "No todos.";
	return todos
		.map((todo, index) => `${statusMarker(todo.status)} ${index + 1}. ${todo.content}`)
		.join("\n");
}

function errorResult(text: string): ToolResult {
	return { content: [{ type: "text", text }], isError: true };
}

export const todoTool: Tool = {
	name: "TodoWrite",
	label: "Update todos",
	description: [
		"Replace the session's todo list. Use it to plan multi-step work and to keep the user informed.",
		"Send the complete list on every call — items omitted from the call are removed.",
		"Keep exactly one item in_progress while working; mark it completed before starting the next.",
	].join(" "),
	parameters: {
		type: "object",
		properties: {
			todos: {
				type: "array",
				description: "The complete todo list, in display order.",
				items: {
					type: "object",
					properties: {
						content: {
							type: "string",
							description: "Imperative description of the task, e.g. \"Write the parser\".",
						},
						status: {
							type: "string",
							enum: ["pending", "in_progress", "completed"],
							description: "Current state of the task.",
						},
						activeForm: {
							type: "string",
							description: "Present-continuous form shown while the task runs, e.g. \"Writing the parser\".",
						},
					},
					required: ["content", "status", "activeForm"],
					additionalProperties: false,
				},
			},
		},
		required: ["todos"],
		additionalProperties: false,
	},
	readOnly: false,
	concurrency: "exclusive",
	snippet: "Track the session's task list",
	guidelines: [
		"Keep the todo list current: mark an item in_progress when you start it and completed when it is done.",
		"Use at most one in_progress item at a time.",
	],

	validate(args) {
		const todos = normalizeTodos(args.todos);
		// The loop treats the validated object as the arguments, so the ids
		// assigned here are exactly what execute() will persist.
		return { todos: todos as unknown as JsonValue };
	},

	summarize(args) {
		const raw = args.todos;
		if (!Array.isArray(raw)) return "Update todos";
		const active = raw.find((item) => isRecord(item) && item.status === "in_progress");
		const content = active && isRecord(active) && typeof active.content === "string" ? active.content : "";
		return content ? `TodoWrite(${content})` : `TodoWrite(${raw.length} items)`;
	},

	async execute(args, ctx: ToolContext): Promise<ToolResult> {
		let todos: TodoItem[];
		try {
			todos = normalizeTodos(args.todos);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return errorResult(`Invalid todos: ${message}`);
		}

		const cwd = ctx.cwd || process.cwd();
		const store = new TodoStore(ctx.sessionId || "session", join(cwd, ".assay", "todos"));

		try {
			store.write(todos);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return errorResult(`Failed to save todos to ${store.filePath}: ${message}`);
		}

		return {
			content: [{ type: "text", text: renderTodos(todos) }],
			details: { todos } as unknown as JsonValue,
		};
	},
};

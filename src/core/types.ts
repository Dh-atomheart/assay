/**
 * Core protocol types for assay.
 *
 * Everything in this file is provider-neutral: messages, content blocks,
 * tool calls, stream events, and the interfaces the agent loop depends on.
 * Providers adapt wire formats to these shapes; tools consume and produce
 * these shapes; the session store persists them.
 *
 * Vocabulary is deliberately small. If a concept needs more than one word
 * in this file, it is probably two concepts.
 */

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

// ---------------------------------------------------------------------------
// Content
// ---------------------------------------------------------------------------

export interface TextBlock {
	type: "text";
	text: string;
}

export interface ThinkingBlock {
	type: "thinking";
	thinking: string;
	/** Provider signature for extended-thinking round trips, when required. */
	signature?: string;
}

export interface ImageBlock {
	type: "image";
	/** Base64 payload, no data-url prefix. */
	data: string;
	mimeType: string;
}

export interface ToolCallBlock {
	type: "toolCall";
	id: string;
	name: string;
	/** Parsed arguments. Providers that stream partial JSON finalize here. */
	arguments: JsonObject;
	/** Raw argument JSON when the provider emitted something unparseable. */
	rawArguments?: string;
}

export type AssistantBlock = TextBlock | ThinkingBlock | ToolCallBlock;
export type UserBlock = TextBlock | ImageBlock;

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

export interface SystemMessage {
	role: "system";
	/**
	 * Named sections, in render order. `preamble` is emitted untagged;
	 * every other section is wrapped in a tag of the same name so a later
	 * update can name the section it replaces.
	 */
	sections: Record<string, string>;
}

export interface UserMessage {
	role: "user";
	content: UserBlock[];
	timestamp: number;
	/** Where this message came from; steering/follow-up/tool-injected messages are marked. */
	source?: "user" | "steering" | "followup" | "system" | "goal";
}

export interface AssistantMessage {
	role: "assistant";
	content: AssistantBlock[];
	model: string;
	provider: string;
	usage: Usage;
	stopReason: StopReason;
	errorMessage?: string;
	timestamp: number;
}

export interface ToolResultMessage {
	role: "tool";
	toolCallId: string;
	toolName: string;
	content: (TextBlock | ImageBlock)[];
	isError: boolean;
	/** Structured payload for renderers; never sent to the model. */
	details?: JsonValue;
	timestamp: number;
}

export type Message = SystemMessage | UserMessage | AssistantMessage | ToolResultMessage;

export type StopReason = "stop" | "length" | "toolUse" | "error" | "aborted";

export interface Usage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	/** Estimated cost in USD when pricing is known. */
	cost?: number;
}

export const EMPTY_USAGE: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

export interface ModelSpec {
	id: string;
	provider: string;
	name?: string;
	contextWindow: number;
	maxOutput: number;
	/** USD per million tokens. */
	pricing?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
	/** Whether the model accepts a native thinking/reasoning parameter. */
	thinking?: "anthropic" | "openai" | "none";
}

// ---------------------------------------------------------------------------
// Streaming
// ---------------------------------------------------------------------------

export type StreamEvent =
	| { type: "start" }
	| { type: "text_delta"; text: string }
	| { type: "thinking_delta"; text: string }
	| { type: "tool_call_start"; id: string; name: string }
	| { type: "tool_call_delta"; id: string; argumentsDelta: string }
	| { type: "tool_call_end"; id: string; arguments: JsonObject; rawArguments?: string }
	| { type: "usage"; usage: Partial<Usage> }
	| { type: "done"; stopReason: StopReason; errorMessage?: string };

export interface ModelRequest {
	model: ModelSpec;
	system: SystemMessage;
	messages: Message[];
	tools: ToolDeclaration[];
	maxTokens: number;
	temperature?: number;
	thinking?: boolean;
	signal?: AbortSignal;
}

/** Wrapper so providers can report transport failures without throwing. */
export interface StreamResult {
	events: AsyncIterable<StreamEvent>;
}

export type StreamFn = (request: ModelRequest) => Promise<StreamResult>;

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

/** JSON Schema subset used for tool parameters. */
export interface JsonSchema {
	type?: string;
	description?: string;
	properties?: Record<string, JsonSchema>;
	required?: string[];
	items?: JsonSchema;
	enum?: JsonValue[];
	additionalProperties?: boolean | JsonSchema;
	default?: JsonValue;
	minimum?: number;
	maximum?: number;
	minLength?: number;
	maxLength?: number;
	anyOf?: JsonSchema[];
}

/**
 * What the model sees. Kept separate from the executable tool so extensions
 * can hide declarations without removing the implementation.
 */
export interface ToolDeclaration {
	name: string;
	description: string;
	parameters: JsonSchema;
}

export interface ToolResult {
	content: (TextBlock | ImageBlock)[];
	isError?: boolean;
	details?: JsonValue;
	/** Incremental usage from a tool that itself calls models (e.g. Task). */
	usage?: Usage;
	/** Hint the loop to stop after this batch when every result agrees. */
	terminate?: boolean;
}

export type ToolUpdate = { content: (TextBlock | ImageBlock)[]; details?: JsonValue };

export interface ToolContext {
	cwd: string;
	signal: AbortSignal;
	/** Session identifier, stable across turns. */
	sessionId: string;
	/** Monotonic turn counter within the run. */
	turn: number;
	/** Ask the user a question mid-tool (plan approval, permission escalation). */
	ask?: (question: AskRequest) => Promise<string>;
	/** Emit a structured progress update to the UI. */
	progress?: (update: ToolUpdate) => void;
	/** Permission gate owned by the runtime. */
	permissions: PermissionGate;
	/** Hook runner owned by the runtime. */
	hooks: HookRunner;
	/** Read-only view of the files this session has touched (for read-before-edit). */
	files: FileTracker;
	/** Spawn a nested agent run (used by the Agent tool). Undefined when unavailable. */
	spawnAgent?: (request: SubagentRequest) => Promise<SubagentResult>;
	/** Abort controller owned by the run, for tools that manage child processes. */
	abort: AbortController;
	/** Environment facts the tool needs and must not re-derive. */
	env: {
		platform: NodeJS.Platform;
		shell: string;
		isGitRepo: boolean;
	};
	/** Skills discovered for this run; the Skill tool loads their bodies on demand. */
	skills?: SkillInfo[];
	/** Current permission mode, for tools that change behaviour in plan mode. */
	mode?: PermissionMode;
	/** Current session goal; lets the model close or block it. */
	goal?: {
		view(): { objective: string; phase: string; roundsStarted: number; maxRounds: number } | undefined;
		complete(summary?: string): void;
		block(blocker: string): void;
	};
}

export interface SkillInfo {
	name: string;
	description: string;
	/** Absolute path to the SKILL.md file. */
	path: string;
	/** Absolute path to the skill's directory. */
	dir: string;
}

export interface AskRequest {
	question: string;
	options?: string[];
	/** Free-form answer allowed even when options exist. */
	allowFreeform?: boolean;
}

export interface FileTracker {
	/** Record that the model has seen a file version. */
	markRead(path: string, meta: { mtimeMs: number; size: number; hash: string }): void;
	/** Returns the recorded version, or undefined if never read. */
	get(path: string): { mtimeMs: number; size: number; hash: string } | undefined;
	/** True when the on-disk file differs from what the model last saw. */
	isStale(path: string): Promise<boolean>;
}

export interface SubagentRequest {
	description: string;
	prompt: string;
	agentType?: string;
	model?: string;
	allowedTools?: string[];
	maxTurns?: number;
}

export interface SubagentResult {
	output: string;
	usage: Usage;
	turns: number;
	isError?: boolean;
}

// ---------------------------------------------------------------------------
// Permissions
// ---------------------------------------------------------------------------

export const PERMISSION_MODES = ["default", "acceptEdits", "review", "auto", "plan", "bypass"] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

/** Accept the old `auto-review` spelling after the mode split. */
export function normalizePermissionMode(value: string): PermissionMode | undefined {
	const trimmed = value.trim();
	if (trimmed === "auto-review" || trimmed === "autoReview" || trimmed === "review") return "review";
	return (PERMISSION_MODES as readonly string[]).includes(trimmed) ? (trimmed as PermissionMode) : undefined;
}

export type PermissionBehavior = "allow" | "deny" | "ask";

export interface PermissionRequest {
	tool: string;
	args: JsonObject;
	cwd: string;
	/** Human-readable summary of what the call will do. */
	summary: string;
	readOnly: boolean;
	/** For bash: the parsed command kind. */
	commandKind?: string;
	/** Why the host is asking, when a reviewer declined to decide. */
	note?: string;
}

export interface PermissionDecision {
	behavior: PermissionBehavior;
	/** Present when denied: shown to the model so it can adapt. */
	reason?: string;
	/** Persist this decision as a rule for the session (e.g. "don't ask again"). */
	remember?: { tool: string; pattern: string };
}

export interface PermissionGate {
	check(request: PermissionRequest): Promise<PermissionDecision>;
	mode: PermissionMode;
}

// ---------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------

export type HookEvent =
	| "SessionStart"
	| "UserPromptSubmit"
	| "PreToolUse"
	| "PostToolUse"
	| "PostToolUseFailure"
	| "PreCompact"
	| "Stop"
	| "SubagentStop"
	| "Notification";

export interface HookPayload {
	event: HookEvent;
	sessionId: string;
	cwd: string;
	/** Event-specific fields (tool_name, tool_input, prompt, reason...). */
	data: JsonObject;
}

export interface HookOutcome {
	/** Blocking decisions. */
	block?: boolean;
	reason?: string;
	/** Replacement content (e.g. rewritten prompt, extra context). */
	replacement?: string;
	/** Additional context injected as a system note. */
	context?: string;
}

export interface HookRunner {
	run(payload: HookPayload): Promise<HookOutcome>;
	has(event: HookEvent): boolean;
}

// ---------------------------------------------------------------------------
// Loop events
// ---------------------------------------------------------------------------

export type AgentEvent =
	| { type: "agent_start" }
	| { type: "turn_start"; turn: number }
	| { type: "message_start"; message: Message }
	| { type: "message_update"; delta: StreamEvent; message: AssistantMessage }
	| { type: "message_end"; message: Message }
	| { type: "tool_start"; toolCallId: string; name: string; arguments: JsonObject; summary: string }
	| { type: "tool_update"; toolCallId: string; name: string; update: ToolUpdate }
	| { type: "tool_end"; toolCallId: string; name: string; result: ToolResult; isError: boolean; durationMs: number }
	| { type: "compaction_start" }
	| { type: "compaction_end"; summary: string; removed: number; kept: number }
	| { type: "turn_end"; message: AssistantMessage; toolResults: ToolResultMessage[] }
	| { type: "agent_end"; messages: Message[]; usage: Usage; turns: number; output?: string };

export type AgentEventSink = (event: AgentEvent) => void | Promise<void>;

// ---------------------------------------------------------------------------
// Tool definition (executable)
// ---------------------------------------------------------------------------

export interface Tool {
	name: string;
	/** One-line label for UI surfaces. */
	label: string;
	description: string;
	parameters: JsonSchema;
	/** Read-only tools may run concurrently and in plan mode. */
	readOnly: boolean;
	/** `exclusive` tools serialize against every other call in the batch. */
	concurrency?: "parallel" | "exclusive";
	/** False for internal tools the user cannot deny (e.g. Task status). */
	requiresPermission?: boolean;
	/** One-line hint shown in the system prompt tool list. */
	snippet: string;
	/** Bullets appended to the system prompt's rules section. */
	guidelines?: string[];
	/** Validate/normalize parsed arguments before execution. Throw on invalid input. */
	validate?: (args: JsonObject, ctx: { cwd: string }) => JsonObject;
	/** Human summary used in permission prompts and transcripts. */
	summarize?: (args: JsonObject, ctx: { cwd: string }) => string;
	execute(args: JsonObject, ctx: ToolContext): Promise<ToolResult> | AsyncGenerator<ToolUpdate, ToolResult>;
	/** Optional custom renderer key for the TUI; falls back to generic rendering. */
	render?: "read" | "edit" | "write" | "bash" | "search" | "task" | "none";
}

export interface ToolRuntime {
	tool: Tool;
	/** Declaration shown to the model (may be narrowed by the loadout). */
	declaration: ToolDeclaration;
}

// ---------------------------------------------------------------------------
// Loop configuration
// ---------------------------------------------------------------------------

export interface MessageQueue {
	/** Messages typed while the current turn is streaming. */
	drainSteering(): Message[];
	/** Messages queued after the agent would have stopped. */
	drainFollowUp(): Message[];
}

export interface LoopOptions {
	model: ModelSpec;
	system: SystemMessage;
	/** Working directory used for tool validation and summaries. */
	cwd: string;
	messages: Message[];
	/** Historical transcript; grows in place. */
	tools: ToolRuntime[];
	stream: StreamFn;
	queue?: MessageQueue;
	signal?: AbortSignal;
	maxTurns?: number;
	maxTokens?: number;
	temperature?: number;
	thinking?: boolean;
	/** Called before each model request; may rewrite the transcript (compaction). */
	prepare?: (state: LoopState) => Promise<LoopState | void> | LoopState | void;
	/** Per-turn decision point after tool results are appended. */
	afterTurn?: (state: LoopState) => Promise<"continue" | "end" | void> | "continue" | "end" | void;
	/** Tool execution hooks (permission checks, hook events). */
	beforeToolCall?: (call: ToolCallBlock, tool: Tool, args: JsonObject, state: LoopState) => Promise<{ block?: boolean; reason?: string } | void>;
	afterToolCall?: (call: ToolCallBlock, tool: Tool, result: ToolResult, state: LoopState) => Promise<ToolResult | void> | ToolResult | void;
	contextFactory?: (state: LoopState) => Promise<ToolContext>;
}

export interface LoopState {
	messages: Message[];
	turn: number;
	model: ModelSpec;
	usage: Usage;
	aborted: boolean;
}

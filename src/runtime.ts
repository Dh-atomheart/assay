/**
 * The runtime is where the kernel meets the world.
 *
 * It owns one conversation: provider, session file, permission gate, hooks,
 * file tracker, skills, and the queue. `submit()` runs one user message to
 * completion. Everything the loop needs from outside is injected here, so the
 * loop itself stays testable without a filesystem or a terminal.
 */

import { join } from "node:path";
import process from "node:process";
import { AgentLoop } from "./core/loop.ts";
import { buildSystemPrompt } from "./core/context.ts";
import { compactConversation, contextUsage } from "./core/compaction.ts";
import { generateSessionTitle } from "./session/title.ts";
import { MessageQueue, type QueuedMessage, type QueuePriority } from "./core/queue.ts";
import {
	canRunRound,
	createGoal,
	DEFAULT_GOAL_ROUNDS,
	goalRoundPrompt,
	type GoalState,
} from "./goal/index.ts";
import type {
	AgentEvent,
	AgentEventSink,
	AskRequest,
	AssistantMessage,
	FileTracker,
	JsonObject,
	Message,
	ModelSpec,
	PermissionMode,
	PermissionRequest,
	StreamFn,
	SubagentRequest,
	SubagentResult,
	SystemMessage,
	ToolContext,
	ToolResultMessage,
	Usage,
	UserMessage,
} from "./core/types.ts";
import { EMPTY_USAGE } from "./core/types.ts";
import { computeCost, resolveModel } from "./provider/index.ts";
import type { Provider } from "./provider/types.ts";
import { createToolRegistry } from "./tools/registry.ts";
import { createFileTracker } from "./tools/files.ts";
import { TodoStore } from "./tools/todo.ts";
import { createModelReviewer, createPermissionGate } from "./permissions/index.ts";
import type { ReviewInput, ReviewVerdict } from "./permissions/index.ts";
import { createHookRunner } from "./hooks/index.ts";
import { loadSettings, projectTrust } from "./config/index.ts";
import type { AssaySettings } from "./config/index.ts";
import { SessionStore } from "./session/index.ts";
import { discoverSkills } from "./skills/index.ts";
import { loadProjectMemory } from "./memory/index.ts";
import { buildSubagentPrompt, loadAgentDefinitions } from "./subagents/index.ts";
import { detectShell } from "./util/shell.ts";
import { createId } from "./util/ids.ts";
import { gitInfo } from "./util/git.ts";
import type { GitInfo } from "./util/git.ts";
import type { SkillInfo } from "./core/types.ts";

export interface RuntimeDeps {
	cwd: string;
	renderer: {
		handle(event: AgentEvent): void;
		info?(text: string): void;
		warn?(text: string): void;
	};
	/** Ask the user to approve a permission request. */
	ask: (request: PermissionRequest, rule?: string) => Promise<boolean>;
	/** Ask the user a free-form question (used by tools that need a decision). */
	askQuestion?: (request: AskRequest) => Promise<string>;
	settings?: AssaySettings;
	modelSpec?: string;
	mode?: PermissionMode;
	session?: SessionStore;
	maxTurns?: number;
	allowSubagents?: boolean;
	/** Extra observer, e.g. JSON output mode. */
	onEvent?: (event: AgentEvent) => void;
}

export interface SubmitResult {
	text: string;
	usage: Usage;
	turns: number;
	error?: string;
}

const DEFAULT_MAX_TURNS = 256;
const SUBAGENT_MAX_TURNS = 30;

export class AssayRuntime {
	readonly cwd: string;
	readonly session: SessionStore;
	readonly skills: SkillInfo[];
	private deps: RuntimeDeps;
	private provider: Provider;
	private model: ModelSpec;
	private settings: AssaySettings;
	private mode: PermissionMode;
	private files: FileTracker;
	private gate: ReturnType<typeof createPermissionGate>;
	private hooks: ReturnType<typeof createHookRunner>;
	private todos: TodoStore;
	private transcript: Message[];
	private controller: AbortController | undefined;
	private totalUsage: Usage = { ...EMPTY_USAGE };
	private memoryText: string;
	private lastError: string | undefined;
	private git: GitInfo = { isRepo: false };
	private queued = new MessageQueue();
	/** Model-backed approver for `auto` mode. */
	private reviewer: (input: ReviewInput) => Promise<ReviewVerdict>;
	/** System prompt cached for token estimation; rebuilding it runs git. */
	private estimateSystem: { key: string; system: SystemMessage } | null = null;
	private goalState: GoalState | undefined;
	private titleAttempts = 0;
	private titleCost = 0;
	private titleInFlight: Promise<string | undefined> | null = null;
	/** Process-local: a goal loaded from disk is disarmed until a human resumes. */
	private goalArmed = false;

	private constructor(deps: RuntimeDeps) {
		this.deps = deps;
		this.cwd = deps.cwd;
		this.settings = deps.settings ?? loadSettings(deps.cwd).settings;
		// Explicit flag beats the environment, which beats the settings file.
		const resolved = resolveModel(deps.modelSpec ?? process.env.ASSAY_MODEL ?? this.settings.model);
		this.provider = resolved.provider;
		this.model = resolved.model;
		this.mode = deps.mode ?? this.settings.permissions?.mode ?? "default";

		this.session = deps.session ?? SessionStore.create(deps.cwd);
		this.transcript = this.session.messages();

		this.reviewer = createModelReviewer({
			stream: this.provider.stream.bind(this.provider) as StreamFn,
			model: this.model,
			cwd: this.cwd,
			taskText: () => this.lastUserTaskText(),
			onUsage: (usage) => {
				this.totalUsage.input += usage.input ?? 0;
				this.totalUsage.output += usage.output ?? 0;
				this.totalUsage.cacheRead += usage.cacheRead ?? 0;
				this.totalUsage.cacheWrite += usage.cacheWrite ?? 0;
			},
		});

		this.files = createFileTracker();
		this.skills = discoverSkills(deps.cwd);
		this.memoryText = loadProjectMemory(deps.cwd).text;
		this.goalState = this.session.goal();

		this.hooks = createHookRunner({
			hooks: this.settings.hooks ?? {},
			cwd: this.cwd,
			sessionId: this.session.id,
			trusted: projectTrust(this.cwd).trusted,
		});

		this.gate = createPermissionGate({
			mode: this.mode,
			allow: this.settings.permissions?.allow,
			deny: this.settings.permissions?.deny,
			ask: this.settings.permissions?.ask,
			cwd: this.cwd,
			sessionId: this.session.id,
			askPrompt: deps.ask,
			autoReview: (request) =>
				this.reviewer({ tool: request.tool, args: request.args, summary: request.summary }),
		});

		this.todos = new TodoStore(this.session.id, join(this.cwd, ".assay", "todos"));
	}

	static async create(deps: RuntimeDeps): Promise<AssayRuntime> {
		const runtime = new AssayRuntime(deps);
		runtime.git = await gitInfo(deps.cwd);
		return runtime;
	}

	/** Queue a message typed while a turn is streaming. */
	/** Queue a message typed while a run is active; returns its queue id. */
	queueSteering(text: string, priority: QueuePriority = "next"): string {
		return this.queued.enqueue(text.trim(), priority).id;
	}

	/** Queue a message for after the current task finishes (Ctrl+T / `/later`). */
	queueFollowUp(text: string): string {
		return this.queued.enqueue(text.trim(), "later").id;
	}

	/** Pending steering messages in delivery order (not follow-ups). */
	steeringMessages(): string[] {
		return this.queued
			.list()
			.filter((item) => item.priority !== "later")
			.map((item) => item.text);
	}

	/** Pending after-task messages in delivery order. */
	followUpMessages(): string[] {
		return this.queued
			.list()
			.filter((item) => item.priority === "later")
			.map((item) => item.text);
	}

	hasFollowUps(): boolean {
		return this.queued.list().some((item) => item.priority === "later");
	}

	/** Remove and return the oldest after-task message. */
	takeNextFollowUp(): QueuedMessage | undefined {
		const item = this.queued.list().find((entry) => entry.priority === "later");
		return item === undefined ? undefined : this.queued.remove(item.id);
	}

	queuedMessages(): QueuedMessage[] {
		return this.queued.list();
	}

	removeQueued(position: number): QueuedMessage | undefined {
		return this.queued.removeAt(position);
	}

	/** Drop everything queued; returns how many messages were discarded. */
	clearSteering(): number {
		return this.queued.clear();
	}

	private drainSteering(): UserMessage[] {
		return this.queued.drainOf(["now", "next"]).map((item) => ({
			role: "user",
			content: [{ type: "text", text: item.text }],
			source: "steering",
			timestamp: item.createdAt,
		}));
	}

	// -------------------------------------------------------------------------
	// Conversation
	// -------------------------------------------------------------------------

	async submit(input: string, opts: { source?: "user" | "followup" | "goal" } = {}): Promise<SubmitResult> {
		const text = input.trim();
		if (!text) return { text: "", usage: { ...EMPTY_USAGE }, turns: 0 };

		const promptHook = await this.hooks.run({
			event: "UserPromptSubmit",
			sessionId: this.session.id,
			cwd: this.cwd,
			data: { prompt: text },
		});
		if (promptHook.block) {
			this.deps.renderer.handle({ type: "agent_end", messages: [], usage: { ...EMPTY_USAGE }, turns: 0 });
			return { text: "", usage: { ...EMPTY_USAGE }, turns: 0, error: promptHook.reason ?? "Prompt blocked by hook." };
		}
		if (promptHook.context) this.deps.renderer.info?.(promptHook.context);
		const prompt = promptHook.replacement ?? text;

		const message: UserMessage = {
			role: "user",
			content: [{ type: "text", text: prompt }],
			timestamp: Date.now(),
			source: opts.source ?? "user",
		};
		const known = new Set<Message>(this.transcript);
		this.appendMessage(message);
		// No provisional meta title: the first message is already the derived
		// fallback, and writing it as explicit would block the title model.

		await this.maybeCompact();

		const result = await this.runLoop();
		this.lastError = result.error;
		const limit = this.deps.maxTurns ?? DEFAULT_MAX_TURNS;
		if (result.turns >= limit && result.error === undefined) {
			this.deps.renderer.info?.(
				`stopped after ${result.turns} turns (limit ${limit}); send "continue" to keep going`,
			);
		}

		// Persist by identity: compaction replaces the array, so indices lie.
		for (const item of this.transcript) {
			if (!known.has(item)) this.session.appendMessage(item);
		}

		return result;
	}

	private async runLoop(): Promise<SubmitResult> {
		const controller = new AbortController();
		this.controller = controller;
		const runStart = this.transcript.length;

		const tools = createToolRegistry(undefined, { readOnlyOnly: this.mode === "plan" });
		const system = this.buildSystem(tools);
		let compactionAttempted = false;

		const emit: AgentEventSink = (event) => {
			// Price the run before it reaches the UI: the loop only knows token
			// counts, and the footer must show a number (or n/a), not $0.000.
			const outgoing: AgentEvent =
				event.type === "agent_end"
					? { ...event, usage: { ...event.usage, cost: this.costOf(this.transcript.slice(runStart)) } }
					: event;
			this.deps.renderer.handle(outgoing);
			this.deps.onEvent?.(outgoing);
		};

		let turn = 0;
		const loop: AgentLoop = new AgentLoop(
			{
				model: this.model,
				system,
				cwd: this.cwd,
				messages: this.transcript,
				tools,
				stream: this.provider.stream.bind(this.provider) as StreamFn,
				signal: controller.signal,
				maxTurns: this.deps.maxTurns ?? DEFAULT_MAX_TURNS,
				queue: {
					drainSteering: () => this.drainSteering(),
					drainFollowUp: () => [],
				},
				contextFactory: async (): Promise<ToolContext> => this.makeToolContext(controller, turn),
				beforeToolCall: async (call, tool, args) => this.beforeTool(call.name, tool, args),
				afterToolCall: async (call, _tool, result) => {
					const hook = await this.hooks.run({
						event: result.isError ? "PostToolUseFailure" : "PostToolUse",
						sessionId: this.session.id,
						cwd: this.cwd,
						data: { tool_name: call.name, tool_input: call.arguments, tool_response: summarizeResult(result.content) },
					});
					if (hook.context) this.deps.renderer.info?.(hook.context);
					if (hook.block) {
						return {
							...result,
							content: [
								...result.content,
								{ type: "text", text: `
[hook] ${hook.reason ?? "PostToolUse hook reported a problem."}` },
							],
							isError: result.isError === true,
						};
					}
					return result;
				},
				prepare: async (state) => {
					turn = state.turn;
					this.transcript = state.messages;
					if (!compactionAttempted) {
						const usage = contextUsage(state.messages, system, this.model);
						const threshold = this.settings.context?.compactAt ?? 0.8;
						if (usage.ratio >= threshold) {
							compactionAttempted = true;
							await emit({ type: "compaction_start" });
							const compacted = await compactConversation({
								messages: state.messages,
								system,
								model: this.model,
								stream: this.provider.stream.bind(this.provider) as StreamFn,
								signal: controller.signal,
							});
							if (compacted.summary) {
								const summaryMessage: Message = {
									role: "user",
									content: [
										{
											type: "text",
											text: `This session continues from a compacted transcript.\n\n<summary>\n${compacted.summary}\n</summary>\n\nContinue from where the work stopped. Do not repeat completed work.`,
										},
									],
									timestamp: Date.now(),
									source: "system",
								};
								state.messages = [summaryMessage, ...compacted.kept];
								this.transcript = state.messages;
								this.session.append({
									type: "compaction",
									data: { summary: compacted.summary, kept: compacted.kept.length },
								});
								await emit({
									type: "compaction_end",
									summary: compacted.summary,
									removed: compacted.kept.length ? usage.tokens - compacted.kept.length : usage.tokens,
									kept: compacted.kept.length,
								});
							}
						}
					}
					return { ...state, messages: this.transcript };
				},
			},
			emit,
		);

		let result = await loop.run();
		this.transcript = result.state.messages;

		// A Stop hook may refuse the finish (a failing build, an uncommitted
		// tree). Treat its reason as one more instruction, bounded so a broken
		// hook cannot trap the session in a loop.
		for (let attempt = 0; attempt < 2; attempt += 1) {
			const last = lastAssistantText(this.transcript);
			const stopHook = await this.hooks.run({
				event: "Stop",
				sessionId: this.session.id,
				cwd: this.cwd,
				data: { response: last.slice(0, 4000) },
			});
			if (!stopHook.block) {
				if (stopHook.context) this.deps.renderer.info?.(stopHook.context);
				break;
			}
			const note: UserMessage = {
				role: "user",
				content: [{ type: "text", text: `A Stop hook refused to finish the task: ${stopHook.reason ?? "unspecified reason"}. Address it, then finish.` }],
				timestamp: Date.now(),
				source: "system",
			};
			this.transcript.push(note);
			this.deps.renderer.warn?.(note.content[0]?.type === "text" ? note.content[0].text : "");
			const retry = new AgentLoop(
				{
					model: this.model,
					system,
					cwd: this.cwd,
					messages: this.transcript,
					tools: createToolRegistry(undefined, { readOnlyOnly: this.mode === "plan" }),
					stream: this.provider.stream.bind(this.provider) as StreamFn,
					signal: controller.signal,
					maxTurns: 12,
					beforeToolCall: async (call, tool, args) => this.beforeTool(call.name, tool, args),
					contextFactory: async (): Promise<ToolContext> => this.makeToolContext(controller, turn),
				},
				emit,
			);
			result = await retry.run();
			this.transcript = result.state.messages;
		}
		this.controller = undefined;

		let text = "";
		let error: string | undefined;
		for (let index = this.transcript.length - 1; index >= runStart; index -= 1) {
			const message = this.transcript[index]!;
			if (message.role === "assistant") {
				if (message.stopReason === "error") error = message.errorMessage ?? "Model error";
				if (!text) text = textOf(message);
				if (text) break;
			}
		}

		this.totalUsage = addUsage(this.totalUsage, result.state.usage);
		// Price this run only: a resumed session must not re-bill older turns.
		const runMessages = this.transcript.slice(runStart);
		const usage = { ...result.state.usage, cost: this.costOf(runMessages) };

		return { text, usage, turns: result.state.turn, error };
	}

	abort(): void {
		this.controller?.abort();
	}

	// -------------------------------------------------------------------------
	// Settings that change mid-session
	// -------------------------------------------------------------------------

	setMode(mode: PermissionMode): void {
		this.mode = mode;
		this.gate.setMode(mode);
		this.session.setMode(mode);
	}

	getMode(): PermissionMode {
		return this.mode;
	}

	setModel(spec: string): ModelSpec {
		const resolved = resolveModel(spec);
		this.provider = resolved.provider;
		this.model = resolved.model;
		this.session.setModel(`${resolved.model.provider}:${resolved.model.id}`);
		return this.model;
	}

	getModel(): ModelSpec {
		return this.model;
	}

	usage(): Usage {
		const base = this.costOf(this.transcript);
		const cost =
			base === undefined
				? this.titleCost > 0
					? this.titleCost
					: undefined
				: base + this.titleCost;
		return { ...this.totalUsage, cost };
	}

	// -------------------------------------------------------------------------
	// Session title
	// -------------------------------------------------------------------------

	/**
	 * Ask the configured model for a short session title once the first
	 * exchange exists. Cheap, capped output, two attempts, and the first user
	 * message remains the fallback if it fails.
	 */
	async ensureSessionTitle(): Promise<string | undefined> {
		if (this.session.hasExplicitTitle()) return this.session.title();
		if (this.titleAttempts >= 2) return undefined;
		if (this.titleInFlight !== null) return this.titleInFlight;

		const firstUser = this.transcript.find(
			(message) => message.role === "user" && message.source !== "system" && message.source !== "goal",
		);
		const firstAssistant = this.transcript.find(
			(message) => message.role === "assistant" && messageText(message).trim().length > 0,
		);
		if (firstUser === undefined || firstAssistant === undefined) return undefined;
		const userText = messageText(firstUser).trim();
		const assistantText = messageText(firstAssistant).trim();
		if (userText === "" || assistantText === "") return undefined;

		this.titleAttempts += 1;
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 10_000);
		this.titleInFlight = generateSessionTitle({
			stream: this.provider.stream.bind(this.provider) as StreamFn,
			model: this.model,
			userText,
			assistantText,
			signal: controller.signal,
			onUsage: (usage) => {
				this.totalUsage = addUsage(this.totalUsage, usage);
				const cost = computeCost(this.model, usage);
				if (cost !== undefined) this.titleCost += cost;
			},
		})
			.then((title) => {
				if (title !== undefined) this.session.setTitle(title);
				return title;
			})
			.catch(() => undefined)
			.finally(() => {
				clearTimeout(timer);
				this.titleInFlight = null;
			});
		return this.titleInFlight;
	}

	// -------------------------------------------------------------------------
	// Goal
	// -------------------------------------------------------------------------

	goalView(): GoalState | undefined {
		return this.goalState;
	}

	goalIsArmed(): boolean {
		return this.goalArmed;
	}

	startGoal(objective: string, maxRounds = DEFAULT_GOAL_ROUNDS): GoalState {
		const goal = createGoal(objective, maxRounds);
		this.persistGoal(goal);
		this.session.setTitle(goal.objective.slice(0, 80));
		this.goalArmed = true;
		return goal;
	}

	resumeGoal(): boolean {
		const goal = this.goalState;
		if (goal === undefined) return false;
		if (goal.phase === "complete") return false;
		if (goal.roundsStarted >= goal.maxRounds) return false;
		this.persistGoal({ ...goal, phase: "active", blocker: undefined });
		this.goalArmed = true;
		return true;
	}

	pauseGoal(): void {
		if (this.goalState === undefined) return;
		this.goalArmed = false;
		if (this.goalState.phase === "active") this.persistGoal({ ...this.goalState, phase: "paused" });
	}

	disarmGoal(): void {
		this.goalArmed = false;
	}

	completeGoal(summary?: string): void {
		if (this.goalState === undefined) return;
		this.goalArmed = false;
		this.persistGoal({
			...this.goalState,
			phase: "complete",
			summary: summary?.trim() || this.goalState.summary,
		});
	}

	blockGoal(blocker: string): void {
		if (this.goalState === undefined) return;
		this.goalArmed = false;
		this.persistGoal({ ...this.goalState, phase: "blocked", blocker });
	}

	clearGoal(): void {
		if (this.goalState === undefined) return;
		this.goalArmed = false;
		this.goalState = undefined;
	}

	/** Reserve the next round; returns the prompt to send, or undefined to stop. */
	nextGoalRound(): { prompt: string; round: number; max: number } | undefined {
		const goal = this.goalState;
		if (goal === undefined || !canRunRound(goal, this.goalArmed)) {
			if (goal !== undefined && goal.phase === "active" && goal.roundsStarted >= goal.maxRounds) {
				this.blockGoal(`round-limit: ${goal.maxRounds} rounds used`);
			}
			return undefined;
		}
		const prompt = goalRoundPrompt(goal);
		const round = goal.roundsStarted + 1;
		this.persistGoal({ ...goal, roundsStarted: round });
		return { prompt, round, max: goal.maxRounds };
	}

	private persistGoal(goal: GoalState): void {
		const next = { ...goal, revision: goal.revision + 1, updatedAt: Date.now() };
		this.goalState = next;
		this.session.setGoal(next);
	}

	contextInfo(): { tokens: number; ratio: number; window: number } {
		// The system prompt only changes with mode, model, or project files, and
		// rebuilding it spawns git. Token accounting runs on every transcript
		// change, so keep the prompt and measure only the messages.
		const tools = createToolRegistry(undefined, { readOnlyOnly: this.mode === "plan" });
		const key = `${this.mode}|${this.model.provider}:${this.model.id}|${tools.length}`;
		if (this.estimateSystem?.key !== key) {
			this.estimateSystem = { key, system: this.buildSystem(tools) };
		}
		const usage = contextUsage(this.transcript, this.estimateSystem.system, this.model);
		return { ...usage, window: this.model.contextWindow };
	}

	todosSnapshot() {
		return this.todos.list();
	}

	getMessages(): readonly Message[] {
		return this.transcript;
	}

	getLastError(): string | undefined {
		return this.lastError;
	}

	async compact(customInstructions?: string): Promise<number> {
		const system = this.buildSystem(createToolRegistry(undefined, { readOnlyOnly: false }));
		const before = this.transcript.length;
		const compacted = await compactConversation({
			messages: this.transcript,
			system,
			model: this.model,
			stream: this.provider.stream.bind(this.provider) as StreamFn,
			customInstructions,
		});
		if (!compacted.summary) return 0;
		const summaryMessage: Message = {
			role: "user",
			content: [
				{
					type: "text",
					text: `This session continues from a compacted transcript.\n\n<summary>\n${compacted.summary}\n</summary>`,
				},
			],
			timestamp: Date.now(),
			source: "system",
		};
		this.transcript = [summaryMessage, ...compacted.kept];
		this.session.append({ type: "compaction", data: { summary: compacted.summary, kept: compacted.kept.length } });
		return before - this.transcript.length;
	}

	// -------------------------------------------------------------------------
	// Wiring
	// -------------------------------------------------------------------------

	/**
	 * The user's most recent request, for the auto reviewer.
	 *
	 * Only user-authored text qualifies. Tool results, file contents and
	 * assistant output are data; a reviewer that treated them as instructions
	 * would let a README approve its own deletion.
	 */
	private lastUserTaskText(): string {
		// The reviewer needs the thread of the task, not only the last line: a
		// follow-up like "继续" carries no authorization on its own, and judging
		// each write against it would reject the whole run.
		const picked: string[] = [];
		for (let index = this.transcript.length - 1; index >= 0 && picked.length < 4; index -= 1) {
			const message = this.transcript[index];
			if (message === undefined || message.role !== "user" || message.source === "system") continue;
			const text = message.content
				.filter((block) => block.type === "text")
				.map((block) => (block.type === "text" ? block.text : ""))
				.join(" ")
				.replace(/\s+/g, " ")
				.trim();
			if (text.length > 0) picked.push(text.slice(0, 600));
		}
		return picked.reverse().join("\n---\n").slice(0, 1500);
	}

	private async maybeCompact(): Promise<void> {
		const threshold = this.settings.context?.compactAt ?? 0.8;
		const system = this.buildSystem(createToolRegistry(undefined, { readOnlyOnly: false }));
		const usage = contextUsage(this.transcript, system, this.model);
		if (usage.ratio < threshold) return;

		const compacted = await compactConversation({
			messages: this.transcript,
			system,
			model: this.model,
			stream: this.provider.stream.bind(this.provider) as StreamFn,
		});
		if (!compacted.summary) return;

		const summaryMessage: Message = {
			role: "user",
			content: [
				{
					type: "text",
					text: `This session continues from a compacted transcript.\n\n<summary>\n${compacted.summary}\n</summary>\n\nContinue from where the work stopped. Do not repeat completed work.`,
				},
			],
			timestamp: Date.now(),
			source: "system",
		};
		this.transcript = [summaryMessage, ...compacted.kept];
		this.session.append({ type: "compaction", data: { summary: compacted.summary, kept: compacted.kept.length } });
		this.deps.renderer.handle({ type: "compaction_end", summary: compacted.summary, removed: 0, kept: compacted.kept.length });
	}

	private buildSystem(tools: ReturnType<typeof createToolRegistry>): SystemMessage {
		const system = buildSystemPrompt({
			cwd: this.cwd,
			model: this.model,
			tools,
			skills: this.skills,
			mode: this.mode,
			memory: this.memoryText,
			appVersion: "0.1.0",
		});
		if (this.goalState !== undefined) {
			const goal = this.goalState;
			system.sections["goal"] =
				`Session goal (${goal.phase}, round ${goal.roundsStarted}/${goal.maxRounds}): ${goal.objective}
` +
				'Close it with the Goal tool: status="complete" when verified, status="blocked" with a concrete blocker.';
		}
		if (this.mode === "plan") {
			system.sections["plan-mode"] =
				"You are in PLAN MODE. Only read-only tools are available. Do not propose edits as if you had run them. " +
				"Investigate until you understand the task, then answer with a concrete, ordered plan: files to change, the exact edits, risks, and how to verify. " +
				"The user will switch to a writing mode to execute it.";
		}
		return system;
	}

	private async makeToolContext(controller: AbortController, turn: number): Promise<ToolContext> {
		return {
			cwd: this.cwd,
			signal: controller.signal,
			sessionId: this.session.id,
			turn,
			abort: controller,
			permissions: this.gate,
			hooks: this.hooks,
			files: this.files,
			skills: this.skills,
			mode: this.mode,
			ask: this.deps.askQuestion,
			env: {
				platform: process.platform,
				shell: detectShell().command,
				isGitRepo: this.git.isRepo,
			},
			spawnAgent: this.deps.allowSubagents === false ? undefined : (request) => this.runSubagent(request, controller),
			goal: {
				view: () => {
					const goal = this.goalState;
					if (goal === undefined) return undefined;
					return {
						objective: goal.objective,
						phase: goal.phase,
						roundsStarted: goal.roundsStarted,
						maxRounds: goal.maxRounds,
					};
				},
				complete: (summary?: string) => this.completeGoal(summary),
				block: (blocker: string) => this.blockGoal(blocker),
			},
		};
	}

	private async beforeTool(name: string, tool: { readOnly: boolean; requiresPermission?: boolean }, args: JsonObject) {
		const preHook = await this.hooks.run({
			event: "PreToolUse",
			sessionId: this.session.id,
			cwd: this.cwd,
			data: { tool_name: name, tool_input: args },
		});
		if (preHook.block) return { block: true, reason: preHook.reason ?? `Blocked by PreToolUse hook.` };

		if (tool.requiresPermission === false) return;
		if (this.mode === "plan" && !tool.readOnly) {
			return {
				block: true,
				reason:
					"Plan mode is active: this tool cannot modify the workspace. Finish investigating, then present a plan. " +
					"The user can switch modes with /mode default.",
			};
		}

		const request: PermissionRequest = {
			tool: name,
			args,
			cwd: this.cwd,
			summary: `${name}(${Object.values(args).find((value) => typeof value === "string") ?? ""})`,
			readOnly: tool.readOnly,
		};
		const decision = await this.gate.check(request);
		if (decision.behavior === "deny") return { block: true, reason: decision.reason ?? "Denied by permission rules." };
		return;
	}

	// -------------------------------------------------------------------------
	// Subagents
	// -------------------------------------------------------------------------

	private async runSubagent(request: SubagentRequest, parent: AbortController): Promise<SubagentResult> {
		const definitions = loadAgentDefinitions(this.cwd);
		const definition =
			definitions.find((candidate) => candidate.name === (request.agentType ?? "general-purpose")) ??
			definitions.find((candidate) => candidate.name === "general-purpose") ??
			definitions[0];

		if (!definition) {
			return { output: "No agent definitions available.", usage: { ...EMPTY_USAGE }, turns: 0, isError: true };
		}

		const childModel = request.model
			? resolveModel(request.model).model
			: definition.model
				? resolveModel(definition.model).model
				: this.model;
		const definitionTools = definition.tools === "*" ? undefined : definition.tools;
		const requestedTools = request.allowedTools?.filter((name) => name !== "Task");
		const allowed =
			definitionTools === undefined
				? requestedTools
				: requestedTools === undefined
					? definitionTools.filter((name) => name !== "Task")
					: definitionTools.filter((name) => requestedTools.includes(name));
		const tools = createToolRegistry(allowed, { readOnlyOnly: this.mode === "plan" })
			.filter((runtime) => runtime.tool.name !== "Task");

		const system = buildSystemPrompt({
			cwd: this.cwd,
			model: childModel,
			tools,
			skills: this.skills,
			mode: this.mode,
			memory: "",
		});
		system.sections["preamble"] = buildSubagentPrompt(definition, request.prompt, this.cwd);
		delete system.sections["rules"];

		const childAbort = new AbortController();
		const onAbort = () => childAbort.abort();
		parent.signal.addEventListener("abort", onAbort, { once: true });

		const childTranscript: Message[] = [
			{ role: "user", content: [{ type: "text", text: request.prompt }], timestamp: Date.now(), source: "user" },
		];
		const childFiles = createFileTracker();
		const childSessionId = createId("sub");

		let childTurn = 0;
		const loop: AgentLoop = new AgentLoop(
			{
				model: childModel,
				system,
				cwd: this.cwd,
				messages: childTranscript,
				tools,
				stream: this.provider.stream.bind(this.provider) as StreamFn,
				signal: childAbort.signal,
				maxTurns: request.maxTurns ?? SUBAGENT_MAX_TURNS,
				beforeToolCall: async (call, tool, args) => this.beforeTool(call.name, tool, args),
				prepare: async (state) => {
					childTurn = state.turn;
					return state;
				},
				contextFactory: async (): Promise<ToolContext> =>
					({
						cwd: this.cwd,
						signal: childAbort.signal,
						sessionId: childSessionId,
						turn: childTurn,
						abort: childAbort,
						permissions: this.gate,
						hooks: this.hooks,
						files: childFiles,
						skills: this.skills,
						mode: this.mode,
						env: { platform: process.platform, shell: detectShell().command, isGitRepo: false },
					}) satisfies ToolContext,
			},
			() => {},
		);

		const result = await loop.run();
		parent.signal.removeEventListener("abort", onAbort);
		this.totalUsage = addUsage(this.totalUsage, result.state.usage);

		const output = lastAssistantText(result.state.messages);
		await this.hooks.run({
			event: "SubagentStop",
			sessionId: this.session.id,
			cwd: this.cwd,
			data: { agent: definition.name, summary: output.slice(0, 2000) },
		});

		return {
			output: output || "(subagent produced no text)",
			usage: result.state.usage,
			turns: result.state.turn,
			isError: result.state.messages.some((message) => message.role === "assistant" && message.stopReason === "error"),
		};
	}

	// -------------------------------------------------------------------------
	// Bookkeeping
	// -------------------------------------------------------------------------

	private appendMessage(message: Message): void {
		this.transcript.push(message);
	}

	private costOf(messages: readonly Message[]): number | undefined {
		let cost = 0;
		let known = true;
		for (const message of messages) {
			if (message.role !== "assistant") continue;
			// Price each turn with the model that produced it: a session can switch
			// models, and subagents may run on a different one.
			const model = this.modelFor(message);
			if (model?.pricing === undefined) {
				known = false;
				continue;
			}
			cost += computeCost(model, message.usage) ?? 0;
		}
		return known ? cost : undefined;
	}

	private modelFor(message: AssistantMessage): ModelSpec | undefined {
		if (message.provider === this.model.provider && message.model === this.model.id) return this.model;
		try {
			return resolveModel(`${message.provider}:${message.model}`).model;
		} catch {
			return undefined;
		}
	}
}

function messageText(message: Message): string {
	if (message.role === "system") return Object.values(message.sections).join("\n");
	return message.content
		.filter((block) => block.type === "text")
		.map((block) => (block.type === "text" ? block.text : ""))
		.join("\n")
		.trim();
}

function textOf(message: AssistantMessage): string {
	return message.content
		.filter((block) => block.type === "text")
		.map((block) => (block.type === "text" ? block.text : ""))
		.join("\n")
		.trim();
}

function lastAssistantText(messages: Message[]): string {
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index]!;
		if (message.role === "assistant") {
			const text = textOf(message);
			if (text) return text;
		}
	}
	return "";
}

function summarizeResult(content: { type: string; text?: string }[]): string {
	return content
		.map((block) => (block.type === "text" ? block.text ?? "" : ""))
		.join("\n")
		.slice(0, 4000);
}

function addUsage(a: Usage, b: Usage): Usage {
	return {
		input: a.input + b.input,
		output: a.output + b.output,
		cacheRead: a.cacheRead + b.cacheRead,
		cacheWrite: a.cacheWrite + b.cacheWrite,
		cost: (a.cost ?? 0) + (b.cost ?? 0),
	};
}

export type { ToolResultMessage };

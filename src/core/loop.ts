/**
 * The agent loop.
 *
 * One turn is: assemble the request, stream one assistant message, run its
 * tool calls, append the results. The loop repeats while tool calls keep
 * coming, while the user is steering, or while follow-up messages wait.
 *
 * Guarantees:
 * - Every assistant message and tool result is appended to `state.messages`
 *   in wire order before the next request is assembled.
 * - Tool calls within one assistant message are *prepared* in source order
 *   (validation, permission) but only read-only tools run concurrently.
 *   Mutating tools serialize so edits never interleave.
 * - An abort stops streaming immediately and marks the assistant message
 *   `aborted`; tools receive the same signal and are expected to die fast.
 * - The loop never throws for provider failures; it encodes them as an
 *   assistant message with stopReason "error" and ends the run.
 */

import type {
	AgentEvent,
	AgentEventSink,
	AssistantBlock,
	AssistantMessage,
	JsonObject,
	LoopOptions,
	LoopState,
	Message,
	StopReason,
	StreamEvent,
	SystemMessage,
	Tool,
	ToolCallBlock,
	ToolContext,
	ToolResult,
	ToolResultMessage,
	ToolRuntime,
	Usage,
	UserMessage,
} from "./types.ts";
import { EMPTY_USAGE } from "./types.ts";

const PARALLEL_TOOL_LIMIT = 8;

export interface RunResult {
	state: LoopState;
	messages: Message[];
}

export class AgentLoop {
	private options: LoopOptions;
	private emit: AgentEventSink;
	private state: LoopState;
	private aborted = false;
	private abortListener?: () => void;

	constructor(options: LoopOptions, emit: AgentEventSink) {
		this.options = options;
		this.emit = emit;
		this.state = {
			messages: options.messages,
			turn: 0,
			model: options.model,
			usage: { ...EMPTY_USAGE },
			aborted: false,
		};
	}

	async run(): Promise<RunResult> {
		const { options, emit } = this;
		const signal = options.signal;
		this.abortListener = () => {
			this.aborted = true;
			this.state.aborted = true;
		};
		signal?.addEventListener("abort", this.abortListener, { once: true });
		if (signal?.aborted) this.abortListener();
		try {
			await emit({ type: "agent_start" });
			const maxTurns = options.maxTurns ?? Number.POSITIVE_INFINITY;
			let nudged = false;
			let sawToolCall = false;

			while (!this.aborted && this.state.turn < maxTurns) {
				await this.injectQueued("steering");
				if (this.aborted) break;

				if (options.prepare) {
					const next = await options.prepare(this.state);
					if (next) this.state = next;
				}
				if (this.aborted) break;

				this.state.turn += 1;
				await emit({ type: "turn_start", turn: this.state.turn });

				const message = await this.streamAssistant();

				// Some models answer a tool result with an empty turn. Dropping that
				// turn and asking once for a closing line is cheaper than leaving the
				// user staring at a tool call with no verdict.
				if (
					!nudged &&
					sawToolCall &&
					message.stopReason === "stop" &&
					message.content.every((block) => block.type !== "text" || block.text.trim() === "")
				) {
					nudged = true;
					this.state.messages.pop();
					this.appendMessage({
						role: "user",
						content: [
							{
								type: "text",
								text: "You used tools but sent no closing message. Reply with one or two sentences: what you changed and what you verified. Do not call tools.",
							},
						],
						source: "system",
						timestamp: Date.now(),
					});
					continue;
				}

				await emit({ type: "message_end", message });
				if (message.stopReason === "error" || message.stopReason === "aborted") {
					// A response can be cut off after announcing a tool call. Every
					// tool_use must be answered by a tool_result in the next request,
					// otherwise the provider rejects the whole transcript. Synthesize
					// the error results here, once, for every unpaired call.
					await this.closeOrphanedToolCalls(message);
					break;
				}

				const calls = message.content.filter((block): block is ToolCallBlock => block.type === "toolCall");
				let results: ToolResultMessage[] = [];

				if (calls.length > 0) {
					sawToolCall = true;
					results =
						message.stopReason === "length"
							? await this.failTruncatedCalls(calls)
							: await this.executeToolCalls(calls);

					for (const result of results) this.appendMessage(result);
				}

				await emit({ type: "turn_end", message, toolResults: results });

				const decision = options.afterTurn ? await options.afterTurn(this.state) : undefined;
				if (decision === "end" || this.aborted) break;

				// No tool calls: the run ends unless the user queued something
				// while this final turn was streaming. Steering messages used to
				// wait for the next submit; they should extend this run instead.
				if (calls.length === 0) {
					const pending = [...this.drainQueued("steering"), ...this.drainQueued("followup")];
					if (pending.length === 0 || this.aborted) break;
					for (const queuedMessage of pending) {
						if (queuedMessage.role === "user" && queuedMessage.source === undefined) {
							queuedMessage.source = "followup";
						}
						this.appendMessage(queuedMessage);
						await emit({ type: "message_start", message: queuedMessage });
						await emit({ type: "message_end", message: queuedMessage });
					}
				}
			}
		} finally {
			signal?.removeEventListener("abort", this.abortListener!);
			await emit({ type: "agent_end", messages: this.state.messages, usage: this.state.usage, turns: this.state.turn });
		}

		return { state: this.state, messages: this.state.messages };
	}

	/** Stop the run at the next safe point. */
	abort(): void {
		this.aborted = true;
		this.state.aborted = true;
	}

	// -------------------------------------------------------------------------
	// Request
	// -------------------------------------------------------------------------

	private async streamAssistant(): Promise<AssistantMessage> {
		const { options, emit, state } = this;
		const message: AssistantMessage = {
			role: "assistant",
			content: [],
			model: state.model.id,
			provider: state.model.provider,
			usage: { ...EMPTY_USAGE },
			stopReason: "stop",
			timestamp: Date.now(),
		};
		this.appendMessage(message);
		await emit({ type: "message_start", message });

		const request = {
			model: state.model,
			system: options.system as SystemMessage,
			messages: state.messages.filter((m) => m !== message),
			tools: options.tools.map((runtime) => runtime.declaration),
			maxTokens: options.maxTokens ?? state.model.maxOutput,
			temperature: options.temperature,
			thinking: options.thinking,
			signal: options.signal,
		};

		let textBuffer = "";
		let thinkingBuffer = "";
		const toolBuffers = new Map<string, { name: string; args: string }>();
		let streamed = false;

		try {
			const result = await options.stream(request);
			for await (const event of result.events) {
				streamed = true;
				if (this.aborted) break;
				this.applyStreamEvent(event, message, {
					appendText: (delta) => {
						textBuffer += delta;
						syncText(message, textBuffer);
					},
					appendThinking: (delta) => {
						thinkingBuffer += delta;
						syncThinking(message, thinkingBuffer);
					},
					startTool: (id, name) => {
						toolBuffers.set(id, { name, args: "" });
					},
					appendToolArgs: (id, delta) => {
						const buffer = toolBuffers.get(id);
						if (buffer) buffer.args += delta;
					},
				});
				await emit({ type: "message_update", delta: event, message });
				if (event.type === "done") {
					message.stopReason = event.stopReason;
					if (event.errorMessage) message.errorMessage = event.errorMessage;
				}
			}
		} catch (error) {
			message.stopReason = this.aborted ? "aborted" : "error";
			message.errorMessage = error instanceof Error ? error.message : String(error);
		}

		if (this.aborted) {
			message.stopReason = "aborted";
		} else if (!streamed && message.stopReason === "stop" && message.content.length === 0) {
			message.stopReason = "error";
			message.errorMessage = message.errorMessage ?? "Model returned an empty stream.";
		}

		// Finalize tool calls. A call whose arguments never parsed is kept with
		// rawArguments so the model sees exactly what went wrong.
		for (const [id, buffer] of toolBuffers) {
			let parsed: JsonObject = {};
			let raw: string | undefined;
			try {
				parsed = buffer.args.trim() ? (JSON.parse(buffer.args) as JsonObject) : {};
			} catch {
				raw = buffer.args;
			}
			const block: AssistantBlock = { type: "toolCall", id, name: buffer.name, arguments: parsed };
			if (raw !== undefined) block.rawArguments = raw;
			message.content.push(block);
		}

		if (message.content.some((block) => block.type === "toolCall") && message.stopReason === "stop") {
			message.stopReason = "toolUse";
		}

		this.mergeUsage(message.usage);
		return message;
	}

	private applyStreamEvent(
		event: StreamEvent,
		_message: AssistantMessage,
		sink: {
			appendText: (delta: string) => void;
			appendThinking: (delta: string) => void;
			startTool: (id: string, name: string) => void;
			appendToolArgs: (id: string, delta: string) => void;
		},
	): void {
		switch (event.type) {
			case "text_delta":
				sink.appendText(event.text);
				return;
			case "thinking_delta":
				sink.appendThinking(event.text);
				return;
			case "tool_call_start":
				sink.startTool(event.id, event.name);
				return;
			case "tool_call_delta":
				sink.appendToolArgs(event.id, event.argumentsDelta);
				return;
			case "usage": {
				const current = _message.usage;
				_message.usage = {
					input: event.usage.input ?? current.input,
					output: event.usage.output ?? current.output,
					cacheRead: event.usage.cacheRead ?? current.cacheRead,
					cacheWrite: event.usage.cacheWrite ?? current.cacheWrite,
					cost: event.usage.cost ?? current.cost,
				};
				return;
			}
			default:
				return;
		}
	}

	// -------------------------------------------------------------------------
	// Tools
	// -------------------------------------------------------------------------

	private async executeToolCalls(calls: ToolCallBlock[]): Promise<ToolResultMessage[]> {
		// Preparation is sequential on purpose: permission prompts and hook
		// scripts are interactive, and racing them produces unreadable output.
		const prepared: PreparedCall[] = [];
		for (const call of calls) prepared.push(await this.prepareCall(call));

		// Results must land in source order regardless of completion order.
		const results: (ToolResultMessage | undefined)[] = new Array(calls.length).fill(undefined);
		const parallel: number[] = [];
		const serial: number[] = [];

		prepared.forEach((entry, index) => {
			const concurrent = entry.tool?.readOnly === true && entry.tool.concurrency !== "exclusive";
			if (concurrent && parallel.length < PARALLEL_TOOL_LIMIT) parallel.push(index);
			else serial.push(index);
		});

		const runOne = async (index: number) => {
			results[index] = await this.runPreparedCall(prepared[index]!);
		};

		if (parallel.length > 0) await Promise.all(parallel.map(runOne));
		for (const index of serial) await runOne(index);

		return results.filter((result): result is ToolResultMessage => result !== undefined);
	}

	private async prepareCall(call: ToolCallBlock): Promise<PreparedCall> {
		const runtime = this.options.tools.find((candidate) => candidate.tool.name === call.name);
		if (!runtime) {
			return {
				call,
				blocked: `Unknown tool "${call.name}". Available tools: ${this.options.tools
					.map((t) => t.tool.name)
					.join(", ")}.`,
			};
		}

		if (call.rawArguments !== undefined) {
			return {
				call,
				tool: runtime.tool,
				blocked: `Arguments for "${call.name}" were not valid JSON (the message may have been truncated). Retry with smaller, well-formed arguments.`,
			};
		}

		let args = call.arguments;
		try {
			if (runtime.tool.validate) args = runtime.tool.validate(args, { cwd: this.options.cwd });
		} catch (error) {
			return {
				call,
				tool: runtime.tool,
				blocked: `Invalid arguments for "${call.name}": ${error instanceof Error ? error.message : String(error)}`,
			};
		}

		if (this.options.beforeToolCall) {
			try {
				const verdict = await this.options.beforeToolCall(call, runtime.tool, args, this.state);
				if (verdict?.block) {
					return { call, tool: runtime.tool, args, blocked: verdict.reason ?? "Tool call blocked." };
				}
			} catch (error) {
				return {
					call,
					tool: runtime.tool,
					args,
					blocked: `Tool call rejected: ${error instanceof Error ? error.message : String(error)}`,
				};
			}
		}

		return { call, tool: runtime.tool, args };
	}

	private async runPreparedCall(entry: PreparedCall): Promise<ToolResultMessage> {
		const { call } = entry;
		const started = Date.now();

		if (entry.blocked !== undefined || !entry.tool) {
			const result: ToolResult = { content: [{ type: "text", text: entry.blocked ?? "Tool unavailable." }], isError: true };
			await this.emit({ type: "tool_start", toolCallId: call.id, name: call.name, arguments: call.arguments, summary: "blocked" });
			await this.emit({ type: "tool_end", toolCallId: call.id, name: call.name, result, isError: true, durationMs: 0 });
			return toResultMessage(call, result);
		}

		const tool = entry.tool;
		await this.emit({
			type: "tool_start",
			toolCallId: call.id,
			name: call.name,
			arguments: entry.args ?? call.arguments,
			summary: tool.summarize?.(entry.args ?? call.arguments, { cwd: this.options.cwd }) ?? tool.label,
		});

		let result: ToolResult;
		try {
			const context = await this.buildToolContext();
			const execution = tool.execute(entry.args ?? call.arguments, context);
			if (isAsyncGenerator(execution)) {
				let next = await execution.next();
				while (!next.done) {
					await this.emit({ type: "tool_update", toolCallId: call.id, name: call.name, update: next.value });
					next = await execution.next();
				}
				result = next.value;
			} else {
				result = await execution;
			}
		} catch (error) {
			result = {
				content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
				isError: true,
			};
		}

		if (this.options.afterToolCall) {
			const replaced = await this.options.afterToolCall(call, tool, result, this.state);
			if (replaced) result = replaced;
		}

		await this.emit({
			type: "tool_end",
			toolCallId: call.id,
			name: call.name,
			result,
			isError: result.isError === true,
			durationMs: Date.now() - started,
		});
		return toResultMessage(call, result);
	}

	private async buildToolContext(): Promise<ToolContext> {
		if (!this.options.contextFactory) {
			throw new Error(
				"The loop cannot execute tools without LoopOptions.contextFactory. " +
					"The runtime owns permissions, sessions and hooks; the loop does not.",
			);
		}
		return this.options.contextFactory(this.state);
	}

	/**
	 * Answer every tool call in an aborted or failed assistant message with an
	 * error result. The transcript must stay valid even when the run dies.
	 */
	private async closeOrphanedToolCalls(message: AssistantMessage): Promise<void> {
		const calls = message.content.filter((block): block is ToolCallBlock => block.type === "toolCall");
		for (const call of calls) {
			const result: ToolResult = {
				content: [
					{
						type: "text",
						text: `Tool call "${call.name}" did not run: the model response ended early (${message.stopReason}). Re-issue it if it is still needed.`,
					},
				],
				isError: true,
			};
			await this.emit({
				type: "tool_end",
				toolCallId: call.id,
				name: call.name,
				result,
				isError: true,
				durationMs: 0,
			});
			this.appendMessage(toResultMessage(call, result));
		}
	}

	private async failTruncatedCalls(calls: ToolCallBlock[]): Promise<ToolResultMessage[]> {
		const results: ToolResultMessage[] = [];
		for (const call of calls) {
			const result: ToolResult = {
				content: [
					{
						type: "text",
						text: `Tool call "${call.name}" was not executed: the response hit the output token limit and its arguments may be truncated. Re-issue it with smaller arguments or split the work.`,
					},
				],
				isError: true,
			};
			await this.emit({ type: "tool_start", toolCallId: call.id, name: call.name, arguments: call.arguments, summary: "truncated" });
			await this.emit({ type: "tool_end", toolCallId: call.id, name: call.name, result, isError: true, durationMs: 0 });
			results.push(toResultMessage(call, result));
		}
		return results;
	}

	// -------------------------------------------------------------------------
	// Queues, accounting
	// -------------------------------------------------------------------------

	private async injectQueued(kind: "steering" | "followup"): Promise<void> {
		const queued = this.drainQueued(kind);
		for (const message of queued) {
			if (message.role === "user") {
				(message as UserMessage).source = kind === "steering" ? "steering" : "followup";
			}
			this.appendMessage(message);
			await this.emit({ type: "message_start", message });
			await this.emit({ type: "message_end", message });
		}
	}

	private drainQueued(kind: "steering" | "followup"): Message[] {
		const queue = this.options.queue;
		if (!queue) return [];
		return kind === "steering" ? queue.drainSteering() : queue.drainFollowUp();
	}

	private appendMessage(message: Message): void {
		this.state.messages.push(message);
	}

	private mergeUsage(usage: Usage): void {
		const priorCost = this.state.usage.cost;
		const addedCost = usage.cost;
		// Do not fabricate 0: an unpriced model must stay "unknown".
		const cost = priorCost === undefined && addedCost === undefined ? undefined : (priorCost ?? 0) + (addedCost ?? 0);
		this.state.usage = {
			input: this.state.usage.input + usage.input,
			output: this.state.usage.output + usage.output,
			cacheRead: this.state.usage.cacheRead + usage.cacheRead,
			cacheWrite: this.state.usage.cacheWrite + usage.cacheWrite,
			...(cost === undefined ? {} : { cost }),
		};
	}

}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface PreparedCall {
	call: ToolCallBlock;
	tool?: Tool;
	args?: JsonObject;
	blocked?: string;
}

function syncText(message: AssistantMessage, text: string): void {
	const existing = message.content.find((block) => block.type === "text");
	if (existing && existing.type === "text") existing.text = text;
	else message.content.unshift({ type: "text", text });
}

function syncThinking(message: AssistantMessage, thinking: string): void {
	const existing = message.content.find((block) => block.type === "thinking");
	if (existing && existing.type === "thinking") existing.thinking = thinking;
	else message.content.unshift({ type: "thinking", thinking });
}

function toResultMessage(call: ToolCallBlock, result: ToolResult): ToolResultMessage {
	return {
		role: "tool",
		toolCallId: call.id,
		toolName: call.name,
		content: result.content,
		isError: result.isError === true,
		details: result.details,
		timestamp: Date.now(),
	};
}

function isAsyncGenerator(value: unknown): value is AsyncGenerator<import("./types.ts").ToolUpdate, ToolResult> {
	return typeof value === "object" && value !== null && Symbol.asyncIterator in (value as object);
}

export type { StopReason, ToolRuntime };

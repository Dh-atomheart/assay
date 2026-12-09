/**
 * A deterministic provider for tests and offline demos.
 *
 * Every call records the request it received and replays the next scripted
 * turn. Text is split into word-sized deltas so the loop, renderer, and cost
 * tracker all see a realistic stream without a socket.
 */

import type { ModelRequest, ModelSpec, StopReason, StreamEvent, Usage } from "../core/types.ts";
import { EMPTY_USAGE } from "../core/types.ts";
import { registerProvider } from "./registry.ts";
import { parseToolArguments, type Provider } from "./types.ts";

export type MockScript = Array<{
	text?: string;
	thinking?: string;
	toolCalls?: Array<{ name: string; arguments: unknown }>;
	stopReason?: string;
	usage?: Partial<Usage>;
	error?: string;
	delayMs?: number;
}>;

export interface MockProvider extends Provider {
	requests: ModelRequest[];
}

/** Create a mock provider that replays `script` (or the result of calling it) per request. */
export function createMockProvider(script: MockScript | (() => MockScript), id = "mock"): MockProvider {
	const requests: ModelRequest[] = [];
	let calls = 0;
	const models: ModelSpec[] = [
		{
			id: "mock",
			provider: id,
			name: "Mock model",
			contextWindow: 200_000,
			maxOutput: 8_192,
			thinking: "none",
		},
	];

	const provider: MockProvider = {
		id,
		label: "Mock",
		models,
		requests,
		async stream(request) {
			const turn = calls++;
			requests.push(request);
			return { events: run(script, request, turn) };
		},
	};

	// The runtime resolves providers by id; registering makes an injected mock
	// visible to `createProvider(id)` without threading it through every caller.
	registerProvider(provider);
	return provider;
}

async function* run(
	script: MockScript | (() => MockScript),
	request: ModelRequest,
	turn: number,
): AsyncGenerator<StreamEvent> {
	yield { type: "start" };

	let steps: MockScript;
	try {
		steps = typeof script === "function" ? script() : script;
	} catch (error) {
		yield { type: "done", stopReason: "error", errorMessage: messageOf(error) };
		return;
	}

	// One script entry per model request. Each entry may carry text, a thinking
	// block, several tool calls and usage at once — that is one assistant turn.
	// Once the script runs out the model simply stops, which is what a test
	// wants when it is not asserting another turn.
	const step = steps[turn];
	if (!step) {
		yield { type: "done", stopReason: "stop" };
		return;
	}

	if (step.delayMs && step.delayMs > 0) {
		try {
			await sleep(step.delayMs, request.signal);
		} catch {
			yield { type: "done", stopReason: "aborted" };
			return;
		}
	}
	if (request.signal?.aborted) {
		yield { type: "done", stopReason: "aborted" };
		return;
	}

	if (step.thinking) {
		for (const token of splitTokens(step.thinking)) yield { type: "thinking_delta", text: token };
	}
	if (step.text) {
		for (const token of splitTokens(step.text)) yield { type: "text_delta", text: token };
	}

	if (step.toolCalls) {
		for (let callIndex = 0; callIndex < step.toolCalls.length; callIndex++) {
			const call = step.toolCalls[callIndex];
			if (!call) continue;
			const id = `mock_${turn}_${callIndex}`;
			const raw = call.arguments === undefined ? "{}" : stringify(call.arguments);
			yield { type: "tool_call_start", id, name: call.name };
			if (raw) yield { type: "tool_call_delta", id, argumentsDelta: raw };
			yield { type: "tool_call_end", id, ...parseToolArguments(raw) };
		}
	}

	if (step.usage) {
		yield { type: "usage", usage: { ...EMPTY_USAGE, ...step.usage } };
	}
	if (step.error) {
		yield { type: "done", stopReason: "error", errorMessage: step.error };
		return;
	}

	const stopReason: StopReason = step.stopReason ? toStopReason(step.stopReason) : step.toolCalls?.length ? "toolUse" : "stop";
	yield { type: "done", stopReason };
}

/** Split text into token-ish chunks while preserving every character. */
function splitTokens(text: string): string[] {
	return text.match(/\S+\s*|\s+/g) ?? (text ? [text] : []);
}

function toStopReason(value: string): StopReason {
	switch (value) {
		case "stop":
		case "length":
		case "toolUse":
		case "error":
		case "aborted":
			return value;
		default:
			return "stop";
	}
}

function stringify(value: unknown): string {
	try {
		return JSON.stringify(value) ?? "null";
	} catch {
		return "null";
	}
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new Error("aborted"));
			return;
		}
		let timer: ReturnType<typeof setTimeout>;
		const onAbort = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			reject(new Error("aborted"));
		};
		timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

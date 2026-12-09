/**
 * Shared test helpers. No test frameworks, no fixtures on disk: every test
 * gets a throwaway directory and an in-memory event sink.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentEvent, StreamEvent, SystemMessage } from "../src/core/types.ts";
import type { StreamFn, StreamResult } from "../src/core/types.ts";

export async function tempDir(prefix = "assay-test-"): Promise<{ dir: string; cleanup: () => Promise<void> }> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	return {
		dir,
		cleanup: async () => {
			await fs.rm(dir, { recursive: true, force: true });
		},
	};
}

export function collectEvents(): { events: AgentEvent[]; handle: (event: AgentEvent) => void } {
	const events: AgentEvent[] = [];
	return { events, handle: (event) => events.push(event) };
}

export function systemMessage(text = "You are a test agent."): SystemMessage {
	return { role: "system", sections: { preamble: text } };
}

/**
 * A stream function that yields a fixed event list. Useful for loop tests that
 * want to assert ordering without a provider implementation.
 */
export function scriptedStream(turns: StreamEvent[][]): StreamFn & { calls: number } {
	let index = 0;
	const fn = (async (): Promise<StreamResult> => {
		const events = turns[index++] ?? [{ type: "done", stopReason: "stop" }];
		return {
			events: (async function* () {
				for (const event of events) yield event;
			})(),
		};
	}) as unknown as StreamFn & { calls: number };
	Object.defineProperty(fn, "calls", {
		get: () => index,
	});
	return fn;
}

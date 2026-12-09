/**
 * Model-generated session titles.
 *
 * One cheap call after the first exchange: no tools, tiny output budget, and a
 * strict shape (one short noun phrase in the user's language). The first user
 * message stays as the fallback when the call fails or returns junk.
 */

import { EMPTY_USAGE, type ModelRequest, type ModelSpec, type StreamFn, type SystemMessage, type Usage } from "../core/types.ts";

export const MAX_TITLE_CHARS = 40;

const SYSTEM: SystemMessage = {
	role: "system",
	sections: {
		preamble:
			"You name coding-agent sessions. Reply with one short title only: no quotes, no markdown, no trailing period, same language as the user. At most 40 characters.",
	},
};

/** Strip quotes, markdown and stray punctuation from a model reply. */
export function cleanTitle(raw: string): string | undefined {
	const line = raw
		.replace(/\r\n?/g, "\n")
		.split("\n")
		.map((part) => part.trim())
		.find((part) => part.length > 0);
	if (line === undefined) return undefined;

	let title = line
		.replace(/^title\s*[:：]\s*/i, "")
		.replace(/^#+\s*/, "")
		.replace(/^[`"'“”‘’]+|[`"'“”‘’]+$/g, "")
		.replace(/[。.!?！？]+$/g, "")
		.replace(/\s+/g, " ")
		.trim();

	if (title.length > MAX_TITLE_CHARS) title = title.slice(0, MAX_TITLE_CHARS).trim();
	return title.length >= 2 ? title : undefined;
}

export function titlePrompt(userText: string, assistantText: string): string {
	return [
		"Name this session from the first exchange.",
		"",
		"User:",
		userText.slice(0, 800),
		"",
		"Assistant:",
		assistantText.slice(0, 800),
		"",
		"Title:",
	].join("\n");
}

export interface TitleOptions {
	stream: StreamFn;
	model: ModelSpec;
	userText: string;
	assistantText: string;
	signal?: AbortSignal;
	/** Reported once when the title call returns usage. */
	onUsage?: (usage: Usage) => void;
}

/** Ask the configured model for a title; undefined when it fails or says nothing useful. */
export async function generateSessionTitle(options: TitleOptions): Promise<string | undefined> {
	const request: ModelRequest = {
		model: options.model,
		system: SYSTEM,
		messages: [
			{
				role: "user",
				content: [{ type: "text", text: titlePrompt(options.userText, options.assistantText) }],
				timestamp: Date.now(),
			},
		],
		tools: [],
		maxTokens: 64,
		temperature: 0,
		thinking: false,
		signal: options.signal,
	};

	try {
		const result = await options.stream(request);
		let text = "";
		let failed = false;
		let sawUsage = false;
		const usage: Usage = { ...EMPTY_USAGE };
		for await (const event of result.events) {
			if (event.type === "text_delta") text += event.text;
			if (event.type === "usage") {
				sawUsage = true;
				if (event.usage.input !== undefined) usage.input = event.usage.input;
				if (event.usage.output !== undefined) usage.output = event.usage.output;
				if (event.usage.cacheRead !== undefined) usage.cacheRead = event.usage.cacheRead;
				if (event.usage.cacheWrite !== undefined) usage.cacheWrite = event.usage.cacheWrite;
				if (event.usage.cost !== undefined) usage.cost = event.usage.cost;
			}
			if (event.type === "done" && (event.stopReason === "error" || event.stopReason === "aborted")) failed = true;
		}
		if (sawUsage) options.onUsage?.(usage);
		if (failed) return undefined;
		return cleanTitle(text);
	} catch {
		return undefined;
	}
}

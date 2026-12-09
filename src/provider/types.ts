/**
 * The provider contract.
 *
 * Providers translate between assay's normalized transcript and one wire
 * protocol. They own no state, never mutate the request, and never throw for
 * transport failures (those become a `done` event with `stopReason: "error"`).
 */

import type { JsonObject, ModelRequest, ModelSpec, StreamResult, SystemMessage } from "../core/types.ts";

export interface ProviderConfig {
	apiKey?: string;
	baseUrl?: string;
	headers?: Record<string, string>;
	fetch?: typeof fetch;
	/** Override the credential header scheme declared by the provider. */
	auth?: "bearer" | "x-api-key" | "api-key" | "none";
	/** Conversation id for routers that route by session (OpenCode). */
	sessionId?: string;
}

export interface Provider {
	id: string;
	label: string;
	models: ModelSpec[];
	stream(request: ModelRequest): Promise<StreamResult>;
}

/** A decoded JSON object from a provider wire payload. */
export type WireRecord = Record<string, unknown>;

/** True when a wire value is a non-array JSON object. */
export function isRecord(value: unknown): value is WireRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Read a string field without trusting the wire shape. */
export function readString(record: WireRecord | undefined, key: string): string | undefined {
	const value = record?.[key];
	return typeof value === "string" ? value : undefined;
}

/** Read a finite number field without trusting the wire shape. */
export function readNumber(record: WireRecord | undefined, key: string): number | undefined {
	const value = record?.[key];
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Read a nested object field without trusting the wire shape. */
export function readRecord(record: WireRecord | undefined, key: string): WireRecord | undefined {
	const value = record?.[key];
	return isRecord(value) ? value : undefined;
}

/** Merge headers case-insensitively so user overrides never duplicate a default. */
export function mergeHeaders(defaults: Record<string, string>, extra?: Record<string, string>): Record<string, string> {
	const merged: Record<string, string> = {};
	for (const [key, value] of Object.entries(defaults)) merged[key.toLowerCase()] = value;
	for (const [key, value] of Object.entries(extra ?? {})) merged[key.toLowerCase()] = value;
	return merged;
}

/** Parse accumulated tool-call JSON, keeping the raw text when it is not an object. */
export function parseToolArguments(raw: string): { arguments: JsonObject; rawArguments?: string } {
	const trimmed = raw.trim();
	if (!trimmed) return { arguments: {} };
	try {
		const parsed: unknown = JSON.parse(trimmed);
		// JSON.parse output is JSON-compatible by construction; only the shape is unproven.
		if (isRecord(parsed)) return { arguments: parsed as JsonObject };
	} catch {
		// Leave malformed JSON intact for the runtime to report back to the model.
	}
	return { arguments: {}, rawArguments: raw };
}

/**
 * Render named system sections into one string.
 *
 * `preamble` is emitted untagged; every other section gets a tag so prompt
 * assembly can be inspected and updated section by section.
 */
export function renderSystem(system: SystemMessage): string {
	const parts: string[] = [];
	for (const [name, text] of Object.entries(system.sections)) {
		if (!text.trim()) continue;
		parts.push(name === "preamble" ? text : `<${name}>\n${text}\n</${name}>`);
	}
	return parts.join("\n\n");
}

/**
 * Turning a provider definition into a ready HTTP transport.
 *
 * One place decides where the key comes from, which header carries it, and
 * which base URL wins. Adapters never read `process.env` themselves, so a
 * provider added as data needs no adapter changes.
 */

import { randomUUID } from "node:crypto";
import type { AuthScheme, ProviderDefinition } from "./definition.ts";
import { getCredential } from "../config/credentials.ts";
import { mergeHeaders, type ProviderConfig } from "./types.ts";

export interface Transport {
	baseUrl: string;
	headers: Record<string, string>;
	apiKey?: string;
	/** Set when the provider needs a key and none was found. */
	missingKey?: string;
	/** Environment variable that supplied the key, for `assay doctor`. */
	keySource?: string;
}

/** First non-empty environment variable from the list. */
function firstEnv(names: string[] | undefined): { name: string; value: string } | undefined {
	for (const name of names ?? []) {
		const value = process.env[name];
		if (typeof value === "string" && value.trim().length > 0) return { name, value: value.trim() };
	}
	return undefined;
}

export function resolveApiKey(
	definition: ProviderDefinition,
	config: ProviderConfig,
): { apiKey?: string; missingKey?: string; keySource?: string } {
	if (config.apiKey !== undefined) return { apiKey: config.apiKey, keySource: "config" };
	const found = firstEnv(definition.env);
	if (found) return { apiKey: found.value, keySource: found.name };
	// Keys entered through `/provider` live outside the shell profile.
	const stored = getCredential(definition.id);
	if (stored) return { apiKey: stored, keySource: "~/.assay/credentials.json" };
	if (definition.auth === "none") return {};
	return { missingKey: (definition.env ?? []).join(" / ") || "an API key" };
}

export function authHeader(scheme: AuthScheme, apiKey: string): Record<string, string> {
	switch (scheme) {
		case "bearer":
			return { authorization: `Bearer ${apiKey}` };
		case "x-api-key":
			return { "x-api-key": apiKey };
		case "api-key":
			return { "api-key": apiKey };
		default:
			return {};
	}
}

export function buildTransport(definition: ProviderDefinition, config: ProviderConfig = {}): Transport {
	const baseUrl = (
		config.baseUrl ??
		// A global escape hatch for proxies and tests; the provider-specific
		// variable wins when both are set.
		(definition.baseUrlEnv ? process.env[definition.baseUrlEnv] : undefined) ??
		process.env.ASSAY_BASE_URL ??
		definition.baseUrl
	).replace(/\/+$/, "");

	const { apiKey, missingKey, keySource } = resolveApiKey(definition, config);
	const scheme = config.auth ?? definition.auth;

	const headers = mergeHeaders(
		{
			"content-type": "application/json",
			...(apiKey ? authHeader(scheme, apiKey) : {}),
			...sessionHeader(definition, config),
		},
		{ ...definition.headers, ...config.headers },
	);

	return { baseUrl, headers, apiKey, missingKey, keySource };
}

/**
 * Some routers (OpenCode) require a per-conversation id on every request. One
 * provider instance stands for one conversation here, so the id is stable for
 * the process and regenerated next launch.
 */
function sessionHeader(definition: ProviderDefinition, config: ProviderConfig): Record<string, string> {
	if (!definition.sessionHeader) return {};
	return { [definition.sessionHeader.toLowerCase()]: config.sessionId ?? randomUUID() };
}

/** Join a base URL and a path without doubling or dropping the slash. */
export function joinUrl(baseUrl: string, path: string): string {
	if (!path) return baseUrl;
	if (path.startsWith("http")) return path;
	return `${baseUrl.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}

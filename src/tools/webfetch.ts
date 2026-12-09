/**
 * The WebFetch tool: download a URL, turn HTML into readable text, and hand
 * the result to the model. It never calls another model, even when a prompt
 * is supplied; the prompt is only carried through for the caller.
 */

import type { JsonObject, Tool, ToolContext, ToolResult } from "../core/types.ts";
import { formatBytes, optionalStringArg, requireStringArg, sliceHead } from "./text.ts";
import { proxyFetch, proxyForUrl } from "../util/proxy.ts";

const FETCH_TIMEOUT_MS = 15_000;
const MAX_DOWNLOAD_BYTES = 5 * 1024 * 1024;
const MAX_TEXT_CHARS = 100_000;

const NAMED_ENTITIES: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
	copy: "©",
	reg: "®",
	trade: "™",
	hellip: "…",
	mdash: "—",
	ndash: "–",
	lsquo: "‘",
	rsquo: "’",
	ldquo: "“",
	rdquo: "”",
	middot: "·",
	bull: "•",
	deg: "°",
	euro: "€",
	pound: "£",
	yen: "¥",
	cent: "¢",
	times: "×",
	divide: "÷",
	laquo: "«",
	raquo: "»",
	sect: "§",
	para: "¶",
};

function decodeEntities(text: string): string {
	return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi, (whole, body: string) => {
		if (body.startsWith("#x") || body.startsWith("#X")) {
			const codePoint = Number.parseInt(body.slice(2), 16);
			return Number.isFinite(codePoint) && codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : whole;
		}
		if (body.startsWith("#")) {
			const codePoint = Number.parseInt(body.slice(1), 10);
			return Number.isFinite(codePoint) && codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : whole;
		}
		return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
	});
}

function htmlToText(html: string): string {
	return decodeEntities(
		html
			.replace(/<!--[\s\S]*?-->/g, " ")
			.replace(/<(script|style|noscript|template|iframe|svg|head)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
			.replace(/<br\s*\/?>/gi, "\n")
			.replace(/<li\b[^>]*>/gi, "\n- ")
			.replace(/<\/(p|div|section|article|header|footer|li|tr|h[1-6]|pre|blockquote|table|ul|ol)>/gi, "\n")
			.replace(/<[^>]+>/g, " "),
	)
		.replace(/\r\n?/g, "\n")
		.replace(/[ \t\f\v]+/g, " ")
		.replace(/ *\n */g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

async function readCapped(response: Response, maxBytes: number): Promise<{ buffer: Buffer; truncated: boolean }> {
	if (!response.body) return { buffer: Buffer.alloc(0), truncated: false };
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	let truncated = false;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.length === 0) continue;
			const remaining = maxBytes - total;
			if (value.length > remaining) {
				if (remaining > 0) {
					chunks.push(value.subarray(0, remaining));
					total += remaining;
				}
				truncated = true;
				await reader.cancel().catch(() => undefined);
				break;
			}
			chunks.push(value);
			total += value.length;
		}
	} finally {
		try {
			reader.releaseLock();
		} catch {
			// The stream was already cancelled.
		}
	}
	return { buffer: Buffer.concat(chunks, total), truncated };
}

function parseHttpUrl(raw: string): URL {
	let parsed: URL;
	try {
		parsed = new URL(raw);
	} catch {
		throw new Error("url must be an absolute URL, for example https://example.com.");
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error(`url must use http:// or https://; "${parsed.protocol}" is not supported.`);
	}
	return parsed;
}

function summarizeFetch(args: JsonObject): string {
	const url = typeof args.url === "string" ? args.url : "?";
	return `WebFetch(${url.length > 90 ? `${url.slice(0, 87)}...` : url})`;
}

export const webFetchTool: Tool = {
	name: "WebFetch",
	label: "WebFetch",
	description:
		"Fetch a URL and return readable text. Only http:// and https:// are allowed.\n\n" +
		"- HTML is converted to plain text (scripts, styles, and tags removed; entities decoded). JSON and plain text are returned as-is.\n" +
		"- 15 second timeout, 5 MB download cap, 100 KB text cap.\n" +
		"- Redirects are followed. Non-2xx responses are errors.\n" +
		"- If prompt is given it is recorded but not answered: this tool never calls another model. Read the returned text yourself.",
	parameters: {
		type: "object",
		properties: {
			url: { type: "string", description: "Absolute http:// or https:// URL." },
			prompt: { type: "string", description: "What you want from the page. Recorded only; the text is returned unsummarized." },
		},
		required: ["url"],
		additionalProperties: false,
	},
	readOnly: true,
	concurrency: "parallel",
	snippet: "Fetch a URL and convert it to text",
	guidelines: ["Prefer specific documentation URLs over search-result pages.", "The prompt is not sent to a model; read the returned text yourself."],
	render: "none",
	validate(args) {
		const url = requireStringArg(args, "url");
		parseHttpUrl(url);
		const prompt = optionalStringArg(args, "prompt");
		const normalized: JsonObject = { url };
		if (prompt !== undefined && prompt.trim() !== "") normalized.prompt = prompt;
		return normalized;
	},
	summarize(args) {
		return summarizeFetch(args);
	},
	async execute(args: JsonObject, ctx: ToolContext): Promise<ToolResult> {
		const rawUrl = requireStringArg(args, "url");
		const parsed = parseHttpUrl(rawUrl);
		const prompt = optionalStringArg(args, "prompt");

		if (ctx.signal.aborted) throw new Error("WebFetch aborted.");

		const controller = new AbortController();
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			controller.abort();
		}, FETCH_TIMEOUT_MS);
		const onAbort = (): void => controller.abort();
		ctx.signal.addEventListener("abort", onAbort, { once: true });

		const requestHeaders = {
			"user-agent": "assay/0.1 (+https://github.com/DorianYu/assay)",
			accept: "text/html,application/xhtml+xml,application/json;q=0.9,text/plain;q=0.8,*/*;q=0.7",
		};

		try {
			const viaProxy = proxyForUrl(parsed) !== undefined;
			let status = 0;
			let statusText = "";
			let finalUrl = parsed;
			let contentType = "";
			let download: { buffer: Buffer; truncated: boolean };

			if (viaProxy) {
				// HTTPS goes through CONNECT; plain HTTP uses an absolute-form
				// request. Redirects are followed inside proxyFetch so the proxy
				// decision is re-made for every hop.
				let proxied: Awaited<ReturnType<typeof proxyFetch>>;
				try {
					proxied = await proxyFetch(parsed, {
						signal: controller.signal,
						maxBytes: MAX_DOWNLOAD_BYTES,
						headers: requestHeaders,
					});
				} catch (error) {
					if (ctx.signal.aborted) throw new Error("WebFetch aborted.");
					if (timedOut) throw new Error(`WebFetch timed out after ${FETCH_TIMEOUT_MS / 1000} seconds: ${rawUrl}`);
					throw new Error(`WebFetch failed for ${rawUrl}: ${error instanceof Error ? error.message : String(error)}`);
				}
				status = proxied.status;
				statusText = proxied.statusText;
				finalUrl = new URL(proxied.url);
				contentType = String(proxied.headers["content-type"] ?? "");
				download = { buffer: proxied.body, truncated: proxied.truncated };
			} else {
				let response: Response;
				try {
					response = await fetch(parsed, {
						signal: controller.signal,
						redirect: "follow",
						headers: requestHeaders,
					});
				} catch (error) {
					if (ctx.signal.aborted) throw new Error("WebFetch aborted.");
					if (timedOut) throw new Error(`WebFetch timed out after ${FETCH_TIMEOUT_MS / 1000} seconds: ${rawUrl}`);
					throw new Error(`WebFetch failed for ${rawUrl}: ${error instanceof Error ? error.message : String(error)}`);
				}
				status = response.status;
				statusText = response.statusText;
				try {
					finalUrl = new URL(response.url);
				} catch {
					// Keep the requested URL when the runtime does not expose response.url.
				}
				contentType = response.headers.get("content-type") ?? "";
				download = await readCapped(response, MAX_DOWNLOAD_BYTES);
			}

			if (status < 200 || status >= 300) {
				throw new Error(`WebFetch failed for ${rawUrl}: HTTP ${status} ${statusText}`.trim());
			}
			if (finalUrl.protocol !== "http:" && finalUrl.protocol !== "https:") {
				throw new Error(`WebFetch refused a redirect to unsupported protocol "${finalUrl.protocol}".`);
			}
			const raw = download.buffer.toString("utf8");
			const looksLikeHtml = /html/i.test(contentType) || (contentType === "" && /^\s*<(!doctype|html)/i.test(raw));
			let text = looksLikeHtml ? htmlToText(raw) : raw;

			let textTruncated = false;
			if (text.length > MAX_TEXT_CHARS) {
				text = sliceHead(text, MAX_TEXT_CHARS);
				textTruncated = true;
			}

			const notes: string[] = [];
			if (download.truncated) notes.push(`[Download capped at ${formatBytes(MAX_DOWNLOAD_BYTES)}]`);
			if (textTruncated) notes.push(`[Text truncated to ${MAX_TEXT_CHARS} characters]`);
			const output = text.trim() + (notes.length > 0 ? `\n\n${notes.join("\n")}` : "");

			const details: JsonObject = {
				url: finalUrl.href,
				status,
				contentType,
				bytes: download.buffer.length,
				downloadTruncated: download.truncated,
				textTruncated,
			};
			if (prompt !== undefined) details.prompt = prompt;

			return { content: [{ type: "text", text: output }], details };
		} catch (error) {
			if (ctx.signal.aborted) throw new Error("WebFetch aborted.");
			if (timedOut) throw new Error(`WebFetch timed out after ${FETCH_TIMEOUT_MS / 1000} seconds: ${rawUrl}`);
			throw error;
		} finally {
			clearTimeout(timer);
			ctx.signal.removeEventListener("abort", onAbort);
		}
	},
};

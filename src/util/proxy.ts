/**
 * Proxy support for outbound HTTP: read HTTPS_PROXY / HTTP_PROXY / ALL_PROXY,
 * honour NO_PROXY, and tunnel https through a CONNECT proxy.
 *
 * Kept in-tree instead of relying on `NODE_USE_ENV_PROXY`: the behaviour is
 * explicit, testable, and identical on every supported Node version.
 */

import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import zlib from "node:zlib";

const MAX_REDIRECTS = 5;
const DEFAULT_PORTS: Record<string, string> = { "http:": "80", "https:": "443" };

export type ProxyEnv = Record<string, string | undefined>;

/** `NO_PROXY` entries are comma separated: hosts, `.suffix`, `host:port`, `*`. */
export function matchesNoProxy(target: URL, spec: string): boolean {
	const host = target.hostname.toLowerCase().replace(/^\[|\]$/g, "");
	const port = target.port || DEFAULT_PORTS[target.protocol] || "";
	for (const raw of spec.split(",")) {
		const entry = raw.trim().toLowerCase();
		if (entry === "") continue;
		if (entry === "*") return true;

		const { host: entryHost, port: entryPort } = splitHostPort(entry);
		if (entryPort !== undefined && entryPort !== port) continue;
		const needle = entryHost.replace(/^\./, "");
		if (needle === "") continue;
		if (host === needle || host.endsWith(`.${needle}`)) return true;
	}
	return false;
}

function splitHostPort(entry: string): { host: string; port?: string } {
	if (entry.startsWith("[")) {
		const end = entry.indexOf("]");
		if (end !== -1) {
			const host = entry.slice(1, end);
			const rest = entry.slice(end + 1);
			return rest.startsWith(":") ? { host, port: rest.slice(1) } : { host };
		}
	}
	const colon = entry.lastIndexOf(":");
	// A bare IPv6 address has more than one colon; only split a single one.
	if (colon > 0 && entry.indexOf(":") === colon) {
		return { host: entry.slice(0, colon), port: entry.slice(colon + 1) };
	}
	return { host: entry };
}

/** The proxy to use for `target`, or `undefined` to connect directly. */
export function proxyForUrl(target: URL, env: ProxyEnv = process.env): URL | undefined {
	if (env.ASSAY_PROXY === "off") return undefined;

	const noProxy = env.NO_PROXY ?? env.no_proxy;
	if (noProxy !== undefined && matchesNoProxy(target, noProxy)) return undefined;

	const raw =
		target.protocol === "https:"
			? (env.HTTPS_PROXY ?? env.https_proxy ?? env.ALL_PROXY ?? env.all_proxy)
			: (env.HTTP_PROXY ?? env.http_proxy ?? env.ALL_PROXY ?? env.all_proxy);
	if (raw === undefined || raw.trim() === "") return undefined;

	try {
		return new URL(raw.includes("://") ? raw.trim() : `http://${raw.trim()}`);
	} catch {
		return undefined;
	}
}

export interface ProxyFetchOptions {
	headers?: Record<string, string>;
	signal?: AbortSignal;
	maxBytes: number;
	env?: ProxyEnv;
}

export interface ProxyFetchResult {
	url: string;
	status: number;
	statusText: string;
	headers: http.IncomingHttpHeaders;
	body: Buffer;
	truncated: boolean;
}

export async function proxyFetch(target: URL, options: ProxyFetchOptions): Promise<ProxyFetchResult> {
	const env = options.env ?? process.env;
	let current = target;

	for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
		const proxy = proxyForUrl(current, env);
		const headers: http.OutgoingHttpHeaders = { ...options.headers, host: current.host };
		const response = proxy
			? current.protocol === "https:"
				? await requestViaTunnel(proxy, current, headers, options.signal)
				: await requestViaProxy(proxy, current, headers, options.signal)
			: await requestDirect(current, headers, options.signal);

		const location = headerValue(response.headers.location);
		if (isRedirect(response.statusCode) && location !== undefined) {
			response.resume();
			const next = new URL(location, current);
			if (next.protocol !== "http:" && next.protocol !== "https:") {
				throw new Error(`refusing redirect to unsupported protocol "${next.protocol}"`);
			}
			current = next;
			continue;
		}

		const raw = await readCapped(response, options.maxBytes);
		const body = capDecoded(decodeBody(raw.buffer, headerValue(response.headers["content-encoding"])), options.maxBytes);
		return {
			url: current.href,
			status: response.statusCode ?? 0,
			statusText: response.statusMessage ?? "",
			headers: response.headers,
			body: body.buffer,
			truncated: raw.truncated || body.truncated,
		};
	}

	throw new Error(`too many redirects (more than ${MAX_REDIRECTS})`);
}

function isRedirect(status: number | undefined): boolean {
	return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function headerValue(value: string | string[] | undefined): string | undefined {
	return Array.isArray(value) ? value[0] : value;
}

function proxyAuthorization(proxy: URL): Record<string, string> {
	if (proxy.username === "" && proxy.password === "") return {};
	const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
	return { "proxy-authorization": `Basic ${Buffer.from(credentials).toString("base64")}` };
}

function proxyPort(proxy: URL): string {
	return proxy.port || DEFAULT_PORTS[proxy.protocol] || "80";
}

function requestDirect(
	target: URL,
	headers: http.OutgoingHttpHeaders,
	signal: AbortSignal | undefined,
): Promise<http.IncomingMessage> {
	return new Promise((resolve, reject) => {
		const transport = target.protocol === "https:" ? https : http;
		const request = transport.request(
			{
				protocol: target.protocol,
				hostname: target.hostname,
				port: target.port || undefined,
				path: `${target.pathname}${target.search}`,
				method: "GET",
				headers,
				signal,
			},
			resolve,
		);
		request.on("error", reject);
		request.end();
	});
}

/** Plain http through a proxy: absolute-form request line, no tunnel. */
function requestViaProxy(
	proxy: URL,
	target: URL,
	headers: http.OutgoingHttpHeaders,
	signal: AbortSignal | undefined,
): Promise<http.IncomingMessage> {
	return new Promise((resolve, reject) => {
		const transport = proxy.protocol === "https:" ? https : http;
		const request = transport.request(
			{
				hostname: proxy.hostname,
				port: proxyPort(proxy),
				method: "GET",
				path: target.href,
				headers: { ...headers, ...proxyAuthorization(proxy) },
				signal,
			},
			resolve,
		);
		request.on("error", reject);
		request.end();
	});
}

/** https through a proxy: CONNECT, then TLS inside the tunnel. */
async function requestViaTunnel(
	proxy: URL,
	target: URL,
	headers: http.OutgoingHttpHeaders,
	signal: AbortSignal | undefined,
): Promise<http.IncomingMessage> {
	const socket = await connectTunnel(proxy, target, signal);
	return new Promise((resolve, reject) => {
		const request = https.request(
			{
				hostname: target.hostname,
				port: target.port || undefined,
				path: `${target.pathname}${target.search}`,
				method: "GET",
				headers,
				agent: false,
				createConnection: () => socket,
			},
			resolve,
		);
		request.on("error", (error) => {
			socket.destroy();
			reject(error);
		});
		request.end();
	});
}

function connectTunnel(proxy: URL, target: URL, signal: AbortSignal | undefined): Promise<tls.TLSSocket> {
	const port = target.port || DEFAULT_PORTS[target.protocol] || "443";
	const authority = `${target.hostname}:${port}`;
	return new Promise((resolve, reject) => {
		const transport = proxy.protocol === "https:" ? https : http;
		const request = transport.request({
			hostname: proxy.hostname,
			port: proxyPort(proxy),
			method: "CONNECT",
			path: authority,
			headers: { host: authority, ...proxyAuthorization(proxy) },
			signal,
		});
		request.on("connect", (response, socket) => {
			if (response.statusCode !== 200) {
				socket.destroy();
				reject(new Error(`proxy CONNECT ${authority} failed: HTTP ${response.statusCode ?? 0}`));
				return;
			}
			const servername = net.isIP(target.hostname) === 0 ? target.hostname : undefined;
			const secure = tls.connect({ socket, servername });
			secure.once("secureConnect", () => resolve(secure));
			secure.once("error", reject);
		});
		request.on("error", reject);
		request.end();
	});
}

function readCapped(stream: http.IncomingMessage, maxBytes: number): Promise<{ buffer: Buffer; truncated: boolean }> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let total = 0;
		let truncated = false;
		stream.on("data", (chunk: Buffer) => {
			if (truncated) return;
			const remaining = maxBytes - total;
			if (chunk.length >= remaining) {
				chunks.push(chunk.subarray(0, Math.max(0, remaining)));
				total = maxBytes;
				truncated = true;
				stream.destroy();
				resolve({ buffer: Buffer.concat(chunks), truncated: true });
				return;
			}
			chunks.push(chunk);
			total += chunk.length;
		});
		stream.on("end", () => resolve({ buffer: Buffer.concat(chunks), truncated }));
		stream.on("error", reject);
	});
}

function decodeBody(buffer: Buffer, encoding: string | undefined): Buffer {
	const value = (encoding ?? "").toLowerCase().trim();
	try {
		if (value === "gzip" || value === "x-gzip") return zlib.gunzipSync(buffer);
		if (value === "deflate") return zlib.inflateSync(buffer);
		if (value === "br") return zlib.brotliDecompressSync(buffer);
	} catch {
		// Leave the bytes alone: a corrupt body is more useful than nothing.
	}
	return buffer;
}

function capDecoded(buffer: Buffer, maxBytes: number): { buffer: Buffer; truncated: boolean } {
	if (buffer.length <= maxBytes) return { buffer, truncated: false };
	return { buffer: buffer.subarray(0, maxBytes), truncated: true };
}

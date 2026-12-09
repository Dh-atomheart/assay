import assert from "node:assert/strict";
import http from "node:http";
import { after, before, test } from "node:test";
import type { AddressInfo } from "node:net";
import { matchesNoProxy, proxyFetch, proxyForUrl } from "../src/util/proxy.ts";

// ---------------------------------------------------------------------------
// Selection
// ---------------------------------------------------------------------------

test("proxy: NO_PROXY matches hosts, suffixes, ports and *", () => {
	const url = new URL("https://api.example.com/v1");

	assert.equal(matchesNoProxy(url, "example.com"), true);
	assert.equal(matchesNoProxy(url, ".example.com"), true);
	assert.equal(matchesNoProxy(url, "api.example.com"), true);
	assert.equal(matchesNoProxy(url, "other.com,example.com"), true);
	assert.equal(matchesNoProxy(url, "badexample.com"), false);
	assert.equal(matchesNoProxy(url, "example.com:8443"), false);
	assert.equal(matchesNoProxy(url, "example.com:443"), true);
	assert.equal(matchesNoProxy(url, "*"), true);
	assert.equal(matchesNoProxy(new URL("http://[::1]:8080/"), "[::1]"), true);
});

test("proxy: https uses HTTPS_PROXY, http uses HTTP_PROXY, ALL_PROXY is the fallback", () => {
	const httpsUrl = new URL("https://example.com/");
	const httpUrl = new URL("http://example.com/");

	assert.equal(proxyForUrl(httpsUrl, { HTTPS_PROXY: "http://127.0.0.1:7890" })?.port, "7890");
	assert.equal(proxyForUrl(httpUrl, { HTTP_PROXY: "http://127.0.0.1:8888" })?.port, "8888");
	assert.equal(proxyForUrl(httpUrl, { ALL_PROXY: "127.0.0.1:9999" })?.port, "9999");
	assert.equal(proxyForUrl(httpsUrl, { HTTP_PROXY: "http://127.0.0.1:8888" }), undefined);
	assert.equal(proxyForUrl(httpsUrl, {}), undefined);
});

test("proxy: NO_PROXY and ASSAY_PROXY=off both disable the proxy", () => {
	const url = new URL("https://internal.corp/");
	assert.equal(proxyForUrl(url, { HTTPS_PROXY: "http://127.0.0.1:7890", NO_PROXY: "corp" }), undefined);
	assert.equal(proxyForUrl(url, { HTTPS_PROXY: "http://127.0.0.1:7890", ASSAY_PROXY: "off" }), undefined);
});

// ---------------------------------------------------------------------------
// Plain HTTP through a proxy
// ---------------------------------------------------------------------------

let target: http.Server;
let proxy: http.Server;
let targetUrl: string;
let proxyUrl: string;
let seen: string[] = [];
let seenAuth: Array<string | undefined> = [];

before(async () => {
	target = http.createServer((request, response) => {
		response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
		response.end(`hello ${request.url ?? ""}`);
	});
	await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
	targetUrl = `http://127.0.0.1:${(target.address() as AddressInfo).port}`;

	proxy = http.createServer((request, response) => {
		seen.push(request.url ?? "");
		seenAuth.push(request.headers["proxy-authorization"] as string | undefined);
		const upstream = http.request(request.url ?? "", { method: request.method }, (upstreamResponse) => {
			response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
			upstreamResponse.pipe(response);
		});
		upstream.on("error", () => {
			response.writeHead(502);
			response.end("proxy error");
		});
		upstream.end();
	});
	// HTTPS targets arrive as CONNECT; reject so tests never touch TLS.
	proxy.on("connect", (request, socket) => {
		seen.push(`CONNECT ${request.url ?? ""}`);
		seenAuth.push(request.headers["proxy-authorization"] as string | undefined);
		socket.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
	});
	await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
	proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
});

after(async () => {
	await new Promise<void>((resolve) => proxy.close(() => resolve()));
	await new Promise<void>((resolve) => target.close(() => resolve()));
});

test("proxy: http fetches use an absolute-form request through the proxy", async () => {
	seen = [];
	seenAuth = [];
	const result = await proxyFetch(new URL(`${targetUrl}/a?b=1`), {
		maxBytes: 1024,
		env: { HTTP_PROXY: proxyUrl },
	});

	assert.equal(result.status, 200);
	assert.equal(result.body.toString("utf8"), "hello /a?b=1");
	assert.equal(seen.length, 1);
	assert.equal(seen[0], `${targetUrl}/a?b=1`, "absolute URL reaches the proxy");
});

test("proxy: NO_PROXY connects directly instead of through the proxy", async () => {
	seen = [];
	const result = await proxyFetch(new URL(`${targetUrl}/direct`), {
		maxBytes: 1024,
		env: { HTTP_PROXY: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1" },
	});

	assert.equal(result.body.toString("utf8"), "hello /direct");
	assert.equal(seen.length, 0);
});

test("proxy: https target issues CONNECT with credentials and reports a 407", async () => {
	seen = [];
	seenAuth = [];
	await assert.rejects(
		proxyFetch(new URL("https://example.com/"), {
			maxBytes: 1024,
			env: { HTTPS_PROXY: `http://user:secret@127.0.0.1:${(proxy.address() as AddressInfo).port}` },
		}),
		/proxy CONNECT example\.com:443 failed: HTTP 407/,
	);
	assert.deepEqual(seen, ["CONNECT example.com:443"]);
	const auth = seenAuth[0];
	assert.equal(auth, `Basic ${Buffer.from("user:secret").toString("base64")}`);
});

test("proxy: redirects are followed and re-routed per hop", async () => {
	const redirector = http.createServer((request, response) => {
		if (request.url === "/start") {
			response.writeHead(302, { location: `http://127.0.0.1:${(redirector.address() as AddressInfo).port}/end` });
			response.end();
			return;
		}
		response.writeHead(200);
		response.end("done");
	});
	await new Promise<void>((resolve) => redirector.listen(0, "127.0.0.1", resolve));
	const port = (redirector.address() as AddressInfo).port;

	try {
		const result = await proxyFetch(new URL(`http://127.0.0.1:${port}/start`), {
			maxBytes: 1024,
			env: { HTTP_PROXY: proxyUrl, NO_PROXY: "127.0.0.1" },
		});
		assert.equal(result.status, 200);
		assert.equal(result.body.toString("utf8"), "done");
	} finally {
		await new Promise<void>((resolve) => redirector.close(() => resolve()));
	}
});

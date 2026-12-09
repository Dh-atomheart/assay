import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { credentialsPath, getCredential, removeCredential, setCredential, storedProviders } from "../src/config/credentials.ts";
import { buildTransport } from "../src/provider/transport.ts";

let home: string;
const prior = process.env.ASSAY_HOME;

beforeEach(() => {
	home = fs.mkdtempSync(path.join(os.tmpdir(), "assay-creds-"));
	process.env.ASSAY_HOME = home;
});

afterEach(() => {
	if (prior === undefined) delete process.env.ASSAY_HOME;
	else process.env.ASSAY_HOME = prior;
	fs.rmSync(home, { recursive: true, force: true });
});

test("credentials: stores, reads, lists and removes keys", () => {
	assert.equal(getCredential("deepseek"), undefined);
	setCredential("deepseek", "sk-test");
	setCredential("groq", "gsk-test");

	assert.equal(getCredential("deepseek"), "sk-test");
	assert.deepEqual(storedProviders(), ["deepseek", "groq"]);

	const parsed = JSON.parse(fs.readFileSync(credentialsPath(), "utf8"));
	assert.equal(parsed.deepseek, "sk-test");

	removeCredential("deepseek");
	assert.equal(getCredential("deepseek"), undefined);
	assert.deepEqual(storedProviders(), ["groq"]);

	removeCredential("groq");
	assert.equal(fs.existsSync(credentialsPath()), false, "the file disappears with the last key");
});

test("credentials: a malformed store degrades to empty instead of throwing", () => {
	fs.mkdirSync(home, { recursive: true });
	fs.writeFileSync(credentialsPath(), "{not json");
	assert.equal(getCredential("x"), undefined);
	setCredential("x", "k");
	assert.equal(getCredential("x"), "k");
});

test("transport: a stored key is used when no environment variable is set", () => {
	const priorKey = process.env.DEEPSEEK_API_KEY;
	delete process.env.DEEPSEEK_API_KEY;
	try {
		setCredential("deepseek", "sk-stored");
		const transport = buildTransport({
			id: "deepseek",
			label: "DeepSeek",
			api: "openai-completions",
			baseUrl: "https://api.deepseek.com",
			auth: "bearer",
			env: ["DEEPSEEK_API_KEY"],
			models: [],
		});
		assert.equal(transport.apiKey, "sk-stored");
		assert.equal(transport.keySource, "~/.assay/credentials.json");
		assert.equal(transport.headers["authorization"], "Bearer sk-stored");
	} finally {
		if (priorKey === undefined) delete process.env.DEEPSEEK_API_KEY;
		else process.env.DEEPSEEK_API_KEY = priorKey;
	}
});

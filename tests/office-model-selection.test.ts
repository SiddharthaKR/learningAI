/**
 * Model selection (owner, 2026-11-27; no fallback, 2026-12-04): model 1 is
 * LLM_*, then LLM_2_*, LLM_3_*… each with its own server URL. A server's
 * models are what its last Settings → Reload found. A session keeps its
 * picked model; when that model is no longer available the session is
 * refused, never moved to another model.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, beforeEach, describe, it } from "node:test";

const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "lh-office-model-selection-"));
process.env.LH_DATA_DIR = tmpData;
// Model 2 on another host (the Mac at .187 in production).
process.env.LLM_2_BASE_URL = "http://10.0.0.187:1234/v1";
process.env.LLM_2_CONTEXT_WINDOW = "32768";
process.env.LLM_2_MAX_TOKENS = "4096";
process.env.LLM_2_VISION = "false";
process.env.LLM_2_REASONING = "true";
// The name its menu heading and labels show (owner, 2026-12-05).
process.env.LLM_2_NAME = "Server 187";
process.env.NO_PROXY = `${process.env.NO_PROXY},10.0.0.187`;

const { officeModels, officeModel, officeModelLabel, OfficeModelUnavailableError } = await import("../src/server/office-config.ts");
const { POST } = await import("../app/api/chats/route.ts");
const { PUT: PUT_SETTINGS } = await import("../app/api/chats/[id]/settings/route.ts");
const { chatStore, settingsStore } = await import("./support/test-stores.ts");
const { seedOfficeModels } = await import("./support/office-models.ts");
const { piEngineForSpec } = await import("../src/agent/models.ts");
const { sessionModelSpec } = await import("../src/server/chat-handler.ts");
const { beginTurn, endTurn } = await import("../src/server/turn-liveness.ts");
const { newModelSwitchedMessage } = await import("../src/core/model-switch.ts");
const { toLlmMessages } = await import("../src/core/native-messages.ts");
const { projectView } = await import("../src/core/view.ts");

after(() => fs.rmSync(tmpData, { recursive: true, force: true }));

const MODEL_1 = "test-model";
const MODEL_1_ID = `server-1::${MODEL_1}`;
const MODEL_2_ID = "server-2::openai/gpt-oss-20b";
const UNAVAILABLE = /is not available\. Pick another model\./;

beforeEach(() => {
	seedOfficeModels({ "server-1": [MODEL_1], "server-2": ["openai/gpt-oss-20b"] });
	settingsStore.writeSettings({ version: 1, models: { defaultModel: MODEL_1_ID } });
});

function withEnv(vars: Record<string, string | undefined>, fn: () => void): void {
	const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
	for (const [k, v] of Object.entries(vars)) v === undefined ? delete process.env[k] : (process.env[k] = v);
	try { fn(); } finally {
		for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
	}
}

function post(body: Record<string, unknown>): Promise<Response> {
	return POST(new Request("http://test/api/chats", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ title: "teach me ohms law", ...body }),
	}));
}

function putModel(id: string, model: string): Promise<Response> {
	return PUT_SETTINGS(new Request(`http://test/api/chats/${id}/settings`, {
		method: "PUT",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ model: { provider: "office", id: model } }),
	}), { params: Promise.resolve({ id }) });
}

describe("officeModels", () => {
	it("lists each server's reloaded models, each with its own URL", () => {
		const models = officeModels();
		assert.deepEqual(models.map((m) => m.model), [MODEL_1_ID, MODEL_2_ID]);
		assert.equal(officeModel("openai/gpt-oss-20b")?.model, MODEL_2_ID, "unique legacy ids migrate");
		assert.equal(officeModel(MODEL_2_ID)?.baseUrl, "http://10.0.0.187:1234/v1");
		assert.equal(officeModel(MODEL_2_ID)?.upstreamModel, "openai/gpt-oss-20b");
		assert.equal(officeModel(MODEL_2_ID)?.contextWindow, 32768);
		assert.equal(models[0]!.baseUrl, process.env.LLM_BASE_URL!.replace(/\/$/u, ""));
	});

	it("stops at the first missing number", () => {
		withEnv({ LLM_4_BASE_URL: "http://10.0.0.187:1234/v1" }, () => {
			assert.equal(officeModels().length, 2, "no LLM_3_* — LLM_4_* is not read");
		});
	});

	it("names missing settings and unlisted hosts; duplicate upstream ids stay distinct", () => {
		withEnv({ LLM_3_BASE_URL: "http://10.0.0.187:1234/v1" }, () => {
			assert.throws(() => officeModels(), /LLM_3_CONTEXT_WINDOW is required/);
		});
		withEnv({ LLM_3_BASE_URL: "http://10.9.9.9:1234/v1" }, () => {
			assert.throws(() => officeModels(), /NO_PROXY must include the internal LLM host 10\.9\.9\.9/);
		});
		seedOfficeModels({ "server-1": [MODEL_1], "server-2": ["openai/gpt-oss-20b"], "server-3": ["openai/gpt-oss-20b"] });
		withEnv({
			LLM_3_BASE_URL: "http://10.0.0.187:1234/v1", LLM_3_CONTEXT_WINDOW: "1",
			LLM_3_MAX_TOKENS: "1", LLM_3_VISION: "false", LLM_3_REASONING: "false",
		}, () => {
			assert.deepEqual(officeModels().slice(-2).map((model) => model.model), [
				MODEL_2_ID,
				"server-3::openai/gpt-oss-20b",
			]);
		});
	});

	it("names a server by LLM_n_NAME, else by its address", () => {
		assert.equal(officeModel(MODEL_2_ID)?.label, "Server 187");
		assert.equal(officeModel(MODEL_1_ID)?.label, ".1", "no name: the address's last part");
		assert.equal(officeModelLabel(officeModel(MODEL_2_ID)!), "Server 187 · openai/gpt-oss-20b");
	});

	it("reads an optional LM Studio status address, checked like the base URL", () => {
		withEnv({ LLM_2_STATUS_URL: "http://10.0.0.187:1234/" }, () => {
			assert.equal(officeModel(MODEL_2_ID)?.statusUrl, "http://10.0.0.187:1234");
		});
		withEnv({ LLM_2_STATUS_URL: "http://10.9.9.9:1234" }, () => {
			assert.throws(() => officeModels(), /NO_PROXY must include the internal LLM host 10\.9\.9\.9/);
		});
		withEnv({ LLM_2_STATUS_URL: "ftp://10.0.0.187" }, () => {
			assert.throws(() => officeModels(), /LLM_2_STATUS_URL must be an HTTP\(S\) address/);
		});
		assert.equal(officeModel(MODEL_2_ID)?.statusUrl, undefined);
	});

	it("ignores reloaded models of a server no longer configured", () => {
		withEnv({ LLM_2_BASE_URL: undefined }, () => {
			assert.deepEqual(officeModels().map((m) => m.model), [MODEL_1_ID]);
		});
	});
});

describe("a session's model", () => {
	it("builds its engine against its own server and limits", () => {
		const engine = piEngineForSpec({ provider: "office", id: "openai/gpt-oss-20b" });
		assert.equal(engine.model.baseUrl, "http://10.0.0.187:1234/v1");
		assert.equal(engine.model.contextWindow, 32768);
		assert.equal(engine.model.maxTokens, 4096);
	});

	it("refuses an engine for a model that is not available", () => {
		assert.throws(() => piEngineForSpec({ provider: "office", id: "server-1::removed-model" }));
	});
});

describe("POST /api/chats with a picked model", () => {
	it("stamps the picked model on the new session; jobs and compaction read it", async () => {
		const response = await post({ model: "openai/gpt-oss-20b" });
		assert.equal(response.status, 200);
		const { id } = await response.json() as { id: string };
		assert.deepEqual(chatStore.getChat(id)?.settings, { model: { provider: "office", id: MODEL_2_ID } });
		assert.deepEqual(sessionModelSpec(id, chatStore), { provider: "office", id: MODEL_2_ID });
	});

	it("uses the account default when no model is sent, and refuses an unknown name", async () => {
		const { id } = await (await post({})).json() as { id: string };
		assert.deepEqual(chatStore.getChat(id)?.settings, { model: { provider: "office", id: MODEL_1_ID } });
		assert.equal((await post({ model: "not-configured" })).status, 400);
		assert.equal((await post({ model: 7 })).status, 400);
	});

	it("uses the first available model when no model is sent and no default was ever chosen", async () => {
		settingsStore.writeSettings({ version: 1 });
		const { id } = await (await post({})).json() as { id: string };
		assert.deepEqual(chatStore.getChat(id)?.settings, { model: { provider: "office", id: MODEL_1_ID } });
	});

	it("refuses a new session with no model sent when the chosen default is unavailable", async () => {
		settingsStore.writeSettings({ version: 1, models: { defaultModel: MODEL_2_ID } });
		seedOfficeModels({ "server-1": [MODEL_1] });
		const response = await post({});
		assert.equal(response.status, 400);
		assert.match(((await response.json()) as { error: string }).error, /Settings → Models/);
	});

	it("refuses a session whose model is unavailable — or another provider's pin — never moving it", async () => {
		const { id } = await (await post({ model: "openai/gpt-oss-20b" })).json() as { id: string };
		chatStore.saveSettings(id, { model: { provider: "office", id: "server-1::removed-model" } });
		assert.throws(() => sessionModelSpec(id, chatStore), (error: unknown) =>
			error instanceof OfficeModelUnavailableError && error.message === ".1 · removed-model is not available. Pick another model.");
		chatStore.saveSettings(id, { model: { provider: "openrouter", id: "openai/gpt-oss-20b" } });
		assert.throws(() => sessionModelSpec(id, chatStore), UNAVAILABLE, "only office pins select a model");
	});

	it("refuses a session whose server failed its last reload", async () => {
		const { id } = await (await post({ model: "openai/gpt-oss-20b" })).json() as { id: string };
		seedOfficeModels({ "server-1": [MODEL_1] });
		assert.throws(() => sessionModelSpec(id, chatStore), /Server 187 · openai\/gpt-oss-20b is not available/);
	});

	it("gives notes extraction (no chat) the account default; an unavailable default is refused", () => {
		settingsStore.writeSettings({ version: 1, models: { defaultModel: MODEL_2_ID } });
		assert.deepEqual(sessionModelSpec(undefined, chatStore), { provider: "office", id: MODEL_2_ID });
		seedOfficeModels({ "server-1": [MODEL_1] });
		assert.throws(() => sessionModelSpec(undefined, chatStore), /Settings → Models/);
		settingsStore.writeSettings({ version: 1 });
		assert.deepEqual(sessionModelSpec(undefined, chatStore), { provider: "office", id: MODEL_1_ID }, "never chosen: first available");
	});

	it("refuses when no model is available at all", () => {
		settingsStore.writeSettings({ version: 1 });
		seedOfficeModels({});
		assert.throws(() => sessionModelSpec(undefined, chatStore), /reload models in Settings/);
	});
});

describe("mid-session model selection", () => {
	it("switches the stored engine for the next turn", async () => {
		const { id } = await (await post({ model: MODEL_1 })).json() as { id: string };
		const response = await putModel(id, "openai/gpt-oss-20b");
		assert.equal(response.status, 200);
		assert.deepEqual(chatStore.getChat(id)?.settings?.model, { provider: "office", id: MODEL_2_ID });
		assert.deepEqual(sessionModelSpec(id, chatStore), { provider: "office", id: MODEL_2_ID });
	});

	it("rejects an unavailable model without changing the session", async () => {
		const { id } = await (await post({ model: MODEL_1 })).json() as { id: string };
		const before = chatStore.getChat(id)?.settings;
		assert.equal((await putModel(id, "not-configured")).status, 400);
		assert.deepEqual(chatStore.getChat(id)?.settings, before);
	});

	it("refuses a switch while a response owns the session", async () => {
		const { id } = await (await post({ model: MODEL_1 })).json() as { id: string };
		assert.equal(beginTurn(id), true);
		try {
			assert.equal((await putModel(id, "openai/gpt-oss-20b")).status, 409);
			assert.deepEqual(chatStore.getChat(id)?.settings?.model, { provider: "office", id: MODEL_1_ID });
		} finally {
			endTurn(id);
		}
	});
});

describe("the model-switched line (records written before 2026-12-04)", () => {
	it("is shown in the chat and never sent to the model", () => {
		const line = newModelSwitchedMessage("chat_x", "openai/gpt-oss-20b", MODEL_1);
		const record = [{ id: "u1", role: "user", content: "hi", timestamp: 1 }, line];
		assert.ok(!JSON.stringify(toLlmMessages(record as never)).includes("gpt-oss"));
		const parts = projectView(record as never).flatMap((m) => m.parts);
		assert.deepEqual(parts.find((p) => p.type === "data-model-switched")?.data, { from: "openai/gpt-oss-20b", to: MODEL_1 });
	});

	it("uses the approved wording in both languages", async () => {
		const en = JSON.parse(fs.readFileSync("locales/en.json", "utf8"));
		const ja = JSON.parse(fs.readFileSync("locales/ja.json", "utf8"));
		assert.equal(en.chat.modelSwitched, "{old} is no longer available. Continuing with {new}.");
		assert.equal(ja.chat.modelSwitched, "{old} は利用できなくなりました。{new} で続けます。");
	});
});

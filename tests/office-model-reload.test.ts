import assert from "node:assert/strict";
import fs from "node:fs";
import { beforeEach, describe, it } from "node:test";
import { MODEL_REGISTRY_FILE } from "../config.ts";

process.env.LLM_2_BASE_URL = "http://172.20.1.158:1234/v1";
process.env.LLM_2_CONTEXT_WINDOW = "32768";
process.env.LLM_2_MAX_TOKENS = "4096";
process.env.LLM_2_VISION = "true";
process.env.LLM_2_REASONING = "true";
process.env.NO_PROXY = `${process.env.NO_PROXY},172.20.1.158`;

const { reloadOfficeModels, reloadOfficeModelsAtStartup } = await import("../src/server/office-model-registry.ts");
const { officeModels } = await import("../src/core/office-config.ts");
const { modelCatalog } = await import("../src/server/model-catalog.ts");

beforeEach(() => {
  fs.rmSync(MODEL_REGISTRY_FILE, { force: true });
});

function response(models: string[]): Response {
  return Response.json({ data: models.map((id) => ({ id, object: "model" })) });
}

describe("office model reload", () => {
  it("discovers both servers and keeps duplicate upstream ids separately routable", async () => {
    const statuses = await reloadOfficeModels(async (input) => {
      const url = String(input);
      return url.includes("172.20.1.158") ? response(["shared", "only-158"]) : response(["shared", "only-126"]);
    });
    assert.deepEqual(statuses.map((status) => status.models), [
      ["only-126", "shared"],
      ["only-158", "shared"],
    ]);
    assert.deepEqual(officeModels().map((model) => model.model), [
      "server-1::only-126",
      "server-1::shared",
      "server-2::only-158",
      "server-2::shared",
    ]);
  });

  it("lists nothing from a server whose last reload failed, and remembers the failure", async () => {
    await reloadOfficeModels(async () => response(["old"]));
    const statuses = await reloadOfficeModels(async (input) => {
      if (String(input).includes("172.20.1.158")) throw new Error("offline");
      return response(["new"]);
    });
    assert.deepEqual(statuses[0]?.models, ["new"]);
    assert.deepEqual(statuses[1]?.models, []);
    assert.equal(statuses[1]?.error, "offline");
    assert.deepEqual(officeModels().map((model) => model.model), ["server-1::new"]);
    const saved = JSON.parse(fs.readFileSync(MODEL_REGISTRY_FILE, "utf8"));
    assert.equal(saved.servers["server-2"].error, "offline", "a restart still knows the server failed");
  });

  it("lists a failed server again after a successful reload", async () => {
    await reloadOfficeModels(async (input) => {
      if (String(input).includes("172.20.1.158")) throw new Error("offline");
      return response(["a"]);
    });
    const statuses = await reloadOfficeModels(async () => response(["a"]));
    assert.equal(statuses[1]?.error, undefined);
    assert.deepEqual(officeModels().map((model) => model.model), ["server-1::a", "server-2::a"]);
  });

  it("keeps only the models LM Studio reports loaded, and no embedding models", async () => {
    const statuses = await reloadOfficeModels(async (input) => {
      const url = String(input);
      if (url.endsWith("/api/v0/models")) {
        return Response.json({ data: [
          { id: "gpt-oss-120b", type: "llm", state: "loaded" },
          { id: "qwen-27b", type: "llm", state: "not-loaded" },
          { id: "text-embedding-nomic", type: "embeddings", state: "loaded" },
        ] });
      }
      return response(["gpt-oss-120b", "qwen-27b", "text-embedding-nomic"]);
    });
    assert.deepEqual(statuses.map((status) => status.models), [["gpt-oss-120b"], ["gpt-oss-120b"]]);
  });

  it("lists nothing from a server with no model loaded, and says why", async () => {
    const statuses = await reloadOfficeModels(async (input) => {
      if (String(input).endsWith("/api/v0/models")) return Response.json({ data: [{ id: "qwen-27b", type: "llm", state: "not-loaded" }] });
      return response(["qwen-27b"]);
    });
    assert.deepEqual(statuses[0]?.models, []);
    assert.equal(statuses[0]?.error, "No model is loaded");
    assert.deepEqual(officeModels(), []);
  });

  it("uses /v1/models when the server does not report loaded state (a proxy, Ollama)", async () => {
    const urls: string[] = [];
    const statuses = await reloadOfficeModels(async (input) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith("/api/v0/models")) return new Response("not found", { status: 404 });
      return response(["gemma-4-26b"]);
    });
    assert.deepEqual(statuses[0]?.models, ["gemma-4-26b"]);
    assert.equal(statuses[0]?.error, undefined);
    assert.ok(urls.includes("http://127.0.0.1:1234/api/v0/models"), "the state list sits beside /v1 on the same server");
  });

  it("asks LLM_n_STATUS_URL which models are loaded when the base URL is a proxy", async () => {
    process.env.LLM_2_STATUS_URL = "http://172.20.1.158:5555";
    try {
      const urls: string[] = [];
      const statuses = await reloadOfficeModels(async (input) => {
        const url = String(input);
        urls.push(url);
        if (url === "http://172.20.1.158:5555/api/v0/models") {
          return Response.json({ data: [
            { id: "gemma-4-26b", type: "llm", state: "loaded" },
            { id: "qwen-27b", type: "llm", state: "not-loaded" },
            { id: "text-embedding-nomic", type: "embeddings", state: "loaded" },
          ] });
        }
        if (url.endsWith("/api/v0/models")) return new Response("not found", { status: 404 });
        return response(["gemma-4-26b", "qwen-27b", "text-embedding-nomic"]);
      });
      assert.deepEqual(statuses[1]?.models, ["gemma-4-26b"]);
      assert.ok(!urls.includes("http://172.20.1.158:1234/api/v0/models"), "the status address replaces the guess beside /v1");
    } finally {
      delete process.env.LLM_2_STATUS_URL;
    }
  });

  it("fails a server whose status address does not answer — it was set on purpose", async () => {
    process.env.LLM_2_STATUS_URL = "http://172.20.1.158:5555";
    try {
      const statuses = await reloadOfficeModels(async (input) => {
        if (String(input).startsWith("http://172.20.1.158:5555")) return new Response("down", { status: 500 });
        if (String(input).endsWith("/api/v0/models")) return new Response("not found", { status: 404 });
        return response(["gemma-4-26b"]);
      });
      assert.deepEqual(statuses[1]?.models, []);
      assert.equal(statuses[1]?.error, "Status URL did not answer: HTTP 500");
    } finally {
      delete process.env.LLM_2_STATUS_URL;
    }
  });

  it("lists nothing before the first reload, even with LLM_MODEL set", () => {
    const legacy1 = process.env.LLM_MODEL;
    process.env.LLM_MODEL = "seeded";
    process.env.LLM_2_MODEL = "seeded-2";
    try {
      assert.deepEqual(officeModels(), []);
    } finally {
      process.env.LLM_MODEL = legacy1;
      delete process.env.LLM_2_MODEL;
    }
  });

  it("keeps the catalog route usable before the first reload", () => {
    const legacy1 = process.env.LLM_MODEL;
    const legacy2 = process.env.LLM_2_MODEL;
    delete process.env.LLM_MODEL;
    delete process.env.LLM_2_MODEL;
    try {
      const catalog = modelCatalog();
      assert.deepEqual(catalog.models, []);
      assert.equal(catalog.defaults, null);
      assert.equal(catalog.servers?.length, 2);
    } finally {
      if (legacy1) process.env.LLM_MODEL = legacy1;
      if (legacy2) process.env.LLM_2_MODEL = legacy2;
    }
  });
});

describe("reload at server start (owner, 2026-12-05)", () => {
  it("fills the list on start, so nobody has to press Reload after a deploy", async () => {
    await reloadOfficeModelsAtStartup(async () => response(["gpt-oss-120b"]));
    assert.deepEqual(officeModels().map((model) => model.model), ["server-1::gpt-oss-120b", "server-2::gpt-oss-120b"]);
  });

  it("never stops the server from starting — a down server or a broken .env is only logged", async () => {
    await reloadOfficeModelsAtStartup(async () => { throw new Error("offline"); });
    assert.deepEqual(officeModels(), []);
    const saved = process.env.LLM_BASE_URL;
    process.env.LLM_BASE_URL = "not a url";
    try {
      await reloadOfficeModelsAtStartup(async () => response(["x"]));
    } finally {
      process.env.LLM_BASE_URL = saved;
    }
  });
});

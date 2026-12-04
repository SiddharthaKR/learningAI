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

const { reloadOfficeModels } = await import("../src/server/office-model-registry.ts");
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

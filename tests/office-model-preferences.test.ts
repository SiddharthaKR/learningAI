import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fixedOfficeModelSpec, officeModel } from "../src/core/office-config.ts";
import { accountOfficeRuntimeSpec, storesForUser } from "../src/server/stores.ts";
import { runAsUser } from "../src/server/user-scope.ts";

describe("account-scoped office model preferences", () => {
  it("keeps defaults and generation settings isolated between accounts", () => {
    const model = fixedOfficeModelSpec();
    const serverId = officeModel(model.id)!.id;
    storesForUser("model_alice").settingsStore.writeSettings({
      version: 1,
      models: { defaultModel: model.id, servers: { [serverId]: { temperature: 0.2, thinking: false } } },
    });
    storesForUser("model_bob").settingsStore.writeSettings({
      version: 1,
      models: { defaultModel: model.id, servers: { [serverId]: { temperature: 1.1, thinking: true } } },
    });

    const alice = runAsUser("model_alice", () => accountOfficeRuntimeSpec(undefined));
    const bob = runAsUser("model_bob", () => accountOfficeRuntimeSpec(undefined));
    assert.equal(alice.temperature, 0.2);
    assert.equal(alice.thinkingLevel, "off");
    assert.equal(bob.temperature, 1.1);
    assert.equal(bob.thinkingLevel, "medium");
  });
});

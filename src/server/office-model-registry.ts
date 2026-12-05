import fs from "node:fs";
import path from "node:path";
import { MODEL_REGISTRY_FILE } from "../../config.ts";
import { availableServerModels, officeServers, readOfficeRegistry, type OfficeRegistrySnapshot } from "../core/office-config.ts";

export interface OfficeServerReloadStatus {
  id: string;
  label: string;
  baseUrl: string;
  models: string[];
  updatedAt?: string;
  error?: string;
  contextWindow: number;
  maxTokens: number;
  vision: boolean;
  reasoning: boolean;
}

function modelIds(payload: unknown): string[] {
  if (!payload || typeof payload !== "object" || !Array.isArray((payload as { data?: unknown }).data)) {
    throw new Error("Invalid /models response");
  }
  return [...new Set((payload as { data: unknown[] }).data.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const id = (entry as { id?: unknown }).id;
    return typeof id === "string" && id.trim() ? [id.trim()] : [];
  }))].sort((a, b) => a.localeCompare(b));
}

/** LM Studio's loaded chat models (owner, 2026-12-05: never list an
 *  unloaded model). /v1/models can list every downloaded model, so ask
 *  LM Studio's own /api/v0/models beside it, which marks each model
 *  "loaded" or "not-loaded" and names embedding models. null when the
 *  server does not answer that way (a proxy, Ollama): /v1/models is then
 *  the only list there is. With LLM_n_STATUS_URL set (a proxied server)
 *  that address is asked instead, and must answer: it was set on purpose. */
async function loadedModelIds(server: { baseUrl: string; statusUrl?: string }, init: RequestInit, fetchFn: typeof fetch): Promise<Set<string> | null> {
  if (server.statusUrl) {
    const response = await fetchFn(`${server.statusUrl}/api/v0/models`, init).catch((error: unknown) => {
      throw new Error(`Status URL did not answer: ${error instanceof Error ? error.message : String(error)}`);
    });
    if (!response.ok) throw new Error(`Status URL did not answer: HTTP ${response.status}`);
    const loaded = loadedFrom(await response.json().catch(() => null));
    if (!loaded) throw new Error("Status URL did not list model states");
    return loaded;
  }
  try {
    const response = await fetchFn(`${server.baseUrl.replace(/\/v1$/u, "")}/api/v0/models`, init);
    return response.ok ? loadedFrom(await response.json()) : null;
  } catch {
    return null;
  }
}

/** The loaded chat model ids of an LM Studio /api/v0/models answer, or
 *  null when the answer does not carry model states. */
function loadedFrom(payload: unknown): Set<string> | null {
  const data = (payload as { data?: unknown } | null)?.data;
  if (!Array.isArray(data) || data.length === 0) return null;
  const entries = data as Array<{ id?: unknown; state?: unknown; type?: unknown }>;
  if (!entries.every((entry) => entry && typeof entry.id === "string" && typeof entry.state === "string")) return null;
  return new Set(entries
    .filter((entry) => entry.state === "loaded" && entry.type !== "embeddings")
    .map((entry) => (entry.id as string).trim()));
}

function writeRegistry(snapshot: OfficeRegistrySnapshot): void {
  fs.mkdirSync(path.dirname(MODEL_REGISTRY_FILE), { recursive: true });
  const temporary = `${MODEL_REGISTRY_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(snapshot, null, "\t"), "utf8");
  fs.renameSync(temporary, MODEL_REGISTRY_FILE);
}

export function officeServerStatuses(): OfficeServerReloadStatus[] {
  const snapshot = readOfficeRegistry();
  return officeServers().map((server) => {
    const entry = snapshot.servers[server.id];
    return {
      id: server.id,
      label: server.label,
      baseUrl: server.baseUrl,
      models: availableServerModels(snapshot, server.id),
      contextWindow: server.contextWindow,
      maxTokens: server.maxTokens,
      vision: server.vision,
      reasoning: server.reasoning,
      ...(entry?.updatedAt ? { updatedAt: entry.updatedAt } : {}),
      ...(entry?.error ? { error: entry.error } : {}),
    };
  });
}

/** Refresh servers independently. A failure is saved with the server, which
 *  then lists no models until a later reload succeeds; its last list stays
 *  in the file but is never offered. */
export async function reloadOfficeModels(fetchFn: typeof fetch = fetch): Promise<OfficeServerReloadStatus[]> {
  const snapshot = readOfficeRegistry();
  await Promise.all(officeServers().map(async (server) => {
    try {
      const init = {
        signal: AbortSignal.timeout(5000),
        headers: server.apiKey ? { authorization: `Bearer ${server.apiKey}` } : undefined,
      };
      const response = await fetchFn(`${server.baseUrl}/models`, init);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const listed = modelIds(await response.json());
      if (listed.length === 0) throw new Error("Server returned no models");
      const loaded = await loadedModelIds(server, init, fetchFn);
      const models = loaded ? listed.filter((id) => loaded.has(id)) : listed;
      if (models.length === 0) throw new Error("No model is loaded");
      snapshot.servers[server.id] = { models, updatedAt: new Date().toISOString() };
    } catch (error) {
      snapshot.servers[server.id] = {
        models: snapshot.servers[server.id]?.models ?? [],
        updatedAt: new Date().toISOString(),
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }));
  writeRegistry(snapshot);
  return officeServerStatuses();
}

/** The reload a server start runs (owner, 2026-12-05): after a deploy or a
 *  restart the picker is current without anyone pressing Reload. Awaited
 *  before the server takes requests (each server times out at 5 s), and
 *  never throws: a down server is saved as failed like any reload, and a
 *  broken .env is only logged — it surfaces on the first model call. */
export async function reloadOfficeModelsAtStartup(fetchFn: typeof fetch = fetch): Promise<void> {
  try {
    const statuses = await reloadOfficeModels(fetchFn);
    for (const status of statuses) {
      console.info(`[models] ${status.id} (${status.label}): ${status.error ? `failed — ${status.error}` : status.models.join(", ")}`);
    }
  } catch (error) {
    console.error(`[models] reload at start failed — ${error instanceof Error ? error.message : String(error)}`);
  }
}

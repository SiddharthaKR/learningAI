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
      const response = await fetchFn(`${server.baseUrl}/models`, {
        signal: AbortSignal.timeout(5000),
        headers: server.apiKey ? { authorization: `Bearer ${server.apiKey}` } : undefined,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const models = modelIds(await response.json());
      if (models.length === 0) throw new Error("Server returned no models");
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

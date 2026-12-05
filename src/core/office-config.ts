import fs from "node:fs";
import { MODEL_REGISTRY_FILE } from "../../config.ts";

/** Server-owned office deployment settings. Never expose secrets to the browser. */
export interface OfficeConfig {
  llmBaseUrl: string;
  llmModel: string;
  llmContextWindow: number;
  llmMaxTokens: number;
  llmVision: boolean;
  llmReasoning: boolean;
  llmApiKey?: string;
  embeddingModel?: string;
  visionBaseUrl?: string;
  visionModel?: string;
  visionApiKey?: string;
  port: number;
  sessionSecret: string;
  maxConcurrentLlm: number;
  llmToolMode: "native" | "prompt";
  quizAnswerCheck: boolean;
}

export interface OfficeServerConfig {
  id: string;
  /** LLM[_n]_NAME, else the address's last part (".187"). */
  label: string;
  baseUrl: string;
  /** LLM[_n]_STATUS_URL: LM Studio's own address, asked which models are
   *  loaded when baseUrl is a proxy. */
  statusUrl?: string;
  contextWindow: number;
  maxTokens: number;
  vision: boolean;
  reasoning: boolean;
  apiKey?: string;
}

export interface OfficeModelConfig extends OfficeServerConfig {
  /** Composite catalog/session id. */
  model: string;
  /** Raw id returned by the server and sent in requests. */
  upstreamModel: string;
}

export interface OfficeRegistrySnapshot {
  version: 1;
  /** Per server: the last list it reported, and the error of its last reload
   *  when that reload failed (a failed server lists no models). */
  servers: Record<string, { models: string[]; updatedAt: string; error?: string }>;
}

export const MAX_OFFICE_MODELS = 20;
export const OFFICE_MODEL_SEPARATOR = "::";

function positiveInt(value: string | undefined, fallback: number, name: string): number {
  const parsed = Number(value ?? fallback);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(`${name} must be a positive integer`);
  return parsed;
}

function requiredPositiveInt(value: string | undefined, name: string): number {
  if (!value?.trim()) throw new Error(name + " is required");
  return positiveInt(value, 0, name);
}

function requiredBoolean(value: string | undefined, name: string): boolean {
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(name + " must be true or false");
}

function noProxyHosts(): string[] {
  return (process.env.NO_PROXY ?? process.env.no_proxy ?? "").split(",").map((part) => part.trim().toLowerCase());
}

function requireNoProxy(url: URL): void {
  const hostname = url.hostname.toLowerCase();
  if (!noProxyHosts().some((part) => part === hostname || part === `.${hostname}` || part === "*")) {
    throw new Error(`NO_PROXY must include the internal LLM host ${hostname}`);
  }
}

function serverLabel(url: URL): string {
  const final = url.hostname.split(".").at(-1);
  return final && /^\d+$/u.test(final) ? `.${final}` : url.hostname;
}

function officeServerFrom(prefix: string, index: number): OfficeServerConfig {
  const env = (name: string) => process.env[prefix + name];
  const rawUrl = env("BASE_URL")?.trim();
  if (!rawUrl) throw new Error(`${prefix}BASE_URL is required`);
  const url = new URL(rawUrl);
  if (!["http:", "https:"].includes(url.protocol) || !url.pathname.replace(/\/$/u, "").endsWith("/v1") || url.username || url.password || url.search || url.hash) {
    throw new Error(`${prefix}BASE_URL must be an HTTP(S) API base ending in /v1`);
  }
  requireNoProxy(url);
  const apiKey = env("API_KEY")?.trim();
  // Optional (owner, 2026-12-05): the server's display name — its menu
  // heading — and LM Studio's own address when BASE_URL is a proxy that
  // cannot say which models are loaded.
  const name = env("NAME")?.trim();
  const rawStatus = env("STATUS_URL")?.trim();
  let statusUrl: string | undefined;
  if (rawStatus) {
    const status = new URL(rawStatus);
    if (!["http:", "https:"].includes(status.protocol) || status.username || status.password || status.search || status.hash) {
      throw new Error(`${prefix}STATUS_URL must be an HTTP(S) address`);
    }
    requireNoProxy(status);
    statusUrl = status.toString().replace(/\/$/u, "").replace(/\/v1$/u, "");
  }
  return {
    id: `server-${index}`,
    label: name || serverLabel(url),
    baseUrl: url.toString().replace(/\/$/u, ""),
    ...(statusUrl ? { statusUrl } : {}),
    contextWindow: requiredPositiveInt(env("CONTEXT_WINDOW"), `${prefix}CONTEXT_WINDOW`),
    maxTokens: requiredPositiveInt(env("MAX_TOKENS"), `${prefix}MAX_TOKENS`),
    vision: requiredBoolean(env("VISION"), `${prefix}VISION`),
    reasoning: requiredBoolean(env("REASONING"), `${prefix}REASONING`),
    ...(apiKey ? { apiKey } : {}),
  };
}

/** Configured model servers. A numbered block only needs a BASE_URL plus
 * one server-level capability profile; model IDs are discovered. */
export function officeServers(): OfficeServerConfig[] {
  const servers = [officeServerFrom("LLM_", 1)];
  for (let n = 2; n <= MAX_OFFICE_MODELS; n++) {
    if (!process.env[`LLM_${n}_BASE_URL`]?.trim()) break;
    servers.push(officeServerFrom(`LLM_${n}_`, n));
  }
  return servers;
}

export function officeModelId(serverId: string, upstreamId: string): string {
  return `${serverId}${OFFICE_MODEL_SEPARATOR}${upstreamId}`;
}

export function parseOfficeModelId(id: string): { serverId: string; upstreamId: string } | null {
  const at = id.indexOf(OFFICE_MODEL_SEPARATOR);
  if (at <= 0 || at === id.length - OFFICE_MODEL_SEPARATOR.length) return null;
  return { serverId: id.slice(0, at), upstreamId: id.slice(at + OFFICE_MODEL_SEPARATOR.length) };
}

export function readOfficeRegistry(): OfficeRegistrySnapshot {
  try {
    const parsed = JSON.parse(fs.readFileSync(MODEL_REGISTRY_FILE, "utf8")) as OfficeRegistrySnapshot;
    if (parsed?.version === 1 && parsed.servers && typeof parsed.servers === "object") return parsed;
  } catch {
    // Missing/corrupt cache: nothing is available until Settings → Reload.
  }
  return { version: 1, servers: {} };
}

/** A server's available models: what its last reload found, or nothing
 *  when that reload failed or never ran (owner, 2026-12-04 — no seed from
 *  LLM[_n]_MODEL, no stale list from a server that is down). */
export function availableServerModels(snapshot: OfficeRegistrySnapshot, serverId: string): string[] {
  const entry = snapshot.servers[serverId];
  return entry && !entry.error ? entry.models : [];
}

/** All available models, per configured server. */
export function officeModels(): OfficeModelConfig[] {
  const snapshot = readOfficeRegistry();
  const models: OfficeModelConfig[] = [];
  for (const server of officeServers()) {
    const discovered = availableServerModels(snapshot, server.id);
    for (const upstreamModel of [...new Set(discovered)].sort((a, b) => a.localeCompare(b))) {
      models.push({ ...server, model: officeModelId(server.id, upstreamModel), upstreamModel });
    }
  }
  return models;
}

/** Accepts the composite id and uniquely-resolvable legacy raw ids. */
export function officeModel(name: string): OfficeModelConfig | undefined {
  const models = officeModels();
  const exact = models.find((model) => model.model === name);
  if (exact) return exact;
  const matches = models.filter((model) => model.upstreamModel === name);
  return matches.length === 1 ? matches[0] : undefined;
}

export function officeConfig(): OfficeConfig {
  const first = officeServers()[0]!;
  const sessionSecret = process.env.SESSION_SECRET?.trim() ?? "";
  if (sessionSecret.length < 32) throw new Error("SESSION_SECRET must contain at least 32 characters");
  const llmToolMode = process.env.LLM_TOOL_MODE?.trim();
  if (llmToolMode !== "native" && llmToolMode !== "prompt") throw new Error("LLM_TOOL_MODE must be native or prompt");
  return {
    llmBaseUrl: first.baseUrl,
    llmModel: officeModels()[0]?.model ?? "",
    llmContextWindow: first.contextWindow,
    llmMaxTokens: first.maxTokens,
    llmVision: first.vision,
    llmReasoning: first.reasoning,
    ...(first.apiKey ? { llmApiKey: first.apiKey } : {}),
    ...(process.env.EMBEDDING_MODEL?.trim() ? { embeddingModel: process.env.EMBEDDING_MODEL.trim() } : {}),
    ...(process.env.VISION_BASE_URL?.trim() ? { visionBaseUrl: process.env.VISION_BASE_URL.trim() } : {}),
    ...(process.env.VISION_MODEL?.trim() ? { visionModel: process.env.VISION_MODEL.trim() } : {}),
    ...(process.env.VISION_API_KEY?.trim() ? { visionApiKey: process.env.VISION_API_KEY.trim() } : {}),
    port: positiveInt(process.env.PORT, 3000, "PORT"),
    sessionSecret,
    maxConcurrentLlm: positiveInt(process.env.MAX_CONCURRENT_LLM, 4, "MAX_CONCURRENT_LLM"),
    llmToolMode,
    quizAnswerCheck: process.env.QUIZ_ANSWER_CHECK === undefined || process.env.QUIZ_ANSWER_CHECK.trim() === "" ? true : requiredBoolean(process.env.QUIZ_ANSWER_CHECK.trim(), "QUIZ_ANSWER_CHECK"),
  };
}

/** The model an account runs when it never chose a default (owner,
 *  2026-12-04): the first available model. Never used in place of a model
 *  that was picked and is now unavailable. */
export function fixedOfficeModelSpec(): { provider: "office"; id: string } {
  const first = officeModels()[0];
  if (!first) throw new OfficeModelUnavailableError("", "No office models discovered — reload models in Settings");
  return { provider: "office", id: first.model };
}

/** How a model reads on the model button and in errors (owner, 2026-12-05):
 *  "Server 187 · gpt-oss-120b" — the server's name, then the model. */
export function officeModelLabel(model: Pick<OfficeModelConfig, "upstreamModel" | "label">): string {
  return `${model.label} · ${model.upstreamModel}`;
}

/** The label for a stored id that may no longer be available: with the
 *  server's name when that server is still configured, else the bare model. */
export function storedOfficeModelLabel(id: string): string {
  const parsed = parseOfficeModelId(id);
  if (!parsed) return id;
  const server = officeServers().find((candidate) => candidate.id === parsed.serverId);
  return server ? officeModelLabel({ upstreamModel: parsed.upstreamId, label: server.label }) : parsed.upstreamId;
}

/** A picked model that is not available now. Never answered by running
 *  another model (owner, 2026-12-04). */
export class OfficeModelUnavailableError extends Error {
  constructor(readonly modelId: string, message = `${storedOfficeModelLabel(modelId)} is not available. Pick another model.`) {
    super(message);
    this.name = "OfficeModelUnavailableError";
  }
}

/** The machine discriminator of a turn refused for its model. */
export const MODEL_UNAVAILABLE_CODE = "model_unavailable" as const;

/** The available model with this id, or OfficeModelUnavailableError. */
export function requireOfficeModel(id: string): OfficeModelConfig {
  const model = officeModel(id);
  if (!model) throw new OfficeModelUnavailableError(id);
  return model;
}

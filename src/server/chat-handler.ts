import type { Usage } from "@earendil-works/pi-ai";
import {
	createChatAgent,
	createPracticeAgent,
	createProberAgent,
	createTeacherAgent,
	type AgentBuildOptions,
	type ChatToolContext,
	type TeachingAgent,
} from "../agent/teacher-agent.ts";
import { piEngineForSpec, type PiEngine } from "../agent/models.ts";
import { createExtractionPipeline } from "../agent/subagents/extraction.ts";
import type { ModelRole } from "../../config.ts";
import {
	deliverJobResult,
	noteSteerVisible,
	reconcileUserSteers,
	registerLiveAgent,
	setJobRespawn,
	setTurnRunner,
	settleSteers,
	steerLiveChat,
	unregisterLiveAgent,
} from "./jobs.ts";
import { runPiTurn } from "./pi/ui-stream.ts";
import { collectToolCallIds } from "./pi/call-ids.ts";
import { providerEventNote } from "../agent/provider-events.ts";
import { accountOfficeRuntimeSpec, checkedStoresForUser, effectiveSettings, stores } from "./stores.ts";
import { currentUserId } from "./user-scope.ts";
import { runOwnedJob } from "./owned-job.ts";
import { createJobRunner } from "../agent/subagents/runner.ts";
import { addSessionSource } from "./session-sources.ts";
import { searchProvider } from "./search.ts";
import { userMessageUrls } from "./web-provenance.ts";
import { webNeedsApproval } from "./web-policy.ts";
import { requestWebApproval } from "./web-approvals.ts";
import { validateRestrictedWebTarget } from "../agent/tools/restricted-web-fetch.ts";
import { createAccountStore } from "./accounts.ts";
import { PATHS } from "../../config.ts";
import { MODEL_UNAVAILABLE_CODE, officeConfig, officeModel, OfficeModelUnavailableError } from "./office-config.ts";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { answerKeyCheck } from "./answer-key-check.ts";
import { describeAttachedImages } from "./chat-image-vision.ts";
import { providerKeyPresent } from "./keys.ts";
import {
	extractionEnabled,
	graphToolsEnabled,
	resolveConversationSpec,
	resolveRoleSpec,
} from "../core/settings-resolution.ts";
import { modelsNotConfigured, providerKeyMissing as providerKeyMissingEnvelope, type ProviderKeyMissing } from "../core/settings.ts";
import { beginTurn, endTurn } from "./turn-liveness.ts";
import { applyParkedDismissal } from "./dismissal-park.ts";
import { registerTurn, unregisterTurn } from "./turn-runs.ts";
import { persistTurn, triggerExtraction } from "./turn-service.ts";
import { codeProbeHandoff, shortProbeLimitReached } from "../core/probe-length.ts";
import { hasProbeDone, danglingQuestionOf, newPlanRetryMessage, newProbeNudgeMessage, newTeachNudgeMessage, nudgeAfterEmptyCapHit, planRetryOwed, probeNudgeOwed, teachNudgeOwed } from "../core/native-messages.ts";
import { bm25Ranker } from "../knowledge/bm25.ts";
import { KnowledgeSearch } from "../knowledge/search.ts";
import { loadKnowledgeParts, openKnowledgeSection } from "../knowledge/service.ts";
import type { KnowledgeToolContext } from "../agent/tools/knowledge.ts";
import { composeInstructions } from "../agent/teacher-agent.ts";
import { ensureCompacted, kickCompaction, effectiveThresholdTokens } from "./compaction.ts";
import { catalogContextLimits } from "./model-catalog.ts";
import { emit } from "../core/events.ts";
import { settledTurnResponse } from "./turn-runs.ts";
import { asAgentMessages, type LhMessage } from "../core/native-messages.ts";
import {
	ChatInputError,
	inputAppends,
	parseChatInput,
	retryDrops,
	type TurnInput,
} from "../core/input-events.ts";
import { steerDelivered } from "../core/contracts.ts";
import type {CallUsage, SteerMessage} from "../core/contracts.ts";

/**
 * One chat turn over the server-owned native record. Framework-free (plain
 * Request/Response) so tests can drive it directly with a scripted faux
 * engine — the Next route handler in app/api/chat is a one-line wrapper.
 *
 * THE INPUT-EVENTS CONTRACT (Wave B, owner ruling 2026-09-26): POST /api/chat
 * carries {chatId, input} — one explicit event (text / answer / verdict /
 * continue), never a client transcript. The server owns the record; this
 * module is the TURN COMPOSITION ROOT: it turns the event into native
 * record appends (core/input-events.ts), builds the agent from the record
 * (the record IS the agent state — state.messages = record.messages,
 * continue()), and runs the turn as a background object (pi/ui-stream.ts).
 * Wake-pipeline steers ride the same composition (TurnInput's steer kind).
 *
 * THE SAME COMPOSITION serves both entry points: client requests and the
 * wake pipeline's server-side steers (src/server/jobs.ts) — one code path
 * for write-ahead persistence, turn liveness, and the turn services.
 */

const researchAvailable = (chatId: string) => stores.chatStore.getChat(chatId)?.settings?.webResearchEnabled === true;
/** One extraction pipeline per owner, shared by that owner's front doors. */
const extractionByOwner = new Map<string, ReturnType<typeof createExtractionPipeline>>();
const accountStore = createAccountStore(PATHS.data);
export function extractionForOwner(ownerId: string): ReturnType<typeof createExtractionPipeline> {
	const existing = extractionByOwner.get(ownerId);
	if (existing) return existing;
	const pipeline = createExtractionPipeline({
		ownerId,
	...checkedStoresForUser(ownerId),
	// The graph is account-owned, not session-owned. Resolve this FRESH for
	// every extraction batch so switching the account UI language affects new
	// nodes without translating or rewriting anything already in the ledger.
	getGraphLanguage: async () => {
		const account = await accountStore.byId(ownerId);
		if (!account) throw new Error("Owner account no longer exists");
		return account.uiLanguage;
	},
	// BYOK (owner, 2026-09-22): the extraction stages resolve the chain —
	// role override → slot → NOTHING — read FRESH per stage call; an empty
	// chain flows through as undefined and the pipeline refuses the run
	// with the typed ModelsNotConfiguredError. Direct test values still win.
	// THINKING OFF (owner, 2026-11-24): with LLM_MAX_TOKENS enforced, Gemma
	// spent the whole 4,096-token cap thinking and never submitted its
	// findings (every batch failed, ~200 s each). Extraction runs like the
	// picture-reading jobs: no thinking, done sooner, model freed for turns.
	engineFor: (role, sourceId) => extractionEngine(role, sourceId, checkedStoresForUser(ownerId).chatStore),
	// Key-presence gate (provider-key interlude, 2026-09-25): same check
	// the job runner gets — a stage engine whose provider key is gone
	// refuses BEFORE any batch runs (the typed throw), never mid-run.
	providerKeyMissing: (provider, tier) =>
		providerKeyPresent(provider) ? null : providerKeyMissingEnvelope(provider, [tier]),
	});
	extractionByOwner.set(ownerId, pipeline);
	return pipeline;
}
export const extraction = new Proxy({} as ReturnType<typeof createExtractionPipeline>, {
	get(_target, property) {
		const pipeline = extractionForOwner(currentUserId());
		const value = Reflect.get(pipeline, property);
		return typeof value === "function" ? value.bind(pipeline) : value;
	},
});


// Wake-pipeline wiring (contracts.ts "THE ASYNC PROTOCOL" Â§4): the pipeline
// delivers its steers through THIS composition root (one event: the steer
// marker, appended natively under the turn claim), and crash recovery
// re-spawns orphaned sub-agent loops through THIS runner.
setTurnRunner(async (chatId, input) => {
	const res = await handleChatInput(chatId, input);
	// Drive the stream to completion server-side — nobody else will read it,
	// and onFinish (persist, extraction, endTurn) only runs when it drains.
	await res.arrayBuffer().catch(() => undefined);
	return res.status;
});
/** The settings-resolved engine for one role — BYOK (owner, 2026-09-22):
 *  the chain (role override → slot → NOTHING) may end empty, and undefined
 *  flows through to the per-need refusal gates (runner/extraction), read
 *  FRESH so a settings PUT between dispatch and spawn lands. */
/** The extraction stages' engine: the office model with thinking off. */
export function extractionEngine(role: ModelRole, chatId?: string, chatStore: ChatModelLookup = stores.chatStore): PiEngine | undefined {
	return resolveEngine(role, { thinking: false, chatId, chatStore });
}

/** The compaction summary's engine (owner, 2026-11-24): the office model
 *  with thinking off. The summary is a text job; thinking under the
 *  output cap made it slow and could use the whole cap before any
 *  summary was written. */
export function compactionEngine(chatId?: string, chatStore: ChatModelLookup = stores.chatStore): PiEngine | undefined {
	try {
		return piEngineForSpec({ ...sessionModelSpec(chatId, chatStore), thinkingLevel: "off" });
	} catch (error) {
		// An unavailable model means no summary now (a lost engine is a
		// no-op for the kick); the next turn is refused at the model gate.
		if (error instanceof OfficeModelUnavailableError) return undefined;
		throw error;
	}
}

/** What the engine helpers read from a chat store: the session's stored model. */
type ChatModelLookup = { getChat(id: string): { settings?: { model?: { provider?: string; id?: string }; thinkingLevel?: ThinkingLevel } } | null | undefined };

/** A session's model (model selection, owner 2026-11-27; no fallback,
 *  2026-12-04): the model stored on the session, and only while it is
 *  available — otherwise OfficeModelUnavailableError, never another model.
 *  Another provider's pin (sessions from before the office edition) is
 *  unavailable too. No chat (notes extraction, picture reading) or no
 *  stored model means the account default. */
export function sessionModelSpec(chatId: string | undefined, chatStore: ChatModelLookup = stores.chatStore) {
	if (!chatId) return accountOfficeRuntimeSpec(undefined);
	const settings = chatStore.getChat(chatId)?.settings;
	if (settings?.model?.id && settings.model.provider !== "office") throw new OfficeModelUnavailableError(settings.model.id);
	return accountOfficeRuntimeSpec(settings?.model?.id, settings?.thinkingLevel);
}

/** A background job's engine: the researcher runs with thinking off (owner,
 *  2026-11-25 — it thought on each of up to 12 search/fetch steps and
 *  research took minutes); the other jobs keep the configured default. */
export function jobEngine(role: ModelRole, chatId?: string, chatStore: ChatModelLookup = stores.chatStore): PiEngine | undefined {
	return resolveEngine(role, { ...(role === "researcher" ? { thinking: false } : {}), chatId, chatStore });
}

function resolveEngine(_role: ModelRole, opts: { thinking?: boolean; chatId?: string; chatStore?: ChatModelLookup } = {}): PiEngine | undefined {
	const spec = sessionModelSpec(opts.chatId, opts.chatStore);
	return piEngineForSpec(opts.thinking === false ? { ...spec, thinkingLevel: "off" } : spec);
}

function spawnOfficeJob(jobId: string, ownerId: string | undefined, input?: unknown): void {
	if (!ownerId) throw new Error("Office job has no owner ID");
	void runOwnedJob(ownerId, jobId, async (id) => {
		const owned = checkedStoresForUser(ownerId);
		const runner = createJobRunner({
			onFetchContent: addSessionSource,
			chatStore: owned.chatStore,
			jobStore: owned.jobStore,
			deliver: deliverJobResult,
			engineFor: (role, chatId) => jobEngine(role, chatId, owned.chatStore),
			searchProvider,
			webEnabled: researchAvailable,
			webAllowedUrl: (chatId, url) => userMessageUrls(owned.chatStore.getChat(chatId)?.messages ?? []).has(url),
			webUserUrls: (chatId) => [...userMessageUrls(owned.chatStore.getChat(chatId)?.messages ?? [])],
			webApproval: async (chatId, tool, value, reason, allowed) => {
				const chat = owned.chatStore.getChat(chatId);
				if (!chat?.settings?.webResearchEnabled) return null;
				if (!webNeedsApproval(chat)) return value;
				return requestWebApproval({
					ownerId, chatId, tool, value, reason, chunks: [],
					validate: async (candidate) => {
						if (!researchAvailable(chatId)) throw new Error("Web research is off for this session");
						if (tool === "web_fetch") {
							if (!allowed(candidate)) throw new Error("paste the link in chat to let me read it");
							await validateRestrictedWebTarget(candidate);
						}
					},
				});
			},
		});
		await runner.runJob(id, input as Parameters<typeof runner.runJob>[1]);
	}).catch((error) => {
		console.error(`[job ${jobId}] owner check failed:`, error);
	});
}
setJobRespawn((jobId) => {
	const job = stores.jobStore.getJob(jobId);
	if (job) spawnOfficeJob(job.id, job.ownerId);
});

/** The route-facing entry: parse {chatId, input} and run one turn. */
export async function handleChatRequest(
	req: Request,
	buildAgent?: (opts: AgentBuildOptions & { teaching: boolean }) => TeachingAgent,
): Promise<Response> {
	let body: { chatId?: unknown; input?: unknown };
	try {
		body = await req.json();
	} catch {
		return Response.json({ error: "Invalid JSON body" }, { status: 400 });
	}
	const chatId = typeof body.chatId === "string" ? body.chatId : "";
	if (!chatId) return Response.json({ error: "Unknown chat" }, { status: 404 });
	let input: TurnInput;
	try {
		input = parseChatInput(body.input);
	} catch (err) {
		if (err instanceof ChatInputError) {
			return Response.json({ error: err.message }, { status: 400 });
		}
		throw err;
	}
	return handleChatInput(chatId, input, buildAgent, req.headers.get("X-Client-Time-Zone") ?? undefined);
}

/**
 * The turn composition: one input event → native record appends → one
 * agent turn as a background object. Also the wake pipeline's entry
 * (TurnInput's steer kind appends the marker under the same claim).
 */
export async function handleChatInput(
	chatId: string,
	input: TurnInput,
	buildAgent?: (opts: AgentBuildOptions & { teaching: boolean }) => TeachingAgent,
	timeZone?: string,
): Promise<Response> {
	let record = stores.chatStore.getChat(chatId);
	if (!record) {
		return Response.json({ error: "Unknown chat" }, { status: 404 });
	}

	// Refuse an ineligible Retry before compaction or any turn/write
	// effects. Revalidated after the awaited compaction gate below.
	if (input.type === "retry") {
		try {
			retryDrops(record.messages);
		} catch (err) {
			if (err instanceof ChatInputError) return Response.json({ error: err.message }, { status: 400 });
			throw err;
		}
	}

	// THE UNIVERSAL TURN GATE (BYOK, owner, 2026-09-22): a turn needs the
	// CONVERSATION chain — the chat's own model override over the strong
	// slot — and there is no factory floor; when both are empty the turn
	// refuses honestly with the machine-readable 503 envelope (new sessions
	// and continuing ones alike — wake-pipeline turns ride this same path).
	// Placement is deliberate: BEFORE beginTurn (no liveness effects), the
	// write-ahead persist (nothing durable changes), and every downstream
	// resolution (jobs/extraction gate per-need on their own tiers).
	const effective = effectiveSettings();
	// MODEL SELECTION (owner, 2026-11-27; no fallback, 2026-12-04): the
	// session's own model, only while it is available. An unavailable one
	// refuses the turn with its message — never another model — at the same
	// placement as the gates around it (nothing durable changes).
	let conversation: ReturnType<typeof sessionModelSpec>;
	try {
		conversation = sessionModelSpec(chatId, stores.chatStore);
	} catch (error) {
		if (!(error instanceof OfficeModelUnavailableError)) throw error;
		console.info(`[chat ${chatId}] turn refused — ${error.message}`);
		return Response.json({ error: error.message, code: MODEL_UNAVAILABLE_CODE }, { status: 409 });
	}
	if (!conversation) {
		const envelope = modelsNotConfigured(["strong"]);
		console.info(`[chat ${chatId}] turn refused — ${JSON.stringify(envelope)}`);
		return Response.json(envelope, { status: 503 });
	}

	// THE KEY-PRESENCE GATE (provider-key interlude, owner, 2026-09-25): a
	// pinned model is not enough — its PROVIDER's key must be present, or
	// the turn dies mid-stream masked to a generic error. Truth is env-first
	// (providerKeyPresent reads what pi-ai would read at request time), so
	// an env-shadowed key passes. Same placement discipline as the models
	// gate: BEFORE beginTurn (no liveness effects) and the write-ahead
	// persist (nothing durable changes); wake-pipeline turns ride the same
	// path. The affected tier is strong — the conversation chain's own tier
	// (a chat.model override still resolves through it).
	if (!providerKeyPresent(conversation.provider)) {
		const envelope = providerKeyMissingEnvelope(conversation.provider, ["strong"]);
		console.info(`[chat ${chatId}] turn refused — ${JSON.stringify(envelope)}`);
		return Response.json(envelope, { status: 503 });
	}

	// THE COMPACTION GATE (owner round 14, 2026-10-05 — the structural
	// ruling: NOTHING model-facing for this chat interleaves with a
	// running compaction): await any in-flight compaction (the settle
	// kick usually finished inside the learner's answer pause), and if
	// the record is STILL over threshold, compact synchronously — this
	// request waits. Skipped under tests (the extraction precedent);
	// placement mirrors the BYOK/key gates — BEFORE appends and
	// beginTurn, no liveness effects — and the record re-reads after
	// because compaction appends the marker.
	const conversationEngine = piEngineForSpec(conversation);
	const modelIdForCompaction = `${conversationEngine.model.provider}:${conversationEngine.model.id}`;
	await ensureCompacted(
		{
			chatStore: stores.chatStore,
			engine: compactionEngine(chatId) ?? conversationEngine,
			modelId: modelIdForCompaction,
			kind: record.kind === "practice" ? "practice" : record.kind === "chat" ? "chat" : hasProbeDone(record.messages) ? "teach" : "probe",
			thresholdTokens: effectiveThresholdTokens(
				effective.compaction?.thresholdTokens,
				catalogContextLimits().get(modelIdForCompaction),
				officeModel(conversation.id)?.maxTokens ?? officeConfig().llmMaxTokens,
			),
			systemPromptTokens: Math.ceil(composeInstructions(record.kind === "practice" ? "practice" : record.kind === "chat" ? "chat" : "teacher").length / 4),
		},
		chatId,
	);
	const compactedRecord = stores.chatStore.getChat(chatId);
	if (compactedRecord) record = compactedRecord;
	// Recompute Retry eligibility on current truth, still before beginTurn.
	// A compaction marker or another writer may have landed during awaits.
	// These omissions affect ONLY the agent context, never the saved record.
	let retryOmissions = new Set<string>();
	if (input.type === "retry") {
		try {
			retryOmissions = retryDrops(record.messages);
		} catch (err) {
			if (err instanceof ChatInputError) return Response.json({ error: err.message }, { status: 400 });
			throw err;
		}
	}

	// The input's native appends (pure; the honest 400 for an answer with no
	// pending question call). Computed BEFORE beginTurn so a refused input
	// leaves no liveness effects; read against the CURRENT record. Wave C:
	// the idle wake carries EVERY queued marker (steerDelivered filters a
	// re-fire of an already-landed one) - with claimSteers gone, this wake
	// input is the only steer appender; in-run delivery rides pi's own
	// follow-up queue and never builds an input event at all.
	let appends;
	try {
		appends =
			input.type === "steers"
				? input.steers.filter((s) => !steerDelivered(record.messages, s.id))
				: inputAppends(record, input);
	} catch (err) {
		if (err instanceof ChatInputError) {
			return Response.json({ error: err.message }, { status: 400 });
		}
		throw err;
	}

	// THE PARALLEL-QUESTION GATE (owner, 2026-10-03 — the deepseek parallel
	// batch incident): an answer that leaves a SIBLING question dangling
	// defers its wake. The dock advances to the next question (the client's
	// optimistic result + record-changed carry the view); the LAST answer
	// fires the one reaction turn with every result ADJACENT to its calling
	// assistant message — the provider shape law (a tool result appended
	// after an intervening assistant message is rejected, which stranded
	// the sibling question permanently pre-fix). Nothing else can generate
	// while a question dangles (job wakes wait, continuation folds refuse,
	// the composer gates), so adjacency holds by construction.
	if (input.type === "answer" && danglingQuestionOf([...record.messages, ...appends]) !== null) {
		const merged = [...record.messages, ...appends];
		stores.chatStore.saveMessages(chatId, merged);
		emit("record-changed", { chatId });
		return settledTurnResponse(); // the cheap terminal — no beginTurn, no turn
	}

	// One turn per chat, ever. A second request while a turn runs means a
	// stale/remounted client raced a live one — letting it through would
	// double-run the teacher and clobber the first turn's persist.
	if (!beginTurn(chatId)) {
		console.info(`[chat ${chatId}] turn already in flight — request rejected`);
		return Response.json({ error: "A turn is already running for this session" }, { status: 409 });
	}

	// CHAT IMAGES THROUGH THE VISION ROUTE (owner, 2026-11-19): with
	// LLM_VISION=false and VISION_* set, attached images are described once
	// by the vision model (LM Studio directly — the Gemma proxy cannot carry
	// images) and stored on the message; the chat model reads the
	// descriptions. Never throws (an unreadable picture is recorded as such).
	if (input.type === "text" && input.images?.length) {
		appends = await describeAttachedImages(appends as LhMessage[]);
	}

	// SHORT PROBING (owner, 2026-11-25): with the Probing preference Short
	// (the default), the learner's 3rd probing answer ends the probe: the app
	// writes probe_done from the answers and hands off to the teacher in this
	// same turn (chosen over a reminder to the prober after a live test).
	const account = await accountStore.byId(currentUserId());
	if (
		record.kind !== "practice" && record.kind !== "chat" &&
		(input.type === "text" || input.type === "answer") &&
		account?.probing !== "long" &&
		shortProbeLimitReached([...record.messages, ...(appends as LhMessage[])])
	) {
		const soFar = [...record.messages, ...(appends as LhMessage[])];
		appends = [...(appends as LhMessage[]), ...codeProbeHandoff(soFar, chatId, record.teachingLanguage === "ja" ? "ja" : "en")];
	}

	// Write-ahead persistence: the input's native appends go on disk BEFORE
	// the turn starts - the learner's answer is durable the instant the
	// request arrives, and any remount, second tab, or server crash reads
	// truth instead of the pre-answer record. (Wave C: the wake's markers
	// ride this same write-ahead - the pump de-queued them at fire, so this
	// is the ONLY copy ever appended.)
	const merged = [...record.messages, ...appends];
	// Retry keeps every saved attempt. Pi needs a non-assistant tail to
	// start continue(), so its temporary history omits the trailing
	// failures only. Settlement counts that SAME prefix, or the retained
	// failures would make persistTurn skip genuinely new output.
	const agentMessages = input.type === "retry" ? merged.filter((m) => !retryOmissions.has(m.id)) : merged;
	try {
		stores.chatStore.saveMessages(chatId, merged);
		// Dock fix (owner ruling 2026-09-26): persisted markers are visible
		// in the record — flip their jobs now (the wake's steers ride this
		// write-ahead; the delivering turn may run for minutes).
		for (const appended of appends) {
			if ((appended as { role?: string }).role === "custom") noteSteerVisible(appended as SteerMessage);
		}
	} catch (err) {
		console.error(`[chat ${chatId}] write-ahead persist failed:`, err);
	}

	// MONEY CHANNEL (wave 4): one collector per request, fed by the agent's
	// message_end events. Every model call's usage lands in the chat record's
	// append-only turns log at onFinish — idempotent per turn id.
	const turnUsageId = crypto.randomUUID();
	const steps: CallUsage[] = [];
	const collectUsage = (usage: Usage) => {
		steps.push({
			inputTokens: usage.input,
			outputTokens: usage.output,
			cacheReadTokens: usage.cacheRead,
			cacheWriteTokens: usage.cacheWrite,
			// Optional in pi's Usage — persisted as 0, never dropped.
			reasoningTokens: usage.reasoning ?? 0,
		});
	};

	// AGENT CONSTRUCTION BRANCH (docs/probe-teach-split.md Â§2): the transcript
	// is the seam — a probe_done call in the record means the probe is
	// concluded: build the TEACHER (planning + the full toolset). Otherwise
	// the session is still probing: build the PROBER (quiz/ask + probe_done).
	// Both share this whole composition (write-ahead persist, liveness,
	// steers, usage, extraction) — only the agent differs.
	const teaching = hasProbeDone(agentMessages);
	// BYOK (owner, 2026-09-22): the conversation chain was resolved by the
	// turn gate above (chat.model override → strong slot → refused) — the
	// engine build is pure from here; thinking levels clamp natively.
	// (Built once above the compaction gate; reused for compaction.)
	// The learner's Reasoning preference (Preferences, default on) governs
	// tutor turns only: off rebuilds this turn's engine at thinking "off".
	// Compaction, extraction and the researcher run with thinking off; other jobs keep
	// the configured default.
	// A nudge answering a turn that thought until the output cap and showed
	// nothing also runs with thinking off (owner, 2026-11-24).
	const engine = account?.reasoning === false || nudgeAfterEmptyCapHit(agentMessages)
		? piEngineForSpec({ ...conversation, thinkingLevel: "off" })
		: conversationEngine;
	// Provider-qualified stamp (model slots wave): matches the price table's
	// provider:id keys.
	const modelId = `${engine.model.provider}:${engine.model.id}`;
	// Tests inject a factory: the agent is stateless per turn, so each
	// request builds a fresh one off the record — the factory mirrors that
	// seam exactly. Wave B: the record IS the agent state (native messages;
	// the record's id field strips at the wire in toLlmMessages).
	// CROSS-STREAM SEAM (P2 reconciliation, 2026-09-19): `toolToggles`
	// rides the build opts as the user-level DELTA map (absent key =
	// enabled). The definitive toggleable set is TOGGLEABLE_TOOLS — the
	// sub-agent JOB tools (research/demo/visual/pdf; adjudicated with the
	// user: quiz/ask/fs/plan/probe_done are always-on).
	const agentOpts: AgentBuildOptions = {
		timeZone,
		teachingLanguage: record.teachingLanguage ?? "en",
		learnerBackground: account?.background,
		engine,
		messages: asAgentMessages(agentMessages),
		onUsage: collectUsage,
		toolToggles: effective.agent.tools,
		// Debug (owner, 2026-10-04): teacher/prober raw provider events under
		// LH_PROVIDER_EVENTS=1 (provider-events.ts); no-op otherwise.
		chatId,
		// The prompt-override switches (P2, 2026-09-19): same resolution
		// point as the tool delta — the agent layer composes the system
		// prompt fresh per turn, swapping in any enabled override segments.
	};
	// KNOWLEDGE TOOL (Task 6B): construct the retriever + sticky context
	// ONLY when the session's officeKnowledgeEnabled flag is ON (teacher +
	// prober only — practice sessions do not get search_knowledge).
	const knowledgeScope = record.settings?.knowledgeScope ?? "all";
	const knowledgeCtx: KnowledgeToolContext | undefined =
		record.settings?.officeKnowledgeEnabled === true
			? {
					ownerId: currentUserId(),
					chatId,
					scope: knowledgeScope,
					retriever: new KnowledgeSearch(async (userId) => ({ parts: await loadKnowledgeParts(userId, { scope: knowledgeScope }) }), [bm25Ranker]),
					markKnowledgeUsed: (id) => stores.chatStore.markKnowledgeUsed(id),
					openSection: (userId, fileName, section) => openKnowledgeSection(userId, fileName, section, { scope: knowledgeScope }),
				}
			: undefined;

	// PRACTICE BRANCH (owner design, 2026-10-04): a kind:"practice"
	// session builds the practitioner from turn 1 — no prober→teacher
	// split, no plan/question/job tools; the whole registry is
	// problem + conclude. buildAgent stays honored (the test seam is
	// uniform across kinds).
	const constructed: TeachingAgent = buildAgent
		? buildAgent({ ...agentOpts, teaching })
		: record.kind === "chat"
			? createChatAgent(
					{
						chatId,
						jobs: {
							chatId, jobStore: stores.jobStore,
							spawn: (job, input) => spawnOfficeJob(job.id, job.ownerId, input),
							searchAvailable: () => researchAvailable(chatId),
						},
						knowledge: knowledgeCtx,
					},
					agentOpts,
				)
			: record.kind === "practice"
			? createPracticeAgent(
					{
						chatId,
						chatStore: stores.chatStore,
						// TARGET VALIDATION (owner round 9): the practice tools read the
						// WHOLE graph fresh per pose — targets validate against every
						// proposition, not just the session's picks (pickless sessions
						// and future graph-tools poses stay valid).
						graphNodes: () => stores.graphStore.readNodes(),
						jobs: {
							chatId, jobStore: stores.jobStore,
							spawn: (job, input) => spawnOfficeJob(job.id, job.ownerId, input),
							searchAvailable: () => researchAvailable(chatId),
						},
						// THE RARELY-NEEDED SET (owner round 10): research + pdf jobs
						// (same runner/gating as the teacher's — research honestly
						// absent when no engine is live) and the map readers behind
						// the SAME settings gate as the prober's.
						...(graphToolsEnabled(effective) ? { graph: { chatStore: stores.chatStore, graphStore: stores.graphStore } } : {}),
					},
					agentOpts,
				)
			: teaching
			? createTeacherAgent(
					{
						chatId,
						chatStore: stores.chatStore,
						jobStore: stores.jobStore,
						spawn: (job, input) => spawnOfficeJob(job.id, job.ownerId, input),
						// The registry drop's signal (2026-09-20): no live engine
						// = no research tool in the teacher's registry.
						searchAvailable: () => researchAvailable(chatId),
						knowledge: knowledgeCtx,
						// The quiz answer-key check (QUIZ_ANSWER_CHECK, owner 2026-11-19).
						checkAnswerKey: answerKeyCheck(conversation),
					},
					agentOpts,
				)
			: createProberAgent(
					{
						chatId,
						chatStore: stores.chatStore,
						deliver: (steer) => void deliverJobResult(steer),
						// Fix wave (2026-09-20): the prober carries research + pdf
						// dispatch (owner ruling — phase-omnipresent), so its ctx
						// needs the same job wiring as the teacher's.
						jobStore: stores.jobStore,
						spawn: (job, input) => spawnOfficeJob(job.id, job.ownerId, input),
						searchAvailable: () => researchAvailable(chatId),
						// The map reader (wave 7): the prober reads the learner's
						// knowledge graph through tools when the gate opens —
						// graph master switch AND the agent.graphTools toggle.
						...(graphToolsEnabled(effective) ? { graphStore: stores.graphStore } : {}),
						knowledge: knowledgeCtx,
						checkAnswerKey: answerKeyCheck(conversation),
					},
					agentOpts,
				);

	// A test-injected agent gets no usage collector (tests assert the
	// transcript, not the money channel); when it's ours, usage flows through
	// the factory's subscription (wired above via onUsage).
	try {
		// THE TURN AS A BACKGROUND OBJECT (owner ruling, 2026-09-25):
		// runPiTurn executes decoupled from this response — the POST stream
		// is just the FIRST subscriber (a view). A client disconnect can no
		// longer abort the turn; the remote kill is the abort channel, and
		// late views reattach via GET /api/chats/[id]/stream.
		// Wave C (owner correction, 2026-09-26 — steering): register the live
		// agent BEFORE runPiTurn — the loop's start steering-poll drains the
		// queue SYNCHRONOUSLY inside that call, so a later registration would
		// miss it. Registration also steers any pending registry markers into
		// this run: a marker parked behind a just-answered quiz rides THIS
		// run's first LLM call (the native replacement for continuation
		// coalescing). Settlement still cannot beat the flow below: it needs
		// a streamed response, which never happens inside the constructor.
		registerLiveAgent(chatId, constructed);
		// Debug recorder run marker (owner, 2026-10-04): correlates the
		// JSONL event stream with the record's turns; no-op unless
		// LH_PROVIDER_EVENTS=1.
		providerEventNote(chatId, "turn", `run start (base: ${agentMessages.length} messages)`);
		const handle = runPiTurn({
			agent: constructed,
			// The coalescing window seam (COMPACTION LAW, 2026-10-09): tests
			// tighten it via LH_UPDATE_FLUSH_MS; production rides the 100ms
			// default in ui-stream.
			...(process.env.LH_UPDATE_FLUSH_MS ? { updateFlushMs: Number(process.env.LH_UPDATE_FLUSH_MS) } : {}),
			// THE LACAN FIX (2026-10-04): seed the uniquifier with every
			// tool-call id the record already holds — a provider that resets
			// ids per response (DeepSeek) then gets fresh unique ids for this
			// turn's calls at the wire boundary, on the wire, in the record,
			// and in the next turn's context alike.
			usedToolCallIds: new Set(collectToolCallIds(merged)),
			// Stream-level failures are provider/transport internals — masked,
			// like the SDK defaults. Tool-input validation messages never
			// route through here: they ride the error-result path and reach the
			// transcript directly (the retry context the model saw).
			onError: (error) => {
				console.error(`[chat ${chatId}] turn error:`, error);
				return "An error occurred.";
			},
			onFinish: (turnMessages, isAborted) => {
				// Wave B: the record write is the agent's own final state —
				// the new messages are the slice past the temporary agent prefix
				// (Retry's saved record still holds its earlier failed attempts).
				const stamped = persistTurn(stores.chatStore, chatId, agentMessages.length, turnMessages, isAborted);
				// usage log append (idempotent per turn id) — the stats bar
				// refolds this on the client after the turn settles. The
				// provenance message is the turn's FIRST new assistant message.
				const response = stamped.find((m) => (m as { role?: string }).role === "assistant");
				if (response && steps.length > 0) {
					stores.chatStore.appendTurnUsage(chatId, {
						id: turnUsageId,
						messageId: response.id,
						at: new Date().toISOString(),
						model: modelId,
						steps,
					});
				}
				// GRAPH GATE (settings-storage wave, 2026-09-19): the write channel —
				// extraction, its auditor — dies with the master switch.
				// PRACTICE (owner, 2026-10-04): practice sessions write nothing —
				// no extraction, no graph, no coverage (v1: the session itself
				// is the deliverable).
				if (record.kind !== "practice" && record.kind !== "chat" && extractionEnabled(effective.graph)) {
					// Fresh per-turn read of the graph section's chunk budget
					// (extraction-UX redesign, 2026-09-24): the trigger compares
					// against it and the pipeline's batches share it.
					triggerExtraction(stores, extraction, chatId, effective.graph.extractionChunkTokens);
				}
				// PARKED DISMISSAL (owner, 2026-10-04): a dismissal that arrived
				// mid-turn was parked by the dismiss route (202); now that
				// persistTurn has landed the turn's messages, apply it against
				// real truth — BEFORE endTurn, so "turn-settled" guarantees a
				// subsequent fetch reads the dismissal already in the record
				// (the same ordering law as persistTurn itself).
				applyParkedDismissal(stores.chatStore, chatId);
				// LAST: a poller that sees not-in-flight must read an already-persisted
				// record — endTurn only after persistTurn has done its job.
				endTurn(chatId);
				// And only then does the turn stop being a running object
				// (background-turn wave, 2026-09-25): a reattach that finds
				// nothing must find the persisted record current — the same
				// ordering rule as endTurn.
				unregisterTurn(chatId);
				// Wave C steer settlement: the live agent is dead (no more
				// followUp handoffs) - reconcile the steer registry against
				// what this run actually persisted (in-run injections
				// resolve; stranded markers return to pending), then let
				// the pump take any stragglers down the idle wake.
				unregisterLiveAgent(chatId);
				settleSteers(chatId, stamped);
				// Composer steers (2026-10-03): delivered ids dropped, stranded
				// ones stay parked for the chat's next run (the registry is the
				// stranding safety net — the agent's undrained copy died above).
				reconcileUserSteers(chatId, stamped);
				// THE PLAN-RETRY NUDGE (owner, 2026-11-13): a turn after the
				// handoff settled with no successful plan_init — queue ONE
				// nudge (deterministic id ⇒ once per session) carrying the
				// last rejection, through the same wake pipeline as the
				// handoff. Aborted turns are the learner's stop — no nudge.
				if (!isAborted && record.kind !== "practice" && record.kind !== "chat") {
					const settled = stores.chatStore.getChat(chatId);
					const owed = settled ? planRetryOwed(chatId, settled.messages) : false;
					if (owed !== false) {
						void deliverJobResult(newPlanRetryMessage(chatId, owed)).catch((err: unknown) => {
							console.error(`[chat ${chatId}] plan-retry nudge failed:`, err);
						});
					}
					// THE PROBE-NUDGE (owner, 2026-11-19): a probing turn that
					// ended with no tool call left the learner nothing to answer —
					// remind the model once (per learner input) to ask.
					if (settled && probeNudgeOwed(settled.messages)) {
						void deliverJobResult(newProbeNudgeMessage(chatId, settled.messages.length)).catch((err: unknown) => {
							console.error(`[chat ${chatId}] probe nudge failed:`, err);
						});
					}
					// THE TEACH-NUDGE (owner, 2026-11-24): a teaching turn that ended
					// with no question tool left the learner no answer box — remind
					// the model once (per learner input) to ask with a tool.
					if (settled && teachNudgeOwed(settled.messages)) {
						void deliverJobResult(newTeachNudgeMessage(chatId, settled.messages.length)).catch((err: unknown) => {
							console.error(`[chat ${chatId}] teach nudge failed:`, err);
						});
					}
				}
				// THE SETTLE KICK (owner round 14): the turn settled — if the
				// projection is now over threshold, the summary starts in the
				// background, INSIDE the learner's reading/answering pause
				// (question/problem poses end runs, so this moment is always a
				// between-runs window). The next turn's ensureCompacted gate
				// awaits whatever this leaves running; a lost engine or a
				// beneath-threshold record is a silent no-op. Skipped under
				// tests (the extraction precedent — scripted chats are
				// fixtures; the service itself is pinned directly).
				if (process.env.NODE_ENV !== "test")
					kickCompaction(() => {
						const fresh = effectiveSettings();
						const kickEngine = compactionEngine(chatId);
						if (!kickEngine) return null;
						const kickModelId = `${kickEngine.model.provider}:${kickEngine.model.id}`;
						const freshRecord = stores.chatStore.getChat(chatId);
						if (!freshRecord) return null;
						return {
							chatStore: stores.chatStore,
							engine: kickEngine,
							modelId: kickModelId,
							kind: freshRecord.kind === "practice" ? "practice" : hasProbeDone(freshRecord.messages) ? "teach" : "probe",
							thresholdTokens: effectiveThresholdTokens(
								fresh.compaction?.thresholdTokens,
								catalogContextLimits().get(kickModelId),
								officeModel(kickEngine.model.id)?.maxTokens ?? officeConfig().llmMaxTokens,
							),
							systemPromptTokens: Math.ceil(composeInstructions(freshRecord.kind === "practice" ? "practice" : "teacher").length / 4),
						};
					}, chatId);
			},
		});
		// The turn is now a live background object: register it so any view
		// can reattach (GET /api/chats/[id]/stream) or remotely abort it
		// (POST /api/activity/abort, kind "turn"). Registration after the
		// runPiTurn call is race-free: the agent loop only ticks in later
		// microtasks, so settle (and thus unregister) cannot beat us here.
		registerTurn(chatId, handle);
		// CONNECTION DIET B (owner, 2026-10-10 — the parallel-session freeze
		// postmortem): the POST no longer holds the turn's SSE stream open for
		// its whole duration. It acknowledges acceptance and CLOSES; the
		// submitter attaches through GET /api/chats/[id]/stream — the same
		// universal reattach wire a returning visitor uses. The browser's
		// 6-connections-per-origin pool is the scarce resource: a submission
		// must cost zero permanently-held slots beyond the one live view. The
		// turn itself is a server-side process (ruling 2026-09-25) — it never
		// needed this connection, only a view did.
		return Response.json({ ok: true });
	} catch (err) {
		// The stream never started, so no onFinish will fire — clear the registry
		// or a malformed request would lock the chat until the TTL eviction.
		endTurn(chatId);
		// Wave C: the live-agent registration (if it happened) dies with the
		// turn here too - nothing was handed (the loop never ticked).
		unregisterLiveAgent(chatId);
		console.error(`[chat ${chatId}] turn failed to start:`, err);
		return Response.json({ error: "Failed to start the turn" }, { status: 500 });
	}
}




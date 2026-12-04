/**
 * runSubmitAgent — the shared single-submit agent seam (moved verbatim from
 * extraction.ts): one TypeBox-validated submit
 * call is the whole deliverable (a pi agent purely so the model can retry a
 * schema-invalid call). The submitted value is captured from the execute
 * seam, which only fires on a schema-valid call — the ??-fill (the old zod
 * defaults) applies at the capture.
 */

import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { TSchema } from "typebox";
import { invalidInputResult, toToolResult } from "../tool-execute.ts";
import type { ModelRole } from "../../../config.ts";
import type { PiEngine } from "../models.ts";
import { runSubagent } from "./pi-run.ts";
import { healToolRecord } from "../tools/heal.ts";
import { healEncodedArguments } from "../../core/argument-heal.ts";

// ── the weak-model string-heal (owner, 2026-09-28; moved here from
// extraction.ts with the digest-aware redesign, 2026-09-30 — the heal
// is wire-format medicine shared by every submit agent) ──
//
// OpenRouter log evidence: weak models under a big submit payload often
// emit a whole array as ONE JSON-STRING instead of a native array
// ("propositions.0: must be object"). pi-agent-core runs
// `prepareArguments` BEFORE TypeBox validation — the sanctioned shim
// point (same doctrine as restoreMathEscapes at the display seam: heal
// weak-model wire behavior, don't punish it with a retry). Best-effort:
// heal only a string that parses to an array; anything else passes
// through untouched and fails validation exactly as before.
export function healStringifiedArrays(raw: unknown): unknown {
	if (typeof raw !== "object" || raw === null) return raw;
	const out: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
	for (const key of ["propositions", "chains"]) {
		const v = out[key];
		if (typeof v !== "string" || v.trim().length === 0) continue;
		try {
			const parsed: unknown = JSON.parse(v);
			if (Array.isArray(parsed)) out[key] = parsed;
		} catch {
			// not a clean stringify (e.g. truncated) — leave for validation
		}
	}
	return out;
}

/** A chain endpoint written as `{ "id": "p2" }` instead of `"p2"`. */
function unwrapIdObject(value: unknown): unknown {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
	const keys = Object.keys(value);
	const id = (value as { id?: unknown }).id;
	return keys.length === 1 && typeof id === "string" ? id : value;
}

/** The chain-endpoint heal (owner, 2026-11-24): Gemma 12B wrote a chain's
 *  premises as `[{"id": "p2"}]` instead of `["p2"]` in 4 of 7 extraction
 *  runs, and four slips in a row ended the run ("never submitted
 *  findings"). An object holding only a string `id` — in premises or as the
 *  conclusion — becomes that id; anything else is left for validation. */
export function healChainEndpoints(raw: unknown): unknown {
	if (typeof raw !== "object" || raw === null) return raw;
	const chains = (raw as { chains?: unknown }).chains;
	if (!Array.isArray(chains)) return raw;
	return {
		...(raw as Record<string, unknown>),
		chains: chains.map((chain) => {
			if (typeof chain !== "object" || chain === null) return chain;
			const c = chain as { premises?: unknown; conclusion?: unknown };
			return {
				...c,
				...(Array.isArray(c.premises) ? { premises: c.premises.map(unwrapIdObject) } : {}),
				...("conclusion" in c ? { conclusion: unwrapIdObject(c.conclusion) } : {}),
			};
		}),
	};
}

/** Every extractor heal, in order: stringified arrays first, then the
 *  chain endpoints inside them. */
export function healExtractorArguments(raw: unknown): unknown {
	return healChainEndpoints(healStringifiedArrays(raw));
}

export async function runSubmitAgent<T>(opts: {
	role: ModelRole;
	toolName: string;
	toolDescription: string;
	parameters: TSchema;
	/** Weak-model tolerance: the old zod `.default()`s, applied to the
	 *  schema-valid raw input at the submit seam. */
	fill: (input: any) => T;
	systemPrompt: string;
	prompt: string;
	engine: PiEngine | undefined;
	signal: AbortSignal | undefined;
	onStep: (usage: Usage, model: string, step: number, finishReason: string, tools: string) => void;
	neverSubmitted: string;
	/** Extra tools beside the submit call (the auditor's graph-exploration
	 *  set, 2026-09-27): a small agentic loop instead of a bare retry. */
	extraTools?: Record<string, AgentTool<any>>;
	/** Turn budget for the loop (default 4 = retry-only; the auditor runs
	 *  an exploration loop instead — 16). */
	maxTurns?: number;
	/** Debug: raw provider-event recording key (LH_PROVIDER_EVENTS=1). */
	chatId?: string;
	/** Weak-model argument heal at pi's prepareArguments seam (runs BEFORE
	 *  TypeBox validation — the sanctioned shim point). Identity by
	 *  default; extraction wires healStringifiedArrays here. */
	prepareArguments?: (args: unknown) => unknown;
	/** Semantic validation at the submit seam: the value is schema-valid
	 *  but may violate a PIPELINE law (coverage, echo-equality). Returning
	 *  a problem string yields an isError result (invalidInputResult) →
	 *  the model retries within maxTurns. null = accept. */
	validate?: (value: T) => string | null;
}): Promise<T> {
	let submitted: T | undefined;
	const tools = [
		// healToolRecord (owner, 2026-10-09): the standard argument heal
		// over the extra tools (the auditor's graph set) — same as every
		// registry.
		...(opts.extraTools ? Object.values(healToolRecord(opts.extraTools)) : []),
		{
			name: opts.toolName,
			label: opts.toolName,
			description: opts.toolDescription,
			parameters: opts.parameters,
			prepareArguments: (args) =>
				// The standard heal composes AFTER the caller's shim (the
				// whitehead generalization, 2026-10-09) — extraction's
				// healStringifiedArrays stays the inner pass.
				healEncodedArguments(
					opts.prepareArguments ? opts.prepareArguments(args) : args,
					opts.parameters,
				) as never,
			execute: async (_toolCallId, input) => {
				const value = opts.fill(input);
				const problem = opts.validate?.(value) ?? null;
				if (problem) return invalidInputResult(opts.toolName, [problem]);
				submitted = value;
				return toToolResult(submitted);
			},
		} satisfies AgentTool<any>,
	];
	// EMPTY-REPLY RETRY (owner, 2026-12-04): the office model sometimes
	// answers with nothing at all — no text, no tool call — which ends the
	// loop (it only continues on tool calls) and lost the whole run. Such a
	// run is asked ONCE more from the start; any other non-submission fails
	// as before.
	for (let attempt = 1; attempt <= EMPTY_REPLY_ATTEMPTS; attempt++) {
		const result = await runSubagent(tools, {
			role: opts.role,
			engine: opts.engine,
			systemPrompt: opts.systemPrompt,
			prompt: opts.prompt,
			maxTurns: opts.maxTurns ?? 4,
			abortSignal: opts.signal,
			chatId: opts.chatId,
			onAssistantMessage: (message, step) =>
				opts.onStep(
					message.usage,
					// Provider-qualified stamp (model slots wave, 2026-09-20):
					// pi reports the bare id; usage stamps carry provider:id to
					// match the price table's uniform keys.
					`${message.provider}:${message.model}`,
					step,
					message.stopReason,
					message.content.filter((c) => c.type === "toolCall").map((c) => (c as { name: string }).name).join(", ") || "(none)",
				),
			shouldStop: (_message, toolResults) => toolResults.some((r) => r.toolName === opts.toolName && !r.isError),
		});
		if (submitted) return submitted;
		if (opts.signal?.aborted || !endedEmpty(result.newMessages)) break;
		if (attempt < EMPTY_REPLY_ATTEMPTS) console.info(`[${opts.role}] empty reply — asking once more`);
	}
	throw new Error(opts.neverSubmitted);
}

/** Attempts for a run whose model replied with nothing (owner: retry once). */
const EMPTY_REPLY_ATTEMPTS = 2;

/** True when the run's last assistant message carried no tool call and no
 *  visible text (empty content, blank text, or thinking only). */
export function endedEmpty(messages: readonly unknown[]): boolean {
	const assistants = messages.filter((m) => (m as { role?: string }).role === "assistant") as AssistantMessage[];
	const last = assistants.at(-1);
	if (!last) return true;
	return last.content.every((c) => c.type === "thinking" || (c.type === "text" && c.text.trim().length === 0));
}

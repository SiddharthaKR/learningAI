import type { Usage } from "@earendil-works/pi-ai";
import type { PiEngine } from "../models.ts";
import { runSubagent } from "./pi-run.ts";

/**
 * The paste polisher (owner, 2026-12-04): the Paste text tab is a dumping
 * ground — chat dumps, clippings, transcripts. Before graph extraction, one
 * model call per chunk prunes it the way the owner's ingest-raw skill does
 * (keep explanations, conclusions and exact commands; drop prompts, filler,
 * noise) and lists what it dropped, so the source card can show it.
 *
 * Plain-text reply with two markers (not JSON): the kept text is markdown
 * with code blocks, which small models escape badly inside JSON strings.
 */

export const KEPT_MARKER = "=== KEPT ===";
export const SKIPPED_MARKER = "=== SKIPPED ===";

const INSTRUCTIONS = `You clean up raw text that a learner pasted into their personal knowledge graph.
The paste may be a chat with an AI assistant, copied web pages, video transcripts, terminal
output or rough notes. Your output is used to build the learner's knowledge graph, so keep
what they learned and drop the noise.

KEEP:
- explanations, definitions, how things work, design trade-offs, conclusions
- every command, code snippet, configuration and file path that was actually used or taught —
  copy them EXACTLY, inside fenced code blocks
- worked numbers, versions, error messages that were solved and how they were solved

DROP:
- the learner's prompts and questions once they are answered (keep the answer)
- greetings, thanks, apologies, filler, repeated text, "subscribe", ads
- menus, navigation, cookie text, tracking parameters in URLs, citation markers like [1]
- timestamps in transcripts (merge the lines into paragraphs)
- attempts that failed and were replaced by a later working answer (keep only the working one)

Rewrite the kept material as clean Markdown with short headings. Do not add facts that are not
in the paste. Do not summarize away details that were kept: polish, don't shorten for its own sake.

Reply in EXACTLY this format and nothing else:
${KEPT_MARKER}
<the cleaned Markdown>
${SKIPPED_MARKER}
- <what was dropped, a few words>: <why, a few words>
- ...

If nothing was dropped, write "none" under ${SKIPPED_MARKER}.`;

export interface CleanedPaste {
	kept: string;
	skipped: string[];
}

/** Parse the polisher's reply. Throws when the reply is unusable — the
 *  import must fail honestly rather than extract from raw or empty text. */
export function parseCleanerReply(reply: string): CleanedPaste {
	const keptAt = reply.indexOf(KEPT_MARKER);
	if (keptAt === -1) throw new Error("Polishing failed: the model did not return cleaned text.");
	const afterKept = reply.slice(keptAt + KEPT_MARKER.length);
	const skippedAt = afterKept.indexOf(SKIPPED_MARKER);
	const kept = (skippedAt === -1 ? afterKept : afterKept.slice(0, skippedAt)).trim();
	if (kept.length === 0) throw new Error("Polishing failed: nothing was kept from the paste.");
	const skipped = skippedAt === -1
		? []
		: afterKept
				.slice(skippedAt + SKIPPED_MARKER.length)
				.split("\n")
				.map((line) => line.trim().replace(/^[-*]\s*/, "").trim())
				.filter((line) => line.length > 0 && line.toLowerCase() !== "none");
	return { kept, skipped };
}

export interface PasteCleanerOptions {
	engine: PiEngine;
	abortSignal?: AbortSignal;
	onUsage?: (usage: Usage) => void;
}

/** Polish ONE chunk of a paste. */
export async function runPasteCleaner(text: string, opts: PasteCleanerOptions): Promise<CleanedPaste> {
	const { text: reply } = await runSubagent([], {
		role: "cleaner",
		prompt: `Raw paste to clean:\n\n${text}`,
		engine: opts.engine,
		systemPrompt: INSTRUCTIONS,
		maxTurns: 1,
		abortSignal: opts.abortSignal,
		onUsage: opts.onUsage,
	});
	return parseCleanerReply(reply);
}

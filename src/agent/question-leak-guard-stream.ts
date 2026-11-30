import {
	createAssistantMessageEventStream,
	type AssistantMessage,
	type AssistantMessageEvent,
	type StreamFunction,
	type ToolCall,
} from "@earendil-works/pi-ai";
import { QUESTION_TOOLS } from "../core/pending.ts";

/**
 * GPT-OSS question-leak guard (owner, 2026-11-30).
 *
 * Some GPT-OSS servers emit the next quiz twice in one reply: first as
 * ordinary learner-visible prose (including the answer), then as the real
 * structured question call. The question card hides the committed answer,
 * but the earlier prose has already defeated that boundary.
 *
 * GPT-OSS replies are therefore held until their final shape is known. If a
 * question call's exact question also occurs in a text block, the duplicate
 * question and every later text block are removed. Feedback before the
 * duplicate remains, and the structured call remains the sole presentation
 * of the question. Holding the reply is essential: sanitizing only the final
 * message would leave the already-streamed answer visible in the browser.
 */

function normalized(value: string): string {
	return value.normalize("NFKC").toLocaleLowerCase().replace(/\s+/gu, " ").trim();
}

/** Normalize while retaining the UTF-16 source index for every output unit. */
function normalizedWithMap(value: string): { text: string; source: number[] } {
	let text = "";
	const source: number[] = [];
	let previousSpace = false;
	for (let index = 0; index < value.length;) {
		const point = value.codePointAt(index)!;
		const raw = String.fromCodePoint(point);
		const folded = raw.normalize("NFKC").toLocaleLowerCase();
		for (let offset = 0; offset < folded.length; offset++) {
			const unit = folded[offset]!;
			if (/\s/u.test(unit)) {
				if (!previousSpace) {
					text += " ";
					source.push(index);
					previousSpace = true;
				}
			} else {
				text += unit;
				source.push(index);
				previousSpace = false;
			}
		}
		index += raw.length;
	}
	return { text, source };
}

function duplicateStart(text: string, question: string): number | null {
	const needle = normalized(question);
	if (!needle) return null;
	const haystack = normalizedWithMap(text);
	// The final occurrence is the safest boundary: feedback may quote a short
	// phrase that also appears in the question before the model actually poses
	// the duplicated future quiz at the end of its prose.
	const at = haystack.text.lastIndexOf(needle);
	if (at === -1) return null;
	const questionStart = haystack.source[at] ?? null;
	if (questionStart === null) return null;
	// Do not strand a heading such as "Next question:" / "次の問題：".
	// Only retreat within the same short line and only when it is plainly a
	// question-introduction label; ordinary feedback before the question stays.
	const lineStart = text.lastIndexOf("\n", Math.max(0, questionStart - 1)) + 1;
	const leadIn = text.slice(lineStart, questionStart).replace(/^[\s#>*_-]+/u, "").trim();
	return leadIn.length <= 64 && /(?:next\s+(?:quiz|question|problem)|(?:quiz|question)\s*[:：]|次の(?:問題|質問)|(?:問題|質問|クイズ)\s*[:：])(?:\s|$)/iu.test(leadIn)
		? lineStart
		: questionStart;
}

export function stripDuplicatedQuestionProse(message: AssistantMessage): AssistantMessage {
	const questions = message.content.flatMap((part) => {
		if (part.type !== "toolCall" || !(QUESTION_TOOLS as readonly string[]).includes(part.name)) return [];
		const question = (part.arguments as Record<string, unknown> | undefined)?.question;
		return typeof question === "string" && question.trim() ? [question] : [];
	});
	if (questions.length === 0) return message;

	let boundary: { contentIndex: number; textIndex: number } | null = null;
	for (let contentIndex = 0; contentIndex < message.content.length; contentIndex++) {
		const part = message.content[contentIndex]!;
		if (part.type !== "text") continue;
		for (const question of questions) {
			const textIndex = duplicateStart(part.text, question);
			if (textIndex !== null && (!boundary || contentIndex > boundary.contentIndex ||
				(contentIndex === boundary.contentIndex && textIndex > boundary.textIndex))) {
				boundary = { contentIndex, textIndex };
			}
		}
	}
	if (!boundary) return message;

	const content: AssistantMessage["content"] = [];
	for (let contentIndex = 0; contentIndex < message.content.length; contentIndex++) {
		const part = message.content[contentIndex]!;
		if (part.type !== "text" || contentIndex < boundary.contentIndex) {
			content.push(part);
			continue;
		}
		if (contentIndex > boundary.contentIndex) continue;
		const kept = part.text.slice(0, boundary.textIndex).trimEnd();
		if (kept) content.push({ ...part, text: kept });
	}
	return { ...message, content };
}

function replay(output: ReturnType<typeof createAssistantMessageEventStream>, message: AssistantMessage): void {
	const partial: AssistantMessage = { ...message, content: [] };
	output.push({ type: "start", partial });
	for (const part of message.content) {
		const contentIndex = partial.content.length;
		if (part.type === "thinking") {
			partial.content.push({ ...part, thinking: "" });
			output.push({ type: "thinking_start", contentIndex, partial });
			if (part.thinking) {
				(partial.content[contentIndex] as typeof part).thinking = part.thinking;
				output.push({ type: "thinking_delta", contentIndex, delta: part.thinking, partial });
			}
			output.push({ type: "thinking_end", contentIndex, content: part.thinking, partial });
		} else if (part.type === "text") {
			partial.content.push({ ...part, text: "" });
			output.push({ type: "text_start", contentIndex, partial });
			if (part.text) {
				(partial.content[contentIndex] as typeof part).text = part.text;
				output.push({ type: "text_delta", contentIndex, delta: part.text, partial });
			}
			output.push({ type: "text_end", contentIndex, content: part.text, partial });
		} else if (part.type === "toolCall") {
			partial.content.push({ ...part });
			output.push({ type: "toolcall_start", contentIndex, partial });
			output.push({ type: "toolcall_end", contentIndex, toolCall: part as ToolCall, partial });
		}
	}
	Object.assign(partial, message);
	partial.content = [...message.content];
	const reason = message.stopReason === "length" || message.stopReason === "toolUse" || message.stopReason === "deferred"
		? message.stopReason
		: "stop";
	output.push({ type: "done", reason, message: partial });
	output.end(partial);
}

/** Buffer a GPT-OSS reply, enforce the question boundary, then replay it. */
export function questionLeakGuardStream(upstream: StreamFunction): StreamFunction {
	return (model, context, options) => {
		const output = createAssistantMessageEventStream();
		void (async () => {
			try {
				for await (const event of upstream(model, context, options)) {
					if (event.type === "done") {
						replay(output, stripDuplicatedQuestionProse(event.message));
						return;
					}
					if (event.type === "error") {
						output.push(event);
						output.end(event.error);
						return;
					}
				}
				throw new Error("Model stream ended without a final response");
			} catch (error) {
				const failed: AssistantMessage = {
					role: "assistant",
					api: model.api,
					provider: model.provider,
					model: model.id,
					content: [],
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					stopReason: "error",
					timestamp: Date.now(),
					errorMessage: error instanceof Error ? error.message : String(error),
				};
				const event: AssistantMessageEvent = { type: "error", reason: "error", error: failed };
				output.push(event);
				output.end(failed);
			}
		})();
		return output;
	};
}

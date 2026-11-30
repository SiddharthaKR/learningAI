import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	createAssistantMessageEventStream,
	type AssistantMessage,
	type AssistantMessageEvent,
	type StreamFunction,
} from "@earendil-works/pi-ai";
import { questionLeakGuardStream, stripDuplicatedQuestionProse } from "../src/agent/question-leak-guard-stream.ts";

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const question = "共有メモリを使う主な理由は何ですか？";
const quiz = {
	type: "toolCall" as const,
	id: "quiz-1",
	name: "quiz",
	arguments: {
		type: "check",
		nodeId: "cuda-shared-memory",
		question,
		options: [{ label: "グローバルメモリへのアクセスを減らす", value: "reuse" }, { label: "GPUコア数を増やす", value: "cores" }],
		explanation: "共有メモリはブロック内でデータを再利用し、低速なグローバルメモリアクセスを減らします。",
		correctAnswer: "reuse",
	},
};

function message(text: string): AssistantMessage {
	return {
		role: "assistant",
		api: "openai-completions",
		provider: "office",
		model: "openai/gpt-oss-120b",
		content: [{ type: "text", text }, quiz],
		usage,
		stopReason: "toolUse",
		timestamp: 1,
	};
}

function upstreamOf(value: AssistantMessage): StreamFunction {
	return () => {
		const stream = createAssistantMessageEventStream();
		queueMicrotask(() => {
			stream.push({ type: "start", partial: { ...value, content: [] } });
			stream.push({ type: "text_start", contentIndex: 0, partial: value });
			stream.push({ type: "text_delta", contentIndex: 0, delta: (value.content[0] as { text: string }).text, partial: value });
			stream.push({ type: "text_end", contentIndex: 0, content: (value.content[0] as { text: string }).text, partial: value });
			stream.push({ type: "toolcall_start", contentIndex: 1, partial: value });
			stream.push({ type: "toolcall_end", contentIndex: 1, toolCall: quiz, partial: value });
			stream.push({ type: "done", reason: "toolUse", message: value });
			stream.end(value);
		});
		return stream;
	};
}

async function guarded(value: AssistantMessage) {
	const events: AssistantMessageEvent[] = [];
	for await (const event of questionLeakGuardStream(upstreamOf(value))({} as never, { messages: [] } as never)) events.push(event);
	const done = events.at(-1) as Extract<AssistantMessageEvent, { type: "done" }>;
	const shown = events.filter((event) => event.type === "text_delta").map((event) => (event as { delta: string }).delta).join("");
	return { events, done, shown };
}

describe("GPT-OSS natural-language question leak guard", () => {
	it("keeps wrong-answer feedback but removes the duplicated future quiz and answer", async () => {
		const leaked = message(
			"違います。CUDAコア数ではなく、メモリアクセスの再利用が要点です。\n\n" +
			`次の問題：${question}\n正解は「グローバルメモリへのアクセスを減らす」です。`,
		);
		const { done, shown } = await guarded(leaked);
		assert.equal(shown, "違います。CUDAコア数ではなく、メモリアクセスの再利用が要点です。");
		assert.ok(!shown.includes(question));
		assert.ok(!shown.includes("正解"));
		assert.equal(done.message.content.filter((part) => part.type === "toolCall").length, 1, "the quiz card remains");
	});

	it("matches Japanese full-width and whitespace differences", () => {
		const fullWidth = "正解を確認します。\n\n共有メモリを使う主な理由は何ですか？　\n答え：再利用";
		const guarded = stripDuplicatedQuestionProse(message(fullWidth));
		assert.equal((guarded.content.find((part) => part.type === "text") as { text: string }).text, "正解を確認します。");
	});

	it("leaves ordinary feedback untouched when it does not duplicate the next question", async () => {
		const safe = message("惜しいです。共有メモリは、同じブロックのスレッド間でデータを再利用するための領域です。");
		const { done, shown } = await guarded(safe);
		assert.equal(shown, (safe.content[0] as { text: string }).text);
		assert.deepEqual(done.message.content, safe.content);
	});
});

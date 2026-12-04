import assert from "node:assert/strict";
import { after, it } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { POST } from "../app/api/graph/import-paste/route.ts";
import { extractionForOwner } from "../src/server/chat-handler.ts";
import { currentUserId } from "../src/server/user-scope.ts";
import { createExtractionPipeline, NotesImportError } from "../src/agent/subagents/extraction.ts";
import { parseCleanerReply } from "../src/agent/subagents/paste-cleaner.ts";
import { stores } from "../src/server/stores.ts";
import type { GraphStore } from "../src/core/ports.ts";
import type { GraphChain, GraphNode, NotesSource, SessionCheckpoint } from "../src/core/contracts.ts";

// ── Paste polish (owner, 2026-12-04): raw dump → ingest-raw-style polish →
// the same notes extraction; what was dropped is kept on the source. ──

it("parseCleanerReply splits kept text and the skipped list", () => {
	const reply = "=== KEPT ===\n## Download\nRun:\n```\nwget -c url\n```\n=== SKIPPED ===\n- Greeting and thanks: filler\n- Repeated question: duplicate\n";
	assert.deepEqual(parseCleanerReply(reply), {
		kept: "## Download\nRun:\n```\nwget -c url\n```",
		skipped: ["Greeting and thanks: filler", "Repeated question: duplicate"],
	});
});

it("parseCleanerReply treats 'none' or an empty SKIPPED section as nothing skipped", () => {
	assert.deepEqual(parseCleanerReply("=== KEPT ===\nA\n=== SKIPPED ===\nnone\n").skipped, []);
	assert.deepEqual(parseCleanerReply("=== KEPT ===\nA\n=== SKIPPED ===\n").skipped, []);
});

it("parseCleanerReply rejects a reply without the KEPT marker or with empty kept text", () => {
	assert.throws(() => parseCleanerReply("Here is your cleaned text: A"), /polish/i);
	assert.throws(() => parseCleanerReply("=== KEPT ===\n   \n=== SKIPPED ===\n- all of it"), /polish/i);
});

function memoryGraphStore() {
	const nodes: GraphNode[] = [];
	const chains: GraphChain[] = [];
	const checkpoints: SessionCheckpoint[] = [];
	const sources = new Map<string, NotesSource>();
	const graphStore: GraphStore = {
		appendNode: (node) => { nodes.push(node); }, readNodes: () => [...nodes],
		appendChain: (chain) => { chains.push(chain); }, readChains: () => [...chains],
		appendCheckpoint: (c) => { checkpoints.push(c); }, readCheckpoints: () => [...checkpoints],
		appendCoverage: () => {}, readCoverage: () => [],
		upsertSource: (source) => { sources.set(source.id, { ...source, extractions: sources.get(source.id)?.extractions ?? [] }); },
		readSources: () => [...sources.values()],
		appendSourceUsage: (id, usage) => { sources.get(id)!.extractions!.push(usage); },
		readPositions: () => ({}), writePositions: () => {}, rewriteLedgers: () => {},
	};
	return { graphStore, nodes, sources };
}

it("importPaste polishes first, extracts from the polished text, and stores the skipped list on the source", async () => {
	const { graphStore, nodes, sources } = memoryGraphStore();
	const seen = { cleaner: [] as string[], extractor: [] as string[] };
	const pipeline = createExtractionPipeline({
		chatStore: stores.chatStore, graphStore,
		engineFor: (role) => {
			const faux = createFauxCore({});
			faux.setResponses([(context) => {
				const last = context.messages.at(-1);
				const text = typeof last?.content === "string" ? last.content : (last?.content ?? []).map((c) => ("text" in c ? c.text : "")).join("");
				if (role === "cleaner") {
					seen.cleaner.push(text);
					return fauxAssistantMessage([fauxText("=== KEPT ===\nwget -c url resumes a download.\n=== SKIPPED ===\n- 'thanks!': filler\n")]);
				}
				if (role === "extractor") seen.extractor.push(text);
				return fauxAssistantMessage([fauxToolCall(role === "extractor" ? "submit_findings" : "submit_review", role === "extractor" ? {
					propositions: [{ id: "p1", name: "Resumable download", statement: "wget -c resumes a partial download.", aliases: [] }], chains: [],
				} : { links: [] })], { stopReason: "toolUse" });
			}]);
			return { model: faux.getModel(), streamFn: faux.streamSimple };
		},
	});
	await pipeline.importPaste({ title: "wget setup", text: "hi\nhow do I resume?\nwget -c url\nthanks!" });
	assert.equal(seen.cleaner.length, 1);
	assert.match(seen.cleaner[0]!, /thanks!/, "the cleaner sees the raw paste");
	assert.ok(seen.extractor.length >= 1);
	assert.match(seen.extractor.join("\n"), /wget -c url resumes a download\./);
	assert.doesNotMatch(seen.extractor.join("\n"), /thanks!/, "the extractor sees only the polished text");
	const [source] = [...sources.values()];
	assert.equal(source!.filePath, "wget setup");
	assert.deepEqual(source!.skipped, ["'thanks!': filler"]);
	assert.equal(nodes.length, 1);
});

it("importPaste fails honestly when the polish reply is unusable, before any extraction", async () => {
	const { graphStore, sources } = memoryGraphStore();
	let extractorCalls = 0;
	const pipeline = createExtractionPipeline({
		chatStore: stores.chatStore, graphStore,
		engineFor: (role) => {
			const faux = createFauxCore({});
			faux.setResponses([() => {
				if (role === "extractor") extractorCalls++;
				return fauxAssistantMessage([fauxText("Sure! Here is a summary.")]);
			}]);
			return { model: faux.getModel(), streamFn: faux.streamSimple };
		},
	});
	await assert.rejects(pipeline.importPaste({ title: "bad", text: "raw" }), (err: unknown) => err instanceof NotesImportError && err.outcome === "failed" && /polish/i.test(err.message));
	assert.equal(extractorCalls, 0);
	assert.equal(sources.size, 0);
});

const ownedExtraction = extractionForOwner(currentUserId());
const originalImportPaste = ownedExtraction.importPaste;
after(() => { ownedExtraction.importPaste = originalImportPaste; });
const pasteRequest = (body: unknown) => new Request("http://localhost/api/graph/import-paste", {
	method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});

it("route rejects a blank title or blank text with 400", async () => {
	ownedExtraction.importPaste = async () => { throw new Error("must not run"); };
	for (const body of [{ title: " ", text: "x" }, { title: "t", text: " " }, { title: 1, text: "x" }, null]) {
		const response = await POST(pasteRequest(body));
		assert.equal(response.status, 400);
	}
});

it("route returns one result row named by the title, success and failure", async () => {
	ownedExtraction.importPaste = async ({ title }) => {
		if (title === "bad") throw new NotesImportError("failed", { nodes: 0, chains: 0 }, "Polishing failed");
		return { nodes: 3, chains: 1 };
	};
	const ok = await (await POST(pasteRequest({ title: " wget setup ", text: "raw" }))).json();
	assert.deepEqual(ok, { results: [{ requestIndex: 0, filePath: "wget setup", outcome: "completed", ok: true, stats: { nodes: 3, chains: 1 } }] });
	const bad = await (await POST(pasteRequest({ title: "bad", text: "raw" }))).json();
	assert.equal(bad.results[0].ok, false);
	assert.equal(bad.results[0].outcome, "failed");
	assert.equal(bad.results[0].error, "Polishing failed");
});

// Empty reply retry (owner, 2026-12-04): the office model sometimes returns
// nothing at all (no text, no tool call); the submit loop asks once more.
function scriptedExtractor(extractorReplies: ("empty" | "submit")[]) {
	const { graphStore, nodes } = memoryGraphStore();
	let extractorCalls = 0;
	const pipeline = createExtractionPipeline({
		chatStore: stores.chatStore, graphStore,
		engineFor: (role) => {
			const faux = createFauxCore({});
			faux.setResponses(Array.from({ length: 4 }, () => () => {
				if (role === "extractor") {
					const kind = extractorReplies[extractorCalls++] ?? "empty";
					if (kind === "empty") return fauxAssistantMessage([], { stopReason: "stop" });
					return fauxAssistantMessage([fauxToolCall("submit_findings", {
						propositions: [{ id: "p1", name: "Worktrees", statement: "git worktree add creates a linked working tree.", aliases: [] }], chains: [],
					})], { stopReason: "toolUse" });
				}
				return fauxAssistantMessage([fauxToolCall("submit_review", { links: [] })], { stopReason: "toolUse" });
			}));
			return { model: faux.getModel(), streamFn: faux.streamSimple };
		},
	});
	return { pipeline, nodes, calls: () => extractorCalls };
}

it("an empty extractor reply is retried once and the import then succeeds", async () => {
	const { pipeline, nodes, calls } = scriptedExtractor(["empty", "submit"]);
	await pipeline.importNotes({ filePath: "empty-retry.md", text: "git worktree add ../x -b x" });
	assert.equal(calls(), 2);
	assert.equal(nodes.length, 1);
});

it("two empty extractor replies still fail with the existing error, after exactly one retry", async () => {
	const { pipeline, calls } = scriptedExtractor(["empty", "empty", "submit"]);
	await assert.rejects(pipeline.importNotes({ filePath: "empty-twice.md", text: "git worktree list" }), /never submitted findings/);
	assert.equal(calls(), 2);
});

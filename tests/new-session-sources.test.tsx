/**
 * Web and knowledge switches on the new-session screen: both start off, and
 * whatever the user ticks is saved to the session before its first reply runs.
 */
import React from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nProvider } from "../components/i18n-provider.tsx";
import { OfficeModelMenuList, StatsBar } from "../components/stats-bar.tsx";
import { DraftShell, applyDraftSources, DRAFT_SOURCES_OFF } from "../components/new-session.tsx";
import { ServerCapabilitiesProvider } from "../components/server-capabilities.tsx";
import { catalogFor } from "../src/i18n/catalog.ts";

const copy = catalogFor("en").activityUi;
const checked = (html: string) => (html.match(/<input[^>]*type="checkbox"[^>]*checked=""/gu) ?? []).length;
const MODELS = [
	{ id: "server-1::gemma4-12b-ctx32768", label: "Server 126 · gemma4-12b-ctx32768", server: "Server 126", model: "gemma4-12b-ctx32768" },
	{ id: "server-1::qwen38-27b", label: "Server 126 · qwen38-27b", server: "Server 126", model: "qwen38-27b" },
	{ id: "server-2::gpt-oss-20b", label: "Server 187 · gpt-oss-20b", server: "Server 187", model: "gpt-oss-20b" },
];

describe("new-session switches", () => {
	it("start off: both boxes shown, neither ticked", () => {
		assert.deepEqual(DRAFT_SOURCES_OFF, { webResearchEnabled: false, officeKnowledgeEnabled: false, knowledgeScope: "all" });
		const html = renderToStaticMarkup(<I18nProvider language="en"><DraftShell busy={false} text="" onChange={() => {}} onSend={() => {}} sources={DRAFT_SOURCES_OFF} onSourcesChange={() => {}} /></I18nProvider>);
		assert.ok(html.includes('data-testid="session-source-controls"'));
		assert.ok(html.includes(copy.readLinkedPages) && html.includes(copy.officeKnowledge));
		assert.equal(checked(html), 0);
	});

	it("reflect what the user ticked, and show the knowledge scope once knowledge is on", () => {
		const html = renderToStaticMarkup(<StatsBar turns={[]} draftSources={{ settings: { webResearchEnabled: false, officeKnowledgeEnabled: true, knowledgeScope: "shared" }, onChange: () => {} }} />);
		assert.equal(checked(html), 1);
		assert.ok(html.includes(copy.knowledgeScope), "scope picker appears with knowledge on");
	});

	it("are not shown on a running session's draft path without a handler (old behaviour unchanged)", () => {
		const html = renderToStaticMarkup(<StatsBar turns={[]} />);
		assert.ok(!html.includes('data-testid="session-source-controls"'));
	});

	it("groups a readable model pill and source switches in one responsive draft row", () => {
		const html = renderToStaticMarkup(
			<I18nProvider language="en">
				<ServerCapabilitiesProvider models={MODELS}>
					<StatsBar
						turns={[]}
						draftModel={{ value: "server-1::gemma4-12b-ctx32768", onChange: () => {} }}
						draftSources={{ settings: DRAFT_SOURCES_OFF, onChange: () => {} }}
					/>
				</ServerCapabilitiesProvider>
			</I18nProvider>,
		);
		assert.match(html, /data-testid="draft-control-row"/);
		assert.match(html, /data-testid="model-select-control"/);
		assert.match(html, /data-testid="model-select"/);
		assert.match(html, /aria-haspopup="listbox"/);
		assert.match(html, /aria-expanded="false"/);
		assert.doesNotMatch(html, /<select[^>]*data-testid="model-select"/);
		assert.match(html, /h-8/);
		assert.match(html, /focus-visible:ring-2/);
		const rowStart = html.indexOf('data-testid="draft-control-row"');
		const model = html.indexOf('data-testid="model-select-control"');
		const sources = html.indexOf('data-testid="session-source-controls"');
		assert.ok(rowStart < model && model < sources, "model and sources share the draft row in reading order");
		assert.match(html, /title="Server 126 · gemma4-12b-ctx32768"/);
		assert.match(html, />Server 126 · gemma4-12b-ctx32768</, "the pill shows server · model");
		assert.doesNotMatch(html, /server-1::/, "the internal id is never shown");
	});

	it("says no model is available instead of showing an empty pill", () => {
		const html = renderToStaticMarkup(
			<I18nProvider language="en">
				<ServerCapabilitiesProvider models={[]}>
					<StatsBar turns={[]} draftModel={{ value: "", onChange: () => {} }} />
				</ServerCapabilitiesProvider>
			</I18nProvider>,
		);
		assert.match(html, /data-testid="no-models"/);
		assert.match(html, /No models available — reload models in Settings → Models\./);
		assert.doesNotMatch(html, /data-testid="model-select"/);
	});

	it("renders the opened model list grouped by server: a heading, then that server's models", () => {
		const html = renderToStaticMarkup(
			<OfficeModelMenuList
				models={MODELS}
				selected="server-2::gpt-oss-20b"
				label="Model"
				onPick={() => {}}
			/>,
		);
		assert.match(html, /role="listbox"/);
		assert.equal((html.match(/role="option"/gu) ?? []).length, 3);
		assert.equal((html.match(/role="group"/gu) ?? []).length, 2, "one group per server");
		const h126 = html.indexOf(">Server 126<");
		const h187 = html.indexOf(">Server 187<");
		assert.ok(h126 >= 0 && h187 > h126, "headings in server order");
		const qwen = html.indexOf(">qwen38-27b<");
		assert.ok(qwen > h126 && qwen < h187, "a model sits under its server");
		assert.ok(html.indexOf(">gpt-oss-20b<") > h187);
		assert.doesNotMatch(html, />Server 126 · /, "rows show the model alone; the heading names the server");
		assert.equal((html.match(/aria-selected="true"/gu) ?? []).length, 1);
		assert.match(html, /px-3 py-2/);
		assert.match(html, /hover:bg-accent/);
		assert.doesNotMatch(html, /server-2::/);
		assert.doesNotMatch(html, /truncate/, "full names: never cut with an ellipsis");
		assert.doesNotMatch(html, /<select/);
	});
});

describe("web switch label follows the server's search setup", () => {
	const draft = { settings: DRAFT_SOURCES_OFF, onChange: () => {} };
	it("says 'Enable web search' when web search is set up", () => {
		const en = renderToStaticMarkup(<I18nProvider language="en"><ServerCapabilitiesProvider webSearch><StatsBar turns={[]} draftSources={draft} /></ServerCapabilitiesProvider></I18nProvider>);
		assert.ok(en.includes("Enable web search") && !en.includes(copy.readLinkedPages));
		const ja = renderToStaticMarkup(<I18nProvider language="ja"><ServerCapabilitiesProvider webSearch><StatsBar turns={[]} draftSources={draft} /></ServerCapabilitiesProvider></I18nProvider>);
		assert.ok(ja.includes("ウェブ検索を有効にする"));
	});
	it("keeps 'Read linked pages' when only pasted links can be opened", () => {
		const html = renderToStaticMarkup(<I18nProvider language="en"><ServerCapabilitiesProvider webSearch={false}><StatsBar turns={[]} draftSources={draft} /></ServerCapabilitiesProvider></I18nProvider>);
		assert.ok(html.includes(copy.readLinkedPages) && !html.includes("Enable web search"));
	});
});

describe("applyDraftSources", () => {
	function recorder(ok = true) {
		const calls: Array<{ url: string; method?: string; body?: unknown }> = [];
		const fetchLike = (async (url: RequestInfo | URL, init?: RequestInit) => {
			calls.push({ url: String(url), ...(init?.method ? { method: init.method } : {}), ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
			return ok ? Response.json({ settings: {} }) : Response.json({ error: "nope" }, { status: 500 });
		}) as typeof fetch;
		return { calls, fetchLike };
	}

	it("does nothing when both are off (no extra request on the common path)", async () => {
		const { calls, fetchLike } = recorder();
		await applyDraftSources("chat_1", DRAFT_SOURCES_OFF, fetchLike);
		assert.equal(calls.length, 0);
	});

	it("saves the ticked switches to the new session", async () => {
		const { calls, fetchLike } = recorder();
		await applyDraftSources("chat_1", { webResearchEnabled: true, officeKnowledgeEnabled: true, knowledgeScope: "shared" }, fetchLike);
		assert.deepEqual(calls, [{ url: "/api/chats/chat_1/settings", method: "PUT", body: { webResearchEnabled: true, officeKnowledgeEnabled: true, knowledgeScope: "shared" } }]);
	});

	it("fails loudly so the first reply never silently runs without them", async () => {
		const { fetchLike } = recorder(false);
		await assert.rejects(applyDraftSources("chat_1", { ...DRAFT_SOURCES_OFF, webResearchEnabled: true }, fetchLike));
	});
});

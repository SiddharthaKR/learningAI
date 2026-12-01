import React from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nProvider } from "../components/i18n-provider.tsx";
import { PlanReady } from "../components/plan-ready.tsx";

describe("plan continuation", () => {
	it("shows an explicit start action in English and Japanese", () => {
		const en = renderToStaticMarkup(<I18nProvider language="en"><PlanReady onStart={() => {}} /></I18nProvider>);
		assert.match(en, /data-testid="plan-ready"/);
		assert.match(en, /Plan ready/);
		assert.match(en, /Start lesson/);

		const ja = renderToStaticMarkup(<I18nProvider language="ja"><PlanReady onStart={() => {}} /></I18nProvider>);
		assert.match(ja, /プランの準備ができました/);
		assert.match(ja, /授業を始める/);
	});

	it("disables the action while session work is running", () => {
		const html = renderToStaticMarkup(<I18nProvider language="en"><PlanReady disabled onStart={() => {}} /></I18nProvider>);
		assert.match(html, /<button[^>]*disabled/);
	});
});

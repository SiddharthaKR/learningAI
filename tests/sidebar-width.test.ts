import assert from "node:assert/strict";
import { it } from "node:test";
import { clampSidebarWidth, DEFAULT_SIDEBAR_WIDTH, MAX_SIDEBAR_WIDTH, MIN_SIDEBAR_WIDTH } from "../components/sidebar-width.ts";

// Left sidebar drag (owner, 2026-12-04): width is the user's, within bounds.
it("clampSidebarWidth keeps the sidebar between its minimum and maximum", () => {
	assert.equal(DEFAULT_SIDEBAR_WIDTH, 288, "default is the old w-72");
	assert.equal(clampSidebarWidth(320), 320);
	assert.equal(clampSidebarWidth(100), MIN_SIDEBAR_WIDTH);
	assert.equal(clampSidebarWidth(2000), MAX_SIDEBAR_WIDTH);
	assert.equal(clampSidebarWidth(Number.NaN), DEFAULT_SIDEBAR_WIDTH);
});

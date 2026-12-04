import { withOfficeUser } from "@/src/server";
/**
 * POST /api/graph/import-paste — Paste text (owner, 2026-12-04): JSON
 * { title, text }. The server polishes the raw paste (ingest-raw style),
 * then runs the same notes extraction under the title. The reply has the
 * notes import's shape (one result row named by the title) so the client
 * reuses its error handling.
 */
import { extraction, NotesImportError } from "@/src/server";
import {
	ModelsNotConfiguredError,
	PROVIDER_KEY_MISSING_CODE,
	ProviderKeyMissingError,
} from "@/src/core";

export const dynamic = "force-dynamic";

async function POSTImpl(request: Request) {
	let body: unknown;
	try { body = await request.json(); }
	catch { return Response.json({ results: [], error: "invalid body" }, { status: 400 }); }
	const title = body && typeof body === "object" && "title" in body && typeof body.title === "string" ? body.title.trim() : "";
	const text = body && typeof body === "object" && "text" in body && typeof body.text === "string" ? body.text : "";
	if (title.length === 0 || text.trim().length === 0) {
		return Response.json({ results: [], error: "title and text are required" }, { status: 400 });
	}
	const base = { requestIndex: 0, filePath: title };
	try {
		const stats = await extraction.importPaste({ title, text });
		return Response.json({ results: [{ ...base, outcome: "completed", ok: true, stats }] });
	} catch (err) {
		if (err instanceof ModelsNotConfiguredError) {
			return Response.json({ results: [{ ...base, ok: false, outcome: "failed", error: err.envelope.error, code: "models_not_configured", missing: err.envelope.missing }] });
		}
		if (err instanceof ProviderKeyMissingError) {
			return Response.json({ results: [{ ...base, ok: false, outcome: "failed", error: err.envelope.error, code: PROVIDER_KEY_MISSING_CODE, provider: err.envelope.provider, slots: err.envelope.slots }] });
		}
		return Response.json({ results: [{
			...base, ok: false,
			outcome: err instanceof NotesImportError ? err.outcome : "failed",
			...(err instanceof NotesImportError ? { stats: err.partialStats } : {}),
			error: err instanceof Error ? err.message : String(err),
		}] });
	}
}

export const POST = withOfficeUser(POSTImpl);

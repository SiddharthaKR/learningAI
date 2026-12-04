"use client";

import { useEffect, useRef, useState } from "react";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useI18n } from "@/components/i18n-provider";
import { catalogFor, formatMessage, type LocaleCatalog } from "@/src/core";

// Transport-only types: never import the server's extraction/agent module here.
export interface NotesImportResult {
	requestIndex: number;
	filePath: string;
	ok: boolean;
	outcome: "completed" | "failed" | "partial" | "aborted" | "busy";
	stats?: { nodes: number; chains?: number; droppedChains?: number };
	error?: string;
	code?: string;
	missing?: string[];
	provider?: string;
	slots?: string[];
}

/** Validate the entire response before applying any row: a malformed index
 * must never attribute another file's success to this file (same names included). */
export function parseNotesImportResults(
	body: unknown,
	files: readonly { name: string }[],
	copy: LocaleCatalog["notesImport"] = catalogFor("en").notesImport,
): NotesImportResult[] {
	const invalid = () => new Error(copy.invalidResponse);
	if (!body || typeof body !== "object" || !("results" in body) || !Array.isArray(body.results) || body.results.length !== files.length) throw invalid();
	const seen = new Set<number>();
	for (const raw of body.results) {
		if (!raw || typeof raw !== "object") throw invalid();
		const r = raw as NotesImportResult;
		if (!Number.isInteger(r.requestIndex) || r.requestIndex < 0 || r.requestIndex >= files.length || seen.has(r.requestIndex) || r.filePath !== files[r.requestIndex]!.name) throw invalid();
		seen.add(r.requestIndex);
		if (!["completed", "failed", "partial", "aborted", "busy"].includes(r.outcome) || typeof r.ok !== "boolean" || r.ok !== (r.outcome === "completed")) throw invalid();
		if (r.stats !== undefined && (!r.stats || typeof r.stats !== "object" || !Number.isFinite(r.stats.nodes) || r.stats.nodes < 0 || (r.stats.chains !== undefined && (!Number.isFinite(r.stats.chains) || r.stats.chains < 0)))) throw invalid();
		if (r.ok && !r.stats) throw invalid();
		if (!r.ok && typeof r.error !== "string") throw invalid();
		for (const field of ["error", "code", "provider"] as const) if (r[field] !== undefined && typeof r[field] !== "string") throw invalid();
		for (const field of ["missing", "slots"] as const) if (r[field] !== undefined && (!Array.isArray(r[field]) || !r[field]!.every((v) => typeof v === "string"))) throw invalid();
	}
	return body.results as NotesImportResult[];
}

export async function postNotesImport(
	files: readonly File[],
	copy: LocaleCatalog["notesImport"] = catalogFor("en").notesImport,
): Promise<NotesImportResult[]> {
	const form = new FormData();
	for (const file of files) form.append("files", file);
	const response = await fetch("/api/graph/import", { method: "POST", body: form });
	let body: unknown;
	try { body = await response.json(); }
	catch { throw new Error(copy.invalidResponse); }
	if (!response.ok) {
		const detail = body && typeof body === "object" && "error" in body && typeof body.error === "string" ? `: ${body.error}` : "";
		throw new Error(formatMessage(copy.requestFailed, { status: response.status, detail }));
	}
	return parseNotesImportResults(body, files, copy);
}

/** Paste text (owner, 2026-12-04): one titled raw paste → the server polishes
 *  it (ingest-raw style) and runs the same extraction. Same result shape as a
 *  one-file import, so errors render the same way. */
export async function postPasteImport(
	title: string,
	text: string,
	copy: LocaleCatalog["notesImport"] = catalogFor("en").notesImport,
): Promise<NotesImportResult[]> {
	const response = await fetch("/api/graph/import-paste", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ title, text }),
	});
	let body: unknown;
	try { body = await response.json(); }
	catch { throw new Error(copy.invalidResponse); }
	if (!response.ok) {
		const detail = body && typeof body === "object" && "error" in body && typeof body.error === "string" ? `: ${body.error}` : "";
		throw new Error(formatMessage(copy.requestFailed, { status: response.status, detail }));
	}
	return parseNotesImportResults(body, [{ name: title }], copy);
}

/** Paste is addable only with a non-blank title and non-blank text. */
export function canAddPaste(title: string, text: string): boolean {
	return title.trim().length > 0 && text.trim().length > 0;
}

/** Only error text survives a request; selected Files stay request-local. */
export function useNotesImport(callbacks: { onStart?: () => void; onFinish?: () => void } = {}) {
	const copy = useI18n().notesImport;
	const [errors, setErrors] = useState<string[]>([]);
	const [importing, setImporting] = useState(false);
	const pending = useRef(false);
	const submit = async (files: readonly { name: string }[], send: () => Promise<NotesImportResult[]>) => {
		if (pending.current || files.length === 0) return;
		pending.current = true;
		setImporting(true);
		setErrors([]);
		try {
			callbacks.onStart?.();
			const results = await send();
			setErrors(results
				.filter((result) => !result.ok)
				.sort((a, b) => a.requestIndex - b.requestIndex)
				.map((r) => `${r.filePath}: ${r.error}${r.code ? `\n${r.code}${r.provider ? ` — ${r.provider}` : ""}${r.missing?.length ? ` — ${r.missing.join(", ")}` : ""}${r.slots?.length ? ` — ${r.slots.join(", ")}` : ""}` : ""}`));
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			setErrors(files.map((file) => `${file.name}: ${message}`));
		} finally {
			pending.current = false;
			setImporting(false);
			callbacks.onFinish?.();
		}
	};
	return {
		errors, importing,
		onImportFiles: (files: FileList | null) => {
			if (!files) return;
			const list = Array.from(files);
			void submit(list, () => postNotesImport(list, copy));
		},
		onImportText: (title: string, text: string) => {
			if (!canAddPaste(title, text)) return;
			const name = title.trim();
			void submit([{ name }], () => postPasteImport(name, text, copy));
		},
	};
}

export function NotesImportErrors({ errors }: { errors: readonly string[] }) {
	return <>{errors.map((error, i) => (
		<p key={i} role="alert" className="max-w-full whitespace-pre-wrap break-words text-xs text-red-400">{error}</p>
	))}</>;
}

type ImportTab = "files" | "paste";

/** The Import notes dialog (owner, 2026-12-04): tab Files = the existing
 *  picker; tab Paste text = title + raw text + Add to graph. Submitting a
 *  paste closes the dialog; progress shows in the status chips as before. */
export function NotesImportDialog({
	open,
	importing,
	onClose,
	onPickFiles,
	onImportText,
	initialTab = "files",
	initialTitle = "",
	initialText = "",
}: {
	open: boolean;
	importing: boolean;
	onClose: () => void;
	onPickFiles: () => void;
	onImportText: (title: string, text: string) => void;
	initialTab?: ImportTab;
	initialTitle?: string;
	initialText?: string;
}) {
	const copy = useI18n().notesImport;
	const [tab, setTab] = useState<ImportTab>(initialTab);
	const [title, setTitle] = useState(initialTitle);
	const [text, setText] = useState(initialText);

	useEffect(() => {
		if (!open) return;
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				e.preventDefault();
				e.stopPropagation();
				onClose();
			}
		};
		document.addEventListener("keydown", onKeyDown);
		return () => document.removeEventListener("keydown", onKeyDown);
	}, [open, onClose]);

	if (!open) return null;
	const canAdd = !importing && canAddPaste(title, text);
	const tabClass = (active: boolean) =>
		`rounded-md px-3 py-1 text-xs transition-colors ${active ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-accent/60"}`;

	return (
		<div
			className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 backdrop-blur-sm"
			onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
		>
			<div
				role="dialog"
				aria-modal="true"
				aria-label={copy.dialogTitle}
				data-testid="notes-import-dialog"
				className="mx-4 flex w-[36rem] max-w-[calc(100vw-2rem)] flex-col gap-3 rounded-xl border bg-card p-5 shadow-xl"
			>
				<div className="flex items-center justify-between">
					<h2 className="text-sm font-semibold">{copy.dialogTitle}</h2>
					<button type="button" onClick={onClose} className="rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-accent">
						{copy.close}
					</button>
				</div>
				<div role="tablist" className="flex gap-1">
					<button type="button" role="tab" aria-selected={tab === "files"} data-testid="notes-import-tab-files" onClick={() => setTab("files")} className={tabClass(tab === "files")}>
						{copy.tabFiles}
					</button>
					<button type="button" role="tab" aria-selected={tab === "paste"} data-testid="notes-import-tab-paste" onClick={() => setTab("paste")} className={tabClass(tab === "paste")}>
						{copy.tabPaste}
					</button>
				</div>
				{tab === "files" ? (
					<div className="flex flex-col items-start gap-3">
						<p className="text-xs text-muted-foreground">{copy.filesHint}</p>
						<button
							type="button"
							data-testid="notes-import-choose-files"
							disabled={importing}
							onClick={() => { onPickFiles(); onClose(); }}
							className="rounded-lg border px-3 py-1.5 text-xs transition-colors hover:bg-accent disabled:opacity-50"
						>
							{copy.chooseFiles}
						</button>
					</div>
				) : (
					<div className="flex flex-col gap-2">
						<label className="text-xs text-muted-foreground" htmlFor="notes-import-title">{copy.pasteTitle}</label>
						<Input
							id="notes-import-title"
							data-testid="notes-import-title"
							value={title}
							placeholder={copy.pasteTitlePlaceholder}
							onChange={(e) => setTitle(e.target.value)}
						/>
						<label className="text-xs text-muted-foreground" htmlFor="notes-import-text">{copy.pasteText}</label>
						<Textarea
							id="notes-import-text"
							data-testid="notes-import-text"
							value={text}
							placeholder={copy.pasteTextPlaceholder}
							onChange={(e) => setText(e.target.value)}
							className="field-sizing-fixed h-[40vh] resize-none overflow-y-auto font-mono text-xs md:text-xs"
						/>
						<div className="flex justify-end">
							<button
								type="button"
								data-testid="notes-import-add"
								disabled={!canAdd}
								onClick={() => { onImportText(title, text); onClose(); }}
								className="rounded-lg bg-primary px-3 py-1.5 text-xs text-primary-foreground transition-opacity disabled:opacity-50"
							>
								{copy.addToGraph}
							</button>
						</div>
					</div>
				)}
			</div>
		</div>
	);
}

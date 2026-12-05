"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Conversation, ConversationContent, ConversationEmptyState } from "@/components/ai-elements/conversation";
import { Composer, type ComposerImage } from "@/components/composer";
import { pendingAttachmentNotices, pendingAttachmentTurns, prepareAttachments, type ChatDocument } from "@/components/chat-attachments";
import { joinDictation, useDictation } from "@/components/dictation";
import { useFieldCycle } from "@/components/field-cycle";
import { SidebarToggle } from "@/components/sidebar";
import { StatsBar, type SourceField } from "@/components/stats-bar";
import { ChainTableOverlay } from "@/components/chain-table.tsx";
import { useServerCapabilities } from "@/components/server-capabilities";
import { ComposerActions, NodePickerControl } from "@/components/composer-actions";
import type { ChatSettings, GraphSnapshot, KnowledgeSearchScope } from "@/src/core";
import { catalogFor, type UiLanguage } from "@/src/core";

/** The draft's pick set (owner round 10): the SAME shape the home pick
 *  bar lifts — resolved nodes as the learner SAW them at pick time. */
export type DraftPick = { id: string; name: string; statement: string };

/**
 * The sessionless draft view at /chat/new (owner, 2026-09-13): "+ New
 * session" opens THIS, never a created record — a session comes to exist
 * only when the learner sends the first message, and that message becomes
 * the session's title (the exact create-then-redirect contract the home
 * composer established). Visually identical to a fresh chat: same header
 * (title + probe chip), the same empty state, the same composer blob +
 * stats dock. The draft's model control binds the strong slot (the
 * new-session default); the created session is stamped from it
 * server-side (per-session models, owner 2026-09-28).
 */

const DOCK = "mx-auto w-full max-w-[46rem] px-4";

/**
 * The draft's whole behavior as one pure seam: create the session (title =
 * the first message), persist the lifted pre-chat settings, return the push
 * target — /chat/<id>?prompt=<msg> — whose initialPrompt path delivers the
 * message as turn 1. Injected fetch/router so tests pin the contract.
 * Returns null on empty text; rethrows on transport failure (the caller's
 * busy flag resets).
 */
/** Web research and office knowledge start OFF on every new session (owner, 2026-11-16). */
export const DRAFT_SOURCES_OFF: ChatSettings = { webResearchEnabled: false, officeKnowledgeEnabled: false, knowledgeScope: "all" };

/**
 * Save the new-session screen's switches to the just-created session BEFORE its
 * first reply runs (the session page sends turn 1 on arrival). Nothing to do
 * when both are off. Throws on failure so the first reply never silently runs
 * without what the user ticked.
 */
export async function applyDraftSources(chatId: string, sources: ChatSettings, fetchLike: typeof fetch): Promise<void> {
	if (!sources.webResearchEnabled && !sources.officeKnowledgeEnabled) return;
	const response = await fetchLike(`/api/chats/${encodeURIComponent(chatId)}/settings`, {
		method: "PUT",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ webResearchEnabled: sources.webResearchEnabled === true, officeKnowledgeEnabled: sources.officeKnowledgeEnabled === true, knowledgeScope: sources.knowledgeScope ?? "all" }),
	});
	if (!response.ok) throw new Error("Unable to save the session's web/knowledge settings.");
}

export async function startDraftSession(
	text: string,
	fetchLike: typeof fetch,
	mode?: "practice" | "chat",
	picks?: readonly DraftPick[],
	teachingLanguage?: "en" | "ja",
	model?: string,
): Promise<string | null> {
	const t = text.trim();
	if (!t) return null;
	// THE PICKS RIDE THE CREATE (owner round 10): a practice draft seeded
	// from the pick bar creates its session WITH the graph context — the
	// same contract as the home screen's practice send (the marker with
	// [id] name: statement lines, target validation's truth set).
	const res = await fetchLike("/api/chats", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(
			mode === "practice"
				? { title: t, kind: "practice", ...(picks && picks.length > 0 ? { graphContext: { propositions: picks } } : {}), ...(teachingLanguage ? { teachingLanguage } : {}), ...(model ? { model } : {}) }
				: mode === "chat"
				? { title: t, kind: "chat", ...(teachingLanguage ? { teachingLanguage } : {}), ...(model ? { model } : {}) }
				: { title: t, ...(teachingLanguage ? { teachingLanguage } : {}), ...(model ? { model } : {}) },
		),
	});
	if (!res.ok) throw new Error("Unable to create the session.");
	const { id } = (await res.json()) as { id: string };
	// No settings PUT on create (per-session models, owner 2026-09-28):
	// the SERVER stamps the newborn from the strong slot.
	return `/chat/${id}?prompt=${encodeURIComponent(t)}`;
}

/** The pure shell (no router) — the render-test seam: the draft view's
 *  visible surface, assembled from the same pieces a fresh chat shows. */
/* FINISH-FIRST SEND + RUN-END FOCUS live in the shell (it owns the
 * dictation instance); the truth of the text stays in the parent, whose
 * send reads a REF mirror — see NewSession below. */
export function DraftShell({
	busy,
	text,
	onChange,
	onSend,
	uiLanguage = "en",
	teachingLanguage,
	onTeachingLanguageChange,
	setupCta,
	mode = "teach",
	picks = [],
	onOpenPicker,
	onClearPicks,
	overlay,
	attachments,
	sources,
	onSourcesChange,
	model,
	onModelChange,
}: {
	busy: boolean;
	text: string;
	onChange: (v: string) => void;
	onSend: () => void;
	attachments?: Pick<React.ComponentProps<typeof Composer>, "images" | "onImagesChange" | "documents" | "onDocumentsChange" | "uploading" | "uploadError">;
	uiLanguage?: UiLanguage;
	teachingLanguage?: "en" | "ja";
	onTeachingLanguageChange?: (value: "en" | "ja") => void;
	/** The model dropdown (model selection, owner 2026-11-27). */
	model?: string;
	onModelChange?: (model: string) => void;
	/** The practice draft (owner, 2026-10-04): ?mode=practice — the
	 *  created session carries kind:"practice" and the copy changes
	 *  (the practice agent opens; no probing). */
	mode?: "teach" | "practice" | "chat";
	/** The first-run CTA (fix wave chunk B): the same "Set up your models"
	 *  affordance home carries, rendered above the draft shell — passed by
	 *  NewSession, which owns the configured state and the SetupDialog. */
	setupCta?: ReactNode;
	/** THE PICK BAR (owner round 10): the SAME pill the home screen
	 *  carries above its composer — dashed "Pick nodes" when empty,
	 *  count + Clear when picked. The draft screen has
	 *  no graph behind it, so the picker opens the standalone chain-table
	 *  overlay over fetched snapshot data (owned by NewSession). */
	picks?: DraftPick[];
	onOpenPicker?: () => void;
	onClearPicks?: () => void;
	/** THE PICKER SLOT (owner round 10b): the chain-table overlay hosts
	 *  INSIDE the content column's relative container — the same law as
	 *  the graph view (the overlay fills its column, never the sidebar).
	 *  Passed as a node so the pick state stays in NewSession. */
	overlay?: ReactNode;
	/** Web/knowledge switches for the session about to start (both off by default). */
	sources?: ChatSettings;
	onSourcesChange?: (field: SourceField, value: boolean | KnowledgeSearchScope) => void;
}) {
	const copy = catalogFor(uiLanguage);
	// Voice dictation (STT wave, 2026-09-17): finals append at the end of the
	// draft text (via the parent's onChange — the truth lives there); the
	// strip lives in the stats bar's middle slot.
	// Tab navigates INTO the composer (owner, keyboard round 2026-10-06):
	// the only text field on this surface — the cycle's whole chain.
	const cycleComposer = useCallback((): readonly HTMLElement[] =>
		Array.from(document.querySelectorAll<HTMLElement>('[data-testid="composer"] textarea')),
		[]);
	useFieldCycle(cycleComposer);
	const dictation = useDictation({
		append: (t) => onChange(joinDictation(text, t)),
	});
	// A LIVE dictation keeps the composer sendable ("nothing gets lost"
	// round, owner 2026-10-01): the spoken text is deferred in the run's
	// buffer — Enter must reach the finish-first send, not be gated out by
	// an empty textarea. Nothing said → the send no-ops.
	// No available model, no send (2026-12-04): the model control says why.
	const { models } = useServerCapabilities();
	const modelReady = model === undefined || models.some((option) => option.id === model);
	const canSend = !busy && modelReady && (text.trim().length > 0 || dictation.active || Boolean(attachments?.images?.length || attachments?.documents?.length));
	/* FINISH DICTATION FIRST (owner, 2026-10-01): stop the run, let the
	 * last finals land through onChange, THEN call the parent's send —
	 * which reads its REF mirror, so the post-await timing of React's
	 * re-render cannot eat the dictated tail. */
	const handleSend = () => {
		if (dictation.active) {
			void dictation.finish().then(onSend);
			return;
		}
		onSend();
	};
	/* Run end focuses the composer (owner, 2026-10-01): the hands are on
	 * the keyboard from the stop — falling edge of `active` only. */
	const composerInputRef = useRef<HTMLTextAreaElement>(null);
	const dictationWasActiveRef = useRef(false);
	useEffect(() => {
		if (dictation.active) {
			dictationWasActiveRef.current = true;
		} else if (dictationWasActiveRef.current) {
			dictationWasActiveRef.current = false;
			composerInputRef.current?.focus();
		}
	}, [dictation.active]);
	return (
		/* CHROME-LESS CREATION SURFACE (owner round 11, 2026-10-05): the
		 * drafts join home's register — no TopBar, no title (the serif title
		 * always names a session; a draft has none). Home's proven pattern
		 * verbatim: a drag mask first in the DOM, a floating reopen toggle
		 * (the only pointer-events-auto spot), the empty state carrying the
		 * orientation. The chain picker then owns the column top exactly
		 * like the graph view's — no stacked bars. */
		<div className="relative flex h-dvh">
			{/* Window-drag strip — deliberately FIRST in the DOM (the mask
			    law: no-drag subtraction resolves by DOM order, so every
			    carved control later in the tree subtracts correctly). */}
			<div className="lh-drag absolute inset-x-0 top-0 h-13" aria-hidden="true" />
			<div className="flex min-w-0 flex-1 flex-col">
				<div className="relative flex min-h-0 flex-1">
					{/* The pointer-events pattern (953b22b): the sticky wrapper is
					    pointer-events-none so nothing here blocks the empty-state
					    area; the blob and the stats row re-enable it themselves. */}
					<div className="pointer-events-none sticky bottom-0 mt-auto w-full">
						<Conversation className="h-full min-w-0 flex-1" initial="instant">
							<ConversationContent className="min-h-full gap-0 p-0">
								<ConversationEmptyState
									title={mode === "practice" ? copy.newSession.practiceTitle : mode === "chat" ? copy.newSession.chatTitle : copy.newSession.title}
									description={
										mode === "practice"
											? copy.newSession.practiceDescription
											: mode === "chat"
											? copy.newSession.chatDescription
											: copy.newSession.description
									}
								/>
							</ConversationContent>
						</Conversation>
						<div className="h-24 bg-gradient-to-t from-background via-background/85 to-transparent" />
						<div className="bg-background pb-4">
							<div className={DOCK}>
																<ComposerActions
									picker={(picks.length > 0 || mode === "practice") && (
										<NodePickerControl count={picks.length} onOpen={onOpenPicker} onClear={onClearPicks} />
									)}
									setup={setupCta}
								/>
								<div className="pointer-events-auto overflow-hidden rounded-2xl border bg-card shadow-lg">
									<Composer
										{...attachments}
										busy={busy}
										value={text}
										onChange={onChange}
										onSend={handleSend}
										onStop={() => {}}
										canSend={canSend}
										inputRef={composerInputRef}
										autoFocus
										onEscape={dictation.active ? dictation.cancel : undefined}
										// The opening question, same as the graph view's new-session
										// input (owner refinement round, 2026-09-24) — no lesson has
										// started yet, so the composer must not read like one is in
										// flight.
										placeholder={mode === "practice" ? copy.newSession.practicePlaceholder : mode === "chat" ? copy.newSession.chatPlaceholder : copy.newSession.learnPlaceholder}
									/>
								</div>
								<StatsBar
									turns={[]}
									{...(sources && onSourcesChange ? { draftSources: { settings: sources, onChange: onSourcesChange } } : {})}
									{...(model !== undefined && onModelChange ? { draftModel: { value: model, onChange: onModelChange } } : {})}
								/>
							</div>
						</div>
					</div>
					{overlay}
				</div>
			</div>
			{/* The floating reopen toggle — pointer-events-none except the
			    toggle itself (home's pattern), painted AFTER the overlay's
			    column so nothing of it blocks the canvas area. */}
			<header className="pointer-events-none absolute inset-x-0 top-0 flex items-center gap-2 px-3 py-2">
				<div className="pointer-events-auto">
					<SidebarToggle />
				</div>
			</header>
		</div>
	);
}

export function NewSession({ initialConfigured, mode = "teach", initialLanguage = "en", uiLanguage = "en" }: { initialConfigured: boolean; mode?: "teach" | "practice" | "chat"; initialLanguage?: "en" | "ja"; uiLanguage?: UiLanguage }) {
	const router = useRouter();
	const [teachingLanguage, setTeachingLanguage] = useState<"en" | "ja">(initialLanguage);
	// Model selection (owner, 2026-11-27): the first available model unless
	// the learner picks another; none available blocks send (2026-12-04).
	const { models } = useServerCapabilities();
	const [model, setModel] = useState(models[0]?.id ?? "");
	const [text, setText] = useState("");
	/* The draft MIRROR ("nothing gets lost" round, 2026-10-01): the shell's
	 * finish-first send calls THIS send after the dictation flush — which
	 * landed via setState and may not have re-rendered yet. The send reads
	 * the mirror; every write keeps it current. */
	const textRef = useRef("");
	const applyText = (v: string) => {
		textRef.current = v;
		setText(v);
	};
	const [busy, setBusy] = useState(false);
	const sendingRef = useRef(false);
	const [images, setImages] = useState<ComposerImage[]>([]);
	const [documents, setDocuments] = useState<ChatDocument[]>([]);
	const [uploadError, setUploadError] = useState<string>();
	// Web/knowledge for the session about to start: off every time (owner, 2026-11-16).
	const [sources, setSources] = useState<ChatSettings>(DRAFT_SOURCES_OFF);
	const changeSource = (field: SourceField, value: boolean | KnowledgeSearchScope) => setSources((current) => ({ ...current, [field]: value }));
	// THE PICK BAR (owner round 10): the draft's lifted pick set + the
	// snapshot the standalone chain-table picker reads. Lazy — the graph
	// is fetched on FIRST open only, then reused.
	const [picks, setPicks] = useState<DraftPick[]>([]);
	const picksRef = useRef<DraftPick[]>([]);
	const applyPicks = (next: DraftPick[]) => {
		picksRef.current = next;
		setPicks(next);
	};
	const [pickerOpen, setPickerOpen] = useState(false);
	const [snapshot, setSnapshot] = useState<GraphSnapshot | null>(null);
	const openPicker = () => {
		if (snapshot) {
			setPickerOpen(true);
			return;
		}
		void fetch("/api/graph")
			.then((r) => r.json() as Promise<GraphSnapshot>)
			.then((snap) => {
				setSnapshot(snap);
				setPickerOpen(true);
			})
			.catch(() => {
				/* an unreachable graph leaves the draft usable — pickless */
			});
	};

	const send = useCallback(async () => {
		const hasAttachments = images.length > 0 || documents.length > 0;
		const draft = textRef.current.trim() || (hasAttachments ? documents[0]?.file.name ?? "Attached image" : "");
		if (!draft || sendingRef.current || !models.some((option) => option.id === model)) return;
		sendingRef.current = true;
		setBusy(true);
		setUploadError(undefined);
		try {
			const { text: prompt, imageIssues } = await prepareAttachments(draft, documents);
			const target = await startDraftSession(draft, fetch, mode === "practice" ? "practice" : mode === "chat" ? "chat" : undefined, mode === "practice" ? picksRef.current : undefined, teachingLanguage, model);
			if (!target) throw new Error("Unable to create the session.");
			const pathname = target.split("?")[0]!;
			const chatId = pathname.slice("/chat/".length);
			// Saved before navigating: the session page sends turn 1 on arrival, so the
			// first reply already has the web/knowledge the user ticked here.
			await applyDraftSources(chatId, sources, fetch);
			if (hasAttachments) {
				pendingAttachmentTurns.set(chatId, { type: "text", text: prompt, images: images.map(({ data, mimeType }) => ({ data, mimeType })) });
				if (imageIssues.length) pendingAttachmentNotices.set(chatId, imageIssues);
				router.push(pathname);
			} else {
				router.push(target);
			}
		} catch (error) {
			sendingRef.current = false;
			setBusy(false);
			setUploadError((error as Error).message);
		}
	}, [documents, images, router, mode, teachingLanguage, sources, model, models]);

	return (
		<>
			<DraftShell
				uiLanguage={uiLanguage}
				teachingLanguage={teachingLanguage}
				onTeachingLanguageChange={setTeachingLanguage}
				busy={busy}
				text={text}
				onChange={applyText}
				onSend={send}
				attachments={{ images, onImagesChange: setImages, documents, onDocumentsChange: setDocuments, uploading: busy && documents.length > 0, uploadError }}
				sources={sources}
				onSourcesChange={changeSource}
				model={model}
				onModelChange={setModel}
				mode={mode}
				picks={picks}
				onOpenPicker={openPicker}
				onClearPicks={() => applyPicks([])}
				overlay={
					// THE PICKER (owner round 10b): hosted INSIDE the content
					// column — absolute inset-0 resolves to the column's relative
					// container, the same confinement the graph view gives it;
					// never over the sidebar or the traffic lights.
					<ChainTableOverlay
						open={pickerOpen}
						nodes={snapshot?.propositions ?? []}
						chains={snapshot?.chains ?? []}
						sessions={snapshot?.sessions ?? {}}
						fileSources={snapshot?.fileSources ?? {}}
						onClose={() => setPickerOpen(false)}
						selectMode
						controlledSelection={new Set(picks.map((p) => p.id))}
						onSelectionChange={(ids) => {
							const byId = new Map((snapshot?.propositions ?? []).map((n) => [n.id, n]));
							const next: DraftPick[] = [];
							for (const id of ids) {
								const n = byId.get(id);
								if (n) next.push({ id: n.id, name: n.name, statement: n.statement });
							}
							applyPicks(next);
						}}
					/>
				}
			/>
		</>
	);
}

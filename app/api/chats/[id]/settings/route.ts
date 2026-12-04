import { withOfficeUser } from "@/src/server";
import { clampChatLevel, getChat, isTurnRunning, officeModel, parseSettingsBody, stores, validateChatSettings } from "@/src/server";
import { emit } from "@/src/core";

/** Owner-scoped session settings. Source controls keep their replace-whole
 * semantics (absent flags mean OFF); model/thinking updates are independent
 * and take effect on the next turn. */
async function PUTImpl(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	const chat = getChat(id);
	if (!chat) return Response.json({ error: "Not found" }, { status: 404 });

	const body = await req.json().catch(() => null);
	const parsed = parseSettingsBody(body);
	if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 });

	for (const field of Object.keys(body as Record<string, unknown>)) {
		if (!["model", "thinkingLevel", "webResearchEnabled", "officeKnowledgeEnabled", "knowledgeScope"].includes(field)) {
			return Response.json({ error: `Unsupported session setting: ${field}` }, { status: 400 });
		}
	}
	const raw = body as Record<string, unknown>;
	const changesModel = "model" in raw || "thinkingLevel" in raw;
	if (changesModel && isTurnRunning(id)) {
		return Response.json({ error: "Wait for the current response to finish before changing models" }, { status: 409 });
	}
	if (changesModel) {
		const canonicalModel = parsed.settings.model?.provider === "office"
			? officeModel(parsed.settings.model.id)
			: undefined;
		const candidate = clampChatLevel({
			...(chat.settings ?? {}),
			...(parsed.settings.model ? {
				model: canonicalModel
					? { provider: "office", id: canonicalModel.model }
					: parsed.settings.model,
			} : {}),
			...(parsed.settings.thinkingLevel !== undefined ? { thinkingLevel: parsed.settings.thinkingLevel } : {}),
		}, null);
		const verdict = validateChatSettings(candidate);
		if (!verdict.ok) return Response.json({ error: verdict.error }, { status: 400 });
		stores.chatStore.saveSettings(id, candidate);
		emit("record-changed", { chatId: id });
		return Response.json({ settings: candidate });
	}

	// The settings and neutral history marker share one durable publication.
	const { settings, changed } = stores.chatStore.saveSessionControls(id, {
		webResearchEnabled: parsed.settings.webResearchEnabled === true,
		officeKnowledgeEnabled: parsed.settings.officeKnowledgeEnabled === true,
		knowledgeScope: parsed.settings.knowledgeScope,
	});
	if (changed) emit("record-changed", { chatId: id });
	return Response.json({ settings });
}

export const PUT = withOfficeUser(PUTImpl);

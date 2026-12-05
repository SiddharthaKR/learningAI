"use client";

import { createContext, useContext, type ReactNode } from "react";

/** One available office model: the id sessions store, and how it reads. */
export interface OfficeModelOption {
	/** Composite id (`server-1::gpt-oss-120b`), never shown. */
	id: string;
	/** "Server 187 · gpt-oss-120b" — the button and messages (owner, 2026-12-05). */
	label: string;
	/** The server's name (LLM[_n]_NAME): the menu heading the model sits under. */
	server: string;
	/** The model alone, as the row under its server's heading reads. */
	model: string;
}

/**
 * What the server is set up for, decided once in the root layout. `webSearch`:
 * a search provider (SearXNG) is configured, so the web switch searches the web;
 * without it the tutor can only open links the user pastes.
 */
interface ServerCapabilities {
	webSearch: boolean;
	/** The available office models (what the last Settings → Reload found
	 *  working), server 1 first (model selection, 2026-11-27; 2026-12-04). */
	models: OfficeModelOption[];
}

const ServerCapabilitiesContext = createContext<ServerCapabilities>({ webSearch: false, models: [] });

export function ServerCapabilitiesProvider({ webSearch = false, models = [], children }: { webSearch?: boolean; models?: OfficeModelOption[]; children: ReactNode }) {
	return <ServerCapabilitiesContext.Provider value={{ webSearch, models }}>{children}</ServerCapabilitiesContext.Provider>;
}

export function useServerCapabilities(): ServerCapabilities {
	return useContext(ServerCapabilitiesContext);
}

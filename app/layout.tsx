import type { Metadata } from "next";
import { headers } from "next/headers";
import localFont from "next/font/local";
import { authenticatedAccount, knowledgeVision, officeModelLabel, officeModels, searchStatus } from "@/src/server";
import { ServerCapabilitiesProvider, type OfficeModelOption } from "@/components/server-capabilities";
import { PictureReadingProvider } from "@/components/picture-reading";
import "katex/dist/katex.min.css";
import "./globals.css";
import { AppShell, SidebarProvider } from "@/components/sidebar";
import { ActivityProvider } from "@/components/activity-dock";
import { ServerEventsProvider } from "@/components/server-events";
import { AppearanceProvider } from "@/components/settings/appearance";
import { I18nProvider } from "@/components/i18n-provider";

const inter = localFont({ src: "./fonts/inter-latin-wght.woff2", variable: "--font-inter", display: "swap", weight: "100 900" });

export const metadata: Metadata = {
	title: "Learning Harness",
	description: "A teacher agent with a memory — sessions, quizzes, and a knowledge graph of what you know.",
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
	const incoming = await headers();
	const account = await authenticatedAccount(new Request("http://office.local/", { headers: incoming }));
	const accepted = incoming.get("accept-language")?.split(",")[0]?.trim().toLowerCase() ?? "";
	const language = account?.uiLanguage ?? (accepted.startsWith("ja") ? "ja" : "en");
	// The new-session model dropdown (model selection, 2026-11-27): only the
	// available models, grouped by server, labelled "Server · model" (2026-12-05); signed-in only.
	let models: OfficeModelOption[] = [];
	try {
		if (account) models = officeModels().map((m) => ({ id: m.model, label: officeModelLabel(m), server: m.label, model: m.upstreamModel }));
	} catch {
		// A broken .env surfaces on the first model call with its real error.
	}
	return (
		<html lang={language} className={inter.variable} suppressHydrationWarning>
			<head>
				<script dangerouslySetInnerHTML={{ __html: `(function(){try{var t=localStorage.getItem('theme');if(t==='dark'||(t!=='light'&&matchMedia('(prefers-color-scheme:dark)').matches))document.documentElement.classList.add('dark');else if(t==='light')document.documentElement.classList.add('light')}catch(e){}}())` }} />
			</head>
			<body className="min-h-dvh antialiased">
			<I18nProvider language={language}>
			<ServerCapabilitiesProvider webSearch={searchStatus().available} models={models}>
			<PictureReadingProvider available={Boolean(account && knowledgeVision())} initialEnabled={account?.readPictures ?? false}>
			{/* The notification channel rides OUTSIDE everything: sidebar, dock,
				 and pages all subscribe as the polls retire (push S3, 2026-10-02). */}
			<ServerEventsProvider>
				<AppearanceProvider>
					<SidebarProvider>
						<ActivityProvider>
							<AppShell>{children}</AppShell>
						</ActivityProvider>
					</SidebarProvider>
				</AppearanceProvider>
			</ServerEventsProvider>
			</PictureReadingProvider>
			</ServerCapabilitiesProvider>
			</I18nProvider>
		</body>
		</html>
	);
}

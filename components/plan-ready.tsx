"use client";

import { ArrowRightIcon } from "lucide-react";
import { useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";

/** The explicit learner-owned seam between accepting a plan and teaching. */
export function PlanReady({ disabled = false, onStart }: { disabled?: boolean; onStart: () => void }) {
	const copy = useI18n().chat;
	return (
		<div data-testid="plan-ready" className="mt-5 flex items-center justify-between gap-4 rounded-xl border bg-card/70 px-4 py-3">
			<div>
				<div className="text-sm font-medium text-foreground">{copy.planReady}</div>
				<div className="text-xs text-muted-foreground">{copy.planReadyHint}</div>
			</div>
			<Button type="button" disabled={disabled} onClick={onStart} className="shrink-0 gap-2">
				{copy.startLesson}
				<ArrowRightIcon aria-hidden className="size-4" />
			</Button>
		</div>
	);
}

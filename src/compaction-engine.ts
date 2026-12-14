/**
 * compaction-engine.ts — shared, pure context-compaction engine.
 *
 * Extracted from the original `compact-context.ts` so both extensions
 * (`compact-context.ts` manual tool and `pi-pilotdag.ts` DAG-driven compaction)
 * can reuse the exact same cut-point + summarize logic without duplicating it.
 *
 * This module is PURE: no `pi` registration, no module-level mutable state.
 * It is safe to import from multiple extensions; jiti/node cache it once.
 */

import type {
	ExtensionContext,
	ProjectedSessionEntry,
	CompactionEntryDraft,
} from "@earendil-works/pi-coding-agent";
import {
	convertToLlm,
	estimateTokens,
	serializeConversation,
} from "@earendil-works/pi-coding-agent";

/** Mirrors DEFAULT_COMPACTION_SETTINGS.keepRecentTokens. */
export const KEEP_RECENT_TOKENS = 20_000;

/** Roles that may start a kept context (mirrors pi's isCutPointMessage). */
export const isCutPointMessage = (message: { role: string }): boolean =>
	message.role !== "toolResult";

export interface CompactionPlan {
	firstKeptEntryId: string;
	messagesToSummarize: Parameters<typeof convertToLlm>[0];
	totalTokens: number;
}

/**
 * Decide where to cut the conversation for compaction.
 * Keeps the most recent `keepRecentTokens` verbatim and summarizes everything
 * before a valid cut point (an entry that can legally start the kept context,
 * i.e. is not an orphaned tool result). Returns null when there is nothing
 * worth compacting (context fits the recent budget, or no valid cut).
 */
export interface CompactionOptions {
	/**
	 * DAG-driven preferred cut index (completion-aware): the boundary after the
	 * superseded finished steps. Used when it keeps MORE than the recency budget,
	 * so the cut lands on a step boundary instead of in the middle of a step.
	 */
	preferredCutIndex?: number;
	/**
	 * Hard limit: never cut after this index (everything from here on is kept).
	 * PilotDAG passes the start of the earliest unfinished step so its working
	 * context is never summarized away. If no valid cut exists at or before it,
	 * nothing is compacted.
	 */
	maxCutIndex?: number;
}

export function planCompaction(
	projectedEntries: ProjectedSessionEntry[],
	keepRecentTokens: number = KEEP_RECENT_TOKENS,
	options: CompactionOptions = {},
): CompactionPlan | null {
	if (projectedEntries.length === 0) return null;

	const totalTokens = projectedEntries.reduce(
		(sum, entry) => sum + entry.messages.reduce((s, m) => s + estimateTokens(m), 0),
		0,
	);
	if (totalTokens <= keepRecentTokens) return null; // nothing worth summarizing

	// Valid cut points: entries that can legally start the kept context.
	const cutPoints: number[] = [];
	for (let i = 0; i < projectedEntries.length; i++) {
		const entry = projectedEntries[i];
		if (entry.sourceEntry.type !== "compaction" && entry.messages.some(isCutPointMessage)) {
			cutPoints.push(i);
		}
	}
	if (cutPoints.length === 0) return null;

	// 1. Recency budget (safety net): always keep the newest `keepRecentTokens`
	//    verbatim. Walk backwards until the budget is filled, then cut at the first
	//    valid boundary at/after there.
	let accumulated = 0;
	let recencyCut: number | null = null;
	for (let i = projectedEntries.length - 1; i >= 0; i--) {
		const tokens = projectedEntries[i].messages.reduce((s, m) => s + estimateTokens(m), 0);
		if (tokens === 0) continue;
		accumulated += tokens;
		if (accumulated >= keepRecentTokens) {
			recencyCut = cutPoints.find((c) => c >= i) ?? cutPoints[cutPoints.length - 1];
			break;
		}
	}
	if (recencyCut == null) return null; // budget never reached; keep everything
	let cutIndex: number = recencyCut;

	// 2. Completion-aware boundary: if the DAG says finished steps end earlier,
	//    cut there instead (keeps more, and never splits a step).
	if (typeof options.preferredCutIndex === "number") {
		const preferred = options.preferredCutIndex;
		const candidate = cutPoints.find((c) => c >= preferred);
		if (candidate != null && candidate > 0 && candidate < cutIndex) cutIndex = candidate;
	}

	// 3. Hard limit: never cut into the context of an unfinished step.
	if (typeof options.maxCutIndex === "number" && cutIndex > options.maxCutIndex) {
		const limit = options.maxCutIndex;
		let capped: number | null = null;
		for (const c of cutPoints) if (c <= limit) capped = c;
		if (capped == null || capped <= 0) return null;
		cutIndex = capped;
	}

	// Step back over entries that contribute no messages.
	while (cutIndex > 0) {
		const previous = projectedEntries[cutIndex - 1];
		if (previous.sourceEntry.type === "compaction" || previous.messages.length > 0) break;
		cutIndex--;
	}
	if (cutIndex === 0) return null;

	const firstKeptEntryId = projectedEntries[cutIndex].sourceEntry.id;
	if (!firstKeptEntryId) return null;
	const messagesToSummarize = projectedEntries.slice(0, cutIndex).flatMap((e) => e.messages);
	if (messagesToSummarize.length === 0) return null;

	return { firstKeptEntryId, messagesToSummarize, totalTokens };
}

/** Build the mid-task summarizer prompt for a plan. */
export function buildSummarizerPrompt(plan: CompactionPlan, instructions?: string): string {
	const conversationText = serializeConversation(convertToLlm(plan.messagesToSummarize));
	return `You are a conversation summarizer for an AI coding agent that is MID-TASK. Your summary replaces the conversation below; the agent continues working immediately after reading it, without restarting.

Write a structured markdown summary containing:
1. CURRENT TASK — what the agent is doing right now, precisely
2. PROGRESS — completed steps and their key results (keep exact names, numbers, file paths, IDs)
3. NEXT STEPS — remaining work, in order
4. KEY FACTS — decisions, constraints, user instructions, and data needed to continue without redoing work
5. ARTIFACTS — files created or modified, and where

Never drop pending work or unfinished instructions.

${instructions ? `The agent requested this compaction with special instructions:\n${instructions}\n` : ""}
<conversation>
${conversationText}
</conversation>`;
}

export interface SummarizeResult {
	summary: string;
	usage: CompactionEntryDraft["usage"];
}

/**
 * Run the summarizer LLM call over the plan's old context.
 * Returns null when there is no model or the summary comes back empty.
 */
export async function summarizeContext(
	ctx: ExtensionContext,
	plan: CompactionPlan,
	instructions?: string,
	maxTokens = 8192,
): Promise<SummarizeResult | null> {
	const model = ctx.model;
	if (!model) return null;

	const prompt = buildSummarizerPrompt(plan, instructions);
	const response = await ctx.modelRegistry.complete(
		model,
		{
			messages: [
				{
					role: "user" as const,
					content: [{ type: "text" as const, text: prompt }],
					timestamp: Date.now(),
				},
			],
		},
		{
			maxTokens,
			signal: ctx.signal,
			cacheRetention: "none",
			sessionId: crypto.randomUUID(),
		},
	);
	const summary = response.content
		.filter((c): c is { type: "text"; text: string } => c.type === "text")
		.map((c) => c.text)
		.join("\n");
	if (!summary.trim()) return null;
	return { summary, usage: response.usage };
}

/** Build a `compaction` draft entry for a turn_end / settle boundary result. */
export function buildCompactionDraft(
	summary: string,
	firstKeptEntryId: string,
	usage: CompactionEntryDraft["usage"],
): CompactionEntryDraft {
	return {
		type: "compaction" as const,
		summary,
		firstKeptEntryId,
		usage,
	};
}
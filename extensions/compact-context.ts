/**
 * compact-context.ts — universal, agent-triggered context compaction (manual tool).
 *
 * The agent calls the `compact_context` tool mid-workflow (e.g. at a task
 * boundary when accumulated context is no longer needed). The tool returns
 * immediately; at `turn_end` this extension generates a summary of the old
 * context (via the shared compaction engine) and returns a `compaction` draft
 * entry with `continue: true`, so pi appends the compaction and the run
 * continues with the summarized context.
 *
 * Why not `ctx.compact()`? It aborts the current agent operation and never
 * continues the interrupted turn (see AgentSession.compact). The turn_end
 * draft entry is the supported "compact between turns, keep working" path.
 *
 * The cut-point + summarize logic lives in `../src/compaction-engine.ts` so the
 * DAG extension (`pi-pilotdag.ts`) can reuse it. This file is the thin
 * standalone `compact_context` tool.
 */

import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	planCompaction,
	summarizeContext,
	buildCompactionDraft,
} from "../src/compaction-engine";

export default function (pi: ExtensionAPI) {
	let pendingInstructions: string | undefined;
	let pendingActive = false;

	pi.registerTool({
		name: "compact_context",
		label: "Compact Context",
		description:
			"Compact the conversation context at a task boundary. The current turn finishes first; then the conversation is summarized and the agent CONTINUES working with the summarized context (no restart, no lost turn). " +
			"Use it mid-workflow when accumulated context is dead weight for the remaining work (e.g. after finishing a sub-task whose details are saved to disk). " +
			"Pass `instructions` to focus the summary on what must be preserved (e.g. 'keep search results and file paths; next step is X'). " +
			"Do not call it inside a loop or on a small context — the run continues normally afterwards.",
		promptSnippet:
			"compact_context: summarize conversation context at a task boundary; the run continues with the summarized context",
		parameters: Type.Object({
			instructions: Type.Optional(
				Type.String({
					description: "What the summary must preserve or emphasize (task state, next steps, key facts).",
				}),
			),
		}),
		async execute(_toolCallId, params) {
			pendingInstructions = params.instructions;
			pendingActive = true;
			return {
				content: [
					{
						type: "text" as const,
						text:
							"Compaction is scheduled for the end of this turn. The conversation will be summarized and you will continue with the summarized context. " +
							"Do not repeat completed work; proceed with the next step after the compaction note.",
					},
				],
				details: { scheduled: true },
			};
		},
	});

	pi.on("turn_end", async (event, ctx) => {
		if (!pendingActive) return;
		if (event.outcome !== "completed") return; // keep pending; retry at next completed turn

		const plan = planCompaction(event.context.contextEntries);
		if (!plan) {
			// Nothing meaningful to compact — tell the model and let it continue.
			pendingActive = false;
			pendingInstructions = undefined;
			return {
				entries: [
					...event.entries,
					{
						type: "custom_message" as const,
						customType: "compact-context-skip",
						content:
							"compact_context: no compaction was needed (context is within the recent-tokens budget). Continue normally.",
						display: true,
					},
				],
			};
		}

		const model = ctx.model;
		if (!model) {
			if (ctx.hasUI) ctx.ui.notify("compact_context: no model selected; skipped", "warning");
			return;
		}

		try {
			const result = await summarizeContext(ctx, plan, pendingInstructions);
			if (!result) {
				if (ctx.hasUI) ctx.ui.notify("compact_context: empty summary; skipped", "warning");
				return;
			}

			pendingActive = false;
			pendingInstructions = undefined;
			if (ctx.hasUI) {
				ctx.ui.notify(
					`Context compacted (~${plan.totalTokens.toLocaleString()} tokens before) — continuing with summarized context`,
					"info",
				);
			}
			return {
				entries: [
					...event.entries,
					buildCompactionDraft(result.summary, plan.firstKeptEntryId, result.usage),
				],
				continue: true,
			};
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (ctx.hasUI) ctx.ui.notify(`compact_context failed: ${message}`, "error");
			return; // run continues unsummarized; flag stays pending for retry
		}
	});

	// A settled run with a still-pending request will never compact; drop it.
	pi.on("agent_settled", () => {
		pendingActive = false;
		pendingInstructions = undefined;
	});
}
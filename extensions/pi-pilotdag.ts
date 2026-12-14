/**
 * pi-pilotdag.ts — DAG-driven task planning with smart context compaction.
 *
 * Flow:
 *   1. The agent calls `plan_task(task)` for a complex multi-step task.
 *   2. An LLM pass decomposes it into a DAG (nodes, deps, tier, prompt, writes, compaction points).
 *   3. The DAG is rendered (native mermaid) and shown to the user behind a
 *      confirm / edit / cancel gate (configurable: auto-approve skips it).
 *   4. The agent calls `next_wave` to get the ready nodes: tier-0 nodes are done
 *      inline, tier-1/2 nodes are spawned as pi-subagents children (worktree-isolated
 *      when they write files). `next_wave` marks dispatched nodes as running so they
 *      are never handed out twice.
 *   5. After each node the agent calls `mark_node(id, summary)`. Worktree children
 *      return a patch; the agent applies it and calls `mark_merged(ids)`, which
 *      unblocks their dependents.
 *   6. At a 💾 compaction point, when context is large enough, the extension
 *      summarizes old context at `turn_end` (continue: true).
 *
 * State model (race-safe): `plan_task` stores the base DagState; every later tool
 * stores a small `pilotdagEvent` (done / failed / dispatch / merged). The current
 * state is the base plus all events on the branch, in order. Pi runs tool calls of
 * one assistant message in parallel and persists their results only after all of
 * them finish, so events from the in-flight batch are also kept in an in-memory
 * overlay that is valid only while the branch head is unchanged. Two parallel
 * `mark_node` calls therefore never overwrite each other.
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Type } from "typebox";
import { truncateToWidth } from "@earendil-works/pi-tui";
import type {
	ExtensionAPI,
	ExtensionContext,
	ProjectedSessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
	planCompaction,
	summarizeContext,
	buildCompactionDraft,
} from "../src/compaction-engine";
import {
	detailLines,
	miniProgress,
	planCardLines,
	plainStyler,
	progressOf,
	stagesOf,
	statusText,
	themeStyler,
	waveCardLines,
	widgetLines,
	type Styler,
	type WaveUi,
	type WidgetMode,
} from "../src/ui";
import { FullView } from "../src/ui-view";

// ---------------------------------------------------------------------------
// DAG types
// ---------------------------------------------------------------------------

export type NodeTier = 0 | 1 | 2;

export interface DagNode {
	id: string;
	label: string;
	/** Self-contained instructions for the step (what a sub-agent sees). Falls back to label. */
	prompt?: string;
	deps: string[];
	/** 0 = main agent / pure reasoning, 1 = lightweight delegate, 2 = full sub-agent. */
	tier: NodeTier;
	agent: string;
	/** File paths/globs this node creates or modifies. Empty = read-only (conflict-free). */
	writes: string[];
	/** Compact after this node when its raw context is dead for every remaining step. */
	compactionPoint: boolean;
	/** One-line summary that MUST survive compaction of this node. */
	survives: string;
}

export interface Dag {
	task: string;
	nodes: DagNode[];
	createdAt: number;
}

export type NodeStatus = "pending" | "running" | "done";

export interface DagState {
	/** Unique per plan_task call; events for other plans are ignored. */
	planId: string;
	dag: Dag;
	status: Record<string, NodeStatus>;
	summaries: Record<string, string>;
	/** Nodes dispatched to an isolated git worktree (their changes come back as a patch). */
	isolated: Record<string, boolean>;
	/** Worktree nodes whose patch has been applied to the main checkout. */
	merged: Record<string, boolean>;
	/** Nodes that have been handed out (dispatched or offered inline) at least once. */
	started: Record<string, boolean>;
	approved: boolean;
	updatedAt: number;
}

export type DagEvent =
	| { planId: string; kind: "done"; id: string; summary: string }
	| { planId: string; kind: "failed"; id: string; reason: string }
	| {
			planId: string;
			kind: "dispatch";
			/** Sub-agent nodes launched (marked running). */
			ids: string[];
			worktreeIds: string[];
			/** Tier-0 nodes offered to the main agent (stay pending until mark_node). */
			inlineIds?: string[];
	  }
	| { planId: string; kind: "merged"; ids: string[] };

const STATE_TOOLS = new Set(["plan_task", "mark_node", "next_wave", "mark_merged"]);

// ---------------------------------------------------------------------------
// Config (read from the settings file, like pi-subagents reads its own config)
// ---------------------------------------------------------------------------

export interface PilotDagConfig {
	/** Skip the confirm dialog and proceed automatically. */
	autoApprove: boolean;
	/** Recent-tail tokens kept verbatim during compaction. */
	keepRecentTokens: number;
	/** Only auto-compact at a DAG point when context >= this % of the window. */
	compactThresholdPercent: number;
	/** Re-confirm after the user edits the plan. */
	requireApprovalOnEdit: boolean;
}

const DEFAULT_CONFIG: PilotDagConfig = {
	autoApprove: false,
	keepRecentTokens: 20_000,
	compactThresholdPercent: 70,
	requireApprovalOnEdit: true,
};

function loadConfig(cwd: string): PilotDagConfig {
	const candidates = [
		path.join(os.homedir(), ".pi", "agent", "settings.json"),
		path.join(cwd, ".pi", "settings.json"),
	];
	let merged: Partial<PilotDagConfig> = {};
	for (const file of candidates) {
		try {
			const raw = fs.readFileSync(file, "utf8");
			const json = JSON.parse(raw) as { pilotdag?: Partial<PilotDagConfig> };
			if (json && typeof json === "object" && json.pilotdag && typeof json.pilotdag === "object") {
				merged = { ...merged, ...json.pilotdag };
			}
		} catch {
			// unreadable / invalid settings file — fall back to defaults
		}
	}
	return { ...DEFAULT_CONFIG, ...merged };
}

// ---------------------------------------------------------------------------
// State: base snapshot + event fold (branching-safe and race-safe)
// ---------------------------------------------------------------------------

/** Fill fields added after v1.6 so older saved states still load. */
function normalizeState(raw: DagState): DagState {
	const s = structuredClone(raw) as DagState;
	s.planId = s.planId || "legacy";
	s.isolated = s.isolated || {};
	s.merged = s.merged || {};
	s.started = s.started || {};
	s.summaries = s.summaries || {};
	s.status = s.status || {};
	for (const n of s.dag.nodes) {
		if (!s.status[n.id]) s.status[n.id] = "pending";
		if (!Array.isArray(n.writes)) n.writes = [];
	}
	return s;
}

export function applyEvent(state: DagState, ev: DagEvent): void {
	if (ev.planId !== state.planId) return;
	const has = (id: string) => state.dag.nodes.some((n) => n.id === id);
	switch (ev.kind) {
		case "done":
			if (!has(ev.id)) return;
			state.status[ev.id] = "done";
			state.summaries[ev.id] = ev.summary;
			break;
		case "failed":
			if (!has(ev.id)) return;
			state.status[ev.id] = "pending";
			delete state.isolated[ev.id];
			break;
		case "dispatch":
			for (const id of ev.ids) {
				if (!has(id) || state.status[id] === "done") continue;
				state.status[id] = "running";
				state.isolated[id] = ev.worktreeIds.includes(id);
				state.started[id] = true;
			}
			for (const id of ev.inlineIds ?? []) {
				if (has(id) && state.status[id] !== "done") state.started[id] = true;
			}
			break;
		case "merged":
			for (const id of ev.ids) if (has(id)) state.merged[id] = true;
			break;
	}
	state.updatedAt = Date.now();
}

interface OverlayItem {
	toolCallId: string;
	event: DagEvent;
}

interface Overlay {
	/** Identity of the branch head when the items were recorded. */
	head: unknown;
	items: OverlayItem[];
}

function branchHead(branch: unknown[]): unknown {
	const last = branch[branch.length - 1] as { id?: string } | undefined;
	return last?.id ?? last;
}

function reconstructFrom(branch: unknown[], overlay: Overlay | null): DagState | null {
	let state: DagState | null = null;
	const seen = new Set<string>();
	for (const raw of branch) {
		const entry = raw as {
			type?: string;
			message?: { role?: string; toolName?: string; toolCallId?: string; details?: unknown };
		};
		if (!entry || entry.type !== "message") continue;
		const msg = entry.message;
		if (!msg || msg.role !== "toolResult" || !STATE_TOOLS.has(msg.toolName ?? "")) continue;
		if (msg.toolCallId) seen.add(msg.toolCallId);
		const details = msg.details as { pilotdag?: DagState; pilotdagEvent?: DagEvent } | undefined;
		if (!details || typeof details !== "object") continue;
		if (msg.toolName === "plan_task" && details.pilotdag) {
			state = normalizeState(details.pilotdag);
		} else if (details.pilotdagEvent) {
			if (state) applyEvent(state, details.pilotdagEvent);
		} else if (details.pilotdag) {
			// Pre-v1.7 mark_node results stored a full snapshot.
			state = normalizeState(details.pilotdag);
		}
	}
	if (state && overlay && overlay.head === branchHead(branch)) {
		for (const item of overlay.items) {
			if (!seen.has(item.toolCallId)) applyEvent(state, item.event);
		}
	}
	return state;
}

// ---------------------------------------------------------------------------
// Planner LLM pass
// ---------------------------------------------------------------------------

function buildPlannerPrompt(task: string, edit?: string): string {
	return `You are the task-planning engine for an AI coding agent. Decompose the user's task into a small directed acyclic graph (DAG) of steps.

Respond with ONLY valid JSON (no markdown fences, no prose) matching exactly this schema:
{
  "nodes": [
    {
      "id": "short unique id (1-8 chars, letters/digits)",
      "label": "short terminal-friendly label (max 40 chars)",
      "prompt": "self-contained instructions for this step: what to do, which inputs to use, what to produce",
      "deps": ["ids of nodes this depends on"],
      "tier": 0,
      "writes": ["file paths or globs this node creates/modifies; use [] if read-only"],
      "compactionPoint": false,
      "survives": "one-line summary of what MUST be kept from this node after compaction"
    }
  ]
}

Field rules:
- "prompt": a sub-agent running this step sees ONLY this prompt, the overall task, and one-line summaries of its dependencies. Make it complete enough to act on.
- "tier": 0 = main agent / pure reasoning; 1 = lightweight delegate sub-agent (light tool use); 2 = full sub-agent (heavy / isolated / specialized).
- "writes": file paths (or globs) this node CREATES or MODIFIES. Use an empty array [] for read-only nodes (research, analysis, decisions). This drives conflict-aware scheduling: nodes with disjoint write sets run in parallel; overlapping writers are serialized and worktree-isolated.
- "compactionPoint": true when, after this node finishes, its detailed context is dead weight for EVERY remaining step (only its "survives" summary is needed downstream). This is where smart compaction should fire.
- "deps": ids of nodes that must finish before this one. Root nodes have deps: [].
- Keep the graph small and focused (typically 3-8 nodes). Do not over-decompose.
- Use tier 1 or 2 only for nodes that genuinely benefit from an isolated parallel sub-agent; prefer tier 0 otherwise.
- ids must be unique; deps must reference existing ids; the graph must be acyclic.

User task:
<<<
${task}
>>>
${edit ? `\nRevise the previous plan with this user feedback: ${edit}\n` : ""}`;
}

function extractJsonObject(text: string): string {
	const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
	const candidate = fenced ? fenced[1] : text;
	const start = candidate.indexOf("{");
	const end = candidate.lastIndexOf("}");
	if (start === -1 || end <= start) throw new Error("No JSON object found in planner response");
	return candidate.slice(start, end + 1);
}

function sanitizeId(id: unknown, fallback: string): string {
	const cleaned = String(id ?? "")
		.replace(/[^a-zA-Z0-9_-]/g, "")
		.slice(0, 8);
	return cleaned || fallback;
}

function parseDag(json: string, task: string): Dag {
	const parsed = JSON.parse(extractJsonObject(json)) as { nodes?: unknown };
	const rawNodes = Array.isArray(parsed.nodes) ? parsed.nodes : [];
	if (rawNodes.length === 0) throw new Error("Planner returned no nodes");

	const seen = new Set<string>();
	const nodes: DagNode[] = [];
	rawNodes.forEach((raw, index) => {
		const n = (raw ?? {}) as Record<string, unknown>;
		let id = sanitizeId(n.id, `n${index + 1}`);
		while (seen.has(id)) id = `${id}x`;
		seen.add(id);

		const deps = Array.isArray(n.deps)
			? n.deps.map((d) => sanitizeId(d, "")).filter((d) => d.length > 0)
			: [];
		const writes = Array.isArray(n.writes)
			? n.writes.map((w) => String(w).trim()).filter((w) => w.length > 0)
			: [];
		const tierRaw = Number(n.tier);
		const tier: NodeTier = tierRaw === 1 ? 1 : tierRaw === 2 ? 2 : 0;
		const agent = tier === 0 ? "main" : tier === 1 ? "delegate" : "worker";
		const label = String(n.label ?? id).slice(0, 60);
		const prompt = String(n.prompt ?? "").trim().slice(0, 2000);

		nodes.push({
			id,
			label,
			prompt: prompt || label,
			deps,
			tier,
			agent,
			writes,
			compactionPoint: Boolean(n.compactionPoint),
			survives: String(n.survives ?? "").slice(0, 200),
		});
	});

	// Drop deps that reference unknown ids or self.
	const idSet = new Set(nodes.map((n) => n.id));
	for (const node of nodes) {
		node.deps = node.deps.filter((d) => idSet.has(d) && d !== node.id);
	}
	const cycle = findCycle(nodes);
	if (cycle) throw new Error(`Planner returned a cyclic graph (${cycle.join(" → ")})`);
	return { task, nodes, createdAt: Date.now() };
}

/** Names of all configured tools, or null when the host cannot list them. */
function subagentToolNames(pi: ExtensionAPI): Set<string> | null {
	try {
		const all = (pi as { getAllTools?: () => Array<{ name: string }> }).getAllTools?.();
		return Array.isArray(all) ? new Set(all.map((t) => t.name)) : null;
	} catch {
		return null;
	}
}

/** Return one dependency cycle as a list of ids (first id repeated at the end), or null. */
export function findCycle(nodes: Pick<DagNode, "id" | "deps">[]): string[] | null {
	const byId = new Map(nodes.map((n) => [n.id, n]));
	const state = new Map<string, 1 | 2>(); // 1 = on stack, 2 = finished
	const stack: string[] = [];
	const visit = (id: string): string[] | null => {
		state.set(id, 1);
		stack.push(id);
		for (const d of byId.get(id)?.deps ?? []) {
			if (state.get(d) === 1) return [...stack.slice(stack.indexOf(d)), d];
			if (!state.has(d)) {
				const found = visit(d);
				if (found) return found;
			}
		}
		stack.pop();
		state.set(id, 2);
		return null;
	};
	for (const n of nodes) {
		if (!state.has(n.id)) {
			const found = visit(n.id);
			if (found) return found;
		}
	}
	return null;
}

async function generateDag(
	ctx: ExtensionContext,
	task: string,
	edit: string | undefined,
	signal: AbortSignal | undefined,
): Promise<Dag> {
	const model = ctx.model;
	if (!model) throw new Error("no model selected");
	const prompt = buildPlannerPrompt(task, edit);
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
			maxTokens: 4096,
			signal,
			cacheRetention: "none",
			sessionId: crypto.randomUUID(),
		},
	);
	const text = response.content
		.filter((c): c is { type: "text"; text: string } => c.type === "text")
		.map((c) => c.text)
		.join("\n");
	return parseDag(text, task);
}

// ---------------------------------------------------------------------------
// Scheduling helpers
// ---------------------------------------------------------------------------

/** Worktree node finished but its patch is not yet applied to the main checkout. */
function needsMerge(state: DagState, id: string): boolean {
	return state.status[id] === "done" && state.isolated[id] === true && state.merged[id] !== true;
}

/** Pending nodes whose deps are done (and, for worktree deps, merged). */
export function readyNodes(state: DagState): DagNode[] {
	return state.dag.nodes.filter(
		(n) =>
			state.status[n.id] === "pending" &&
			n.deps.every((d) => state.status[d] === "done" && !needsMerge(state, d)),
	);
}

function isComplete(state: DagState): boolean {
	return state.dag.nodes.every((n) => state.status[n.id] === "done" && !needsMerge(state, n.id));
}

function initStatus(dag: Dag): Record<string, NodeStatus> {
	const status: Record<string, NodeStatus> = {};
	for (const n of dag.nodes) status[n.id] = "pending";
	return status;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------



function renderTable(dag: Dag): string {
	const rows = ["| Node | Agent | Writes | 💾 | Survives |", "|---|---|---|---|---|"];
	for (const n of dag.nodes) {
		const writes = n.writes.length > 0 ? n.writes.join(", ") : "—";
		rows.push(
			`| ${n.id}: ${n.label} | ${n.agent} | ${writes} | ${n.compactionPoint ? "💾" : ""} | ${n.survives || "—"} |`,
		);
	}
	return rows.join("\n");
}

function truncateLine(text: string, width: number): string {
	return truncateToWidth(text, Math.max(0, width), "…");
}

/** Plain-text stage outline (what the model sees; the user sees the boxed graph). */
function renderOutline(dag: Dag): string {
	return stagesOf(dag.nodes)
		.map((stage, i) => `Stage ${i + 1}${stage.length > 1 ? " (parallel)" : ""}: ${stage.map((n) => `${n.id} [${n.label}]${n.deps.length ? ` after ${n.deps.join(",")}` : ""}${n.compactionPoint ? " 💾" : ""}`).join("; ")}`)
		.join("\n");
}


function buildDagCompactionInstructions(state: DagState): string {
	const done = state.dag.nodes.filter((n) => state.status[n.id] === "done");
	const surviving = done
		.map((n) => state.summaries[n.id] || n.survives)
		.filter((s) => s && s.trim().length > 0);
	const upcoming = state.dag.nodes
		.filter((n) => state.status[n.id] !== "done")
		.map((n) => `${n.id} (${n.label})`);
	return (
		`PilotDAG compaction at a DAG compaction point. ` +
		`KEEP these completed-node summaries (the surviving context): ` +
		(surviving.length ? surviving.join(" | ") : "(none recorded yet)") +
		`. Unfinished nodes that still need context: ` +
		(upcoming.length ? upcoming.join(", ") : "none — plan complete") +
		`. Everything else (raw tool output, intermediate steps) is reachability-dead and can be summarized away.`
	);
}

/**
 * Completion-aware cut index: where the session's *finished* steps end, so the
 * engine forgets them instead of forgetting by message age.
 *
 * Every `mark_node` done-event is a toolResult entry in the session, so finished
 * steps naturally partition the context. We keep the most recent finished step
 * (continuity) plus all active work after the last done-event, and evict the
 * superseded finished steps before it. Returns null (-> recency fallback) when
 * there are fewer than two finished steps, i.e. nothing superseded to evict yet.
 */
export function findCompletionCutIndex(
	contextEntries: ProjectedSessionEntry[],
	state: DagState,
): number | null {
	const doneIndices: number[] = [];
	for (let i = 0; i < contextEntries.length; i++) {
		const se = contextEntries[i].sourceEntry;
		if (se.type !== "message") continue;
		const msg = se.message as { role?: string; toolName?: string; details?: unknown } | undefined;
		if (!msg || msg.role !== "toolResult" || msg.toolName !== "mark_node") continue;
		const ev = (msg.details as { pilotdagEvent?: DagEvent } | undefined)?.pilotdagEvent;
		if (ev && ev.kind === "done" && ev.planId === state.planId) doneIndices.push(i);
	}
	if (doneIndices.length < 2) return null;
	// Keep the most recent finished step + everything after it (active work);
	// evict the superseded finished steps before it.
	return doneIndices[doneIndices.length - 2] + 1;
}

/**
 * Earliest context index that must be kept verbatim because an UNFINISHED step
 * started there. A step starts at the `next_wave` result that first handed it out
 * (dispatched to a sub-agent or offered inline). Everything from that point on may
 * be that step's working context (file reads, notes, partial edits), so compaction
 * must not cut past it.
 *
 * Returns null when no unfinished step has started (nothing to protect), and 0 when
 * a started step's marker is no longer in context (e.g. removed by another
 * compactor) — 0 means "do not compact past the start of the kept context".
 */
export function findProtectedStartIndex(
	contextEntries: ProjectedSessionEntry[],
	state: DagState,
): number | null {
	const active = state.dag.nodes
		.filter((n) => state.status[n.id] !== "done" && (state.started?.[n.id] || state.status[n.id] === "running"))
		.map((n) => n.id);
	if (active.length === 0) return null;

	const firstSeen = new Map<string, number>();
	for (let i = 0; i < contextEntries.length; i++) {
		const se = contextEntries[i].sourceEntry;
		if (se.type !== "message") continue;
		const msg = se.message as { role?: string; toolName?: string; details?: unknown } | undefined;
		if (!msg || msg.role !== "toolResult" || msg.toolName !== "next_wave") continue;
		const ev = (msg.details as { pilotdagEvent?: DagEvent } | undefined)?.pilotdagEvent;
		if (!ev || ev.kind !== "dispatch" || ev.planId !== state.planId) continue;
		for (const id of [...ev.ids, ...(ev.inlineIds ?? [])]) {
			if (!firstSeen.has(id)) firstSeen.set(id, i);
		}
	}
	let earliest = Number.POSITIVE_INFINITY;
	for (const id of active) {
		const at = firstSeen.get(id);
		if (at === undefined) return 0; // start marker already gone: protect everything kept
		earliest = Math.min(earliest, at);
	}
	return earliest;
}

/** Recommended pi-subagents agent name for a sub-agent node's tier. */
function recommendedAgent(tier: NodeTier): string {
	return tier === 2 ? "worker" : "delegate";
}

/**
 * Self-contained sub-agent task: overall goal, the node's own instructions,
 * dependency summaries, and an explicit file-write rule.
 */
export function subagentTask(node: DagNode, state: DagState): string {
	const goal = state.dag.task.length > 1500 ? `${state.dag.task.slice(0, 1500)}…` : state.dag.task;
	const deps = node.deps
		.map((d) => {
			const dep = state.dag.nodes.find((n) => n.id === d);
			if (!dep) return "";
			const known = state.summaries[d] || dep.survives;
			return known ? `- ${dep.label}: ${known}` : `- ${dep.label}`;
		})
		.filter((s) => s.length > 0);
	const fileRule =
		node.writes.length > 0
			? `File rule: only create or modify these paths: ${node.writes.join(", ")}. Do not change any other file.`
			: `File rule: this is a read-only step. Do NOT create or modify any files.`;
	return [
		`Overall goal: ${goal}`,
		`Your step (${node.id}: ${node.label}): ${node.prompt || node.label}`,
		deps.length ? `Results of earlier steps:\n${deps.join("\n")}` : "",
		fileRule,
		`When finished, reply with a one-line summary of what you produced (it is passed to later steps).`,
	]
		.filter((s) => s.length > 0)
		.join("\n\n");
}

// ---------------------------------------------------------------------------
// Conflict-aware scheduling (write sets)
// ---------------------------------------------------------------------------

function normalizeWritePath(p: string): string {
	return p
		.trim()
		.replace(/^\.\//, "")
		.replace(/\/+$/, "")
		.toLowerCase();
}

/** Can two single-segment glob patterns (*, ?, [..] treated as ?) match a common name? */
function segmentsCanMatch(a: string, b: string): boolean {
	const tok = (p: string): string[] => {
		const out: string[] = [];
		for (let i = 0; i < p.length; i++) {
			if (p[i] === "[") {
				const close = p.indexOf("]", i + 1);
				if (close > i) {
					out.push("?");
					i = close;
					continue;
				}
			}
			out.push(p[i]);
		}
		return out;
	};
	const x = tok(a);
	const y = tok(b);
	const seen = new Set<string>();
	const stack: Array<[number, number]> = [[0, 0]];
	while (stack.length) {
		const [i, j] = stack.pop()!;
		const key = `${i},${j}`;
		if (seen.has(key)) continue;
		seen.add(key);
		if (i === x.length && j === y.length) return true;
		const cx = x[i];
		const cy = y[j];
		if (cx === "*") {
			stack.push([i + 1, j]); // star matches nothing
			if (j < y.length) stack.push([i, j + 1]); // star absorbs one char/token of the other side
		}
		if (cy === "*") {
			stack.push([i, j + 1]);
			if (i < x.length) stack.push([i + 1, j]);
		}
		if (cx !== undefined && cy !== undefined && cx !== "*" && cy !== "*") {
			if (cx === "?" || cy === "?" || cx === cy) stack.push([i + 1, j + 1]);
		}
	}
	return false;
}

/**
 * Practical rule for two wildcard segments: "*wordcount*" and "*slugify*" can
 * technically both match "wordcountslugify", but planners use such globs to mean
 * "files about X". When BOTH segments contain "*", treat them as overlapping only
 * if a literal piece of one contains a literal piece of the other (e.g. "*.js" and
 * "*.test.js"), or one has no literal text at all.
 */
function literalsRelated(a: string, b: string): boolean {
	if (!a.includes("*") || !b.includes("*")) return true;
	const pieces = (p: string) => p.split(/[*?]|\[[^\]]*\]/).filter((x) => x.length > 0);
	const pa = pieces(a);
	const pb = pieces(b);
	if (pa.length === 0 || pb.length === 0) return true;
	return pa.some((x) => pb.some((y) => x.includes(y) || y.includes(x)));
}

/**
 * Could two write paths/globs touch the same file? Compared segment by segment:
 * exact names must match, single-segment globs must be able to match a common
 * name, `**` overlaps everything below it, and a directory overlaps its contents.
 * Conservative: when unsure, it says "overlap".
 */
function pathOverlaps(a: string, b: string): boolean {
	const pa = normalizeWritePath(a);
	const pb = normalizeWritePath(b);
	if (!pa || !pb) return false;
	if (pa === pb) return true;
	const sa = pa.split("/");
	const sb = pb.split("/");
	const n = Math.min(sa.length, sb.length);
	for (let i = 0; i < n; i++) {
		if (sa[i] === "**" || sb[i] === "**") return true;
		if (!segmentsCanMatch(sa[i], sb[i])) return false;
		if (!literalsRelated(sa[i], sb[i])) return false;
	}
	// One path is a prefix of the other (directory containment).
	return true;
}

/** True if any path in `a` could refer to the same file as any path in `b`. */
function writeSetsOverlap(a: string[], b: string[]): boolean {
	return a.some((pa) => b.some((pb) => pathOverlaps(pa, pb)));
}

export interface WavePartition {
	/** Ready nodes with no write set — conflict-free, parallelize freely. */
	readOnly: DagNode[];
	/** Ready writer nodes grouped into lanes of mutually disjoint write sets.
	 *  Within a lane: parallel-safe. Across lanes: may overlap → run sequentially. */
	writeLanes: DagNode[][];
}

/** Partition ready nodes into a conflict-free read-only set + disjoint-write lanes. */
export function partitionWaves(ready: DagNode[]): WavePartition {
	const readOnly = ready.filter((n) => n.writes.length === 0);
	const writers = ready.filter((n) => n.writes.length > 0);
	const writeLanes: DagNode[][] = [];
	for (const node of writers) {
		let placed = false;
		for (const lane of writeLanes) {
			if (lane.every((existing) => !writeSetsOverlap(existing.writes, node.writes))) {
				lane.push(node);
				placed = true;
				break;
			}
		}
		if (!placed) writeLanes.push([node]);
	}
	return { readOnly, writeLanes };
}

export interface GitInfo {
	/** Inside a git work tree. */
	repo: boolean;
	/** HEAD resolves to a commit (worktrees need one to branch from). */
	hasHead: boolean;
	/** No uncommitted changes (pi-subagents worktrees require a clean checkout). */
	clean: boolean;
	/** Paths that make the checkout dirty (first few), for a helpful message. */
	dirty?: string[];
}

function gitInfo(cwd: string): GitInfo {
	const run = (args: string[]): string | null => {
		try {
			return execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).toString();
		} catch {
			return null;
		}
	};
	const inside = run(["rev-parse", "--is-inside-work-tree"]);
	if (!inside || inside.trim() !== "true") return { repo: false, hasHead: false, clean: false };
	const hasHead = run(["rev-parse", "--verify", "-q", "HEAD"]) !== null;
	// Same check pi-subagents uses (its own .pi/subagents folder does not count).
	const status = run(["status", "--porcelain", "--", ":!.pi/subagents"]);
	const dirty = (status ?? "")
		.split("\n")
		.map((l) => l.slice(3).trim())
		.filter((l) => l.length > 0);
	return { repo: true, hasHead, clean: status !== null && dirty.length === 0, dirty: dirty.slice(0, 5) };
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

export default function (pi: ExtensionAPI) {
	let pendingCompaction: { instructions: string } | null = null;
	let overlay: Overlay | null = null;

	const getState = (ctx: ExtensionContext): DagState | null =>
		reconstructFrom(ctx.sessionManager.getBranch() as unknown[], overlay);

	/** Record an event for the in-flight batch (results are persisted only after the batch). */
	const recordEvent = (ctx: ExtensionContext, toolCallId: string, event: DagEvent): void => {
		const head = branchHead(ctx.sessionManager.getBranch() as unknown[]);
		if (!overlay || overlay.head !== head) overlay = { head, items: [] };
		overlay.items.push({ toolCallId, event });
	};

	// ----- UI state -----
	let widgetMode: WidgetMode = "compact";
	let lastState: DagState | null = null;
	let activeView: FullView | null = null;

	const uiStyler = (ctx: ExtensionContext): Styler => {
		const theme = (ctx.ui as { theme?: Parameters<typeof themeStyler>[0] }).theme;
		return theme ? themeStyler(theme) : plainStyler;
	};

	const showWidget = (ctx: ExtensionContext, state: DagState): void => {
		lastState = state;
		activeView?.refresh();
		if (!ctx.hasUI) return;
		const setStatus = (ctx.ui as { setStatus?: (k: string, v: string | undefined) => void }).setStatus;
		if (widgetMode === "hidden") {
			ctx.ui.setWidget("pilotdag", undefined);
			setStatus?.call(ctx.ui, "pilotdag", statusText(state, uiStyler(ctx)));
			return;
		}
		setStatus?.call(ctx.ui, "pilotdag", undefined);
		const mode = widgetMode;
		ctx.ui.setWidget(
			"pilotdag",
			(_tui, theme) => {
				const s = themeStyler(theme as unknown as Parameters<typeof themeStyler>[0]);
				let cw = -1;
				let cached: string[] = [];
				return {
					render(width: number): string[] {
						if (width !== cw) {
							cached = widgetLines(state, width, s, mode);
							cw = width;
						}
						return cached;
					},
					invalidate() {
						cw = -1;
					},
					// Fullscreen mode routes mouse events here: a click opens the full view.
					handleMouse(event: { type: string; button?: string }) {
						if (event.type === "click" && (event.button ?? "left") === "left") {
							void openFullView(ctx);
							return { handled: true };
						}
						if (event.type === "press") return { handled: true };
						return undefined;
					},
				};
			},
			{ placement: "aboveEditor" },
		);
	};

	const clearWidget = (ctx: ExtensionContext): void => {
		if (!ctx.hasUI) return;
		ctx.ui.setWidget("pilotdag", undefined);
		(ctx.ui as { setStatus?: (k: string, v: string | undefined) => void }).setStatus?.call(ctx.ui, "pilotdag", undefined);
	};

	const setMode = (ctx: ExtensionContext, mode: WidgetMode): void => {
		widgetMode = mode;
		const state = getState(ctx) ?? lastState;
		if (state) showWidget(ctx, state);
		else clearWidget(ctx);
	};

	const openFullView = async (ctx: ExtensionContext): Promise<void> => {
		if (activeView) return; // already open
		const state = getState(ctx) ?? lastState;
		if (!ctx.hasUI) return;
		if (!state) {
			ctx.ui.notify("PilotDAG: no active plan yet", "info");
			return;
		}
		lastState = state;
		const custom = (ctx.ui as { custom?: unknown }).custom;
		if (typeof custom !== "function") return;
		await ctx.ui.custom<void>(
			(tui, theme, keybindings, done) => {
				const view = new FullView({
					getState: () => lastState,
					rows: () => (tui as { terminal?: { rows?: number } }).terminal?.rows ?? 30,
					theme: theme as unknown as Parameters<typeof themeStyler>[0],
					keybindings: keybindings as unknown as { matches(data: string, id: string): boolean },
					requestRender: () => tui.requestRender(),
					cycleWidget: () => {
						const next: WidgetMode = widgetMode === "compact" ? "mini" : widgetMode === "mini" ? "hidden" : "compact";
						setMode(ctx, next);
						return next;
					},
					done: () => {
						activeView = null;
						done();
					},
				});
				activeView = view;
				return view as never;
			},
			{ overlay: true, overlayOptions: { width: "92%", maxHeight: "90%", anchor: "center" } },
		);
		activeView = null;
	};

	const cycleMode = (ctx: ExtensionContext): void => {
		const next: WidgetMode = widgetMode === "compact" ? "mini" : widgetMode === "mini" ? "hidden" : "compact";
		setMode(ctx, next);
		if (ctx.hasUI) ctx.ui.notify(`PilotDAG widget: ${next}`, "info");
	};

	const dagCommand = {
		description: "PilotDAG: open the DAG view · /dag mini | compact | hide",
		handler: async (args: string, ctx: ExtensionContext) => {
			const a = (args || "").trim().toLowerCase();
			if (a === "" || a === "view" || a === "graph" || a === "full") return openFullView(ctx);
			if (a === "mini" || a === "min") return setMode(ctx, "mini");
			if (a === "compact" || a === "show" || a === "max") return setMode(ctx, "compact");
			if (a === "hide" || a === "off") return setMode(ctx, "hidden");
			if (ctx.hasUI) ctx.ui.notify("Usage: /dag [view | mini | compact | hide]", "info");
		},
	};
	pi.registerCommand?.("dag", dagCommand);
	pi.registerCommand?.("pilotdag", dagCommand);
	pi.registerShortcut?.("alt+m", {
		description: "PilotDAG: cycle widget size (needs Option-as-Meta on macOS; or use /dag)",
		handler: async (ctx) => cycleMode(ctx as ExtensionContext),
	});
	pi.registerShortcut?.("alt+g", {
		description: "PilotDAG: open the full DAG view",
		handler: async (ctx) => openFullView(ctx as ExtensionContext),
	});

	// Restore the widget when a session with an active plan is opened or resumed.
	pi.on?.("session_start", async (_event, ctx) => {
		const state = getState(ctx);
		if (state && state.approved && !isComplete(state)) showWidget(ctx, state);
	});

	// ----- result-card rendering helpers -----
	const comp = (fn: (width: number) => string[]) => {
		let cw = -1;
		let cached: string[] = [];
		return {
			render(width: number): string[] {
				if (width !== cw) {
					cached = fn(Math.max(10, width));
					cw = width;
				}
				return cached;
			},
			invalidate() {
				cw = -1;
			},
		};
	};
	const firstText = (result: { content?: Array<{ type: string; text?: string }> }): string =>
		(result.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
	const errorCard = (s: Styler, result: { content?: Array<{ type: string; text?: string }> }) =>
		comp((w) => [truncateLine(s.fg("warning", "⚠ ") + firstText(result).split("\n")[0], w)]);
	const callLine = (theme: unknown, tool: string, rest = "") => {
		const s = themeStyler(theme as Parameters<typeof themeStyler>[0]);
		return comp((w) => [truncateLine(s.fg("accent", "◆ ") + s.fg("toolTitle", s.bold(tool)) + (rest ? "  " + s.fg("muted", rest) : ""), w)]);
	};
	const expandHint = (s: Styler, context: { keyHint?: (id: string, d: string) => string } | undefined) => {
		const h = context?.keyHint?.("app.tools.expand", "details");
		return h ? s.fg("dim", "  " + h) : "";
	};

	const noPlan = (text = "No active PilotDAG plan found. Call plan_task first.") => ({
		content: [{ type: "text" as const, text }],
		details: { error: "no-plan" },
	});

	// ----- plan_task -----
	pi.registerTool({
		name: "plan_task",
		label: "Plan Task (PilotDAG)",
		description:
			"Plan a complex multi-step task as a DAG BEFORE executing it. Call this when the user gives a complex task that benefits from decomposition, possible parallel sub-agents, and smart context compaction. " +
			"It generates a task graph, shows it to the user as mermaid, and asks for confirmation (unless auto-approve is configured). " +
			"After approval, call next_wave to get ready nodes, and mark_node after each node. The DAG persists in this tool's result — you do not need to track it manually.",
		promptSnippet:
			"plan_task: decompose a complex task into a confirmable DAG with compaction points; call before executing multi-step work",
		parameters: Type.Object({
			task: Type.String({ description: "The user's complex task (verbatim or faithfully summarized)." }),
		}),
		renderCall(args, theme) {
			const task = String((args as { task?: string }).task ?? "").replace(/\s+/g, " ");
			return callLine(theme, "plan_task", task);
		},
		renderResult(result, { expanded }, theme, context) {
			const s = themeStyler(theme as unknown as Parameters<typeof themeStyler>[0]);
			const d = result.details as { pilotdag?: DagState; phase?: "approval" | "approved" | "rejected" } | undefined;
			const st = d?.pilotdag;
			if (!st) return errorCard(s, result as never);
			const phase = d?.phase ?? (st.approved ? "approved" : "rejected");
			return comp((w) => [
				...planCardLines(st, w, s, phase),
				...(expanded ? ["", ...detailLines(st, w, s)] : phase === "approval" ? [] : [expandHint(s, context as never)].filter(Boolean)),
			]);
		},
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const config = loadConfig(ctx.cwd);

			let dag: Dag;
			try {
				dag = await generateDag(ctx, params.task, undefined, signal);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					content: [{ type: "text" as const, text: `plan_task failed to generate a DAG: ${message}` }],
					details: { error: message },
				};
			}

			const state: DagState = {
				planId: crypto.randomUUID(),
				dag,
				status: initStatus(dag),
				summaries: {},
				isolated: {},
				merged: {},
				started: {},
				approved: false,
				updatedAt: Date.now(),
			};

			let approved = false;
			let cancelled = false;

			for (let iteration = 0; iteration < 5; iteration++) {
				showWidget(ctx, state);

				if (config.autoApprove || !ctx.hasUI) {
					approved = true;
					break;
				}

				// Show the boxed graph in the transcript while the approval dialog is open.
				onUpdate?.({
					content: [{ type: "text" as const, text: "PilotDAG plan waiting for approval" }],
					details: { pilotdag: structuredClone(state), phase: "approval" },
				} as never);

				const choice = await ctx.ui.select("Proceed with this PilotDAG plan?", [
					"▶ Proceed",
					"✏ Edit plan",
					"✖ Cancel",
				]);
				if (choice === "▶ Proceed") {
					approved = true;
					break;
				}
				if (choice === "✏ Edit plan") {
					const edit = await ctx.ui.input(
						"What should change in the plan?",
						"e.g. 'run drinks in parallel', 'skip cleaning', 'I'll cook instead'",
					);
					// Empty or dismissed input is not an approval: go back to the gate.
					if (!edit || !edit.trim()) continue;
					try {
						dag = await generateDag(ctx, params.task, edit, signal);
						state.dag = dag;
						state.status = initStatus(dag);
						state.summaries = {};
					} catch {
						if (ctx.hasUI) ctx.ui.notify("pilotdag: re-plan failed; keeping previous plan", "warning");
						continue; // re-confirm the previous plan
					}
					if (!config.requireApprovalOnEdit) {
						approved = true;
						break;
					}
					continue; // re-render + re-confirm the edited plan
				}
				// "✖ Cancel" or dialog dismissed
				cancelled = true;
				break;
			}

			state.approved = approved;
			state.updatedAt = Date.now();

			if (cancelled || !approved) {
				// Nothing will run: take the plan off the screen.
				clearWidget(ctx);
				lastState = null;
				const why = cancelled
					? "PilotDAG plan cancelled by the user"
					: "PilotDAG plan was NOT approved (too many edit rounds) — ask the user how to proceed";
				return {
					content: [
						{
							type: "text" as const,
							text: `${why} — the DAG was not executed. The user already saw the plan as a graph, so do NOT re-print it as a table or list; just ask briefly how to proceed.\n\n${renderOutline(dag)}\n\n${renderTable(dag)}`,
						},
					],
					details: { pilotdag: state, phase: "rejected" },
				};
			}

			// pi-subagents is optional. Without it, tier-1/2 nodes are done inline.
			const toolNames = subagentToolNames(pi);
			const hasSubagents =
				toolNames === null || toolNames.has("subagent") || toolNames.has("subagents_enable");
			const subagentNodes = dag.nodes.filter((n) => n.tier >= 1);
			const orchestration =
				subagentNodes.length > 0 && !hasSubagents
					? `\n\nOrchestration: the pi-subagents extension is not installed, so run ALL nodes inline yourself. Use next_wave to get ready nodes (treat its sub-agent entries as inline work) and call mark_node after each.`
					: subagentNodes.length > 0
					? `\n\nOrchestration (multi-agent): ${subagentNodes.length} node(s) are sub-agent candidates — ${subagentNodes.map((n) => `${n.id}·${recommendedAgent(n.tier)}`).join(", ")}. ` +
						`Execution loop: (1) call next_wave to get the current ready wave; (2) make the ONE subagent call it gives you (a single call runs the whole wave in parallel), and do its inline nodes yourself; ` +
						`(3) call mark_node(id, summary) after each node (outcome "failed" if a sub-agent failed); (4) if next_wave shows a MERGE CHECKPOINT, apply the patches and call mark_merged; (5) repeat until next_wave reports completion. ` +
						`If the subagent tool is not available, call subagents_enable first.`
					: `\n\nOrchestration: all nodes are tier 0 — execute them inline in dependency order, calling mark_node after each.`;

			return {
				content: [
					{
						type: "text" as const,
						text:
							`PilotDAG plan ${approved ? "approved" : "generated"} for: ${params.task}\n\n` +
							`The user already sees this plan as a graph plus a live progress widget, so do NOT re-print the DAG or step-status lists in your replies — just execute it and keep messages short. ` +
							`Smart compaction fires automatically at 💾 nodes when context is large — you do NOT need to call compact_context manually.` +
							`${orchestration}\n\n${renderOutline(dag)}\n\n${renderTable(dag)}`,
					},
				],
				details: { pilotdag: state, phase: "approved" },
			};
		},
	});

	// ----- mark_node -----
	pi.registerTool({
		name: "mark_node",
		label: "Mark DAG Node Done",
		description:
			"Mark a PilotDAG node as completed and record its surviving summary. Call this after finishing each planned step (inline or sub-agent). " +
			'If a sub-agent failed, pass outcome "failed" so the node returns to pending and next_wave offers it again. ' +
			"When the node is a compaction point (💾) and context is large enough, this schedules smart compaction at the end of the turn. " +
			"Safe to call for several nodes in one message.",
		promptSnippet: "mark_node(id, summary, outcome?): mark a PilotDAG node done (or failed); triggers compaction at 💾 nodes",
		parameters: Type.Object({
			id: Type.String({ description: "The DAG node id." }),
			summary: Type.String({
				description: "One-line summary of what this node produced (the surviving context), or the failure reason.",
			}),
			outcome: Type.Optional(
				Type.Union([Type.Literal("done"), Type.Literal("failed")], {
					description: 'Default "done". Use "failed" to return the node to pending.',
				}),
			),
		}),
		renderCall(args, theme) {
			const a = args as { id?: string; outcome?: string };
			return callLine(theme, "mark_node", `${a.id ?? ""}${a.outcome === "failed" ? "  (failed)" : ""}`);
		},
		renderResult(result, { expanded }, theme) {
			const s = themeStyler(theme as unknown as Parameters<typeof themeStyler>[0]);
			const d = result.details as { pilotdag?: DagState; pilotdagEvent?: DagEvent; ui?: { merge?: boolean; compacting?: boolean; commit?: boolean } } | undefined;
			const st = d?.pilotdag;
			const ev = d?.pilotdagEvent;
			if (!st || !ev || (ev.kind !== "done" && ev.kind !== "failed")) return errorCard(s, result as never);
			const node = st.dag.nodes.find((n) => n.id === ev.id);
			return comp((w) => {
				const out: string[] = [];
				if (ev.kind === "failed") {
					out.push(truncateLine(s.fg("error", "✗ ") + s.bold(ev.id) + s.fg("muted", ` ${node?.label ?? ""}`) + s.fg("error", "  failed → back in the queue"), w));
					out.push(truncateLine("  " + s.fg("dim", ev.reason.replace(/\s+/g, " ")), w));
					return out;
				}
				const p = progressOf(st);
				const left = s.fg("success", "✓ ") + s.bold(ev.id) + s.fg("muted", ` ${node?.label ?? ""}`);
				out.push(truncateLine(`${left}   ${miniProgress(st, s)}${p.complete ? s.fg("success", "  all done") : ""}`, w));
				const sum = ev.summary.replace(/\s+/g, " ");
				out.push(truncateLine("  " + s.fg("dim", expanded ? sum : sum.slice(0, 200)), w));
				if (d?.ui?.merge) out.push(truncateLine("  " + s.fg("warning", "⇄ ran in a worktree: apply its patch, commit, then mark_merged"), w));
				if (d?.ui?.commit) out.push(truncateLine("  " + s.fg("muted", "↳ commit these changes so the next worktree wave can start"), w));
				if (d?.ui?.compacting) out.push(truncateLine("  " + s.fg("accent", "◆ compaction point: context will be compacted at turn end"), w));
				return out;
			});
		},
		async execute(toolCallId, params, _signal, _onUpdate, ctx) {
			const config = loadConfig(ctx.cwd);
			const state = getState(ctx);
			if (!state) return noPlan();
			const node = state.dag.nodes.find((n) => n.id === params.id);
			if (!node) {
				return {
					content: [
						{
							type: "text" as const,
							text: `Unknown node id: ${params.id}. Known ids: ${state.dag.nodes.map((n) => n.id).join(", ")}`,
						},
					],
					details: { error: "unknown-node" },
				};
			}

			if (params.outcome === "failed") {
				const event: DagEvent = { planId: state.planId, kind: "failed", id: node.id, reason: params.summary };
				recordEvent(ctx, toolCallId, event);
				applyEvent(state, event);
				showWidget(ctx, state);
				return {
					content: [
						{
							type: "text" as const,
							text: `Node ${node.id} (${node.label}) marked failed and returned to pending: ${params.summary}. Call next_wave to retry it.`,
						},
					],
					details: { pilotdag: state, pilotdagEvent: event },
				};
			}

			const blocked = node.deps.filter((d) => state.status[d] !== "done" || needsMerge(state, d));
			if (blocked.length > 0) {
				return {
					content: [
						{
							type: "text" as const,
							text: `Cannot mark ${node.id} done: its dependencies are not finished (or not merged): ${blocked.join(", ")}.`,
						},
					],
					details: { error: "deps-not-done", blocked },
				};
			}

			const event: DagEvent = { planId: state.planId, kind: "done", id: node.id, summary: params.summary };
			recordEvent(ctx, toolCallId, event);
			applyEvent(state, event);

			let compactionNote = "";
			let compacting = false;
			if (node.compactionPoint) {
				const usage = ctx.getContextUsage();
				const percent = usage?.percent ?? 0;
				if (percent >= config.compactThresholdPercent) {
					pendingCompaction = { instructions: buildDagCompactionInstructions(state) };
					compacting = true;
					compactionNote = ` 💾 compaction point reached (${Math.round(percent)}% context) — will compact at turn end.`;
				}
			}

			showWidget(ctx, state);

			const merge = needsMerge(state, node.id);
			const mergeNote = merge
				? ` 🔀 This node ran in a worktree: apply its patch (handoff manifest in the sub-agent result's artifactPaths), commit it, then call mark_merged(["${node.id}"]).`
				: "";
			// Inline / main-checkout writers leave uncommitted changes; later worktree waves need a clean checkout.
			const laterWriters = state.dag.nodes.some((n) => state.status[n.id] !== "done" && n.tier >= 1 && n.writes.length > 0);
			const git = !merge && node.writes.length > 0 && laterWriters ? gitInfo(ctx.cwd) : null;
			const commit = !!git && git.repo && !git.clean; // only when there is actually something to commit
			const commitNote = commit
				? ` Commit these changes now (git add -A && git commit -m "pilotdag: ${node.id}") so the next worktree wave can start from a clean checkout.`
				: "";
			const upcoming = readyNodes(state);
			const subagentReady = upcoming.some((n) => n.tier >= 1);
			const tail = isComplete(state)
				? " 🎉 All nodes complete — the task is finished."
				: upcoming.length > 0
					? ` Next: ${upcoming.map((n) => `${n.id} (${n.label})`).join(", ")}${subagentReady ? " — call next_wave to launch the sub-agent wave." : ""}`
					: " Waiting on running or unmerged nodes — call next_wave for status.";
			return {
				content: [
					{
						type: "text" as const,
						text: `Marked node ${node.id} (${node.label}) done.${compactionNote}${mergeNote}${commitNote}${tail}`,
					},
				],
				details: { pilotdag: state, pilotdagEvent: event, ui: { merge, compacting, commit } },
			};
		},
	});

	// ----- mark_merged -----
	pi.registerTool({
		name: "mark_merged",
		label: "Mark Worktree Nodes Merged",
		description:
			"After applying the patch of one or more worktree sub-agent nodes to the main checkout (and resolving conflicts), call this to unblock their dependents.",
		promptSnippet: "mark_merged(ids): confirm worktree nodes' patches are applied; unblocks dependents",
		parameters: Type.Object({
			ids: Type.Array(Type.String(), { description: "Node ids whose worktree patches are now applied." }),
		}),
		renderCall(args, theme) {
			return callLine(theme, "mark_merged", ((args as { ids?: string[] }).ids ?? []).join(", "));
		},
		renderResult(result, _opts, theme) {
			const s = themeStyler(theme as unknown as Parameters<typeof themeStyler>[0]);
			const d = result.details as { pilotdag?: DagState; pilotdagEvent?: DagEvent } | undefined;
			const st = d?.pilotdag;
			const ev = d?.pilotdagEvent;
			if (!st || !ev || ev.kind !== "merged") return errorCard(s, result as never);
			return comp((w) => [
				truncateLine(s.fg("success", "⇄ merged ") + ev.ids.map((id) => s.bold(id)).join(s.fg("dim", " · ")) + "   " + miniProgress(st, s), w),
			]);
		},
		async execute(toolCallId, params, _signal, _onUpdate, ctx) {
			const state = getState(ctx);
			if (!state) return noPlan();
			const valid = params.ids.filter((id) => needsMerge(state, id));
			const invalid = params.ids.filter((id) => !valid.includes(id));
			if (valid.length === 0) {
				return {
					content: [
						{
							type: "text" as const,
							text: `Nothing to merge for: ${params.ids.join(", ")}. Only finished worktree nodes need mark_merged.`,
						},
					],
					details: { error: "nothing-to-merge" },
				};
			}
			const event: DagEvent = { planId: state.planId, kind: "merged", ids: valid };
			recordEvent(ctx, toolCallId, event);
			applyEvent(state, event);
			showWidget(ctx, state);
			const ready = readyNodes(state);
			return {
				content: [
					{
						type: "text" as const,
						text:
							`Merged: ${valid.join(", ")}.` +
							(invalid.length ? ` Ignored (not a finished worktree node): ${invalid.join(", ")}.` : "") +
							(isComplete(state)
								? " 🎉 All nodes complete — the task is finished."
								: ready.length
									? ` Ready now: ${ready.map((n) => n.id).join(", ")} — call next_wave.`
									: ""),
					},
				],
				details: { pilotdag: state, pilotdagEvent: event },
			};
		},
	});

	// ----- pilotdag_status -----
	pi.registerTool({
		name: "pilotdag_status",
		label: "PilotDAG Status",
		description: "Return the current PilotDAG state (nodes, statuses, summaries, progress) as JSON. Read-only.",
		promptSnippet: "pilotdag_status: current DAG state as JSON",
		parameters: Type.Object({}),
		renderCall(_args, theme) {
			return callLine(theme, "pilotdag_status");
		},
		renderResult(result, { expanded }, theme) {
			const s = themeStyler(theme as unknown as Parameters<typeof themeStyler>[0]);
			const st = (result.details as { pilotdag?: DagState } | undefined)?.pilotdag;
			if (!st) return errorCard(s, result as never);
			return comp((w) => [...widgetLines(st, w, s, "compact", ""), ...(expanded ? ["", ...detailLines(st, w, s)] : [])]);
		},
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			const state = getState(ctx);
			if (!state) {
				return {
					content: [{ type: "text" as const, text: "No active PilotDAG plan." }],
					details: { active: false },
				};
			}
			const done = state.dag.nodes.filter((n) => state.status[n.id] === "done").length;
			const payload = {
				...state,
				progress: `${done}/${state.dag.nodes.length}`,
				next: readyNodes(state).map((n) => n.id),
				running: state.dag.nodes.filter((n) => state.status[n.id] === "running").map((n) => n.id),
				needsMerge: state.dag.nodes.filter((n) => needsMerge(state, n.id)).map((n) => n.id),
			};
			return {
				content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
				details: { active: true },
			};
		},
	});

	// ----- next_wave (multi-agent orchestration) -----
	pi.registerTool({
		name: "next_wave",
		label: "PilotDAG Next Wave",
		description:
			"During PilotDAG execution, return the next conflict-aware wave and mark its sub-agent nodes as running (so they are never handed out twice). " +
			"Lists inline nodes for you, sub-agents to launch in parallel (read-only ones freely; writers in a disjoint-write lane with worktree isolation), " +
			"nodes still in flight, and a merge checkpoint for finished worktree nodes whose patches must be applied. Call plan_task first.",
		promptSnippet:
			"next_wave: next conflict-aware wave; marks sub-agent nodes running; shows merge checkpoints",
		parameters: Type.Object({}),
		renderCall(_args, theme) {
			return callLine(theme, "next_wave");
		},
		renderResult(result, { expanded }, theme, context) {
			const s = themeStyler(theme as unknown as Parameters<typeof themeStyler>[0]);
			const ui = (result.details as { ui?: WaveUi } | undefined)?.ui;
			if (!ui) return errorCard(s, result as never);
			return comp((w) => [
				...waveCardLines(ui, w, s),
				...(expanded
					? ["", ...firstText(result as never).split("\n").flatMap((l) => (l ? [truncateLine(s.fg("dim", l), w)] : [""]))]
					: [expandHint(s, context as never)].filter(Boolean)),
			]);
		},
		async execute(toolCallId, _params, _signal, _onUpdate, ctx) {
			const state = getState(ctx);
			if (!state) return noPlan("No active PilotDAG plan. Call plan_task first.");
			if (!state.approved) {
				return noPlan("The latest PilotDAG plan was not approved by the user. Ask the user, then call plan_task again.");
			}

			const running = state.dag.nodes.filter((n) => state.status[n.id] === "running");
			const unmerged = state.dag.nodes.filter((n) => needsMerge(state, n.id));
			const ready = readyNodes(state);
			const parts: string[] = [];
			const wave: Array<Record<string, unknown>> = [];

			if (isComplete(state)) {
				const ui: WaveUi = { launch: [], worktree: false, inline: [], running: [], merge: [], queued: [], complete: true };
				return {
					content: [{ type: "text" as const, text: "🎉 All nodes complete — the task is finished." }],
					details: { wave: [], ui },
				};
			}

			// Merge checkpoint: only nodes that actually ran in a worktree.
			if (unmerged.length > 0) {
				const files = [...new Set(unmerged.flatMap((n) => n.writes))];
				parts.push(
					`🔀 MERGE CHECKPOINT: ${unmerged.map((n) => n.id).join(", ")} finished in isolated worktree(s). ` +
						`pi-subagents captured each child's changes as a patch plus a handoff manifest (see the child result's artifactPaths; the temporary worktree is removed). ` +
						`Apply each patch to the main checkout (e.g. git apply), resolve conflicts${files.length ? ` — especially in: ${files.join(", ")}` : ""}, verify the build, ` +
						`then COMMIT the result (git add -A && git commit -m "pilotdag: merge ${unmerged.map((n) => n.id).join(", ")}") so the checkout is clean for the next worktree wave, ` +
						`then call mark_merged([${unmerged.map((n) => `"${n.id}"`).join(", ")}]). ` +
						`Their dependents stay blocked until then.`,
				);
			}

			if (running.length > 0) {
				parts.push(
					`In flight (do NOT launch again): ${running.map((n) => `${n.id} (${n.label})`).join(", ")}. ` +
						`Call mark_node for each when its sub-agent returns (outcome "failed" to retry).`,
				);
			}

			// Writes that new writers must not touch: running nodes and unapplied patches.
			const busyWrites = [...running, ...unmerged].flatMap((n) => n.writes);
			const deferred: DagNode[] = [];

			const subs = ready.filter((n) => n.tier >= 1);
			const { readOnly: subReadOnly, writeLanes } = partitionWaves(
				subs.filter((n) => n.writes.length === 0 || !writeSetsOverlap(n.writes, busyWrites)),
			);
			deferred.push(...subs.filter((n) => n.writes.length > 0 && writeSetsOverlap(n.writes, busyWrites)));

			const git = gitInfo(ctx.cwd);
			const worktreeOk = git.repo && git.hasHead && git.clean;
			let warning: string | undefined;
			let writersToLaunch: DagNode[] = [];
			let isolate = false;
			if (writeLanes.length > 0) {
				const lane = writeLanes[0];
				if (lane.length === 1) {
					// A lone writer: nothing else writes at the same time, so it works directly
					// in the main checkout (no worktree, no merge step, no clean-checkout rule).
					writersToLaunch = lane;
				} else if (worktreeOk) {
					// Several writers at once: each gets its own worktree, merged back afterwards.
					writersToLaunch = lane;
					isolate = true;
				} else {
					// Parallel writers need worktrees; without a clean repo, run them one at a time.
					writersToLaunch = [lane[0]];
					deferred.push(...lane.slice(1));
					const dirtyList = (git.dirty ?? []).join(", ");
					warning = !git.repo
						? "not a git repo — writers run one at a time"
						: !git.hasHead
							? "no commit yet — writers run one at a time (commit to enable parallel)"
							: `checkout not clean${dirtyList ? ` (${dirtyList})` : ""} — writers run one at a time; commit to run them in parallel`;
					parts.push(
						!git.repo
							? `⚠ Not a git repo — worktree isolation is unavailable, so writer sub-agents run ONE at a time in the main checkout.`
							: !git.hasHead
								? `⚠ This repo has no commit yet, so writers run one at a time. Make an initial commit to let them run in parallel (worktrees branch from HEAD).`
								: `⚠ The checkout has uncommitted changes${dirtyList ? ` (${dirtyList})` : ""}, so parallel worktrees are unavailable and writers run one at a time. ` +
									`To run them in parallel, commit first (git add -A && git commit -m "pilotdag: progress"; .gitignore tool/lock files instead of committing them).`,
					);
				}
				deferred.push(...writeLanes.slice(1).flat());
			}

			// Inline (tier-0) nodes. Inline writers must not overlap writers in flight or pending merge.
			const launchWrites = writersToLaunch.flatMap((n) => n.writes);
			const inline = ready.filter((n) => n.tier === 0);
			const inlineNow = inline.filter(
				(n) => n.writes.length === 0 || !writeSetsOverlap(n.writes, [...busyWrites, ...launchWrites]),
			);
			deferred.push(...inline.filter((n) => !inlineNow.includes(n)));

			const toLaunch = [...subReadOnly, ...writersToLaunch];
			const worktreeIds = isolate ? writersToLaunch.map((n) => n.id) : [];

			if (toLaunch.length > 0) {
				const iso = worktreeIds.length > 0;
				for (const n of toLaunch) {
					const writer = n.writes.length > 0;
					wave.push({
						id: n.id,
						kind: writer ? "writer" : "read-only",
						agent: recommendedAgent(n.tier),
						...(writer ? { writes: n.writes } : {}),
						worktree: iso && writer,
						task: subagentTask(n, state),
					});
				}
				// pi-subagents accepts ONE subagent call per turn: a wave of several steps goes
				// through its built-in "parallel" workflow, which runs them together.
				const call =
					toLaunch.length === 1
						? {
								agent: recommendedAgent(toLaunch[0].tier),
								task: subagentTask(toLaunch[0], state),
								async: false,
								...(iso ? { worktree: true } : {}),
							}
						: {
								workflow: "parallel",
								async: false,
								...(iso ? { worktree: true } : {}),
								args: {
									tasks: toLaunch.map((n) => ({ agent: recommendedAgent(n.tier), task: subagentTask(n, state), label: n.id })),
								},
							};
				parts.push(
					toLaunch.length === 1
						? `Launch node ${toLaunch[0].id} (${toLaunch[0].label}) as a sub-agent with exactly this ONE call:`
						: `Launch nodes ${toLaunch.map((n) => n.id).join(", ")} IN PARALLEL with exactly this ONE subagent call (pi-subagents rejects a second subagent call in the same turn; its "parallel" workflow runs them together and returns their results in this order: ${toLaunch.map((n) => n.id).join(", ")}):`,
					"subagent(" + JSON.stringify(call, null, 2) + ")",
					iso
						? `Writers (${worktreeIds.join(", ")}) run in their own worktrees; each returns a patch to merge afterwards. Read-only nodes create no changes.`
						: writersToLaunch.length > 0
							? `Writer ${writersToLaunch.map((n) => n.id).join(", ")} works directly in the main checkout (no worktree, no merge step) — allowed to modify ONLY: ${writersToLaunch.flatMap((n) => n.writes).join(", ")}.`
							: `All of these are read-only: they must not modify files.`,
				);
			}

			if (inlineNow.length > 0) {
				parts.push(
					`Do inline yourself (tier 0): ${inlineNow.map((n) => `${n.id} (${n.label})`).join(", ")}. Call mark_node after each.` +
						(worktreeIds.length > 0 && inlineNow.some((n) => n.writes.length > 0)
							? ` Launch the worktree sub-agents BEFORE editing files inline — worktrees need a clean checkout.`
							: ""),
				);
			}

			if (deferred.length > 0) {
				parts.push(
					`Queued for a later wave (overlapping writes or waiting on isolation): ${deferred.map((n) => `${n.id} (${n.label})`).join(", ")}.`,
				);
			}

			if (toLaunch.length === 0 && inlineNow.length === 0 && running.length === 0 && unmerged.length === 0) {
				parts.push("No nodes are ready yet (waiting on dependencies).");
			}

			let event: DagEvent | undefined;
			if (toLaunch.length > 0 || inlineNow.length > 0) {
				// Also records inline nodes as started: their context begins here and must
				// survive compaction until mark_node (see findProtectedStartIndex).
				event = {
					planId: state.planId,
					kind: "dispatch",
					ids: toLaunch.map((n) => n.id),
					worktreeIds,
					...(inlineNow.length > 0 ? { inlineIds: inlineNow.map((n) => n.id) } : {}),
				};
				recordEvent(ctx, toolCallId, event);
				applyEvent(state, event);
				showWidget(ctx, state);
			}

			const ui: WaveUi = {
				launch: toLaunch.map((n) => n.id),
				worktree: worktreeIds.length > 0,
				inline: inlineNow.map((n) => n.id),
				running: running.map((n) => n.id),
				merge: unmerged.map((n) => n.id),
				queued: deferred.map((n) => n.id),
				...(warning ? { warning } : {}),
			};
			return {
				content: [{ type: "text" as const, text: parts.join("\n\n") }],
				details: { wave, ui, ...(event ? { pilotdagEvent: event } : {}) },
			};
		},
	});

	// ----- DAG-driven smart compaction at turn_end -----
	pi.on("turn_end", async (event, ctx) => {
		if (!pendingCompaction) return;
		if (event.outcome !== "completed") return; // keep pending; retry at next completed turn

		// Do not compact while sub-agents are in flight; their dispatch context must stay intact.
		const state = getState(ctx);
		if (state && state.dag.nodes.some((n) => state.status[n.id] === "running")) return;

		const config = loadConfig(ctx.cwd);
		// Completion-aware cut: forget finished steps (not old messages). Falls back
		// to the recency budget when there are fewer than two finished steps.
		const preferredCutIndex = state
			? (findCompletionCutIndex(event.context.contextEntries, state) ?? undefined)
			: undefined;
		// Never cut into the context of a step that has started but not finished.
		const protectedStart = state ? findProtectedStartIndex(event.context.contextEntries, state) : null;
		const plan = planCompaction(event.context.contextEntries, config.keepRecentTokens, {
			preferredCutIndex,
			...(protectedStart != null ? { maxCutIndex: protectedStart } : {}),
		});
		if (!plan) {
			pendingCompaction = null; // nothing worth compacting
			return;
		}
		const model = ctx.model;
		if (!model) {
			if (ctx.hasUI) ctx.ui.notify("pilotdag: no model selected; compaction skipped", "warning");
			return;
		}

		try {
			const result = await summarizeContext(ctx, plan, pendingCompaction.instructions);
			if (!result) {
				pendingCompaction = null;
				return;
			}
			pendingCompaction = null;
			if (ctx.hasUI) {
				ctx.ui.notify(
					`PilotDAG compacted (~${plan.totalTokens.toLocaleString()} tokens before) at a DAG compaction point — continuing`,
					"info",
				);
			}
			return {
				entries: [...event.entries, buildCompactionDraft(result.summary, plan.firstKeptEntryId, result.usage)],
				continue: true,
			};
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (ctx.hasUI) ctx.ui.notify(`pilotdag compaction failed: ${message}`, "error");
			return; // keep pending for retry
		}
	});

	// A settled run with a still-pending request will never compact; drop it.
	pi.on("agent_settled", (_event: unknown, ctx?: ExtensionContext) => {
		pendingCompaction = null;
		overlay = null;
		// A finished plan stays as a one-line summary until the run settles, then leaves the screen.
		if (ctx && lastState && progressOf(lastState).complete) {
			clearWidget(ctx);
			lastState = null;
		}
	});
}

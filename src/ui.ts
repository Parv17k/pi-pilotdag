/**
 * ui.ts — PilotDAG terminal UI (pure rendering, no Pi registration).
 *
 * Everything here turns a DagState into terminal lines for a given width:
 *   - widgetLines   compact / mini progress widget above the editor
 *   - graphLines    boxed, stage-by-stage DAG (plan result + full view)
 *   - detailLines   per-step details (summaries, files) for the full view
 *   - card helpers  one-glance tool result cards
 *
 * Rules: every line fits the width (measured with visibleWidth / truncateToWidth),
 * only single-width symbols are used (no emoji: their width differs per terminal),
 * and colors come from the active Pi theme through a small Styler interface.
 */

import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { DagNode, DagState } from "../extensions/pi-pilotdag";

// ---------------------------------------------------------------------------
// Styling
// ---------------------------------------------------------------------------

export type Tone = "accent" | "success" | "error" | "warning" | "muted" | "dim" | "toolTitle" | "text";

export interface Styler {
	fg(tone: Tone, text: string): string;
	bold(text: string): string;
}

/** No colors (tests, non-TUI). */
export const plainStyler: Styler = { fg: (_t, s) => s, bold: (s) => s };

/** Adapt a Pi theme object to the Styler interface. */
export function themeStyler(theme: {
	fg: (token: never, text: string) => string;
	bold: (text: string) => string;
}): Styler {
	return {
		fg: (tone, text) => (tone === "text" ? text : theme.fg(tone as never, text)),
		bold: (text) => theme.bold(text),
	};
}

// ---------------------------------------------------------------------------
// Node status (visual)
// ---------------------------------------------------------------------------

export type Vis = "done" | "running" | "merge" | "ready" | "waiting";

export const GLYPH: Record<Vis, string> = {
	done: "✓",
	running: "●",
	merge: "⇄",
	ready: "○",
	waiting: "·",
};

const TONE: Record<Vis, Tone> = {
	done: "success",
	running: "accent",
	merge: "warning",
	ready: "text",
	waiting: "dim",
};

const WORD: Record<Vis, string> = {
	done: "done",
	running: "running",
	merge: "needs merge",
	ready: "ready",
	waiting: "waiting",
};

const COMPACT_MARK = "◆";

function needsMergeUi(state: DagState, id: string): boolean {
	return state.status[id] === "done" && state.isolated?.[id] === true && state.merged?.[id] !== true;
}

export function nodeVis(state: DagState, node: DagNode): Vis {
	const st = state.status[node.id];
	if (st === "done") return needsMergeUi(state, node.id) ? "merge" : "done";
	if (st === "running") return "running";
	const depsOk = node.deps.every((d) => state.status[d] === "done" && !needsMergeUi(state, d));
	return depsOk ? "ready" : "waiting";
}

export interface Progress {
	total: number;
	done: number;
	running: number;
	merge: number;
	ready: number;
	complete: boolean;
}

export function progressOf(state: DagState): Progress {
	const vis = state.dag.nodes.map((n) => nodeVis(state, n));
	const count = (v: Vis) => vis.filter((x) => x === v).length;
	const total = state.dag.nodes.length;
	const done = count("done");
	return { total, done, running: count("running"), merge: count("merge"), ready: count("ready"), complete: total > 0 && done === total };
}

// ---------------------------------------------------------------------------
// Layout helpers
// ---------------------------------------------------------------------------

/** Group nodes into stages by longest dependency path (stage 0 = no deps). */
export function stagesOf(nodes: DagNode[]): DagNode[][] {
	const byId = new Map(nodes.map((n) => [n.id, n]));
	const depth = new Map<string, number>();
	const visit = (n: DagNode, guard: Set<string>): number => {
		const known = depth.get(n.id);
		if (known !== undefined) return known;
		if (guard.has(n.id)) return 0; // cycle guard (plans are validated acyclic)
		guard.add(n.id);
		let d = 0;
		for (const dep of n.deps) {
			const dn = byId.get(dep);
			if (dn) d = Math.max(d, visit(dn, guard) + 1);
		}
		guard.delete(n.id);
		depth.set(n.id, d);
		return d;
	};
	for (const n of nodes) visit(n, new Set());
	const stages: DagNode[][] = [];
	for (const n of nodes) {
		const d = depth.get(n.id) ?? 0;
		(stages[d] ||= []).push(n);
	}
	return stages.filter((s) => s && s.length > 0);
}

const fit = (line: string, width: number): string => truncateToWidth(line, Math.max(0, width), "…");
const pad = (text: string, width: number): string => {
	const t = fit(text, width);
	return t + " ".repeat(Math.max(0, width - visibleWidth(t)));
};

export function progressBar(s: Styler, p: Progress, width: number): string {
	const w = Math.max(4, width);
	const doneCells = p.total ? Math.round((p.done / p.total) * w) : 0;
	const activeCells = p.total ? Math.min(w - doneCells, Math.round(((p.running + p.merge) / p.total) * w)) : 0;
	const rest = Math.max(0, w - doneCells - activeCells);
	return (
		s.fg(p.complete ? "success" : "accent", "━".repeat(doneCells)) +
		s.fg("warning", "━".repeat(activeCells)) +
		s.fg("dim", "─".repeat(rest))
	);
}

function countsText(s: Styler, p: Progress): string {
	const parts = [s.bold(`${p.done}/${p.total}`) + s.fg("muted", " done")];
	if (p.running) parts.push(s.fg("accent", `${GLYPH.running} ${p.running} running`));
	if (p.merge) parts.push(s.fg("warning", `${GLYPH.merge} ${p.merge} to merge`));
	return parts.join(s.fg("dim", "  "));
}

function titleOf(state: DagState, max = 60): string {
	const t = state.dag.task.replace(/\s+/g, " ").trim();
	return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

// ---------------------------------------------------------------------------
// Widget (above the editor)
// ---------------------------------------------------------------------------

export type WidgetMode = "compact" | "mini" | "hidden";

function headerLine(s: Styler, state: DagState, width: number, hint: string): string {
	const p = progressOf(state);
	const brand = s.fg(p.complete ? "success" : "accent", s.bold(p.complete ? "✓ PilotDAG" : "◆ PilotDAG"));
	const pct = p.total ? Math.round((p.done / p.total) * 100) : 0;
	const counts = countsText(s, p);
	const right = hint ? s.fg("dim", hint) : "";
	const fixed = visibleWidth(brand) + visibleWidth(counts) + visibleWidth(right) + 10;
	const barW = Math.max(6, Math.min(24, width - fixed));
	const left = `${brand}  ${progressBar(s, p, barW)} ${s.fg("muted", `${pct}%`.padStart(4))}  ${counts}`;
	const gap = width - visibleWidth(left) - visibleWidth(right);
	return fit(gap >= 2 && right ? left + " ".repeat(gap) + right : left, width);
}

/** Stage pipeline "✓ recon ─▶ ● wc ● slug ○ rev ─▶ · cli", wrapped by stage. */
function pipelineLines(s: Styler, state: DagState, width: number, maxLines: number): string[] {
	const stages = stagesOf(state.dag.nodes);
	const arrow = s.fg("dim", " ─▶ ");
	const chunks = stages.map((stage) =>
		stage
			.map((n) => {
				const v = nodeVis(state, n);
				const name = v === "waiting" ? s.fg("dim", n.id) : v === "done" ? s.fg("muted", n.id) : s.bold(n.id);
				return s.fg(TONE[v], GLYPH[v]) + " " + name;
			})
			.join("  "),
	);
	const lines: string[] = [];
	let cur = "  ";
	for (let i = 0; i < chunks.length; i++) {
		const piece = (i > 0 ? arrow : "") + chunks[i];
		if (visibleWidth(cur) + visibleWidth(piece) > width && cur.trim().length > 0) {
			lines.push(cur);
			cur = "  " + s.fg("dim", "─▶ ") + chunks[i];
		} else {
			cur += piece;
		}
	}
	if (cur.trim()) lines.push(cur);
	if (lines.length > maxLines) {
		const kept = lines.slice(0, maxLines);
		kept[maxLines - 1] = fit(kept[maxLines - 1] + s.fg("dim", " …"), width);
		return kept.map((l) => fit(l, width));
	}
	return lines.map((l) => fit(l, width));
}

/** One short "what's happening" line. */
function activityLine(s: Styler, state: DagState, width: number): string | null {
	const by = (v: Vis) => state.dag.nodes.filter((n) => nodeVis(state, n) === v).map((n) => n.id);
	const running = by("running");
	const merge = by("merge");
	const ready = by("ready");
	const parts: string[] = [];
	if (running.length) parts.push(s.fg("accent", "running ") + running.join(", "));
	if (merge.length) parts.push(s.fg("warning", "merge ") + merge.join(", "));
	if (ready.length) parts.push(s.fg("muted", "next ") + ready.join(", "));
	if (parts.length === 0) return null;
	return fit("  " + s.fg("dim", "↳ ") + parts.join(s.fg("dim", "  ·  ")), width);
}

export function widgetLines(state: DagState, width: number, s: Styler, mode: WidgetMode, hint = "alt+m ▾  alt+g ⤢"): string[] {
	if (mode === "hidden" || width < 10) return [];
	const p = progressOf(state);
	if (mode === "mini" || p.complete) {
		// One line: header + stage glyphs.
		const stages = stagesOf(state.dag.nodes)
			.map((stage) => stage.map((n) => s.fg(TONE[nodeVis(state, n)], GLYPH[nodeVis(state, n)])).join(""))
			.join(s.fg("dim", "›"));
		const head = headerLine(s, state, Math.max(10, width - visibleWidth(stages) - 3), "");
		const line = `${head}  ${stages}`;
		const withHint = `${line}${" ".repeat(Math.max(2, width - visibleWidth(line) - visibleWidth(hint)))}${s.fg("dim", hint)}`;
		return [fit(visibleWidth(withHint) <= width ? withHint : line, width)];
	}
	const out = [headerLine(s, state, width, hint), ...pipelineLines(s, state, width, 2)];
	const act = activityLine(s, state, width);
	if (act) out.push(act);
	return out;
}

/** Footer status text (used when the widget is hidden). */
export function statusText(state: DagState, s: Styler): string {
	const p = progressOf(state);
	return p.complete
		? s.fg("success", `✓ PilotDAG ${p.done}/${p.total}`)
		: s.fg("accent", `◆ PilotDAG ${p.done}/${p.total}`) + (p.running ? s.fg("muted", ` · ${p.running} running`) : "");
}

// ---------------------------------------------------------------------------
// Boxed DAG graph
// ---------------------------------------------------------------------------

const TIER_NAME = ["inline", "delegate", "worker"];

function box(s: Styler, state: DagState, n: DagNode, inner: number, minLabelRows = 1): string[] {
	const v = nodeVis(state, n);
	const tone: Tone = v === "waiting" ? "dim" : v === "ready" ? "muted" : TONE[v];
	const b = (t: string) => s.fg(tone, t);
	const id = ` ${n.id} `;
	const mark = n.compactionPoint ? ` ${COMPACT_MARK} ` : "";
	const idPart = fit(id, Math.max(1, inner - visibleWidth(mark) - 1));
	const dashes = Math.max(0, inner - 1 - visibleWidth(idPart) - visibleWidth(mark));
	const top = b("╭─") + s.bold(s.fg(v === "waiting" ? "dim" : "text", idPart)) + b("─".repeat(dashes)) + s.fg("dim", mark) + b("╮");
	// Label wraps onto at most two lines (planner labels are short, but be safe).
	const textW = Math.max(4, inner - 3);
	let labelLines = wrapTextWithAnsi(n.label, textW);
	if (labelLines.length > 2) labelLines = [labelLines[0], fit(labelLines.slice(1).join(" "), textW)];
	const paint = (t: string) => (v === "waiting" ? s.fg("muted", t) : t);
	const labels = labelLines.map((l, i) => (i === 0 ? s.fg(TONE[v], GLYPH[v]) + " " : "  ") + paint(l));
	const meta = s.fg(v === "waiting" ? "dim" : TONE[v] === "text" ? "muted" : TONE[v], WORD[v]) + s.fg("dim", ` · ${TIER_NAME[n.tier] ?? "agent"}`);
	const row = (content: string) => b("│") + " " + pad(content, inner - 1) + b("│");
	while (labels.length < minLabelRows) labels.push("");
	return [top, ...labels.map(row), row(meta), b("╰" + "─".repeat(inner) + "╯")];
}

/**
 * Stage-by-stage DAG with one rounded box per step. Boxes in the same stage can
 * run in parallel. Falls back to a plain list when the terminal is very narrow.
 */
export function graphLines(state: DagState, width: number, s: Styler): string[] {
	const stages = stagesOf(state.dag.nodes);
	const out: string[] = [];
	if (width < 24) {
		for (const n of state.dag.nodes) {
			const v = nodeVis(state, n);
			out.push(fit(`${s.fg(TONE[v], GLYPH[v])} ${n.id} ${s.fg("muted", n.label)}`, width));
		}
		return out;
	}
	const indent = 2;
	const gap = 1;
	const avail = width - indent;
	// One box width for the whole graph, sized for the widest stage that fits.
	const widest = Math.max(...stages.map((st) => st.length));
	const perRowMax = Math.max(1, Math.min(widest, Math.floor((avail + gap) / (18 + gap))));
	const inner = Math.max(14, Math.min(32, Math.floor((avail + gap) / perRowMax) - gap - 2));
	const perRow = Math.max(1, Math.floor((avail + gap) / (inner + 2 + gap)));
	stages.forEach((stage, si) => {
		const deps = [...new Set(stage.flatMap((n) => n.deps))];
		const par = stage.length > 1 ? s.fg("accent", ` · ${stage.length} in parallel`) : "";
		const after = deps.length ? s.fg("dim", ` · after ${deps.join(", ")}`) : s.fg("dim", " · start");
		out.push(fit(" ".repeat(indent) + s.fg("muted", s.bold(`STAGE ${si + 1}`)) + par + after, width));
		for (let r = 0; r < stage.length; r += perRow) {
			const rowNodes = stage.slice(r, r + perRow);
			// Same height for every box in a row: pad label rows to the tallest label.
			const labelRows = Math.max(...rowNodes.map((n) => Math.min(2, wrapTextWithAnsi(n.label, Math.max(4, inner - 3)).length)));
			const tall = rowNodes.map((n) => box(s, state, n, inner, labelRows));
			const h = Math.max(...tall.map((bx) => bx.length));
			for (let line = 0; line < h; line++) {
				out.push(fit(" ".repeat(indent) + tall.map((bx) => bx[line]).join(" ".repeat(gap)), width));
			}
		}
		if (si < stages.length - 1) out.push(fit(" ".repeat(indent + 2) + s.fg("dim", "│"), width));
	});
	return out;
}

export function legendLine(s: Styler, width: number): string {
	const items: Array<[Vis, string]> = [
		["done", "done"],
		["running", "running"],
		["merge", "merge"],
		["ready", "ready"],
		["waiting", "waiting"],
	];
	const parts = items.map(([v, w]) => s.fg(TONE[v], GLYPH[v]) + s.fg("dim", ` ${w}`));
	parts.push(s.fg("dim", `${COMPACT_MARK} compaction point`));
	return fit("  " + parts.join("   "), width);
}

// ---------------------------------------------------------------------------
// Step details (full view)
// ---------------------------------------------------------------------------

export function detailLines(state: DagState, width: number, s: Styler): string[] {
	const out: string[] = [];
	const textW = Math.max(10, width - 6);
	for (const n of state.dag.nodes) {
		const v = nodeVis(state, n);
		out.push(
			fit(
				`  ${s.fg(TONE[v], GLYPH[v])} ${s.bold(n.id)}  ${n.label}  ${s.fg("dim", `${WORD[v]} · ${TIER_NAME[n.tier] ?? "agent"}`)}` +
					(n.compactionPoint ? s.fg("dim", `  ${COMPACT_MARK}`) : ""),
				width,
			),
		);
		const summary = state.summaries[n.id];
		if (summary) {
			for (const l of wrapTextWithAnsi(summary.replace(/\s+/g, " "), textW).slice(0, 4)) out.push(fit(`      ${s.fg("muted", l)}`, width));
		}
		if (n.writes.length) out.push(fit(`      ${s.fg("dim", "files: " + n.writes.join(", "))}`, width));
		if (n.deps.length) out.push(fit(`      ${s.fg("dim", "after: " + n.deps.join(", "))}`, width));
	}
	return out;
}

/** Everything the full view shows, top to bottom. */
export function fullViewLines(state: DagState, width: number, s: Styler): string[] {
	const p = progressOf(state);
	const barW = Math.max(10, Math.min(40, width - 30));
	return [
		fit(`  ${s.bold(titleOf(state, Math.max(10, width - 4)))}`, width),
		fit(`  ${progressBar(s, p, barW)}  ${countsText(s, p)}`, width),
		"",
		...graphLines(state, width, s),
		"",
		legendLine(s, width),
		"",
		fit("  " + s.fg("muted", s.bold("STEPS")), width),
		...detailLines(state, width, s),
	];
}

// ---------------------------------------------------------------------------
// Tool result cards
// ---------------------------------------------------------------------------

export function planCardLines(state: DagState, width: number, s: Styler, phase: "approval" | "approved" | "rejected"): string[] {
	const stages = stagesOf(state.dag.nodes);
	const maxPar = Math.max(...stages.map((st) => st.length), 1);
	const head =
		phase === "approval"
			? s.fg("warning", s.bold("◆ Plan ready — waiting for your approval"))
			: phase === "approved"
				? s.fg("success", s.bold("✓ Plan approved"))
				: s.fg("error", s.bold("✗ Plan not approved"));
	const facts = s.fg("muted", `  ${state.dag.nodes.length} steps · ${stages.length} stages · up to ${maxPar} in parallel`);
	return [
		fit(head + facts, width),
		fit(`  ${s.fg("dim", titleOf(state, Math.max(10, width - 4)))}`, width),
		"",
		...graphLines(state, width, s),
		legendLine(s, width),
	];
}

/** Short one-line progress for result cards. */
export function miniProgress(state: DagState, s: Styler, barW = 12): string {
	const p = progressOf(state);
	return `${progressBar(s, p, barW)} ${s.fg("muted", `${p.done}/${p.total}`)}`;
}

export interface WaveUi {
	launch: string[];
	worktree: boolean;
	inline: string[];
	running: string[];
	merge: string[];
	queued: string[];
	warning?: string;
	complete?: boolean;
}

export function waveCardLines(ui: WaveUi, width: number, s: Styler): string[] {
	if (ui.complete) return [fit(s.fg("success", s.bold("✓ All steps complete")), width)];
	const row = (glyph: string, tone: Tone, label: string, ids: string[], note = "") =>
		fit(`${s.fg(tone, glyph)} ${s.fg(tone, label.padEnd(9))}${ids.map((id) => s.bold(id)).join(s.fg("dim", " · "))}${note ? s.fg("dim", "  " + note) : ""}`, width);
	const out: string[] = [];
	if (ui.launch.length)
		out.push(row("▶", "accent", "launch", ui.launch, `${ui.launch.length} sub-agent${ui.launch.length > 1 ? "s in parallel" : ""}${ui.worktree ? " · worktrees" : ""}`));
	if (ui.inline.length) out.push(row("✎", "text", "inline", ui.inline, "main agent"));
	if (ui.running.length) out.push(row("●", "accent", "running", ui.running));
	if (ui.merge.length) out.push(row("⇄", "warning", "merge", ui.merge, "apply patch → commit → mark_merged"));
	if (ui.queued.length) out.push(row("◌", "muted", "queued", ui.queued));
	if (ui.warning) out.push(fit(s.fg("warning", "⚠ " + ui.warning), width));
	if (out.length === 0) out.push(fit(s.fg("muted", "· waiting on dependencies"), width));
	return out;
}

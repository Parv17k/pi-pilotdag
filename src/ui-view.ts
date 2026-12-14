/**
 * ui-view.ts — scrollable full-screen PilotDAG view (overlay).
 *
 * Opened with /dag or by clicking the widget. Shows the DAG, progress and every
 * step's summary. Scroll with ↑/↓ (or j/k), PgUp/PgDn, g/G, the mouse wheel, or by
 * dragging; m cycles the widget size; Esc / q / Enter closes. Updates live.
 */

import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { DagState } from "../extensions/pi-pilotdag";
import { fullViewLines, themeStyler, type Styler } from "./ui";

interface KeyMatcher {
	matches(data: string, id: string): boolean;
}

export interface FullViewDeps {
	getState: () => DagState | null;
	rows: () => number;
	theme: Parameters<typeof themeStyler>[0];
	keybindings: KeyMatcher;
	requestRender: () => void;
	done: () => void;
	/** Cycle the widget size (compact → mini → hidden); returns the new mode name. */
	cycleWidget?: () => string;
}

export class FullView {
	capturesViewportInput = true;
	private scroll = 0;
	private lastViewport = 10;
	private lastTotal = 0;
	private dragY: number | null = null;
	private widgetNote = "";
	private readonly s: Styler;

	constructor(private readonly deps: FullViewDeps) {
		this.s = themeStyler(deps.theme);
	}

	/** Called when the plan state changes while the view is open. */
	refresh(): void {
		this.deps.requestRender();
	}

	invalidate(): void {}

	private scrollBy(delta: number): void {
		const max = Math.max(0, this.lastTotal - this.lastViewport);
		const next = Math.max(0, Math.min(max, this.scroll + delta));
		if (next !== this.scroll) {
			this.scroll = next;
			this.deps.requestRender();
		}
	}

	handleInput(data: string): void {
		const k = this.deps.keybindings;
		const page = Math.max(1, this.lastViewport - 2);
		if (k.matches(data, "tui.select.cancel") || k.matches(data, "tui.select.confirm") || data === "q") {
			this.deps.done();
			return;
		}
		if (k.matches(data, "tui.select.up") || data === "k") this.scrollBy(-1);
		else if (k.matches(data, "tui.select.down") || data === "j") this.scrollBy(1);
		else if (k.matches(data, "tui.select.pageUp") || data === "u" || data === "b") this.scrollBy(-page);
		else if (k.matches(data, "tui.select.pageDown") || data === "d" || data === " ") this.scrollBy(page);
		else if (data === "m" && this.deps.cycleWidget) {
			this.widgetNote = `widget: ${this.deps.cycleWidget()}`;
			this.deps.requestRender();
		} else if (data === "g") this.scrollBy(-Infinity);
		else if (data === "G") this.scrollBy(Infinity);
	}

	handleMouse(event: { type: string; y: number; wheelDelta?: number }): { handled?: boolean; capture?: boolean } | undefined {
		if (event.type === "wheel") {
			this.scrollBy((event.wheelDelta ?? 0) * 2);
			return { handled: true };
		}
		if (event.type === "press") {
			this.dragY = event.y;
			return { capture: true };
		}
		if (event.type === "drag" && this.dragY !== null) {
			const dy = event.y - this.dragY;
			this.dragY = event.y;
			this.scrollBy(-dy);
			return { handled: true };
		}
		if (event.type === "release") {
			this.dragY = null;
			return { handled: true };
		}
		return undefined;
	}

	render(width: number): string[] {
		const s = this.s;
		const w = Math.max(20, width);
		const inner = w - 4; // "│ " + content + " │" (the last column holds the scrollbar)
		const state = this.deps.getState();
		const content = state ? fullViewLines(state, inner, s) : ["  No active PilotDAG plan."];
		const viewport = Math.max(5, Math.floor(this.deps.rows() * 0.85) - 4);
		this.lastViewport = viewport;
		this.lastTotal = content.length;
		const max = Math.max(0, content.length - viewport);
		if (this.scroll > max) this.scroll = max;

		const visible = content.slice(this.scroll, this.scroll + viewport);
		while (visible.length < Math.min(viewport, content.length)) visible.push("");

		// Scrollbar thumb.
		const scrollable = content.length > viewport;
		const thumbH = scrollable ? Math.max(1, Math.round((viewport / content.length) * visible.length)) : 0;
		const thumbTop = scrollable ? Math.round((this.scroll / Math.max(1, max)) * (visible.length - thumbH)) : 0;

		const border = (t: string) => s.fg("accent", t);
		const title = s.bold(" PilotDAG ");
		const topFill = Math.max(0, w - 3 - visibleWidth(title));
		const lines = [border("╭─") + s.fg("accent", title) + border("─".repeat(topFill) + "╮")];
		visible.forEach((line, i) => {
			const body = truncateToWidth(line, inner, "…");
			const padded = body + " ".repeat(Math.max(0, inner - visibleWidth(body)));
			const bar = scrollable ? (i >= thumbTop && i < thumbTop + thumbH ? s.fg("accent", "┃") : s.fg("dim", "│")) : border("│");
			lines.push(border("│") + " " + padded + " " + bar);
		});
		const pos = scrollable ? `${this.scroll + 1}–${Math.min(content.length, this.scroll + viewport)} of ${content.length}` : "";
		const hint = `↑↓ · wheel · drag to scroll · m widget size${this.widgetNote ? ` (${this.widgetNote})` : ""} · esc close`;
		const footer = truncateToWidth(` ${hint}${pos ? "   " + pos : ""} `, Math.max(0, w - 4), "…");
		lines.push(border("╰─") + s.fg("dim", footer) + border("─".repeat(Math.max(0, w - 3 - visibleWidth(footer))) + "╯"));
		return lines.map((l) => truncateToWidth(l, w));
	}
}

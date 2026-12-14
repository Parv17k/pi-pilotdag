/**
 * smoke.mjs — runtime load + flow test for the pi-pilotdag extensions.
 * Loads both extensions via jiti (as Pi does), registers them against a mock
 * ExtensionAPI, then exercises plan_task → mark_node with a mocked model so the
 * DAG parse / mermaid render / state reconstruction / confirm gate are all
 * validated without a live LLM. Run: node test/smoke.mjs
 */
import { execFileSync as execFileSyncForJiti } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Package root = parent of this test folder (no machine-specific paths).
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

/** Find jiti (the loader Pi uses): $PILOTDAG_JITI, a local install, Pi's own copy, or a global Pi. */
function resolveJiti() {
	const candidates = [];
	if (process.env.PILOTDAG_JITI) candidates.push(process.env.PILOTDAG_JITI);
	const req = createRequire(join(ROOT, "package.json"));
	try {
		candidates.push(join(dirname(req.resolve("jiti/package.json")), "lib", "jiti.mjs"));
	} catch {}
	try {
		const piDir = dirname(req.resolve("@earendil-works/pi-coding-agent/package.json"));
		candidates.push(join(piDir, "node_modules", "jiti", "lib", "jiti.mjs"));
	} catch {}
	try {
		const globalRoot = execFileSyncForJiti("npm", ["root", "-g"], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
		candidates.push(join(globalRoot, "@earendil-works", "pi-coding-agent", "node_modules", "jiti", "lib", "jiti.mjs"));
	} catch {}
	const found = candidates.find((c) => existsSync(c));
	if (!found) {
		console.error("Could not find jiti. Install Pi (npm i -g @earendil-works/pi-coding-agent) or set PILOTDAG_JITI.");
		process.exit(2);
	}
	return found;
}
const { createJiti } = await import(pathToFileURL(resolveJiti()).href);
const jiti = createJiti(`${ROOT}/package.json`, { interopDefault: true });

let failures = 0;
const check = (name, cond, extra = "") => {
	if (cond) console.log(`  ✓ ${name}`);
	else {
		console.log(`  ✗ ${name} ${extra}`);
		failures++;
	}
};

// ---- mock ExtensionAPI ----
function mockPi() {
	const tools = {};
	const handlers = {};
	return {
		tools,
		handlers,
		registerTool: (t) => {
			tools[t.name] = t;
		},
		on: (event, handler) => {
			(handlers[event] ||= []).push(handler);
		},
	};
}

// ---- mock ExtensionContext ----
const CANNED_DAG = {
	nodes: [
		{ id: "G", label: "Groceries", deps: [], tier: 0, writes: [], compactionPoint: true, survives: "groceries acquired" },
		{ id: "C", label: "Menu?", deps: ["G"], tier: 0, writes: [], compactionPoint: true, survives: "menu = butter chicken" },
		{ id: "P", label: "Cook", deps: ["G", "C"], tier: 1, writes: ["dishes/main.md"], compactionPoint: true, survives: "dish ready" },
		{ id: "R", label: "Drinks", deps: ["G"], tier: 1, writes: ["dishes/drinks.md"], compactionPoint: true, survives: "2 drinks ready" },
		{ id: "T", label: "Clean", deps: ["P", "R"], tier: 0, writes: ["dining/table.md"], compactionPoint: false, survives: "" },
	],
};

// Default cwd: a fresh non-git folder, so results do not depend on the repo state of this checkout.
const DEFAULT_CWD = mkdtempSync(join(tmpdir(), "pilotdag-cwd-"));
function mockCtx({ branch = [], percent = 10, cwd = DEFAULT_CWD } = {}) {
	return {
		model: { id: "test/model" },
		modelRegistry: {
			complete: async () => ({
				content: [{ type: "text", text: "```json\n" + JSON.stringify(CANNED_DAG) + "\n```" }],
				usage: {},
			}),
		},
		hasUI: true,
		ui: {
			select: async () => "▶ Proceed",
			input: async () => "",
			notify: () => {},
			setWidget: () => {},
		},
		cwd,
		getContextUsage: () => ({ tokens: percent * 10, contextWindow: 1000, percent }),
		sessionManager: { getBranch: () => branch },
		signal: undefined,
	};
}

// Build a branch entry carrying a crafted DagState (for conflict-aware tests).
function stateEntry(nodes, status = {}, summaries = {}, isolated = {}) {
	const dag = { task: "test", nodes, createdAt: Date.now() };
	const st = {
		planId: "test-plan",
		isolated,
		merged: {},
		dag,
		status: Object.fromEntries(nodes.map((n) => [n.id, status[n.id] || "pending"])),
		summaries,
		approved: true,
		updatedAt: Date.now(),
	};
	return { type: "message", message: { role: "toolResult", toolName: "plan_task", details: { pilotdag: st } } };
}

// A persisted tool-result entry (as Pi appends after a tool batch).
function resultEntry(toolName, toolCallId, details) {
	return { type: "message", id: `entry-${toolCallId}`, message: { role: "toolResult", toolName, toolCallId, details } };
}

const mkNode = (id, writes, tier = 1) => ({
	id,
	label: id,
	deps: [],
	tier,
	agent: tier === 0 ? "main" : "delegate",
	writes,
	compactionPoint: false,
	survives: "",
});

// ---- load extensions ----
console.log("== loading extensions via jiti ==");
const dagMod = await jiti.import(`${ROOT}/extensions/pi-pilotdag.ts`);
const compactMod = await jiti.import(`${ROOT}/extensions/compact-context.ts`);
check("pi-pilotdag default export is a function", typeof dagMod.default === "function");
check("compact-context default export is a function", typeof compactMod.default === "function");

// ---- register ----
console.log("== pi-pilotdag registration ==");
const dagPi = mockPi();
dagMod.default(dagPi);
check("registers plan_task", !!dagPi.tools.plan_task);
check("registers mark_node", !!dagPi.tools.mark_node);
check("registers pilotdag_status", !!dagPi.tools.pilotdag_status);
check("registers mark_merged", !!dagPi.tools.mark_merged);
check("does NOT register compact_context (owned by sibling ext)", !dagPi.tools.compact_context);
check("has turn_end handler", (dagPi.handlers.turn_end || []).length === 1);
check("has agent_settled handler", (dagPi.handlers.agent_settled || []).length === 1);
// End-of-run reset: clears the in-flight overlay (tests below reuse one branch for unrelated scenarios).
const settle = () => dagPi.handlers.agent_settled.forEach((h) => h());

console.log("== compact-context registration ==");
const cmpPi = mockPi();
compactMod.default(cmpPi);
check("registers compact_context", !!cmpPi.tools.compact_context);
check("has turn_end handler", (cmpPi.handlers.turn_end || []).length === 1);

// ---- exercise plan_task ----
console.log("== plan_task flow (mocked model) ==");
const ctx = mockCtx();
const planResult = await dagPi.tools.plan_task.execute("call1", { task: "Prepare a meal for my wife" }, undefined, undefined, ctx);
const planState = planResult.details?.pilotdag;
check("plan_task returned details.pilotdag", !!planState);
check("DAG has 5 nodes", planState?.dag?.nodes?.length === 5);
check("DAG approved after Proceed", planState?.approved === true);
const text = planResult.content?.[0]?.text || "";
check("result contains a stage outline", text.includes("Stage 1:"));
check("outline shows parallel stages", text.includes("(parallel)"));
check("outline marks compaction points", text.includes("💾"));
check("result contains a detail table", text.includes("| Node |"));
check("tier-1 node mapped to delegate agent", planState?.dag?.nodes?.find((n) => n.id === "P")?.agent === "delegate");
check("deps preserved (P depends on G,C)", JSON.stringify(planState?.dag?.nodes?.find((n) => n.id === "P")?.deps) === JSON.stringify(["G", "C"]));

// ---- exercise mark_node ----
console.log("== mark_node flow ==");
const planEntry = {
	type: "message",
	message: { role: "toolResult", toolName: "plan_task", details: { pilotdag: planState } },
};
// mark G done (a compaction point) with low context -> no compaction scheduled
const ctxG = mockCtx({ branch: [planEntry], percent: 10 });
const gResult = await dagPi.tools.mark_node.execute("call2", { id: "G", summary: "groceries acquired" }, undefined, undefined, ctxG);
const gState = gResult.details?.pilotdag;
check("mark_node updated state", gState?.status?.G === "done");
check("mark_node recorded summary", gState?.summaries?.G === "groceries acquired");
check("low context -> next nodes offered", (gResult.content?.[0]?.text || "").includes("Next:"));

// mark a compaction point with HIGH context -> compaction should be scheduled
const ctxHigh = mockCtx({ branch: [planEntry], percent: 90 });
const hResult = await dagPi.tools.mark_node.execute("call3", { id: "C", summary: "menu = butter chicken" }, undefined, undefined, ctxHigh);
check("high context at 💾 node -> compaction note", (hResult.content?.[0]?.text || "").includes("compaction point reached"));

// unknown node
const uResult = await dagPi.tools.mark_node.execute("call4", { id: "ZZZ", summary: "x" }, undefined, undefined, mockCtx({ branch: [planEntry] }));
check("unknown node id -> graceful error", (uResult.content?.[0]?.text || "").includes("Unknown node id"));

// no plan
const nResult = await dagPi.tools.mark_node.execute("call5", { id: "G", summary: "x" }, undefined, undefined, mockCtx({ branch: [] }));
check("no active plan -> graceful message", (nResult.content?.[0]?.text || "").includes("No active PilotDAG plan"));

// ---- pilotdag_status ----
console.log("== pilotdag_status ==");
const sResult = await dagPi.tools.pilotdag_status.execute("call6", {}, undefined, undefined, mockCtx({ branch: [planEntry] }));
const sJson = JSON.parse(sResult.content?.[0]?.text || "{}");
check("status returns JSON with progress", !!sJson.progress);
check("status lists next nodes", Array.isArray(sJson.next));

// ---- next_wave (multi-agent orchestration) ----
console.log("== next_wave (multi-agent) ==");
settle();
check("next_wave tool registered", !!dagPi.tools.next_wave);

// initial wave: G and D are ready (both tier 0) -> inline, no sub-agent lanes
const w0 = await dagPi.tools.next_wave.execute("w0", {}, undefined, undefined, mockCtx({ branch: [planEntry] }));
const w0Text = w0.content?.[0]?.text || "";
check("initial wave lists tier-0 inline nodes", w0Text.includes("inline") && w0Text.includes("G"));
check("initial wave has no sub-agent lanes (G,D are tier 0)", (w0.details?.wave || []).length === 0);

// mark G done; R (tier 1, deps [G]) becomes ready -> a delegate lane
const waveBaseState = (
	await dagPi.tools.mark_node.execute("w1a", { id: "G", summary: "groceries acquired" }, undefined, undefined, mockCtx({ branch: [planEntry] }))
).details?.pilotdag;
const branchAfterG = [
	planEntry,
	{ type: "message", message: { role: "toolResult", toolName: "mark_node", details: { pilotdag: waveBaseState } } },
];
const w1 = await dagPi.tools.next_wave.execute("w1", {}, undefined, undefined, mockCtx({ branch: branchAfterG }));
const w1Text = w1.content?.[0]?.text || "";
const w1Wave = w1.details?.wave || [];
const rLane = w1Wave.find((w) => w.id === "R");
check("after G: R becomes a sub-agent lane", !!rLane);
check("R lane recommends the delegate agent", rLane?.agent === "delegate");
check("lane task carries dependency context", (rLane?.task || "").includes("groceries acquired"));
check("next_wave gives exactly one subagent call", (w1Text.match(/subagent\(/g) || []).length === 1);

// ---- v1.6: conflict-aware write-set scheduling ----
console.log("== v1.6 write-set scheduling ==");

// writes parsed from the planner JSON
const rNode = planState?.dag?.nodes?.find((n) => n.id === "R");
check("planner parses the writes field", Array.isArray(rNode?.writes) && rNode.writes.includes("dishes/drinks.md"));

// unit: partitionWaves (exported from the extension module)
const pw = dagMod.partitionWaves;
check("partitionWaves is exported", typeof pw === "function");
if (typeof pw === "function") {
	let p1 = pw([mkNode("A", ["src/a.ts"]), mkNode("B", ["src/b.ts"])]);
	check("disjoint writers share one lane", p1.writeLanes.length === 1 && p1.writeLanes[0].length === 2);
	let p2 = pw([mkNode("A", ["src/a.ts"]), mkNode("B", ["src/a.ts"])]);
	check("identical writes -> separate lanes", p2.writeLanes.length === 2);
	let p3 = pw([mkNode("A", ["src/"]), mkNode("B", ["src/a.ts"])]);
	check("directory containment counts as overlap", p3.writeLanes.length === 2);
	let p4 = pw([mkNode("A", []), mkNode("B", ["x.ts"])]);
	check("read-only node separated from writers", p4.readOnly.length === 1 && p4.readOnly[0].id === "A" && p4.writeLanes.length === 1);
	let p5 = pw([mkNode("A", ["src/*.ts"]), mkNode("B", ["src/b.ts"])]);
	check("glob overlap detected", p5.writeLanes.length === 2);
	let p6 = pw([mkNode("A", ["src/a.ts"]), mkNode("B", ["src/b.ts"]), mkNode("C", ["src/a.ts"])]);
	check("greedy: A+C overlap, B joins A's lane, C needs a new lane", p6.writeLanes.length === 2);
}

// integration: two disjoint writers + a read-only node, inside a git repo
const fs = await import("node:fs");
const os = await import("node:os");
const pathmod = await import("node:path");
const { execFileSync } = await import("node:child_process");
const gitTmp = fs.mkdtempSync(pathmod.join(os.tmpdir(), "pilotdag-git-"));
const git = (...args) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: gitTmp, stdio: "ignore" });
git("init", "-q");
git("commit", "-q", "--allow-empty", "-m", "init");
const twoWritersEntry = stateEntry([mkNode("A", ["src/a.ts"]), mkNode("B", ["src/b.ts"]), mkNode("RO", [], 1)]);
const wGit = await dagPi.tools.next_wave.execute("wg", {}, undefined, undefined, mockCtx({ branch: [twoWritersEntry], cwd: gitTmp }));
const wGitText = wGit.content?.[0]?.text || "";
check("several writers -> worktrees", wGitText.includes('"worktree": true'));
check("whole wave in ONE parallel workflow call", wGitText.includes('"workflow": "parallel"') && (wGitText.match(/subagent\(/g) || []).length === 1);
check("parallel call lists every node (A, B, RO)", ["A", "B", "RO"].every((id) => wGitText.includes(`"label": "${id}"`)));
check("read-only node is not isolated", wGit.details?.wave?.find((w) => w.id === "RO")?.worktree === false);

// non-git -> sequential warning (fresh run: the git call above already dispatched these nodes)
settle();
const nonGitTmp = fs.mkdtempSync(pathmod.join(os.tmpdir(), "pilotdag-nogit-"));
const wNoGit = await dagPi.tools.next_wave.execute("wng", {}, undefined, undefined, mockCtx({ branch: [twoWritersEntry], cwd: nonGitTmp }));
check("non-git -> sequential warning", (wNoGit.content?.[0]?.text || "").includes("Not a git repo"));

// merge checkpoint: only for a done writer that ran in a worktree
const mergeNodes = [
	{ id: "W", label: "Write", deps: [], tier: 1, agent: "delegate", writes: ["f.ts"], compactionPoint: false, survives: "" },
	{ id: "D", label: "Downstream", deps: ["W"], tier: 0, agent: "main", writes: [], compactionPoint: false, survives: "" },
];
const mergeEntry = stateEntry(mergeNodes, { W: "done" }, { W: "wrote f.ts" }, { W: true });
const wMerge = await dagPi.tools.next_wave.execute("wm", {}, undefined, undefined, mockCtx({ branch: [mergeEntry] }));
const wMergeText = wMerge.content?.[0]?.text || "";
check("merge checkpoint shown for worktree writer", wMergeText.includes("MERGE CHECKPOINT"));
check("merge checkpoint says patch, not git merge", wMergeText.includes("patch") && !wMergeText.includes("git merge"));
check("dependent D blocked until merged", !wMergeText.includes("Do inline yourself"));
const noIsoEntry = stateEntry(mergeNodes, { W: "done" }, { W: "wrote f.ts" });
const wNoIso = await dagPi.tools.next_wave.execute("wni", {}, undefined, undefined, mockCtx({ branch: [noIsoEntry] }));
check("no merge checkpoint for a non-worktree writer", !(wNoIso.content?.[0]?.text || "").includes("MERGE CHECKPOINT"));
const mm = await dagPi.tools.mark_merged.execute("mm1", { ids: ["W"] }, undefined, undefined, mockCtx({ branch: [mergeEntry] }));
check("mark_merged records a merged event", mm.details?.pilotdagEvent?.kind === "merged");
const afterMerge = [mergeEntry, resultEntry("mark_merged", "mm1", mm.details)];
const wAfter = await dagPi.tools.next_wave.execute("wa", {}, undefined, undefined, mockCtx({ branch: afterMerge }));
check("after mark_merged, D is offered inline", (wAfter.content?.[0]?.text || "").includes("D (Downstream)"));

// ---- v1.7 regression tests (review findings) ----
console.log("== v1.7 regressions ==");
settle();
const raceNodes = [mkNode("A", [], 1), mkNode("B", [], 1), { ...mkNode("C", [], 0), deps: ["A", "B"] }];
const raceBranch = [stateEntry(raceNodes)];
// (1) two mark_node calls in one parallel batch must not overwrite each other
const [ra, rb] = await Promise.all([
	dagPi.tools.mark_node.execute("ra", { id: "A", summary: "a" }, undefined, undefined, mockCtx({ branch: raceBranch })),
	dagPi.tools.mark_node.execute("rb", { id: "B", summary: "b" }, undefined, undefined, mockCtx({ branch: raceBranch })),
]);
check("parallel batch: second call sees the first", rb.details?.pilotdag?.status?.A === "done" && rb.details?.pilotdag?.status?.B === "done");
// after the batch is persisted (head changes), the fold from the branch keeps both
const persisted = [...raceBranch, resultEntry("mark_node", "ra", ra.details), resultEntry("mark_node", "rb", rb.details)];
const stP = JSON.parse((await dagPi.tools.pilotdag_status.execute("sp", {}, undefined, undefined, mockCtx({ branch: persisted }))).content[0].text);
check("persisted fold keeps both A and B done", stP.status.A === "done" && stP.status.B === "done");
check("C is next after A and B", JSON.stringify(stP.next) === JSON.stringify(["C"]));
// (2) next_wave must not hand out the same node twice
settle();
const dispBranch = [stateEntry([mkNode("A", [], 1), mkNode("B", [], 1)])];
const d1 = await dagPi.tools.next_wave.execute("d1", {}, undefined, undefined, mockCtx({ branch: dispBranch }));
const dispPersisted = [...dispBranch, resultEntry("next_wave", "d1", d1.details)];
const d2 = await dagPi.tools.next_wave.execute("d2", {}, undefined, undefined, mockCtx({ branch: dispPersisted }));
check("first wave dispatches A and B", (d1.details?.wave || []).map((w) => w.id).join() === "A,B");
check("second wave dispatches nothing", (d2.details?.wave || []).length === 0);
check("second wave lists them as in flight", (d2.content?.[0]?.text || "").includes("In flight"));
// failed outcome returns the node to pending
const fA = await dagPi.tools.mark_node.execute("fA", { id: "A", summary: "crashed", outcome: "failed" }, undefined, undefined, mockCtx({ branch: dispPersisted }));
const d3 = await dagPi.tools.next_wave.execute("d3", {}, undefined, undefined, mockCtx({ branch: [...dispPersisted, resultEntry("mark_node", "fA", fA.details)] }));
check("failed node is offered again", (d3.details?.wave || []).map((w) => w.id).join() === "A");
// (3) task prompt carries goal, node prompt, and file rule
settle();
const promptNode = { ...mkNode("P", ["src/p.ts"], 1), prompt: "Implement the parser in src/p.ts" };
const pw1 = await dagPi.tools.next_wave.execute("pw1", {}, undefined, undefined, mockCtx({ branch: [stateEntry([promptNode])] }));
const pTask = pw1.details?.wave?.[0]?.task || "";
check("task includes overall goal", pTask.includes("Overall goal: test"));
check("task includes node prompt", pTask.includes("Implement the parser"));
check("task includes write rule", pTask.includes("only create or modify these paths: src/p.ts"));
const roTask = (await dagPi.tools.next_wave.execute("pw2", {}, undefined, undefined, mockCtx({ branch: [stateEntry([mkNode("Q", [], 1)])] }))).details?.wave?.[0]?.task || "";
check("read-only task forbids writes", roTask.includes("read-only step"));
// (4) tier-0 writer stays inline, never a sub-agent with agent "main"
settle();
const t0 = await dagPi.tools.next_wave.execute("t0", {}, undefined, undefined, mockCtx({ branch: [stateEntry([mkNode("X", ["src/x.ts"], 0)])], cwd: gitTmp }));
check("tier-0 writer not dispatched", (t0.details?.wave || []).length === 0);
check("tier-0 writer done inline", (t0.content?.[0]?.text || "").includes("Do inline yourself"));
// (5) dirty checkout blocks worktree writers
settle();
fs.writeFileSync(pathmod.join(gitTmp, "dirty.txt"), "x");
const dirty = await dagPi.tools.next_wave.execute("dy", {}, undefined, undefined, mockCtx({ branch: [stateEntry([mkNode("A", ["src/a.ts"])])], cwd: gitTmp }));
check("dirty checkout: a lone writer still runs (main checkout)", (dirty.details?.wave || []).map((w) => w.id).join() === "A" && dirty.details?.wave?.[0]?.worktree === false);
settle();
const dirty2 = await dagPi.tools.next_wave.execute("dy2", {}, undefined, undefined, mockCtx({ branch: [stateEntry([mkNode("A", ["src/a.ts"]), mkNode("B", ["src/b.ts"])])], cwd: gitTmp }));
check("dirty checkout: parallel writers run one at a time", (dirty2.details?.wave || []).length === 1 && (dirty2.content?.[0]?.text || "").includes("uncommitted changes"));
check("lone/serial writer gets a single direct call", (dirty2.content?.[0]?.text || "").includes('"agent"') && !(dirty2.content?.[0]?.text || "").includes('"workflow"'));
fs.unlinkSync(pathmod.join(gitTmp, "dirty.txt"));
// mark_node rejects a node whose deps are not done
const early = await dagPi.tools.mark_node.execute("e1", { id: "C", summary: "x" }, undefined, undefined, mockCtx({ branch: raceBranch }));
check("mark_node rejects unfinished deps", early.details?.error === "deps-not-done");
// events from another plan are ignored
const otherPlan = { ...stateEntry(raceNodes), message: { ...stateEntry(raceNodes).message } };
otherPlan.message.details.pilotdag.planId = "other";
const stalePersisted = [otherPlan, resultEntry("mark_node", "ra", ra.details)];
const stS = JSON.parse((await dagPi.tools.pilotdag_status.execute("ss", {}, undefined, undefined, mockCtx({ branch: stalePersisted }))).content[0].text);
check("events from an old plan are ignored", stS.status.A === "pending");
settle();

// ---- v1.8: completion-aware forgetting (cut by step-finished, not by age) ----
console.log("== v1.8 completion-aware forgetting ==");
const engine = await jiti.import(`${ROOT}/src/compaction-engine.ts`);
const PLAN_ID = "testplan";
const NOW = Date.now();
const WORK = "x".repeat(10_000); // large so a recency cut lands far from the step boundary

function workEntry(i) {
	return {
		sourceEntry: { type: "message", id: `m${i}` },
		messages: [{ role: "assistant", content: [{ type: "text", text: WORK }], timestamp: NOW }],
	};
}
function doneEventEntry(i, nodeId) {
	const toolResult = {
		role: "toolResult",
		toolCallId: `tc${i}`,
		toolName: "mark_node",
		content: [{ type: "text", text: `node ${nodeId} done` }],
		details: { pilotdagEvent: { planId: PLAN_ID, kind: "done", id: nodeId, summary: "s" } },
		isError: false,
		timestamp: NOW,
	};
	return { sourceEntry: { type: "message", id: `d${i}`, message: toolResult }, messages: [toolResult] };
}
const fakeState = {
	planId: PLAN_ID,
	dag: { task: "t", nodes: [], createdAt: 0 },
	status: {},
	summaries: {},
	isolated: {},
	merged: {},
	approved: true,
	updatedAt: 0,
};

// Session: A's work (0-4), done A (5), B's work (6-9), done B (10), C active (11-14).
const ce = [
	workEntry(0), workEntry(1), workEntry(2), workEntry(3), workEntry(4),
	doneEventEntry(5, "A"),
	workEntry(6), workEntry(7), workEntry(8), workEntry(9),
	doneEventEntry(10, "B"),
	workEntry(11), workEntry(12), workEntry(13), workEntry(14),
];

// done events at [5,10] -> keep most recent finished step (B) + active (C) -> cut at 6.
const cut = dagMod.findCompletionCutIndex(ce, fakeState);
check("findCompletionCutIndex returns the superseded-step boundary", cut === 6);

// The engine cuts AT that boundary when it is supplied.
const planCA = engine.planCompaction(ce, 1000, { preferredCutIndex: cut });
check("completion-aware plan cuts at the step boundary (m6)", planCA?.firstKeptEntryId === "m6");
check("completion-aware evicts the superseded step (A)", planCA?.messagesToSummarize.some((m) => m.content?.[0]?.text === WORK));

// Without a preferred cut the engine falls back to recency — and lands somewhere else.
const planAge = engine.planCompaction(ce, 1000);
check("recency fallback still produces a plan", planAge != null);
check("recency cut differs from the completion cut", planAge?.firstKeptEntryId !== "m6");

// The cut is structural (tracks done-events), not age: same entry sizes, moved
// done-events => the boundary moves with them.
const ce2 = [
	workEntry(0), workEntry(1), workEntry(2), workEntry(3),
	doneEventEntry(4, "A"),
	workEntry(5), workEntry(6),
	doneEventEntry(7, "B"),
	workEntry(8), workEntry(9), workEntry(10),
];
check("boundary moves with the done-events (structural, not age)", dagMod.findCompletionCutIndex(ce2, fakeState) === 5);

// Edge cases -> null (recency fallback).
check("one finished step -> null (nothing superseded)", dagMod.findCompletionCutIndex(ce.slice(0, 6), fakeState) === null);
check("no finished steps -> null", dagMod.findCompletionCutIndex([workEntry(0), workEntry(1)], fakeState) === null);
check("done events from other plans ignored", dagMod.findCompletionCutIndex(ce, { ...fakeState, planId: "otherplan" }) === null);

// ---- v1.9: never forget an unfinished step's context ----
console.log("== v1.9 unfinished steps are protected ==");
function nextWaveEntry(i, ids, inlineIds) {
	const toolResult = {
		role: "toolResult",
		toolCallId: `nw${i}`,
		toolName: "next_wave",
		content: [{ type: "text", text: "wave" }],
		details: { wave: [], pilotdagEvent: { planId: PLAN_ID, kind: "dispatch", ids, worktreeIds: [], inlineIds } },
		isError: false,
		timestamp: NOW,
	};
	return { sourceEntry: { type: "message", id: `w${i}`, message: toolResult }, messages: [toolResult] };
}
const nodeStub = (id) => ({ id, label: id, deps: [], tier: 0, agent: "main", writes: [], compactionPoint: false, survives: "" });
// D is offered inline at index 3 and reads a file at index 4; A and B finish later.
const ceD = [
	workEntry(0), workEntry(1), workEntry(2),
	nextWaveEntry(3, [], ["D"]),
	workEntry(4), // D's file read — must survive
	doneEventEntry(5, "A"),
	workEntry(6), workEntry(7), workEntry(8), workEntry(9),
	doneEventEntry(10, "B"),
	workEntry(11), workEntry(12), workEntry(13), workEntry(14),
];
const stateD = {
	...fakeState,
	dag: { task: "t", nodes: ["A", "B", "D"].map(nodeStub), createdAt: 0 },
	status: { A: "done", B: "done", D: "pending" },
	started: { D: true },
};
check("protected start = where unfinished D began", dagMod.findProtectedStartIndex(ceD, stateD) === 3);
const cutD = dagMod.findCompletionCutIndex(ceD, stateD);
check("completion cut alone would drop D's file read", cutD === 6);
const planD = engine.planCompaction(ceD, 1000, { preferredCutIndex: cutD, maxCutIndex: 3 });
check("capped cut keeps D's start and file read", planD?.firstKeptEntryId === "m2");
check("only context before D is summarized", planD?.messagesToSummarize.length === 2);
check("finished D -> nothing to protect", dagMod.findProtectedStartIndex(ceD, { ...stateD, status: { ...stateD.status, D: "done" } }) === null);
check("never-started pending node is not protected", dagMod.findProtectedStartIndex(ceD, { ...stateD, started: {} }) === null);
const ceNoMarker = ceD.filter((_, i) => i !== 3);
check("start marker gone -> protect all kept context (0)", dagMod.findProtectedStartIndex(ceNoMarker, stateD) === 0);
check("limit 0 -> no compaction", engine.planCompaction(ceNoMarker, 1000, { maxCutIndex: 0 }) === null);
// Running sub-agent nodes are protected from their dispatch marker.
const ceRun = [workEntry(0), workEntry(1), nextWaveEntry(2, ["S"], []), workEntry(3), workEntry(4), workEntry(5)];
const stateRun = { ...fakeState, dag: { task: "t", nodes: [nodeStub("S")], createdAt: 0 }, status: { S: "running" }, started: {} };
check("running node protected from its dispatch", dagMod.findProtectedStartIndex(ceRun, stateRun) === 2);
// 20k-style safety net: a late completion cut cannot shrink the recent tail.
const recencyOnly = engine.planCompaction(ce, 30_000);
const lateCut = engine.planCompaction(ce, 30_000, { preferredCutIndex: 14 });
check("recent tail is kept even when the completion cut is later", lateCut?.firstKeptEntryId === recencyOnly?.firstKeptEntryId);
// next_wave marks inline nodes as started (so their context is protected).
settle();
const inlineEntry = stateEntry([mkNode("I1", [], 0), mkNode("I2", ["a.txt"], 0)]);
const nwI = await dagPi.tools.next_wave.execute("nwi", {}, undefined, undefined, mockCtx({ branch: [inlineEntry] }));
const evI = nwI.details?.pilotdagEvent;
check("next_wave records inline nodes as started", evI?.kind === "dispatch" && evI.inlineIds?.includes("I1") && evI.inlineIds?.includes("I2"));
const stI = JSON.parse((await dagPi.tools.pilotdag_status.execute("sti", {}, undefined, undefined, mockCtx({ branch: [inlineEntry, resultEntry("next_wave", "nwi", nwI.details)] }))).content[0].text);
check("inline nodes stay pending (not running)", stI.status.I1 === "pending");
settle();

// ---- release-prep checks ----
console.log("== release-prep ==");
settle();
// cycle detection
check("findCycle is exported", typeof dagMod.findCycle === "function");
check("findCycle finds A->B->A", JSON.stringify(dagMod.findCycle([{ id: "A", deps: ["B"] }, { id: "B", deps: ["A"] }])) === JSON.stringify(["A", "B", "A"]));
check("findCycle null for a DAG", dagMod.findCycle(CANNED_DAG.nodes) === null);
const cyclicCtx = mockCtx();
cyclicCtx.modelRegistry.complete = async () => ({ content: [{ type: "text", text: JSON.stringify({ nodes: [{ id: "A", deps: ["B"] }, { id: "B", deps: ["A"] }] }) }], usage: {} });
const cyc = await dagPi.tools.plan_task.execute("cy", { task: "x" }, undefined, undefined, cyclicCtx);
check("cyclic plan is rejected", (cyc.content?.[0]?.text || "").includes("cyclic"));
// empty edit is not an approval: Edit -> "" -> Cancel
const seq = ["✏ Edit plan", "✖ Cancel"];
const editCtx = mockCtx();
editCtx.ui.select = async () => seq.shift();
editCtx.ui.input = async () => "";
const ed = await dagPi.tools.plan_task.execute("ed", { task: "x" }, undefined, undefined, editCtx);
check("empty edit does not approve the plan", ed.details?.pilotdag?.approved === false && (ed.content?.[0]?.text || "").includes("cancelled"));
// too many edit rounds -> not approved, and next_wave refuses
const loopCtx = mockCtx();
loopCtx.ui.select = async () => "✏ Edit plan";
loopCtx.ui.input = async () => "";
const lp = await dagPi.tools.plan_task.execute("lp", { task: "x" }, undefined, undefined, loopCtx);
check("5 edit rounds -> NOT approved message", (lp.content?.[0]?.text || "").includes("NOT approved"));
const unapproved = await dagPi.tools.next_wave.execute("ua", {}, undefined, undefined, mockCtx({ branch: [resultEntry("plan_task", "lp", lp.details)] }));
check("next_wave refuses an unapproved plan", (unapproved.content?.[0]?.text || "").includes("not approved"));
// pi-subagents missing -> inline fallback text
const noSubPi = mockPi();
noSubPi.getAllTools = () => [{ name: "read" }, { name: "bash" }];
dagMod.default(noSubPi);
const ns = await noSubPi.tools.plan_task.execute("ns", { task: "x" }, undefined, undefined, mockCtx());
check("no pi-subagents -> run nodes inline", (ns.content?.[0]?.text || "").includes("not installed"));
const withSubPi = mockPi();
withSubPi.getAllTools = () => [{ name: "subagent" }];
dagMod.default(withSubPi);
const ws = await withSubPi.tools.plan_task.execute("ws", { task: "x" }, undefined, undefined, mockCtx());
check("pi-subagents present -> multi-agent loop", (ws.content?.[0]?.text || "").includes("Orchestration (multi-agent)"));
settle();

// ---- turn_end compaction (mocked summarize) ----
console.log("== turn_end DAG compaction ==");
// Re-run mark_node at high context to set pendingCompaction, then fire turn_end.
const ctxTe = mockCtx({ branch: [planEntry], percent: 90 });
// G has no deps and is a 💾 node (marking P directly would be rejected: its deps are not done).
await dagPi.tools.mark_node.execute("call7", { id: "G", summary: "groceries acquired" }, undefined, undefined, ctxTe);
// build a synthetic turn_end event with enough projected entries to compact
const fakeEntries = Array.from({ length: 80 }, (_, i) => ({
	sourceEntry: { type: "message", id: `e${i}` },
	messages: [{ role: "assistant", content: [{ type: "text", text: "x".repeat(3000) }], timestamp: Date.now() }],
}));
const turnEvent = { outcome: "completed", entries: [], context: { contextEntries: fakeEntries } };
// give the mocked ctx a modelRegistry.complete that returns a summary
const teCtx = mockCtx({ branch: [planEntry], percent: 90 });
teCtx.modelRegistry.complete = async () => ({ content: [{ type: "text", text: "## SUMMARY\ncompacted." }], usage: {} });
const teHandler = dagPi.handlers.turn_end[0];
const teResult = await teHandler(turnEvent, teCtx);
check("turn_end returned a compaction draft", teResult?.entries?.some((e) => e.type === "compaction"));
check("turn_end set continue:true", teResult?.continue === true);

// ---- v1.10: glob-aware lanes, dirty-checkout help, terminal UI ----
console.log("== v1.10 scheduling fixes ==");
{
	const g = (id, writes) => ({ ...mkNode(id, writes, 2) });
	const lanes = dagMod.partitionWaves([
		g("wc", ["src/wordcount.js", "test/*wordcount*"]),
		g("slug", ["src/slugify.js", "test/*slugify*"]),
		g("rev", ["src/reverse.js", "test/*reverse*"]),
	]).writeLanes;
	check("disjoint globs in one folder share a lane (run in parallel)", lanes.length === 1 && lanes[0].length === 3);
	check("'**' still overlaps everything below it", dagMod.partitionWaves([g("a", ["src/**"]), g("b", ["src/x.js"])]).writeLanes.length === 2);
	check("'*.js' overlaps a matching file", dagMod.partitionWaves([g("a", ["test/*.js"]), g("b", ["test/a.js"])]).writeLanes.length === 2);
	check("folder overlaps its contents", dagMod.partitionWaves([g("a", ["src"]), g("b", ["src/a.js"])]).writeLanes.length === 2);
	check("different folders do not overlap", dagMod.partitionWaves([g("a", ["src/*.js"]), g("b", ["docs/*.md"])]).writeLanes.length === 1);

	// Dirty checkout: the warning names the files and the fix.
	const { execFileSync: ex } = await import("node:child_process");
	const { writeFileSync } = await import("node:fs");
	const dirtyRepo = mkdtempSync(join(tmpdir(), "pilotdag-dirty-"));
	ex("git", ["init", "-q"], { cwd: dirtyRepo });
	ex("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: dirtyRepo });
	writeFileSync(join(dirtyRepo, ".tool.lock"), "x");
	settle();
	const dw = await dagPi.tools.next_wave.execute("dw", {}, undefined, undefined, mockCtx({ branch: [stateEntry([mkNode("W", ["a.txt"], 2), mkNode("W2", ["b.txt"], 2)])], cwd: dirtyRepo }));
	const dwText = dw.content?.[0]?.text || "";
	check("dirty warning names the dirty file", dwText.includes(".tool.lock"));
	check("dirty warning says how to fix it", dwText.includes("git commit") && dwText.includes(".gitignore"));
	check("wave card data carries the warning", (dw.details?.ui?.warning || "").includes(".tool.lock"));
	check("wave card data lists queued writers", dw.details?.ui?.queued?.includes("W2"));
	settle();
	const mergeState = stateEntry([mkNode("M", ["m.txt"], 2)], { M: "done" }, { M: "ok" }, { M: true });
	const mw = await dagPi.tools.next_wave.execute("mw", {}, undefined, undefined, mockCtx({ branch: [mergeState] }));
	check("merge checkpoint asks to commit before mark_merged", (mw.content?.[0]?.text || "").includes("COMMIT"));
	check("wave card data lists merges", mw.details?.ui?.merge?.includes("M"));
	settle();
}

console.log("== v1.10 terminal UI ==");
{
	const ui = await jiti.import(`${ROOT}/src/ui.ts`);
	const { FullView } = await jiti.import(`${ROOT}/src/ui-view.ts`);
	const { visibleWidth } = await jiti.import("@earendil-works/pi-tui");
	const nn = (id, label, deps, tier = 1, cp = false) => ({ id, label, deps, tier, agent: "x", writes: [], compactionPoint: cp, survives: "" });
	const nodes = [
		nn("recon", "Inspect repo conventions", [], 1, true),
		nn("wc", "Implement wordcount cmd + tests", ["recon"], 2),
		nn("slug", "Implement slugify cmd + tests", ["recon"], 2),
		nn("rev", "Implement reverse cmd + tests", ["recon"], 2),
		nn("cli", "Register 3 commands in src/cli.js", ["wc", "slug", "rev"], 0),
		nn("verify", "Run npm test and fix failures", ["cli"], 2),
	];
	const st = {
		planId: "u", dag: { task: "Add three commands to textkit and verify with npm test", nodes, createdAt: 0 },
		status: { recon: "done", wc: "done", slug: "running", rev: "running", cli: "pending", verify: "pending" },
		summaries: { recon: "ESM project; tests in test/<name>.test.js; cli.js dispatches via a commands object. ".repeat(4) },
		isolated: { wc: true }, merged: {}, started: {}, approved: true, updatedAt: 0,
	};
	const s = ui.plainStyler;
	const allFit = (lines, w) => lines.every((l) => visibleWidth(l) <= w);
	const noEmoji = (lines) => lines.every((l) => !/[\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}\u{231B}\u{23F3}]/u.test(l));
	let fitsAll = true;
	let emojiFree = true;
	for (const w of [20, 32, 48, 60, 80, 100, 140, 200]) {
		const sets = [
			ui.widgetLines(st, w, s, "compact"),
			ui.widgetLines(st, w, s, "mini"),
			ui.graphLines(st, w, s),
			ui.planCardLines(st, w, s, "approval"),
			ui.fullViewLines(st, w, s),
			new FullView({ getState: () => st, rows: () => 30, theme: s, keybindings: { matches: () => false }, requestRender() {}, done() {} }).render(w),
		];
		for (const lines of sets) {
			if (!allFit(lines, w)) fitsAll = false;
			if (!noEmoji(lines)) emojiFree = false;
		}
	}
	check("every UI line fits the terminal width (20–200 cols)", fitsAll);
	check("UI uses no emoji (stable widths in every terminal)", emojiFree);
	check("compact widget is short (≤ 4 lines)", ui.widgetLines(st, 100, s, "compact").length <= 4);
	check("mini widget is one line", ui.widgetLines(st, 100, s, "mini").length === 1);
	check("hidden widget renders nothing", ui.widgetLines(st, 100, s, "hidden").length === 0);
	check("widget never prints step summaries", !ui.widgetLines(st, 200, s, "compact").join("\n").includes("ESM project"));
	check("stages group parallel steps", JSON.stringify(ui.stagesOf(nodes).map((x) => x.length)) === "[1,3,1,1]");
	const prog = ui.progressOf(st);
	check("progress counts done / running / merge", prog.done === 1 && prog.running === 2 && prog.merge === 1);
	check("full view shows step summaries", ui.fullViewLines(st, 100, s).join("\n").includes("ESM project"));

	// Scrolling: keys and mouse move the window; it stays in range.
	const keys = { matches: (d, id) => (id === "tui.select.down" && d === "DOWN") || (id === "tui.select.cancel" && d === "ESC") };
	let closed = false;
	const fv = new FullView({ getState: () => st, rows: () => 12, theme: s, keybindings: keys, requestRender() {}, done() { closed = true; } });
	const first = fv.render(80)[1];
	fv.handleInput("DOWN");
	fv.handleInput("DOWN");
	check("down key scrolls the full view", fv.render(80)[1] !== first);
	fv.handleInput("G");
	const bottom = fv.render(80);
	fv.handleMouse({ type: "wheel", y: 0, wheelDelta: -100 });
	check("mouse wheel scrolls back to the top", fv.render(80)[1] === first && bottom[1] !== first);
	fv.handleMouse({ type: "press", y: 5 });
	fv.handleMouse({ type: "drag", y: 2 });
	check("dragging scrolls", fv.render(80)[1] !== first);
	fv.handleInput("ESC");
	check("esc closes the full view", closed);

	// Tools render result cards; commands and shortcuts are registered.
	const uiPi = mockPi();
	const cmds = {};
	const keysReg = {};
	uiPi.registerCommand = (name, o) => (cmds[name] = o);
	uiPi.registerShortcut = (k, o) => (keysReg[k] = o);
	dagMod.default(uiPi);
	check("/pilotdag command registered", typeof cmds.pilotdag?.handler === "function");
	check("alt+m (resize) and alt+g (full view) shortcuts registered", !!keysReg["alt+m"] && !!keysReg["alt+g"]);
	check("all PilotDAG tools have result cards", ["plan_task", "next_wave", "mark_node", "mark_merged", "pilotdag_status"].every((t) => typeof uiPi.tools[t].renderResult === "function"));
	const theme = { fg: (_t, x) => x, bold: (x) => x };
	const card = uiPi.tools.mark_node.renderResult(
		{ content: [{ type: "text", text: "ok" }], details: { pilotdag: st, pilotdagEvent: { planId: "u", kind: "done", id: "wc", summary: "Created src/wordcount.js" }, ui: { merge: true } } },
		{ expanded: false, isPartial: false }, theme, {},
	);
	const cardText = card.render(80).join("\n");
	check("mark_node card shows ✓, progress and summary", cardText.includes("✓ wc") && cardText.includes("1/6") && cardText.includes("Created src/wordcount.js"));
	const planCard = uiPi.tools.plan_task.renderResult({ content: [], details: { pilotdag: st, phase: "approval" } }, { expanded: false, isPartial: true }, theme, {});
	check("plan card shows the boxed graph while waiting for approval", planCard.render(100).join("\n").includes("╭─ wc"));

	// Widget mode switching via the command.
	const widgets = [];
	const modeCtx = mockCtx({ branch: [stateEntry([mkNode("A", [], 0)])] });
	modeCtx.ui.setWidget = (k, v) => widgets.push(v);
	modeCtx.ui.setStatus = () => {};
	await cmds.pilotdag.handler("hide", modeCtx);
	check("/pilotdag hide removes the widget", widgets.at(-1) === undefined);
	await cmds.pilotdag.handler("mini", modeCtx);
	const miniW = widgets.at(-1);
	check("/pilotdag mini shows a one-line widget", typeof miniW === "function" && miniW({}, theme).render(100).length === 1);
	await cmds.pilotdag.handler("compact", modeCtx);

	// v1.11: real edges, Mac-friendly controls.
	const gp = (nodes) => ({ planId: "g", dag: { task: "t", nodes, createdAt: 0 }, status: Object.fromEntries(nodes.map((x) => [x.id, "pending"])), summaries: {}, isolated: {}, merged: {}, started: {}, approved: true, updatedAt: 0 });
	const fanIn = ui.graphLines(gp([nn("a", "A", []), nn("b", "B", []), nn("c", "C", ["a", "b"])]), 100, s).join("\n");
	check("graph draws edges (┬ under parents, ▼ into the child)", fanIn.includes("┬") && fanIn.includes("▼") && fanIn.includes("╰") && fanIn.includes("╯"));
	check("graph has no stage labels when edges are drawn", !fanIn.includes("STAGE"));
	const skip = ui.graphLines(gp([nn("a", "A", []), nn("x", "X", []), nn("b", "B", ["a"]), nn("c", "C", ["b", "x"])]), 100, s).join("\n");
	check("an edge that skips a stage is written in the box", skip.includes("after x"));
	const cross = ui.graphLines(gp([nn("a", "A", []), nn("b", "B", []), nn("c", "C", ["b"]), nn("d", "D", ["a"])]), 100, s);
	const order = cross.find((l) => l.includes("╭─ d") && l.includes("╭─ c"));
	check("children are reordered under their parents (no crossing)", !!order && order.indexOf("╭─ d") < order.indexOf("╭─ c"));
	const partial = ui.graphLines(gp([nn("a", "A", []), nn("b", "B", []), nn("c", "C", ["a"]), nn("d", "D", ["a", "b"])]), 100, s);
	const arrowsRow = partial.find((l) => l.includes("▼")) || "";
	check("each edge gets its own arrow (3 edges → 3 arrows)", (arrowsRow.match(/▼/g) || []).length === 3);
	const implied = ui.graphLines(gp([nn("a", "A", []), nn("b", "B", ["a"]), nn("c", "C", ["b"]), nn("d", "D", ["a", "b", "c"])]), 100, s).join("\n");
	check("links implied through other links are not repeated", !implied.includes("after"));
	check("reduceDeps keeps only direct links", JSON.stringify(ui.reduceDeps([nn("a", "A", []), nn("b", "B", ["a"]), nn("c", "C", ["a", "b"])])[2].deps) === '["b"]');
	check("widget hint is Mac-friendly (no alt keys)", !ui.widgetLines(st, 120, s, "compact").join("").includes("alt+"));
	const fv2 = new FullView({ getState: () => st, rows: () => 20, theme: s, keybindings: { matches: () => false }, requestRender() {}, done() {}, cycleWidget: () => "mini" });
	fv2.handleInput("m");
	check("m in the full view changes the widget size", fv2.render(100).at(-1).includes("widget: mini"));
	check("/dag command registered", typeof cmds.dag?.handler === "function");
	const clickW = [];
	const clickCtx = mockCtx({ branch: [stateEntry([mkNode("A", [], 0)])] });
	let opened = false;
	clickCtx.ui.setWidget = (k, v) => clickW.push(v);
	clickCtx.ui.setStatus = () => {};
	clickCtx.ui.custom = async () => { opened = true; };
	await cmds.dag.handler("compact", clickCtx);
	const wcomp = clickW.at(-1)({}, theme);
	wcomp.handleMouse({ type: "click", button: "left" });
	await new Promise((r) => setTimeout(r, 0));
	check("clicking the widget opens the full view", opened);

	// Cancelling a plan removes the widget.
	const cancelPi = mockPi();
	dagMod.default(cancelPi);
	const cw = [];
	const cctx = mockCtx();
	cctx.ui.select = async () => "✖ Cancel";
	cctx.ui.setWidget = (k, v) => cw.push(v);
	await cancelPi.tools.plan_task.execute("cx", { task: "x" }, undefined, undefined, cctx);
	check("cancel removes the widget", cw.length > 0 && cw.at(-1) === undefined);
}

console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
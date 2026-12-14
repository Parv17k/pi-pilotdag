# PilotDAG (`pi-pilotdag`) — Implementation Plan

> **DAG-driven task planning with smart context compaction for the Pi coding agent.**
> Plan the task graph → confirm it → execute with compaction at step boundaries → finish the job.

---

## 1. Why this exists

Long-horizon agent tasks accumulate context that stops being useful the moment a
conclusion is written down. Existing Pi compaction is **reactive** (fires near the
context wall) or **threshold-driven** (self-compact) or **model-judgment** (our
`compact_context`). None of them **plans**: they don't know the *shape* of the task,
so they can't say *where* forgetting is safe.

PilotDAG gives the agent a **task DAG**. Each node declares its dependencies, its
execution tier (main agent / lightweight delegate / full sub-agent), and whether it is
a **compaction point** — a boundary after which its raw context is *reachability-dead*
for every remaining step. The extension then:

1. Builds the DAG from the user's complex task (one LLM pass).
2. Renders it (native mermaid) and shows the user a **confirm / edit / cancel** gate
   (configurable: confirm, or auto-proceed).
3. Executes the DAG, tracking node completion.
4. Triggers **smart compaction** at DAG compaction points — summarizing only what the
   graph proves is safe to drop, keeping recent context verbatim.
5. Finishes the task with a small, relevant context.

**One-line pitch:** *the compactor that reads your task graph and forgets finished steps, not just old messages.*

---

## 2. The meal-prep example (running demo)

User: *"Prepare a meal for my wife: 1) get groceries, 2) wash + confirm the dish with
her + cook it, 3) prepare drinks, 4) clean the dining area."*

Generated DAG:

```mermaid
graph TD
    G["🛒 Groceries ·A1 💾"]
    W["🧼 Wash ·A1"]
    D["🍽️ Plates ·A1"]
    C["💬 Menu? ·A1 💾"]
    P["🍳 Cook ·A2 💾"]
    R["🥤 Drinks ·A3 💾"]
    T["🧹 Clean ·A1"]
    G --> W --> P
    G --> C --> P
    D --> P
    G --> R
    P --> T
    R --> T
```

- `·A1/A2/A3` = assigned agent tier. `💾` = compaction point.
- `P` (cook) ∥ `R` (drinks) are **parallel** (both only need `G`).
- At node `T` (clean), everything from `G/W/D/C/P/R` is reachability-dead → ~90% of
  context is safe to compact. That moment is the demo.

---

## 3. Architecture

```
pi-pilotdag/
├── PLAN.md                      ← this file
├── README.md                    ← marketing + docs
├── package.json                 ← pi-package manifest
├── tsconfig.json                ← typecheck config
├── src/
│   └── compaction-engine.ts     ← SHARED pure engine (no pi registration)
├── extensions/
│   ├── compact-context.ts       ← moved: manual `compact_context` tool (thin, uses engine)
│   └── pi-pilotdag.ts           ← NEW: DAG planning + confirm + smart compaction
└── node_modules/                ← dev-only symlinks to host packages (gitignored)
```

**Shared engine (`src/compaction-engine.ts`)** — extracted from the original
`compact-context.ts`. Pure functions, no `pi` side effects, so both extensions can
import it without double-registration:

- `KEEP_RECENT_TOKENS`, `isCutPointMessage`
- `CompactionPlan` type, `planCompaction(projectedEntries)` — cut-point + recent-tail
  budget logic (mirrors pi's native `findProjectedCutPoint`).
- `summarizeContext(ctx, plan, instructions)` — the `modelRegistry.complete()` call with
  the mid-task summarizer prompt; returns `{ summary, usage }`.
- `buildCompactionDraft(summary, firstKeptEntryId, usage)` — the `compaction` draft entry.

**`extensions/compact-context.ts`** (moved, refactored thin) — registers the manual
`compact_context` tool + its `turn_end` handler, delegating to the engine. Keeps the
existing agent-judgment compaction working.

**`extensions/pi-pilotdag.ts`** (new) — the DAG extension:

| Piece | Responsibility |
|---|---|
| `plan_task` tool | LLM decomposes the task → DAG (nodes, deps, tier, compaction points). Renders mermaid. Shows the confirm gate. |
| `mark_node` tool | Marks a node done + externalizes its output; updates the widget; detects compaction points. |
| `pilotdag_status` tool | Returns the current DAG state as JSON. |
| `next_wave` tool | Conflict-aware execution wave: read-only nodes parallelize freely; writer nodes are grouped into disjoint-write lanes (worktree-isolated); surfaces merge checkpoints. Marks dispatched nodes running. |
| `mark_merged` tool | Confirms worktree patches are applied; unblocks dependents. |
| `turn_end` handler | When a DAG compaction point is reached and the dead set is large enough, compacts via the engine with `continue: true`. |
| widget | Persistent DAG status panel above the editor. |
| config | `pilotdag.*` from the settings file (autoApprove, keepRecentTokens, thresholds). |

---

## 4. DAG node schema

```ts
interface DagNode {
  id: string;              // "G", "P", ...
  label: string;           // short, terminal-friendly
  deps: string[];          // node ids this depends on
  tier: 0 | 1 | 2;         // 0 = main/reasoning, 1 = delegate sub-agent, 2 = full sub-agent
  agent?: string;          // "main" | "delegate" | "worker"
  writes: string[];        // file paths/globs this node modifies; [] = read-only (conflict-free)
  compactionPoint: boolean;// 💾 compact after this node if reachability-dead
  survives: string;        // one-line summary that MUST survive compaction
}
interface Dag {
  task: string;
  nodes: DagNode[];
  createdAt: number;
}
```

### Execution tiers (from the multi-agent discussion)

| Tier | Use | Mechanism |
|---|---|---|
| **0** | Pure reasoning / main-agent work | The main agent does it; no child. |
| **1** | Light tool use, isolated context | pi-subagents **`delegate`** (inherits parent model, minimal tools). |
| **2** | Heavy / isolated / specialized | Full pi-subagents `worker`/`researcher` + worktree. |

### Multi-agent execution & conflict-aware scheduling (v1.5 + v1.6)

The DAG carries everything needed to run nodes as sub-agents. `next_wave` turns the
ready set into a **conflict-aware execution plan** combining four mechanisms:

1. **Write-set-aware scheduling.** Each node declares `writes` (file paths/globs).
   `next_wave` partitions ready writers into **lanes of mutually disjoint write sets**
   (greedy graph-coloring on write-set overlap). Within a lane → parallel-safe; across
   lanes with overlapping writes → run sequentially. Overlap detection is conservative
   (exact, directory-containment, glob-prefix, `**`) so it serializes rather than risks
   a conflict.
2. **Worktree isolation (safety net).** Writer lanes are spawned with `worktree: true`
   (pi-subagents native), so even a mispredicted write set can't corrupt anything.
   Detected via `.git`; outside a git repo the tool warns and falls back to sequential.
3. **Read-only parallelism (safe default).** Nodes with `writes: []` (research, review,
   analysis, decisions) have zero conflict risk → parallelize freely, no worktree.
4. **Merge checkpoint.** When a writer node finishes in a worktree and a downstream node
   still needs its changes, `next_wave` surfaces a ⚠ MERGE CHECKPOINT: merge the
   worktree change(s) and resolve conflicts before the dependent runs.

This is **agent-driven orchestration**: PilotDAG plans and guides (it never spawns
children itself); the main agent does the actual spawning via the `subagent` tool.
Fully-automatic spawning is a possible later layer.

---

## 5. Compaction strategy (completion-aware)

Full per-entry provenance (mapping every context entry to a node) is the research-grade
goal (CWL-style). PilotDAG reaches for the same outcome through the task graph, in two
moves — **where to cut** and **what to keep**.

**Where to cut — completion-aware (v1.8).** Every `mark_node` done-event is itself a
session entry, so finished steps naturally partition the context. Rather than cut by
message *age* ("keep the newest ~20k tokens"), the engine cuts at a **step boundary**:
it keeps the most recent finished step (continuity) plus all active work after the last
done-event, and evicts the **superseded finished steps** before it. With fewer than two
finished steps there is nothing superseded to evict, so it falls back to the recency
budget. A cut only ever lands on a valid boundary (no orphaned tool results).

**Guards (v1.9).** Done-events are ordered by *when* steps finished, not by which step a
message belongs to, so the completion cut alone could drop the early context of a step
that is still running. Two guards fix that:

1. **Step start markers.** `next_wave` records every node it hands out (sub-agent
   dispatch *and* tier-0 inline offers) as started. `findProtectedStartIndex` returns
   the earliest start of an unfinished step; the engine never cuts past it
   (`maxCutIndex`). If a start marker is missing (removed by another compactor),
   nothing is compacted.
2. **Recent tail.** The completion cut is only used when it keeps *more* than the
   `keepRecentTokens` budget; the newest tokens are always kept verbatim.

**What to keep — DAG-focused.** The DAG marks compaction points with a `survives`
summary. When a 💾 node completes above the context threshold, PilotDAG sets a pending
request whose instructions tell the summarizer to preserve the `survives` summaries of
completed nodes and to name the upcoming node. At `turn_end` the engine summarizes the
evicted prefix with those instructions and appends a `compaction` draft with
`continue: true` — **the run keeps going.**

So forgetting is keyed to *"is this step finished and no longer needed?"*, not *"is this
message old?"*. v2 sharpens the boundary with exact reachability-dead set computation:

> A completed node's raw context is evictable iff **no not-yet-executed node depends on
> it** (transitively) and its `survives` summary is retained. That's the CWL/StateComp
> "when is a past interaction safe to replace" idea, made concrete over the task graph.

---

## 6. Confirm gate (configurable)

`plan_task` ends with a user gate, implemented on `ctx.ui.select`:

```
Proceed with this plan?
  ▶ Proceed     — start executing the DAG
  ✏ Edit plan   — tell me what to change, I re-plan
  ✖ Cancel      — stop, keep the plan for later
```

Config (`pilotdag` key in the settings file, read like pi-subagents reads its config):

| Key | Default | Meaning |
|---|---|---|
| `autoApprove` | `false` | `true` → skip the dialog, show the DAG as an FYI and proceed. |
| `keepRecentTokens` | `20000` | Recent-tail budget kept verbatim. |
| `compactThresholdPercent` | `70` | Only auto-compact at a DAG point if context ≥ this % of window. |
| `requireApprovalOnEdit` | `true` | Re-confirm after an edit. |

**Recommendation baked in:** confirm-by-default (the plan spawns sub-agents = money, and
compaction is hard to undo), with `autoApprove` as the opt-out for trusted runs.

---

## 7. Data flow / lifecycle

```
user: "complex task…"
  └─ agent calls plan_task(task)
       ├─ LLM pass → Dag { nodes, deps, tier, compactionPoint, survives }
       ├─ render mermaid + detail table (assistant reply renders it natively)
       ├─ ctx.ui.setWidget("pilotdag", statusLines)
       ├─ confirm gate (unless autoApprove)
       └─ return { dag, approved, mermaid }   (dag stored in tool `details`)
  └─ agent executes nodes, calling mark_node(id, summary) per step
       ├─ update widget (✅/🔥/⏳)
       ├─ if node.compactionPoint && context ≥ threshold → set pending compaction
       └─ turn_end → engine summarizes (DAG instructions) → compaction draft, continue:true
  └─ agent finishes the task; widget shows the completed DAG
```

State lives in tool-result `details` (the documented branching-safe pattern):
`mark_node`/`pilotdag_status` reconstruct the current DAG by scanning
`ctx.sessionManager.getBranch()` for the latest `plan_task` result.

---

## 8. Roadmap

| Version | Scope | Status |
|---|---|---|
| **v0** | `compact_context` (agent-judgment compaction, continue-in-place) | ✅ done (moved into this repo) |
| **v1** | `plan_task` + mermaid DAG + confirm gate + `mark_node` + widget + DAG-informed compaction | ✅ done |
| **v1.5** | Agent-driven multi-agent orchestration (`next_wave`: tier→agent mapping, sub-agent task prompts) | ✅ done |
| **v1.6** | Conflict-aware execution: write-set scheduling + worktree isolation + read-only parallelism + merge checkpoints | ✅ done |
| **v1.7** | Review fixes: event-based state (parallel `mark_node` safe), `running` status, node `prompt` + file rule in sub-agent tasks, tier-0 writers inline, patch-based merge + `mark_merged`, clean-checkout check, no compaction while nodes run | ✅ done |
| **v1.8** | Completion-aware compaction: cut at step boundaries (forget superseded finished steps + keep active work), not by message age; recency fallback | ✅ done |
| **v1.9** | Step start markers (`next_wave` records dispatched + inline nodes as started); the cut never passes the start of an unfinished step; the `keepRecentTokens` tail is always kept | ✅ done |
| **v1.10** | Terminal UI (`src/ui.ts`, `src/ui-view.ts`): boxed stage graph, compact/mini/hidden widget (`alt+m`), scrollable full view (`alt+g`, `/pilotdag`), tool result cards, no emoji. Glob-aware write overlap (`test/*a*` vs `test/*b*` run in parallel). Dirty-checkout message names files; merges and inline writers are committed so later worktree waves can start | ✅ done |
| **v1.11** | Real DAG drawing: edges routed between rows (shared bus when exact, otherwise one track per parent with a separate arrow per edge), children reordered under parents, transitive links hidden, skip-row links noted in the box. Controls that work on macOS without Option-as-Meta: click the widget, `/dag`, `m` in the full view | ✅ done |
| **v1.12** | Live-run fixes: a wave of several sub-agents is ONE `subagent({ workflow: "parallel", args: { tasks } })` call (pi-subagents rejects a second call per turn); a lone writer works in the main checkout (no worktree, no merge, no clean-checkout rule); dirty checkout → writers run one at a time instead of stalling; commit hint only when the checkout is dirty. README rewritten around what users do and see, with real screenshots (`docs/`) | ✅ done |
| **v2** | Exact reachability-dead set analysis (CWL/StateComp-style), deterministic eviction option | planned |
| **v2.5** | Custom colored TUI DAG component (real per-node color, since mermaid colors don't survive the terminal renderer) | planned |
| **v2.7** | Fully-automatic sub-agent spawning (extension launches children, not just guides) | idea |
| **v3** | Auto mode: threshold-triggered DAG compaction with no agent prompt | research |

---

## 9. Research grounding (cite in README)

- **CWL — "Beyond Compaction: Structured Context Eviction"** (arXiv 2606.11213):
  typed dependency-linked episodes → deterministic eviction. 89 tasks / 80M tokens,
  no measurable degradation; 20–70% lower inference cost under an 80k cap.
  (Earlier drafts cited −58.3% ContextBench / −71.1% LongMemEval-S — NOT in the paper.)
- **StateComp — "Learning When to Compress History"** (arXiv 2609.27298): learns when a
  past interaction is safe to replace. −52.27% tokens, 12.67× faster extraction.
- **ReCAP** (arXiv 2609.40118): persistent context graph; ~95% latency cut, +19.8/+41.2
  pts over full history.
- **Graph-of-Context** (Lee & Li, IEEE Access 14, 2026): fold/unfold/scoped-fork.
  (Numbers not verified — do not cite figures until checked against the paper.)

PilotDAG brings this research-grade approach to Pi as a practical extension. (None of the
above is a Pi extension; the closest Pi tool, `billion-context`, is a proxy with
model-decided incremental compression — not DAG-driven.)

---

## 10. Marketing notes (README)

- Lead with the **pain** (context rot, cost/turn, "the model gets confused"), not the
  mechanism.
- The **meal-prep walkthrough** + the "standing at the cleaning step, 90% is dead" moment.
- The **comparison table** vs billion-context / self-compact / smart-compact / posthorse.
- The **research citations** — verified against the papers (see §9).
- Name is SEO-conscious: `pi-pilotdag` (pi + pilot + dag). Tagline carries
  "context compaction", "DAG", "multi-agent", "long-horizon" keywords.
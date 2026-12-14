# pi-pilotdag

**DAG-driven task planning with smart context compaction for the Pi coding agent.**

> Plan the task graph → confirm it → execute with compaction at step boundaries → finish the job.
>
> *The compactor that reads your task graph and forgets finished steps, not just old messages.*

[![pi-package](https://img.shields.io/badge/pi-package-blue)](https://pi.dev/packages)
[![license: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)

---

## The problem

Long-horizon agent tasks accumulate context that stops being useful the moment a
conclusion is written down. Every turn re-sends the whole history, so cost climbs and
reasoning degrades (**context rot**) — the model gets *more* confused as the window
fills, not less.

Existing Pi compaction is **reactive** (fires near the context wall), **threshold-driven**
(self-compact), or **model-judgment** (`compact_context`). None of them **plans**: they
don't know the *shape* of the task, so they can't say *where* forgetting is safe. And the
ones that do compact usually forget by **age** — oldest messages first — which keeps huge
*finished* steps just because they're recent, and can evict the *active* step you're
mid-way through.

## The idea

PilotDAG gives the agent a **task DAG**. Each node declares its dependencies, its
execution tier (main agent / lightweight delegate / full sub-agent), and whether it's a
**compaction point** — a boundary after which its raw context is *reachability-dead* for
every remaining step. The extension builds the DAG, shows it to you, and compacts at
those boundaries. Compaction points come from the planner, so they are a well-informed
guess, not a proof — the recent context is always kept verbatim as a safety net.

The key shift: PilotDAG forgets by **"is this step finished?"**, not only by
*"is this message old?"*. Every finished step is itself a session entry, so the cut
lands on a **step boundary** — superseded finished steps go, the step you're on and
everything after it stays. Forgetting becomes structural, not chronological.

Two guards keep that safe:

- **Unfinished steps are never cut.** `next_wave` records where each step starts. The
  cut never goes past the start of a step that is still in progress, so its early file
  reads and notes survive.
- **The recent tail is always kept.** The newest `keepRecentTokens` (default 20k) stay
  verbatim, even if the step boundary would allow a deeper cut.

---

## See it: the meal-prep demo

> *"Prepare a meal for my wife: 1) get groceries, 2) wash + confirm the dish with her +
> cook it, 3) prepare drinks, 4) clean the dining area."*

`plan_task` draws the real task graph in the terminal — boxes side by side run in
parallel, and the lines show exactly which step feeds which — then waits for
**Proceed / Edit / Cancel**:

```text
◆ Plan ready — waiting for your approval  7 steps · 4 stages · up to 3 in parallel
  Add three new commands (wordcount, slugify, reverse) to textkit, register them, update …

                                ╭─ recon ─────────────── ◆ ╮
                                │ ○ Inspect repo           │
                                │   conventions            │
                                │ ready · delegate         │
                                ╰─────────────┬────────────╯
                ╭─────────────────────────────┼─────────────────────────────╮
                ▼                             ▼                             ▼
  ╭─ wc ─────────────────────╮  ╭─ slug ───────────────────╮  ╭─ rev ────────────────────╮
  │ · Implement wordcount cmd│  │ · Implement slugify cmd +│  │ · Implement reverse cmd +│
  │   + tests                │  │   tests                  │  │   tests                  │
  │ waiting · worker         │  │ waiting · worker         │  │ waiting · worker         │
  ╰─────────────┬────────────╯  ╰─────────────┬────────────╯  ╰─────────────┬────────────╯
                ╰──────────────┬──────────────┴──────────────┬──────────────╯
                               ▼                             ▼
                 ╭─ cli ────────────────────╮  ╭─ readme ─────────────────╮
                 │ · Register 3 commands in │  │ · Add 3 rows to README   │
                 │   src/cli.js             │  │   table                  │
                 │ waiting · inline         │  │ waiting · delegate       │
                 ╰─────────────┬────────────╯  ╰─────────────┬────────────╯
                               ╰──────────────┬──────────────╯
                                              ▼
                                ╭─ verify ─────────────────╮
                                │ · Run npm test and fix   │
                                │   failures               │
                                │ waiting · worker         │
                                ╰──────────────────────────╯
  ✓ done   ● running   ⇄ merge   ○ ready   · waiting   ◆ compaction point
```

While it runs, a short live widget sits above the editor:

```text
◆ PilotDAG  ━━━━━━━━━━━━─────────  14%  1/7 done  ● 2 running  ⇄ 1 to merge   click or /dag ⤢
  ✓ recon ─▶ ⇄ wc  ● slug  ● rev ─▶ · cli  · readme ─▶ · verify
  ↳ running slug, rev  ·  merge wc
```

- `◆` = compaction point. Tiers: `inline` (main agent), `delegate`, `worker` (sub-agents).
- **Cook ∥ Drinks run in parallel** (both only need Groceries) → two sub-agents.
- **The payoff moment:** standing at node `Clean`, everything from
  Groceries/Wash/Plates/Menu/Cook/Drinks is *reachability-dead* — ~90% of the context is
  safe to compact. PilotDAG fires there automatically, keeping only the `survives`
  summaries ("groceries acquired", "menu = butter chicken", "dish ready", "2 drinks ready").

No restart. No lost step. No human prompt in between. The agent managed its own memory.

---

## How it works

```
user: "complex task…"
  └─ agent calls plan_task(task)
       ├─ one LLM pass → DAG { nodes, deps, tier, compactionPoint, survives }
       ├─ shows a boxed, stage-by-stage graph in the terminal
       ├─ shows a ▶ Proceed / ✏ Edit / ✖ Cancel gate  (or auto-approves)
       └─ returns the approved DAG (persisted in the tool result)
  └─ agent executes nodes in order, calling mark_node(id, summary)
       ├─ live progress widget above the editor (click it, or /dag, for the full view)
       └─ at a ◆ compaction point, when context ≥ threshold → smart compaction is scheduled
  └─ turn_end → summarize the reachability-dead context (continue: true) → run keeps going
  └─ 🎉 task finished with a small, relevant context
```

Compaction uses the same engine as the manual `compact_context` tool: the most recent
~20k tokens stay **verbatim**, cuts land only on valid boundaries (no orphaned tool
results), and the summary is focused by the DAG's `survives` notes.

---

## Terminal UI

| Where | What you see |
|---|---|
| **Plan approval** | Boxed graph, stage by stage, with step status and tier |
| **Widget** (above the editor) | Progress bar, counts, one-line stage pipeline, what is running now |
| **Tool results** | One-glance cards: `✓ wc done ━━━── 3/7`, `▶ launch slug · rev (worktrees)`, `⇄ merged wc` |
| **Full view** | Scrollable overlay with the graph and every step's summary and files |

| Control | Action |
|---|---|
| **Click the widget** | Open the full view (Pi's fullscreen mode, the default, passes mouse clicks to it) |
| `/dag` | Open the full view (works everywhere). `/pilotdag` is an alias |
| In the full view | Scroll with **mouse wheel or drag**, ↑↓ / j k, PgUp PgDn, g G · **m** cycles the widget size · **Esc** closes |
| `/dag mini` · `/dag compact` · `/dag hide` | Set the widget size: 3 lines, 1 line, or hidden (footer shows `◆ PilotDAG 3/7`) |
| `ctrl+o` (Pi's expand key) | Expand a tool card to see full details |
| `alt+m` / `alt+g` | Optional shortcuts for widget size / full view. On macOS they need "Option as Meta" in your terminal settings |

How the graph is drawn: each row of boxes can run in parallel, lines show the real
dependencies, links already implied through another step are left out, and a rare link
that skips a row is written inside the box (`↖ after x`).

The widget leaves the screen when the plan finishes or is cancelled. All drawing uses
single-width symbols (no emoji), so lines never break or misalign in any terminal.

---

## Tools

| Tool | What it does |
|---|---|
| `plan_task(task)` | Decompose a complex task into a confirmable DAG with compaction points. Call **before** multi-step work. |
| `next_wave` | The next conflict-aware wave. Marks its sub-agent nodes **running** so they are never handed out twice. Read-only nodes parallelize freely; writers go in one disjoint-write lane (worktree-isolated, clean checkout required); surfaces merge checkpoints. |
| `mark_node(id, summary, outcome?)` | Mark a node done (or `failed` → back to pending) + record its surviving summary. Rejects nodes whose deps aren't done. Triggers compaction at 💾 nodes. |
| `mark_merged(ids)` | Confirm worktree nodes' patches are applied; unblocks their dependents. |
| `pilotdag_status` | Current DAG state as JSON (read-only). |
| `compact_context(instructions?)` | *(from the sibling extension)* manual, agent-judgment compaction at any boundary. |

### Execution tiers

| Tier | Use | Mechanism |
|---|---|---|
| **0** | Main agent / pure reasoning | Done inline; no child. |
| **1** | Light tool use, isolated context | pi-subagents **`delegate`** (inherits parent model). |
| **2** | Heavy / isolated / specialized | Full pi-subagents `worker`/`researcher` + worktree. |

The DAG carries the tier per node. **Orchestration is agent-driven:** `next_wave` tells
the main agent which nodes to spawn (and how), and the agent does the actual spawning via
the `subagent` tool — PilotDAG plans and guides, it never launches children itself.

### Conflict-aware parallel execution

Parallel sub-agents can conflict on the same file. PilotDAG prevents that at the graph
level with four mechanisms, surfaced by `next_wave`:

1. **Write-set-aware scheduling** — each node declares the files it `writes`; ready
   writers are grouped into **lanes of disjoint write sets** (parallel-safe within a lane,
   sequential across overlapping lanes). Overlap detection is conservative (paths, globs,
   directory containment) so it serializes rather than risks a conflict.
2. **Worktree isolation** — writer lanes run with `worktree: true` (pi-subagents native),
   so even a mispredicted write set can't corrupt anything. Outside a git repo it warns
   and falls back to sequential.
3. **Read-only parallelism** — nodes with no writes (research, review, analysis) have zero
   conflict risk and parallelize freely, no worktree needed.
4. **Merge checkpoints** — when a writer finishes in a worktree and a downstream node still
   needs its changes, `next_wave` raises a ⚠ MERGE CHECKPOINT to integrate before continuing.

The result: **don't create the conflict in the first place** (disjoint lanes), and if the
prediction was wrong, **the conflict still can't corrupt anything** (worktrees).

---

## Install

```bash
# from npm (once published)
pi install npm:pi-pilotdag

# or from git
pi install git:github.com/Parv17k/pi-pilotdag

# or try it for one session without installing
pi -e /path/to/pi-pilotdag
```

Requires **Pi ≥ 1.2** (tested on Pi 1.10) and Node ≥ 19. No runtime dependencies beyond the
host-provided `@earendil-works/pi-coding-agent` and `typebox`.

**Parallel sub-agents are optional** and need the [`pi-subagents`](https://pi.dev/packages/pi-subagents)
extension (`pi install npm:pi-subagents`). Without it, PilotDAG runs every node inline in
the main agent. Worktree isolation for writer nodes needs a git repo with at least one
commit and a clean checkout.

**Note on `compact_context`:** this package also ships the `compact_context` tool. If you
already load another extension that registers a tool with that name (for example an older
`~/.pi/agent/extensions/compact-context.ts`), remove one of them to avoid a clash.

## Configure

Add a `pilotdag` key to `~/.pi/agent/settings.json` (or your project's `.pi/settings.json`):

```jsonc
{
  "pilotdag": {
    "autoApprove": false,          // true → skip the confirm dialog and proceed
    "keepRecentTokens": 20000,     // recent-tail tokens kept verbatim
    "compactThresholdPercent": 70, // only auto-compact at a 💾 node above this % of window
    "requireApprovalOnEdit": true  // re-confirm after the user edits the plan
  }
}
```

**Confirm-by-default** is intentional: the plan can spawn sub-agents (money) and
compaction is hard to undo, so a 2-second glance at the DAG lets you veto before anything
costs you. Set `autoApprove: true` for trusted, unattended runs.

---

## How this differs

**Compaction extensions**

| | **pi-pilotdag** | billion-context | self-compact | smart-compact | posthorse |
|---|---|---|---|---|---|
| Trigger | **DAG compaction points** | model-decided, incremental | token thresholds | pressure / idle-at-80% | window rollover |
| Knows task shape? | **✅ yes (DAG)** | ❌ | ❌ | ❌ | ❌ |
| Architecture | native extension | **proxy** (rewrites stream) | extension | extension | extension |
| Run lifecycle | **continues in-place** | n/a | ends run, compacts idle | compacts idle | fresh window |
| What crosses the boundary | DAG-focused summary | reversible ranges | verbatim note | checked summary | agent notes (no summary) |

**Planning / parallel-execution extensions**

| | **pi-pilotdag** | [pi-dag-planner](https://github.com/tdclemens/pi-dag-planner) | [pi-tasks](https://pi.dev/packages/pi-tasks) |
|---|---|---|---|
| DAG plan + approval gate | ✅ | ✅ (`/dag-plan`) | structured plans, no DAG scheduler |
| Parallel sub-agents | ✅ via pi-subagents (agent-driven) | ✅ built-in scheduler, isolated `pi` processes | ❌ |
| Conflict handling | write-set lanes + worktrees + patch merge | declared `touches` + file locks | n/a |
| Compacts the **main** agent at step boundaries | **✅** | ❌ | snapshot on compaction |

PilotDAG's angle is combining the two: one task graph drives **both** parallel dispatch
**and** where the main agent's context gets compacted. Related research on subtask-aware
context ([Spine](https://arxiv.org/abs/2610.37224), [PAACE](https://arxiv.org/abs/2512.16970))
explores the same direction outside Pi.

---

## Research basis

PilotDAG brings research-grade, dependency-aware context management to Pi as a practical
extension. None of the work below is a Pi extension:

- **CWL — "Beyond Compaction: Structured Context Eviction for Long-Horizon Agents"**
  (arXiv 2606.11213). Typed, dependency-linked episodes → deterministic, LLM-free eviction.
  89 sequential tasks / 80M tokens with no measurable accuracy loss; **20–70%** lower
  inference cost under an 80k-token cap.
- **StateComp — "Learning When to Compress History in Long Horizon Agents"**
  (arXiv 2609.27298). Learns *when* a past interaction is safe to replace. **−52.27%**
  tokens on WorkBuddyBench, **12.67×** faster representation extraction.
- **Spine — "Compiling Subtask Trees into Structured Context for Long-Horizon Coding Agents"**
  (arXiv 2610.37224). Finished subtasks collapse to their results; evaluated in Codex and Pi.
- **ReCAP — "Persistent Context Graphs for Efficient Memory Compaction"**
  (arXiv 2609.40118). **~95%** latency cut; **+19.8 / +41.2 pts** over full history.
- **Graph-of-Context** (Lee & Li, IEEE Access 14, 2026). Recoverable fold/unfold and
  dependency-aware scoped fork for agent workflows.

A recurring finding: structure-aware compaction can match or even beat full context,
because removing stale noise reduces context rot (e.g. ReCAP's gains over full history).

---

## Roadmap

- [x] **v0** — `compact_context` (agent-judgment compaction, continue-in-place)
- [x] **v1** — `plan_task` + DAG + confirm gate + `mark_node` + widget + DAG-informed compaction
- [x] **v1.5** — agent-driven multi-agent orchestration (`next_wave`: tier→agent mapping, sub-agent task prompts)
- [x] **v1.6** — conflict-aware execution: write-set scheduling + worktree isolation + read-only parallelism + merge checkpoints
- [x] **v1.7** — race-safe event state, `running` status (no double dispatch), self-contained sub-agent prompts, patch-based merge + `mark_merged`, clean-checkout check
- [x] **v1.8** — compaction cuts at step boundaries (forget finished steps, not old messages)
- [x] **v1.9** — step start markers: compaction never cuts into an unfinished step; recent tail always kept
- [x] **v1.10** — terminal UI: boxed stage graph, compact / mini / hidden widget, scrollable full view (`alt+g`), result cards; glob-aware parallel lanes; clear "commit to keep the checkout clean" guidance
- [x] **v1.11** — real DAG edges (fan-out / fan-in lines, per-edge arrows, no crossings where avoidable, implied links hidden); Mac-friendly controls: click the widget, `/dag`, `m` in the full view
- [ ] **v2** — exact reachability-dead set analysis (CWL/StateComp-style) + deterministic eviction option
- [ ] **v2.7** — fully-automatic sub-agent spawning (extension launches children, not just guides)
- [ ] **v3** — auto mode: threshold-triggered DAG compaction with no agent prompt

---

## Development

```bash
# typecheck
npm run typecheck

# runtime smoke test (loads both extensions via jiti, mocked model; finds jiti from your Pi install,
# or set PILOTDAG_JITI=/path/to/jiti/lib/jiti.mjs)
npm test
```

## Known limitations

- Re-running `plan_task` mid-run starts a fresh plan; finished steps are not carried over.
- Compaction points come from the planner, so "safe to forget" is a best guess, not a proof.
- Only one lane of file-writing sub-agents runs at a time; later lanes wait.
- Sub-agents are launched by the agent following `next_wave`, not by the extension itself.

## License

MIT — see [LICENSE](LICENSE).
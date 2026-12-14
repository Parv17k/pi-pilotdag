# PilotDAG

**Give Pi a big task. See the plan, approve it, and watch independent steps run in parallel — without the agent losing track as its memory fills up.**

A [Pi](https://pi.dev) extension for long, multi-step coding tasks.

[![pi-package](https://img.shields.io/badge/pi-package-blue)](https://pi.dev/packages)
[![license: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)

![The plan, drawn as a graph, waiting for approval](docs/plan.png)

---

## What it does for you

- **You approve the plan before anything runs.** Your task is split into steps and drawn as a graph — arrows show what waits for what. Proceed, edit it in plain words, or cancel.
- **Independent steps run at the same time.** Three new features that touch different files? Three sub-agents, in parallel, each in its own copy of the repo. Their changes are merged back for you.
- **You always know where things stand.** A slim progress bar sits above your prompt. Click it to see the whole graph and what each finished step produced.
- **Long tasks don't fall apart.** As the conversation grows, finished steps are condensed to short summaries. The step in progress is never cut, and the agent keeps working without a restart.

---

## A run, step by step

### 1. Ask

Describe a multi-step task as you normally would. Pi plans it with PilotDAG on its own, or you can say *"use plan_task"*.

> Add `wordcount`, `slugify` and `reverse` commands, each with a test, register them in the CLI, update the README, and run the tests.

### 2. Approve

The plan appears as a graph (top of this page). Boxes side by side will run in parallel. Choose **Proceed**, **Edit plan**, or **Cancel**.

### 3. Watch

Steps launch as soon as what they need is done. Each event is one short line, and the progress bar updates live.

![Three sub-agents running in parallel, with the live progress bar](docs/running.png)

### 4. Look closer, any time

Click the progress bar (or type `/dag`) to open the full view: the live graph plus every step's result and files. Scroll with the mouse; `Esc` closes it.

![Full view: the graph and each step's details](docs/fullview.png)

### 5. Done

All steps are checked off, tests have run, and the progress bar folds away.

![A finished run](docs/done.png)

---

## Get started

```bash
pi install git:github.com/Parv17k/pi-pilotdag
```

Want parallel sub-agents? Also install [pi-subagents](https://pi.dev/packages/pi-subagents):

```bash
pi install npm:pi-subagents
```

Without it, PilotDAG still plans, tracks and compacts — the main agent simply does every step itself.

**Works best in a git repo** with at least one commit: that's what lets parallel steps work in separate copies safely.

To try it once without installing: `pi -e /path/to/pi-pilotdag`

---

## Controls

| To… | Do this |
|---|---|
| See the full graph and results | **Click the progress bar**, or type `/dag` |
| Scroll the full view | Mouse wheel, drag, or ↑ ↓ |
| Make the progress bar smaller | `m` in the full view, or `/dag mini` · `/dag hide` · `/dag compact` |
| See details of one step's event | `ctrl+o` on its line |

---

## Settings

All optional. Add to `~/.pi/agent/settings.json` (or `.pi/settings.json` in a project):

```jsonc
{
  "pilotdag": {
    "autoApprove": false,          // true = run plans without asking
    "requireApprovalOnEdit": true, // ask again after you edit a plan
    "compactThresholdPercent": 70, // condense finished steps once memory is this full
    "keepRecentTokens": 20000      // the newest part of the conversation is always kept as is
  }
}
```

---

## Good to know

- **The plan is the agent's best guess.** If a step looks wrong, use *Edit plan* — e.g. "merge the last two steps".
- **Steps that change the same files run one after another**, never at the same time.
- **Requires Pi 1.2 or newer** (tested on 1.10).
- PilotDAG includes a `compact_context` tool. If another extension also adds one, keep only one of them.

---

Related: [pi-dag-planner](https://github.com/tdclemens/pi-dag-planner) (DAG plans with its own scheduler) · research on plan-aware context: [Spine](https://arxiv.org/abs/2610.37224), [PAACE](https://arxiv.org/abs/2512.16970), [CWL](https://arxiv.org/abs/2606.11213)

Contributing: `npm test` · `npm run typecheck` · design notes in [PLAN.md](PLAN.md) · [MIT license](LICENSE)

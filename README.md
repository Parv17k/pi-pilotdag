<p align="center">
  <img src="https://raw.githubusercontent.com/Parv17k/pi-pilotdag/main/docs/header.svg" width="100%" alt="PilotDAG — plan big tasks as a graph, run independent steps in parallel">
</p>

<p align="center">
  <b>Give Pi a big task. See the plan, approve it, and watch independent steps run in parallel —<br>without the agent losing track as its memory fills up.</b>
</p>

<p align="center">
  <a href="https://pi.dev/packages"><img src="https://img.shields.io/badge/pi-extension-ff8c00?style=for-the-badge&labelColor=1c140c" alt="Pi extension"></a>
  <a href="https://github.com/Parv17k/pi-pilotdag/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-8ab860?style=for-the-badge&labelColor=1c140c" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/sub--agents-parallel-ffb347?style=for-the-badge&labelColor=1c140c" alt="Parallel sub-agents">
</p>

<p align="center">
  <a href="#get-started">Get started</a> · <a href="#a-run-step-by-step">See a run</a> · <a href="#controls">Controls</a> · <a href="#settings">Settings</a>
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/Parv17k/pi-pilotdag/main/docs/demo.gif" width="88%" alt="A PilotDAG run: explore, then wc, slug and rev in parallel, then wire and verify, until 6/6 done">
</p>

<p align="center"><img src="https://raw.githubusercontent.com/Parv17k/pi-pilotdag/main/docs/divider.svg" width="100%" alt=""></p>

## What it does for you

| You get | How it works |
|---|---|
| ◆ **Approve first** | Your task becomes a graph of steps. Proceed, edit it in plain words, or cancel. |
| ● **Run in parallel** | Steps that touch different files run as sub-agents at the same time, each in its own copy of the repo. |
| ━ **Live progress** | A slim bar above your prompt. Click it for the whole graph and every result. |
| ✓ **Stay on track** | Finished steps shrink to summaries as memory fills; the current step is never cut. |

<details>
<summary><b>More detail</b></summary>

- **You approve the plan before anything runs.** Your task is split into steps and drawn as a graph — arrows show what waits for what. Proceed, edit it in plain words, or cancel.
- **Independent steps run at the same time.** Three new features that touch different files? Three sub-agents, in parallel, each in its own copy of the repo. Their changes are merged back for you.
- **You always know where things stand.** A slim progress bar sits above your prompt. Click it to see the whole graph and what each finished step produced.
- **Long tasks don't fall apart.** As the conversation grows, finished steps are condensed to short summaries. The step in progress is never cut, and the agent keeps working without a restart.

</details>

<p align="center"><img src="https://raw.githubusercontent.com/Parv17k/pi-pilotdag/main/docs/divider.svg" width="100%" alt=""></p>

## A run, step by step

### 1. Ask

Describe a multi-step task as you normally would. Pi plans it with PilotDAG on its own, or you can say *"use plan_task"*.

> Add `wordcount`, `slugify` and `reverse` commands, each with a test, register them in the CLI, update the README, and run the tests.

### 2. Approve

The plan appears as a graph. Boxes side by side will run in parallel. Choose **Proceed**, **Edit plan**, or **Cancel**.

<p align="center"><img src="https://raw.githubusercontent.com/Parv17k/pi-pilotdag/main/docs/plan.png" width="92%" alt="The plan, drawn as a graph, waiting for approval"></p>

### 3. Watch

Steps launch as soon as what they need is done. Each event is one short line, and the progress bar updates live.

<p align="center"><img src="https://raw.githubusercontent.com/Parv17k/pi-pilotdag/main/docs/running.png" width="92%" alt="Three sub-agents running in parallel, with the live progress bar"></p>

### 4. Look closer, any time

Click the progress bar (or type `/dag`) to open the full view: the live graph plus every step's result and files. Scroll with the mouse; `Esc` closes it.

<p align="center"><img src="https://raw.githubusercontent.com/Parv17k/pi-pilotdag/main/docs/fullview.png" width="92%" alt="Full view: the graph and each step's details"></p>

### 5. Done

All steps are checked off, tests have run, and the progress bar folds away.

<p align="center"><img src="https://raw.githubusercontent.com/Parv17k/pi-pilotdag/main/docs/done.png" width="92%" alt="A finished run"></p>

<p align="center"><img src="https://raw.githubusercontent.com/Parv17k/pi-pilotdag/main/docs/divider.svg" width="100%" alt=""></p>

## Get started

```bash
pi install npm:pi-pilotdag
```

Want parallel sub-agents? Also install [pi-subagents](https://pi.dev/packages/pi-subagents):

```bash
pi install npm:pi-subagents
```

Without it, PilotDAG still plans, tracks and compacts — the main agent simply does every step itself.

**Works best in a git repo** with at least one commit: that's what lets parallel steps work in separate copies safely.

To try it once without installing: `pi -e npm:pi-pilotdag` · from GitHub: `pi install git:github.com/Parv17k/pi-pilotdag`

<p align="center"><img src="https://raw.githubusercontent.com/Parv17k/pi-pilotdag/main/docs/divider.svg" width="100%" alt=""></p>

## Controls

| To… | Do this |
|---|---|
| See the full graph and results | **Click the progress bar**, or type `/dag` |
| Scroll the full view | Mouse wheel, drag, or ↑ ↓ |
| Make the progress bar smaller | `m` in the full view, or `/dag mini` · `/dag hide` · `/dag compact` |
| See details of one step's event | `ctrl+o` on its line |

<p align="center"><img src="https://raw.githubusercontent.com/Parv17k/pi-pilotdag/main/docs/divider.svg" width="100%" alt=""></p>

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

<p align="center"><img src="https://raw.githubusercontent.com/Parv17k/pi-pilotdag/main/docs/divider.svg" width="100%" alt=""></p>

## Good to know

- **The plan is the agent's best guess.** If a step looks wrong, use *Edit plan* — e.g. "merge the last two steps".
- **Steps that change the same files run one after another**, never at the same time.
- **Requires Pi 1.2 or newer** (tested on 1.10).
- PilotDAG includes a `compact_context` tool. If another extension also adds one, keep only one of them.

<p align="center"><img src="https://raw.githubusercontent.com/Parv17k/pi-pilotdag/main/docs/divider.svg" width="100%" alt=""></p>

<sub>Related: [pi-dag-planner](https://github.com/tdclemens/pi-dag-planner) (DAG plans with its own scheduler) · research on plan-aware context: [Spine](https://arxiv.org/abs/2610.37224), [PAACE](https://arxiv.org/abs/2512.16970), [CWL](https://arxiv.org/abs/2606.11213)<br>
Contributing: `npm test` · `npm run typecheck` · design notes in [PLAN.md](https://github.com/Parv17k/pi-pilotdag/blob/main/PLAN.md) · [MIT license](https://github.com/Parv17k/pi-pilotdag/blob/main/LICENSE)</sub>

<p align="center">
  <img src="https://raw.githubusercontent.com/Parv17k/pi-pilotdag/main/docs/footer.svg" width="100%" alt="Built for Pi · plan → parallel → done">
</p>

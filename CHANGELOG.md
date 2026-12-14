# Changelog

## [1.0.0] - 2026-12-14

First public release.

- **Plan as a graph.** Big tasks become a DAG of steps you approve, edit in plain words, or cancel.
- **Parallel sub-agents.** Independent steps run at the same time (with [pi-subagents](https://pi.dev/packages/pi-subagents)), each in its own git worktree, and are merged back. A whole wave is one sub-agent call.
- **Live progress.** A slim progress bar above the prompt; click it or type `/dag` for the full graph with every step's result. `/dag mini`, `/dag hide`, `/dag compact` resize it.
- **Safe compaction.** Finished steps shrink to summaries as memory fills; the step in progress is never cut.
- Steps that write the same files run one after another; a dirty checkout runs writers one at a time.

# Resumable Agent CLI sessions

`lofibot agent` runs Claude Code (default) or Codex headless as a **session you can
inspect and continue**, instead of a black-box loop inside the framework.

```bash
lofibot agent start daily-report --dir ~/work/reports "write today's A-share close report"
lofibot agent status                 # all sessions; add a key for one
lofibot agent events daily-report    # what it did, step by step (--raw for the CLI's own lines)
lofibot agent continue daily-report "add a sector table"   # same CLI conversation
lofibot agent open daily-report      # prints: cd <dir> && claude --resume <id>  (take over by hand)
lofibot agent cancel daily-report
```

Without `--dir` the session runs in `LOFIBOT_HOME/agent-workspaces/<key>`. `--wait` blocks
until the turn ends and exits non-zero unless it completed. Pass `-` as the task to read it
from stdin.

## How it behaves

- The CLI runs **detached** and writes stdout to a file. Closing the terminal or restarting
  LofiBot neither kills it nor loses output; the next `status`/`events` settles the turn.
- Every CLI line is stored verbatim in `LOFIBOT_HOME/agent-sessions/<key>/events.jsonl`
  next to a normalized event (`session`, `text`, `tool_call`, `tool_result`, `error`,
  `result`). Files are private to the OS user and hold unredacted content.
- The task goes to the CLI on **stdin**, never argv, so a task cannot inject CLI options.
- Success is decided by the CLI's **result event**, not its exit code: Claude Code exits 0
  when not logged in and reports `is_error: true`. A turn with no result event is a failure.
- One running turn per session; `continue` while running is refused. Turns time out after
  30 minutes by default (`--timeout-min`, at most 6 hours) and the whole process group is
  killed on timeout or cancel.

## Configuration (owner only)

| Variable | Meaning |
| --- | --- |
| `LOFIBOT_AGENT_CLI` | `claude` (default) or `codex` |
| `LOFIBOT_AGENT_CLI_COMMAND` | executable name or absolute path |
| `LOFIBOT_AGENT_CLI_MODEL` | model passed to the CLI |
| `LOFIBOT_AGENT_CLI_PERMISSION` | Claude `--permission-mode`, default `acceptEdits` |
| `LOFIBOT_AGENT_CLI_SANDBOX` | Codex sandbox, default `workspace-write` |
| `LOFIBOT_AGENT_CLI_ENV` | comma-separated variable names to pass through, e.g. `ANTHROPIC_API_KEY` |

The child gets only the base environment allowlist plus the names listed above. It uses the
real `HOME`, so the CLI's own login and session store are what `continue` resumes.

**Unattended permission:** headless runs cannot answer permission prompts. With the default
`acceptEdits`, Claude Code edits files but denies shell commands that need approval. Setting
`bypassPermissions` or Codex `danger-full-access` lets it act freely; do that only in a
workspace you are prepared to lose.

## As the Worker backend

Set `LOFIBOT_AGENT_CLI=claude` (or `codex`), or `LOFIBOT_WORKER_BACKEND=agent-cli`, and every
normal ticket's Worker is a CLI session keyed by the ticket id (`LOFIBOT_WORKER_BACKEND=builtin`
forces the built-in Worker). The Router only answers and dispatches; it never waits for the
session.

- **Result path:** when a turn ends, its final message goes through the same `report_to_router`
  gate as a built-in Worker, so the gate still decides whether you hear it and the Router
  delivers it unchanged. A failed turn is reported as a failure with the real reason and the
  `lofibot agent open <ticket>` / `continue` commands.
- **Restart:** sessions keep running while LofiBot is down. On start, a turn that finished
  meanwhile is reported once and never re-run, even though restart recovery relaunches a
  replacement assignment. A real `lofibot retry` after a reported turn continues the same session.
- **Trace:** CLI steps appear as spans under the ticket's execution: `tool.invoke` (tool name,
  input, output, error), `agent.cli.message`, `agent.cli.result` (token counts), `agent.cli.error`.
- **Stop:** ending or stopping the ticket cancels its CLI. Follow-up messages on a ticket
  continue the same CLI conversation.
- **Fallback:** the built-in Worker runs when no CLI is configured, the executable is not on
  PATH, or the CLI cannot be launched. Speculative tickets always use the built-in Worker
  (it can roll back; a CLI cannot).
- **Market-close occurrences:** the CLI is told to end with `LOFIBOT_MARKET: report YYYY-MM-DD`,
  `source-failure` or `none`; a missing marker is reported as a failure rather than a report.

### What a CLI Worker cannot do

It has no LofiBot tools, so **no `request_approval`, no `schedule_follow_up`, no memory tools**.
Approvals and timed follow-ups must go through the Router (`manage_routine`) or the built-in
Worker. It also runs **outside LofiBot's sandbox**, with your own CLI permissions, login, global
`agents.md` and skills. With the default `acceptEdits` it cannot run shell commands that need
approval; see the permission note above before loosening it.

## Status

Verified against fake CLIs that emit the event shapes captured from the real binaries, and
against the real `claude` 2.1.325 and `codex-cli` 0.164.0 for flags, stdin delivery and error
paths. **Not yet run with a logged-in model.**

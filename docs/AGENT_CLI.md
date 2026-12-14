# Resumable Agent CLI sessions

`lofibot agent` runs an external coding agent headless as a **session you can inspect and
continue**, instead of a black-box loop inside the framework. Supported: **Claude Code**
(default), **Codex CLI**, **OpenCode**, **Hermes Agent**, **DeepSeek** (CodeWhale, formerly
DeepSeek TUI) and **Pi**. Pick one with `--kind` or `LOFIBOT_AGENT_CLI`.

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
| `LOFIBOT_AGENT_CLI` | `claude` (default), `codex`, `opencode`, `hermes`, `deepseek` or `pi` |
| `LOFIBOT_AGENT_CLI_COMMAND` | executable name or absolute path (default: `claude`, `codex`, `opencode`, `hermes`, `codewhale` then `deepseek`, `pi`) |
| `LOFIBOT_AGENT_CLI_MODEL` | model passed to the CLI, in that CLI's own format |
| `LOFIBOT_AGENT_CLI_PERMISSION` | see the permission table below |
| `LOFIBOT_AGENT_CLI_SANDBOX` | Codex sandbox, default `workspace-write` |
| `LOFIBOT_AGENT_CLI_ENV` | comma-separated variable names to pass through, e.g. `ANTHROPIC_API_KEY` |

The child gets only the base environment allowlist plus the names listed above. It uses the
real `HOME`, so the CLI's own login and session store are what `continue` resumes.

**Unattended permission:** headless runs cannot answer permission prompts, so each CLI needs a
stance chosen up front. Loosening it lets the agent act freely; do that only in a workspace you
are prepared to lose.

| CLI | Default | How to loosen |
| --- | --- | --- |
| Claude Code | `--permission-mode acceptEdits`: edits files, denies shell commands that need approval | `bypassPermissions` |
| Codex | sandbox `workspace-write` | `LOFIBOT_AGENT_CLI_SANDBOX=danger-full-access` |
| OpenCode | its own configured permissions | `bypassPermissions` adds `--auto` |
| DeepSeek (CodeWhale) | `--permission-mode accept-edits` | `full-access` |
| Hermes | **no** `--yolo`, so approvals use Hermes' own policy (see the note below) | `bypassPermissions` adds `--yolo` |
| Pi | none: Pi never asks for approval and runs with your full user permissions | not applicable |

## As the Worker backend

When no CLI is configured, the first normal Worker dispatch scans the supported CLI names on `PATH` (`claude`, `codex`, `opencode`, `hermes`, `deepseek`, then `pi`). The selected kind is saved under the current `LOFIBOT_HOME` and reused after restart. Set `LOFIBOT_WORKER_BACKEND=builtin` to disable discovery. Offline fixture tests set `LOFIBOT_ALLOW_MOCK_FIXTURE=1`, which also disables implicit host CLI discovery.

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
- **Trace:** each CLI turn is one `Agent CLI · <cli> · 第 N 轮` span where the Worker was launched,
  and every step the CLI took nests under it: its tool calls (`工具 · bash（opencode）`, with full
  input, output and error, labelled with the CLI so they are not mistaken for LofiBot's own tools),
  `Agent 回复`, `Agent 会话已建立`, `Agent 本轮结束` and, for CLIs that report usage per step,
  `Agent 用量`. Token counts sit on exactly one span per report, so the panel's total is exact.
  A failed turn is an ERROR span with the CLI's real message. A tool call is shown when its result
  arrives; one that never gets a result is shown as unanswered rather than dropped. Steps appear
  about 0.1 s after the CLI prints them, but a long-running tool call is not visible until it finishes.
- **Waiting for it:** `Runtime.jobsSettled()` (used by `lofibot chat` and `serve --once`) waits for CLI
  turns; shutdown does not, because a CLI session outlives the process by design. The desktop window does
  not wait either: see "Background tasks and late results" in `desktop/README.md`.
- **Stop:** ending or stopping the ticket cancels its CLI. Follow-up messages on a ticket
  continue the same CLI conversation.
- **Watchdog:** a CLI session that is producing output is alive however long the task runs, so a task
  that browses for several minutes is not failed after 60 seconds. The watchdog reads each running
  session's last output time from disk; a session that goes silent for the stuck limit (60 s by default,
  `stuckMs`) is nudged once and then failed, exactly like a silent built-in Worker. A long silent step
  inside the CLI (a slow build, one slow download) therefore counts as stuck: raise `stuckMs` if your
  tasks have long silent steps. This was found by running a real market-close task with OpenCode, which
  took 4 min 44 s and was failed at 2 minutes before the fix.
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

## Per-CLI notes and what was verified

All six take the task on **stdin** (Hermes via `--query-file -`), and all stream JSON events
that are normalized the same way. "Verified" means observed against the real binary on this
host; "from docs" means taken from the vendor's documentation only.

| CLI (version tested) | Session | Verified against the real binary | Not verified |
| --- | --- | --- | --- |
| Claude Code 2.1.325 | id chosen by LofiBot (`--session-id` / `--resume`) | flags, stdin, init/result events, not-logged-in result (exit 0 with `is_error`) | a logged-in run |
| Codex CLI 0.164.0 | id reported in `thread.started` (`exec resume`) | flags, stdin, 401 reconnect events, `turn.failed` | a logged-in run |
| OpenCode 1.19.0 | id reported on every event (`-s`) | **a full live run**: tool call, file written, resume remembered the earlier turn, usage, bad-model error, bad-session error | permission prompts (none arose) |
| Pi 1.4.0 | id chosen by LofiBot (`--session-id` creates or reuses) | flags, stdin delivery, session header, a 401: the **process exits 0** and only `stopReason:"error"` shows it | tool and success events (from docs) |
| Hermes 1.0.0 | named after the ticket and this LofiBot home (`-c <name> --create-if-missing`) | flags, stdin via `--query-file -`, init/result events, same name reuses the session, a different name does not | tool and message events, behaviour of approval prompts without `--yolo` |
| DeepSeek / CodeWhale 0.10.5 | id reported in `provider_request_receipt` (`--resume`) | flags, **stdin delivery (checked by hashing the prompt it reports)**, receipt/error/terminal-metadata/done events with a deliberately fake key | **the whole success path**: needs a DeepSeek key |

**DeepSeek / CodeWhale is experimental.** Its answer text and success value of `stop_reason`
are undocumented, so the adapter accepts the common text-event shapes. If it cannot find the
answer, the turn is reported as a failure and says so, rather than reporting an empty success.
It also has usage reporting **on by default**; turn it off with `codewhale config set telemetry false`.

**Hermes:** without `--yolo`, a headless run that needs approval may wait on a prompt nobody can
answer until the turn timeout (30 minutes by default). Set a shorter `--timeout-min`, or opt in
with `bypassPermissions` only in a disposable workspace. Hermes also writes its own session store
under `~/.hermes`; sessions are named with a hash of this LofiBot home so two homes never resume
each other's session.

**Pi:** it exits 0 on a provider error. The adapter therefore decides success from the last
assistant message's `stopReason` and `agent_settled`, never from the exit code.

`agent open <key>` prints the right command for each CLI (`claude --resume`, `codex resume`,
`opencode -s`, `pi --session`, `codewhale resume`, `hermes --resume`).

## Status

The executor, the commands and the Worker backend are tested with fake CLIs that print the
captured event shapes, plus real runs described in the table above. **No CLI has yet been run
as a LofiBot Worker with a logged-in model of the owner's.**

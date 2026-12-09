# Complete filewise offline regression — December 8

All **258** files matching `test/**/*.test.ts` were run sequentially with
`LOFIBOT_ALLOW_MOCK_FIXTURE=1`, `NODE_NO_WARNINGS=1`, Vitest's runner config
loader and one worker. Each file received its own TMPDIR. Only successful
test temporary directories created by this run were removed after the child
process finished; logs were retained. This avoided the earlier ENOSPC issue.

Result: **2,490 tests passed, 68 skipped, zero failures**. Vitest reports 252
files with passing tests and six entirely skipped files. All 258 commands
exited zero. Earlier desktop, Feishu and redactor failures did not recur.

Evidence directory: `/private/tmp/lofibot-filewise-suite-20261208-r1`:

- `summary.json`: all command outcomes.
- `results.jsonl`: exact file, exit code, elapsed time and log location.
- `test-counts.json`: aggregated test counts and per-file skip summaries.
- `logs/`: one complete log per test file.
- Runner: `/private/tmp/lofibot-filewise-suite-20261208.py`.

The retained evidence occupies approximately 1.1 MiB; disk availability was
about 1.6 GiB when the run finished. No user-owned data or historical Trace was
deleted. This is a complete filewise offline run, not a new single-process
parallel suite result and not a live task acceptance result.

## Skipped coverage

| File | Tests skipped |
| --- | ---: |
| delegate-agent-os-fault.test.ts | 7 |
| demos-real-channels.test.ts | 3 |
| evolution-isolate-eval-env.test.ts | 1 |
| external-effects-os-fault.test.ts | 22 |
| fill-vault.test.ts | 1 |
| live-demo.test.ts | 3 |
| live-desktop-memory.test.ts | 1 |
| live-e2e.test.ts | 7 |
| local-env-dev-workspace-linux.test.ts | 19 |
| sandbox-wrapper-probe.test.ts | 1 |
| store-readonly-writes.test.ts | 1 |
| team-live.test.ts | 2 |

These skips remain unverified coverage. In particular, this run does not prove
real IM/GitHub delivery, an authenticated X timeline, a live model task,
multi-day wall-clock reliability, or completion of all historical owner tasks.
The goal remains active and incomplete. The live WorkBuddy credit failure and
missing runtime X/Google authorizations remain external prerequisites.

After the full regression, a fresh live model probe at
`/private/tmp/lofibot-model-after-full-regression-20261208-r1` still failed.
The actual environment still has Google connectors disabled with no configured
credentials, and none of the three required X configuration fields present.
No additional offline test result resolves these external prerequisites.

# Historical task coverage audit — December 8

The goal remains all owner-assigned Instinct/Grokbot tasks, not only the recent
stock scenarios. The earlier temporary normalized inventories are no longer
present on this host. The original CoderBot export is still readable.

An additional reproducible candidate inventory selects `body.role=user` with
numeric sequence greater than 598: **151 entries, sequences 615–975**.
Source SHA-256:
`5452cf5946097326a52a1c8b899cda6b57712a91124654072a8b394dede2aff9`.
Private original text and sequence references stay outside Git at
`/private/tmp/lofibot-private-research/coderbot-after-598-candidates-20261208.jsonl`.
The manifest is alongside it. These are candidates, not 151 distinct tasks,
reviewed owner requests or successful executions. Earlier reconciled coverage
counts remain unchanged.

## Requirements recovered from this segment

| Historical references | Required behavior | Current acceptance gap |
| --- | --- | --- |
| 620, 632–639 | Complete runtime capabilities, maintain coherent architecture, report actual parallel work and progress | A full requirement-to-evidence audit remains outstanding; local regression passes do not prove this |
| 621–630, 637, 698, 709–717 | Verify real model availability and report exact provider errors | WorkBuddy route is configured and genuinely fails with exhausted credits; other products' historical availability is not current proof |
| 634–635, 681–682, 718 | Maintain repository, review code, verify CI and perform expressly requested Git operations | Historical merge/push requests are context, not renewed authorization for new external writes |
| 638 | Apply the referenced code-review methodology and make findings reviewable | Methodology and final repository acceptance need independent current evidence |
| 791, 865 | Report real active agent counts, models and task progress | Status must come from live process/session state; an old transcript or agent name list is insufficient |
| 874–875 | Isolate concurrent sessions, verify model calls, harden cross-machine daemon and vault/seccomp | Separate acceptance remains required; do not count local stock replay as coverage |
| 903 | Use actual IM and GitHub, not fake services, for real acceptance | Isolated CLI and scripted regressions are explicitly limited and do not satisfy this requirement |

## Provenance pitfalls

Historical `user` role is not equivalent to a direct owner request. This segment
contains forwarded agent completion reports, short status questions, login
context and authentication messages. The 22 entries not caught by initial
topic grouping were inspected: 16 are conversational/authentication context,
one is a relayed result, two ask for agent status, two concern model access and
implementation, and one sets the real-channel acceptance constraint. The
remaining 129 entries are still unreconciled candidates. Topic counts are
nonexclusive and must never be summed as unique task counts.

No historical API/quota claim, PR receipt or test summary is treated as a new
successful run. Private text and authentication content are not copied into
this repository. Instinct coverage and the rest of the Grokbot export remain
outstanding.

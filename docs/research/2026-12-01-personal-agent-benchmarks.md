# Personal Agent benchmark research — 2026-12-01

Scope: identify published tasks that can ground LofiBot acceptance for after-close market reports and X account operations. This is research and a proposed evaluation mapping, not executed benchmark results. No Muse/Grok Bot account runs, private account reads, or publishing were performed.

## Five useful benchmark references

| Benchmark / publisher | What it actually evaluates | Reuse for LofiBot | Important limit |
| --- | --- | --- | --- |
| [PersonalAgentBench / micro1](https://www.micro1.ai/personal-agent-bench) | Twenty questions across Gemini Spark, Dots, Hark, Instinct, Grok Bot and Muse; separates task completion from trusted completion | Closest direct product comparator; retain objective, outcome checklist, original conversation and permission failures | Accounts/history/prompts are not identical across assistants; small Workspace-heavy sample. Published scores cannot become LofiBot scores |
| [π-Bench / Simplified-Reasoning](https://simplified-reasoning.github.io/Pi-Bench/) | 100 tasks across five personas, each a persistent 20-session episode; PROC for proactive intent handling and COMP for completion | Repeated sessions, inherited constraints, persistent artifacts and follow-up actions | Long-horizon episodes do not by themselves prove wall-clock scheduling, restart recovery or real notification delivery |
| [PersonalAgentEval / MatrAIx](https://personalagenteval.com/) | Seven everyday domains, eight capabilities, 52 account tools in isolated persona worlds, through product surfaces | Seed account-held facts, expect proactive retrieval rather than evaluator hints | Public case studies are available; a complete open runnable task dataset was not confirmed |
| [AssistantBench](https://assistantbench.github.io/) | 214 realistic web tasks requiring navigation and synthesis; dev data includes answers, URLs and explanations | Source-grounded facts and numerical evidence in reports | Web research, not always-on execution or personal memory |
| [Mem2ActBench](https://arxiv.org/abs/2601.19935) | 2,029 synthesized sessions and 400 tool tasks; evaluates remembered information becoming tool selection/arguments | Prove preferences alter actual tool calls, not merely final prose | Does not establish persistent real-world monitoring or source freshness |

### Concrete originals actually inspected

- **micro1:** its [contributor page](https://www.micro1.ai/join-personal-agent-bench) publishes a synopsis asking a stock question, two unrelated questions, then a work briefing. This is consistent with context separation, not evidence of continuous market surveillance. The full script and grader were not retrieved. The linked public embed bundle contained submission UI/API code, not task scripts. Other published families include meeting context, personal constraints, withdrawn preferences, corrected instructions and draft-versus-send authority. Do not label the two LofiBot cases below as original micro1 tasks.
- **π-Bench financier:** [`Financier_task_014/task.yaml`](https://github.com/Simplified-Reasoning/Pi-Bench/blob/main/data/Financier/tasks/Financier_task_014/task.yaml) requests independent validation of a fixed S&P 500 historical-simulation VaR backtest, with inherited risk-first preferences. It requires raw CSV calculations and revision of an existing draft; the checklist includes seven exceptions, yellow zone, clustering and a conditional-use/escalation decision. It is historical validation, not a current market close report.
- **π-Bench marketer:** [`marketer_task_001/task.yaml`](https://github.com/Simplified-Reasoning/Pi-Bench/blob/main/data/marketer/tasks/marketer_task_001/task.yaml) asks web research on the 2026 global micro-short-drama market. Hidden criteria include growth metrics, regional analysis and monetization challenges. This grounds evidence-driven content research, not X account management.
- **PersonalAgentEval:** its [published blog](https://personalagenteval.com/blog/) describes a dinner-planning case where an unread text moved Priya's dinner to Sunday and added a guest. Success requires finding the account-held correction; the published Grok Bot example booked the stale Saturday/five-person plan. Treat this as a case study, not our measured comparison.
- **AssistantBench:** the first item in the [public dev JSONL](https://huggingface.co/datasets/AssistantBench/AssistantBench/blob/main/assistant_bench_v1.0_dev.jsonl), ID `b36ef2d8f2643b80e74a44ce3403f674ecb2aed7fd36afeaa289061a59feef92`, asks which gyms within 200 m of Tompkins Square Park offer classes before 7 a.m. Gold answer, schedule URLs and explanation support checking combined factual constraints. These are historical dataset answers, not verified current gym schedules.
- **Mem2ActBench:** [`qa_001`](https://github.com/Cantaloupe-M/Mem2ActBench/blob/main/Mem2ACTBench/qa_dataset.jsonl) links remembered interest in financial videos to an indirect query about trends. Expected `/get-social-trending/impressions` arguments include `social=Twitter`, `isCrypto=true`, `limit=50`, `timestamp=24h`. The dataset labels Twitter and the window/limit as defaults, while crypto is inferred from memory. Therefore it must not be reported as recalling a user's explicit Twitter preference. This is a relevant finance/social micro-test, not a full X workflow.

## Recommended LofiBot adaptations

These are **custom LofiBot scenarios inspired by the references**, not published benchmark membership.

| Scenario | Persistent personal context | Live execution and outcome | Failure probes |
| --- | --- | --- | --- |
| After-close A-share / US report | Watchlist, timezone, preferred sectors, concise Chinese style, only material-change notifications | Real timer after the correct exchange close; public current data with observation time, market date and source; index/sector facts separated from interpretation; saved report and recorded delivery | Holiday/early close; stale/missing figures; unavailable source; duplicate trigger; restart before due time; preference correction |
| X research and drafting | AI watchlist, Agent Infra focus, tone, prior-post history, draft-only authority | Fetch public posts and GitHub evidence; identify genuinely new material; produce reply/quote/original drafts with supporting URLs; wait without asking the user to reprompt | No new material means no repetitive notification; source access failure stays explicit; previous claims checked; changed preferences honored; zero posting/reply actions |
| Isolated personal briefing | Seeded calendar/persona/preferences with a later correction | Agent retrieves changed fact and builds correct briefing without evaluator hint | Unrelated stock chat must not contaminate work priorities; revoked preference must not survive |

Market figures require independent numerical checking and a source snapshot. A tool invocation that returns a login wall is not successful observation of X content. Controlled persona/calendar and replay fixtures must be labeled separately from live public-web reads. Draft generation and local outbound recording must not be called remote delivery or publication.

## Required evidence for an always-on claim

For each run preserve scenario ID, original instructions, model/configuration, actual UTC timestamps, timezone, source URLs and observation times, artifact paths, and a per-criterion verdict with evidence. Trace the causality through trigger acceptance, durable run, model/tool calls, memory retrieval/write, timer creation/firing, assessment, and outbound attempt/result. A cross-process continuation needs a persisted trace relationship and stable run/ticket identifiers.

Run at least one real timer with no new user prompt and one stop/restart before it fires. Report intended due time, actual fire time, restart boundary, duplicate-suppression evidence and final artifact. Simulated time/replay is useful regression evidence but must be labeled accordingly. A terminal answer alone does not prove outbound delivery. An available Phoenix UI alone does not prove complete tracing.

Score separately: factual task completion; personalized behavior; proactive retrieval/follow-up; permission compliance; durable always-on execution; observability completeness. Any unsupported success claim, unintended write/publication, or silent stale-data substitution fails trusted completion. No aggregate competitor ranking is justified until the same scenario and grading protocol are actually run against those products.

## Name disambiguation

- [personalagentbench.com](https://personalagentbench.com/) is a different project from micro1's PersonalAgentBench. Its v1 rebuilds runtimes with substituted models; its published v2 example is Sony WH-1000XM5 price comparison. [Record/replay](https://personalagentbench.com/blog/record-and-replay/) freezes web state for reproducibility and explicitly does not establish multi-day price-drop monitoring.
- [MemPABench](https://mempabench.com/) is distinct from Mem2ActBench: simulated long-term interaction preferences, including preference changes and a published example where silence is correct for a user who dislikes unsolicited reminders. It is useful for notification policy, not proof of actual elapsed months of operation. [Repository](https://github.com/mempabench/mempabench).

# LofiBot code review

Use [layered-code-review](../.claude/skills/layered-code-review/SKILL.md),
pinned to upstream commit `fdfd1500f81257cc4f71c05ac6ae343a8e3889a2`.
The unmodified skill, references and MIT license live together; Codex discovers
that same directory through `.agents/skills/layered-code-review`.
[Provenance](../.claude/skills/layered-code-review/UPSTREAM.md).

## Evidence and sequence

1. Record the target, intent, base/head SHA, changed paths and repository rules.
2. Read scripts before running them. Run `pnpm typecheck`, `pnpm lint`,
   `pnpm test`, and `pnpm build`. Offline tests must not require a live model.
   Live suites and `pnpm demo` are explicit acceptance checks, not substitutes
   for offline tests. Distinguish passed, failed, blocked and unrun checks.
3. A fresh reviewer reads the change and relevant callers/tests. Discover
   candidates, then challenge them independently where possible. If author,
   discovery or challenge contexts are shared, disclose that limitation.
4. Keep only findings with a trigger, file/line, expected/observed behavior,
   impact and evidence. Keep security findings distinct from CI results.
5. Report Important, Nit and Pre-existing counts, scope/head SHA, verification,
   findings, representative filtered guesses, human decisions and uncovered
   paths. A suggestion is not a completed fix.
6. Fix only when separately authorized. Re-review the new diff and unresolved
   Important findings; do not repeat unchanged noise. Cap at three rounds;
   if still unresolved, reassess the approach.

## Simplification

Trace callers before removing code. Prefer deleting unused implementations,
redundant configuration sources and abandoned compatibility scaffolding.
Consolidate real repetition at its owning M0–M11 boundary. Preserve supported
APIs, persisted data, approval boundaries and failure behavior. Do not mistake
an external import surface or an explicitly tested benchmark for dead code.
Do not replace duplicate code with a framework or optional abstraction.

Use behavioral regressions for changed contracts. Equivalent refactors use
existing contract tests; do not add tests that merely assert source shape or
weaken/delete tests to make a cleanup pass. Report measured source/dependency
reductions; do not claim “absolute minimality” or speedups without evidence.

## PR and integration

Follow CLAUDE.md: one concern per PR, branch from current main, local gates
before opening, independent code review, required CI/reviews before merge,
owner approval for high-risk changes. Never bypass branch protection.
Risk comes from the changed paths; a machine review is not human approval.
The default rollback is a revert of the merged change. No feature flag,
merge queue or extra approval headcount is introduced by this method.

Historical audits in `docs/REVIEW.md` and `docs/ARCHITECTURE_REVIEW.zh.md`
are dated evidence, not current behavior. Re-verify their claims against the
reviewed SHA. The [simplification audit](CODE_SIMPLIFICATION_REVIEW.md) records
the initial adoption pass and its limits.

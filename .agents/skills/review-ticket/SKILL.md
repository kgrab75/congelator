---
name: review-ticket
description: Independently review a Congelator ticket diff in read-only mode. Use for the first full review or a follow-up on corrections and regressions.
---

# Review a ticket

Use a session independent of implementation. Recommend a read-only sandbox and keep the review read-only regardless of the session's write permissions. Leave the worktree, Git index, refs, and GitHub state untouched. Run checks only when compatible with those restrictions.

Apply the [ticket verification policy](../../../CONTRIBUTING.md#codex-ticket-workflow). If verification is unavailable, provide provisional findings and withhold a favorable verdict. A historical review of a closed issue requires an explicit request.

Follow the [candidate handoff](../../../CONTRIBUTING.md#candidate-handoff). Verify the base and inspect the handed-off tree as the exact candidate. Check tracked changes, the real index, and relevant untracked files for omissions. Withhold a favorable verdict if the candidate is incomplete or its identity cannot be verified, or if any `BLOCKER` or `MAJOR` remains unresolved.

On the first pass, review the complete base-to-candidate diff against the ticket, [AGENTS.md](../../../AGENTS.md), and applicable ADRs. On follow-up, compare the previous and current trees and focus on corrections and introduced regressions. Review the full candidate again if the prior report or comparison is unavailable, or the base has changed.

Report in French with the base and candidate tree, checks and limits, and a readiness verdict. Give each finding its location, impact, and evidence. Distinguish verified defects from potential risks and explain how to verify the latter. Use `BLOCKER` for critical delivery-stopping defects, `MAJOR` for substantial defects to fix before delivery, `MINOR` for limited defects, and `SUGGESTION` for optional improvements. Minor findings and suggestions need not hold delivery. Report pending PR-specific CI as a merge gate outside the findings.

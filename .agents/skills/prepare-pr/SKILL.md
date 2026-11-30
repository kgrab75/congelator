---
name: prepare-pr
description: Prepare a pull request for a reviewed Congelator ticket by verifying the approved candidate, drafting PR text, and checking CI evidence. Publishing requires explicit approval.
---

# Prepare a pull request

Apply the [ticket verification policy](../../../CONTRIBUTING.md#codex-ticket-workflow). While verification is unavailable, limit work to provisional local analysis and suspend publication.

Apply the [candidate handoff and publication gates](../../../CONTRIBUTING.md#candidate-handoff). Compare the actual PR merge base and proposed tree with the pair covered by a favorable independent review and explicitly approved by the maintainer. Check the index, worktree, and untracked paths for scope or omissions. Stop publication if a `BLOCKER` or `MAJOR` remains unresolved, or if either approval or the pair cannot be verified. Send any changed pair for targeted independent re-review and renewed maintainer approval.

Draft an English Conventional Commit title and the body using the [PR template](../../../.github/pull_request_template.md). Report actual checks, limitations, and pending PR-specific CI. Use `Refs #<issue-number>` by default and leave closure to the maintainer after merge and post-merge verification. Use closing keywords only with explicit maintainer authorization.

Present the candidate and proposed operations for approval. An explicit approval can cover several named operations. Skill invocation alone grants none. Follow CONTRIBUTING.md and sandbox restrictions before committing, pushing, or creating a PR. Recheck the index before commit, the resulting commit tree and merge base before push, and the remote head and target base before creating the PR. If an operation fails or has an uncertain outcome, check its state before retrying and stay within the approved scope. Report in French. Leave required CI and branch protection in place and leave merging to the maintainer.

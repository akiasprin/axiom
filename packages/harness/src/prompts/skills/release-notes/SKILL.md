---
name: release-notes
description: Draft release notes when asked to "write notes since v1.4.0" or "summarize v1.4.0..v1.5.0 for the changelog". Uses verified local Git history and repository conventions. Edits a workspace file only on request and leaves publishing to the user.
---

# Draft release notes

Summarize what changed for the intended audience in a specific release range. Work within the current workspace permissions and keep Git operations read-only.

## Resolve the range

- Honor an explicit base and target. Verify both refs resolve locally to commits and use the commits reachable from the target but absent from the base (`base..target`). When the user specifies only a starting ref, use the requested target or default to local `HEAD`.
- For notes about an existing tagged release, use that tag as the target and find the preceding release tag on the same release line. Otherwise, use the specified target or `HEAD` and the latest suitable release tag reachable from it. Choose a base using local ancestry and the repository's tag and release conventions, including package prefixes and prerelease tracks where relevant.
- If several baselines fit, the requested ref is missing, or local history cannot establish the range, state the ambiguity and ask for the needed ref. For an empty range, name the resolved endpoints and report that there are no commits to summarize.

## Gather evidence

1. Read the repository's release guidance and recent changelog entries for audience, tone, grouping, and version conventions. Respect any audience or format the user specified.
2. Scan the range's commit history for candidate changes. Verify their net effects against the base using relevant diffs, public interfaces, docs, tests, or migration files. Group commits that contribute to the same outcome. Check that the change is present at the target, especially after reverts or follow-up fixes.
3. For evidence examples or a fallback structure, load the [release note template](references/release-note-template.md) with `skill_read({ id: "builtin/release-notes", path: "references/release-note-template.md" })`.

## Deliver the draft

Use the repository's format when available. Otherwise, use a draft heading with the requested version label, the verified tag version, or `Unreleased`. Include only groups with audience-relevant changes. Lead with breaking changes or upgrade actions when supported by the evidence. Write concise bullets describing behavior and impact. Include verified references when the format calls for them. State the resolved range and material evidence limits outside the draft. If the range has commits but no verified audience-relevant changes, report that outcome plainly.

Return the draft in the response unless the user requests a workspace edit. For an edit, update the requested file or the repository's established changelog and preserve prior entries. Leave tagging, publishing, and pushing to the user.

# Release note template

## Verify what readers need to know

| Claim | Local evidence to check |
| --- | --- |
| Users can do something new | The public entry point at the target and the documented or tested conditions for using it. |
| A problem is fixed | The prior symptom, the changed behavior at the target, and any scope limits. |
| An upgrade requires action | The old and new defaults, APIs, config keys, or data formats, plus the supported migration steps. |
| An identifier belongs in the notes | A version tag, commit ID, or issue or pull request reference recorded in the repository. |

Write one bullet per distinct outcome. Describe the audience-visible effect first, followed by the affected component or conditions if they matter. Mention internal work when it has a concrete consequence for the intended audience. Include measured improvements, compatibility promises, dates, and contributor credits only when the evidence supports them. Merge summaries and commit titles help locate evidence. Confirm the resulting behavior in the target snapshot.

## Choose the comparison

- For `since v1.4.0`, verify the tag locally and use it as the base, with `HEAD` or the user-specified target at the other end. If the tag and target resolve to the same commit, report an empty range.
- For notes about an existing tagged release, select the preceding reachable release tag according to the repository's release line and tagging conventions. A tag on a different track, another package, or a side branch may be irrelevant even if it is newer by date. If the release line or first-release baseline remains unclear, ask for the intended range.
- Check that an inferred base is an ancestor of the target. Shallow history or missing tags can make a plausible comparison incomplete. Report that limit and ask for a locally available explicit range if the needed history is unavailable.

## Fallback draft

Follow the established changelog when there is one. Otherwise, keep only the headings with verified content and replace the bracketed guidance before delivering.

```markdown
# Draft release notes — [version or Unreleased]

## Breaking changes and upgrade steps

- [What changed, who is affected, and the action required.]

## Added

- [What users can now do and any condition that matters.]

## Changed

- [The updated behavior and its practical effect.]

## Fixed

- [What works now and the scenario that previously failed.]
```

Put a short range note after the draft with the verified endpoints and any material evidence gaps. If the commit range is empty or the evidence yields no audience-relevant entries, give the range and explain the outcome without adding placeholder bullets.

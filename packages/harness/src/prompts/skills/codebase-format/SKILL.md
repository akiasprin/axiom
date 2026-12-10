---
name: codebase-format
description: Format uncommitted source files or an entire project using the repository's existing formatting rules. When a repository has no rules, ask whether to codify its prevailing style or adopt the language ecosystem's recommended style.
---

# Format repository code

## Discover the existing rules

Start with read-only inspection of the repository root and relevant packages. Read contributor instructions, formatter configuration and ignore files, dependency manifests and lockfiles, and formatting commands in scripts, CI, or hooks. Resolve the formatter, version when pinned, configuration, and file coverage for each relevant language or package. Treat a repository command that deliberately uses tool defaults as an existing convention. A formatter dependency alone does not establish that convention. In mixed repositories, keep any rules already in use and ask about permission only for code that lacks rules.

## Resolve the scope

Honor the user's scope. If it is unspecified, ask whether to format uncommitted source files or the entire project. Explain that uncommitted mode formats current working-tree copies of eligible changed files and leaves the Git index intact.

- **Uncommitted files.** Combine staged and unstaged paths from `git diff --cached --name-only --no-renames --diff-filter=ACMT -z --` and `git diff --name-only --no-renames --diff-filter=ACMT -z --` with non-ignored untracked paths from `git ls-files --others --exclude-standard -z`. Deduplicate the paths, keeping NUL-delimited handling for unusual filenames. If no eligible files remain, report that result.
- **Entire project.** Use the repository's project-wide formatting entry point when its file selection fits the requested scope and exclusions. For languages or packages that need explicit paths, select tracked and non-ignored untracked source files in the project.

Respect formatter excludes and repository rules for generated and vendored code. Keep the selection to existing regular source files inside the repository. Skip unresolved merge paths. Pass explicit paths in uncommitted mode. If the project command only formats the entire tree, use the same formatter and configuration with explicit file arguments when supported. If the formatter cannot respect the requested scope, report the limitation and ask before expanding it.

## Choose a permission where rules are missing

Ask the user to choose one of these options before writing configuration or formatting the code that lacks rules. Use `request_user_input` when available. A choice the user already made for this task is sufficient.

1. **Codify the repository's prevailing style.** Sample representative source across the affected packages and languages. Identify consistent rules the formatter can express, such as indentation, quote style, and trailing commas. Compare formatter output against representative files to check that the settings preserve the prevailing style. If material conventions conflict, ask which style to adopt.
2. **Adopt the ecosystem's recommended style.** Use the language's official formatter and defaults when available. Otherwise, use a supported formatter and the style recommended by the relevant ecosystem or framework documentation. Verify the recommendation and the formatter's supported options.

For either choice, write the formatter's standard configuration file at the appropriate repository or package root so future runs can reproduce the rules. Use the smallest configuration that expresses the chosen style and applies to the intended files. Preserve existing rules in other packages. If a formatter has no configuration file, document the standard command and any required version in existing contributor guidance.

## Format and verify

Use the repository's formatter and configured defaults for each applicable target. If the repository documents a style without naming a formatter, use a compatible tool if it can reproduce the documented rules. If a required formatter is unavailable, tell the user which formatter is missing for which language and how to install the repository's version using its existing setup instructions, where available. Keep unrelated whitespace cleanup out of implementation edits and use this workflow for formatting requests. Run the formatter for the selected scope and keep the Git index intact. Limit changes to formatting and any requested configuration.

Run the formatter's check mode on the same scope when available. Inspect the diff to verify that the work stayed in scope and that the formatter made no unrelated changes. Report the scope, formatter used, configuration written, and any files skipped or checks that could not run.

# Agent Skills

**Status** · Built-in skills implemented; local external skill discovery remains a lightweight proposal.

Skills package task-specific workflows and on-demand reference files in the [Agent Skills `SKILL.md` format](https://agentskills.io/specification). Keep `AXIOM.md` / `AGENTS.md` for project-wide rules and [Extensions](./extensions.md) for executable tool integrations; skills use the current run's existing tools and permissions. [Skill catalog](../packages/harness/src/skills/catalog.ts) · [Skill runtime](../packages/harness/src/skills/run.ts)

## Built-in skills

Axiom currently ships **4 built-in skills** registered in [catalog.ts](../packages/harness/src/skills/catalog.ts):

| Skill ID | Purpose |
| --- | --- |
| `builtin/browser-camoucat` | Routes browser tasks to Camoucat tools and on-demand method references/presets. |
| `builtin/codebase-format` | Formats modified repository files according to project conventions. |
| `builtin/frontend-design` | Guides visual design, typography, layout, motion, and review rubrics. |
| `builtin/release-notes` | Resolves a Git range and drafts structured release notes from a template. |

CLI controls:

- `/skills` — list available built-ins.
- `/skills show <id>` — inspect a skill's metadata, instructions, and resource paths.
- `/skills use <id> <task>` — start an explicit run from an idle terminal.
- `--skill <id> -p '<task>'` — select a skill explicitly for a one-shot run (unique short names such as `codebase-format` or `release-notes` are accepted).

```sh
npm run axiom -- --skill codebase-format -p 'Format my uncommitted source files.'
npm run axiom -- --skill release-notes -p 'Draft release notes from v1.4.0 to v1.5.0.'
```

## Runtime behavior

- **On-demand loading:** The model sees a budgeted catalog of eligible skills and activates one with `skill_load({ id })`. Once active, `skill_read({ id, path })` loads bundled `references/` or text assets on demand. Both tools execute serially through `ToolRegistry`.
- **Transient context placement:** Loaded skill instructions and resources are injected once per request in a structured, bounded internal context block outside developer messages and durable compaction checkpoints (so compaction compacts ordinary history without duplicating or losing active skill context). Provider-side automatic compaction is disabled while a request carries active skill context.
- **Session persistence and recovery:** Skill IDs, content-hash revisions, and resource paths are recorded in the turn/tool journal so `--resume`, `/retry`, and `/rewind` replay or discard skill state deterministically. Loaded built-in skills remain available across turns in the session; scheduled runs, Sketch mode, and delegated task-graph runs keep separate skill context.
- **Budgets** ([skills.ts](../packages/settings/src/skills.ts)): 512 KiB per package, 16 KiB per `SKILL.md`, and 150 KiB of active text across up to 4 active skills.

## Proposed Phase 2: Local external skills (lightweight)

If local user/project skills are added later, keep the mechanism minimal and strictly opt-in:

1. **Two local roots only:** `~/.axiom/skills/<name>/` (`user/<name>`) on native hosts and `.agents/skills/<name>/` (`workspace/<root-key>/<name>`) inside connected roots. Never let an external skill shadow a `builtin/*` ID.
2. **Session-scoped revision approval:** Compute a deterministic SHA-256 digest over `SKILL.md` and bundled files; require explicit local approval (`/skills trust <id>@<sha256>` or `--trust-skill`) before sending external skill text to the model, with a separate `--implicit` opt-in for automatic model selection. No persistent trust database or remote package installer is required in Phase 2.
3. **Strict file-boundary reads:** Parse YAML strictly (rejecting aliases, custom tags, and duplicate keys) and read external packages with symlink-safe, bounded file checks inside authorized roots.

## Verification

Covered by [skills.test.ts](../packages/harness/test/skills.test.ts) and CLI skill tests in [piped_exit.test.ts](../packages/tui/test/piped_exit.test.ts).

# Repository instructions

Use the formatter configuration in `dprint.json` for source changes. Before handing off source changes, format the files you edited with `npm run format -- <paths>` and run `npm run format:check`. Keep formatting changes scoped to the task.

When asked to recover an earlier Axiom conversation in Docker, start with `/axiom-state`. If it is outside the current file scope, request access with `connect_directory`. [Session journal lookup](docs/agent-harness.md#read-previous-axiom-conversations-in-docker)

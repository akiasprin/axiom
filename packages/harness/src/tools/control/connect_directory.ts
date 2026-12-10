import { resolvePermissions, type AgentTool } from "@axiom/core";
import { toolPrompts } from "../../prompts/tools.ts";
import type { SessionStore } from "../../session/session.ts";

export function createConnectDirectoryTool(
  session: SessionStore,
  validateConnection?: (directory: string) => void,
): AgentTool<{ path: string; justification: string }> {
  return {
    name: "connect_directory",
    description: resolvePermissions(session.header.permission).autoApprove
      ? toolPrompts.connectDirectory.bypassDescription
      : toolPrompts.connectDirectory.description,
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          minLength: 1,
          description: toolPrompts.connectDirectory.path,
        },
        justification: {
          type: "string",
          minLength: 1,
          description: toolPrompts.connectDirectory.justification,
        },
      },
      required: ["path", "justification"],
      additionalProperties: false,
    },
    async execute({ path, justification }, ctx) {
      if (!justification.trim())
        throw new Error("A reason for connecting the directory is required.");
      // The reason is shown in the approval panel; hidden control or format characters could disguise it.
      if (
        /[\x00-\x1f\x7f-\x9f]|\p{Cf}/u.test(justification) ||
        justification.length > 500
      ) {
        return {
          content:
            "CONNECT_UNDISPLAYABLE: the reason must be one line of at most 500 visible characters.",
          isError: true,
        };
      }
      const directory = session.resolveDirectory(path);
      const scopeNote = ctx.flowWorkspaceRoot
        ? "\nThe Worktree Flow checkout remains the active tool workspace."
        : "";
      if (session.connectedDirs.includes(directory))
        return { content: `Already connected: ${directory}${scopeNote}` };
      validateConnection?.(directory);
      // The permission is read when the call runs, not when the tool was built.
      const { autoApprove } = resolvePermissions(session.header.permission);
      if (!autoApprove && !ctx.requestApproval)
        return {
          content:
            "Directory approval requires an interactive TUI. Use /connect <path> or start Axiom with --connect <path>.",
          isError: true,
        };
      ctx.signal?.throwIfAborted();
      const approved =
        autoApprove ||
        (await ctx.requestApproval?.(
          {
            kind: "connect_directory",
            directory,
            permission: session.header.permission,
            justification,
            callId: ctx.callId,
          },
          ctx.signal,
        ));
      ctx.signal?.throwIfAborted();
      if (!approved)
        return {
          content: `Directory connection denied: ${directory}`,
          isError: true,
        };
      session.connectDirectory(path, directory);
      return {
        ...(autoApprove ? { meta: { approval: "automatic" } } : {}),
        content: `Connected directories (${session.header.permission}): ${JSON.stringify(session.connectedDirs)}. Use absolute paths.${scopeNote}`,
      };
    },
  };
}

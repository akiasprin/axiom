export const skillContextHeader =
  "[Axiom skill context. Use a workflow or resource here only when it applies to the current task. It is already loaded. The user controls the task and scope, and current tool and permission limits apply.]";

export const skillToolPrompts = {
  load: "Load a built-in workflow when the current task needs its full instructions. Workflows in Axiom skill context are already loaded. Use retained workflows only when they apply to the current task.",
  read: "Load a referenced text resource when it is needed and absent from Axiom skill context. Use the active workflow's qualified ID and the exact relative path from its instructions.",
} as const;

// Distlang slash commands. OpenCode 2 runs a plugin command's executor instead of
// sending the prompt to the model, so no hook interception is needed.

export const distlangCommandNames = ["distlang-start", "distlang-stop", "distlang-status", "distlang-view", "distlang-view-local", "distlang"];

export const distlangCommands = [
  {
    name: "distlang-start",
    description: "Sign in and enable Distlang Agent Debugger uploads",
    action: "start",
  },
  {
    name: "distlang-stop",
    description: "Disable Distlang Agent Debugger uploads and sign out",
    action: "stop",
  },
  {
    name: "distlang-status",
    description: "Show Distlang Agent Debugger upload status",
    action: "status",
  },
  {
    name: "distlang-view",
    description: "Open the current Agent Debugger session in the browser",
    action: "view",
  },
  {
    name: "distlang-view-local",
    description: "Start or open the local Distlang Agent Debugger",
    action: "view-local",
  },
];

export function splitArguments(text) {
  if (Array.isArray(text)) {
    return text.map((entry) => String(entry ?? "").trim()).filter(Boolean);
  }
  return typeof text === "string" ? text.trim().split(/\s+/).filter(Boolean) : [];
}

// /distlang-view ses_123 -> { action: "view", args: ["ses_123"] }
export function commandInvocation(command, text) {
  const args = splitArguments(text);
  return {
    name: "distlang",
    action: command.action,
    args,
    raw: args.length > 0 ? `/${command.name} ${args.join(" ")}` : `/${command.name}`,
  };
}

// /distlang status | start | stop | login | logout | view [session-id] | view-local
export function legacyCommandInvocation(text) {
  const args = splitArguments(text);
  return {
    name: "distlang",
    args,
    raw: args.length > 0 ? `/distlang ${args.join(" ")}` : "/distlang",
  };
}

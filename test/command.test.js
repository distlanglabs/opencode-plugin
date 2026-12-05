import assert from "node:assert/strict";
import test from "node:test";

import { commandInvocation, distlangCommandNames, distlangCommands, legacyCommandInvocation } from "../src/command.js";

test("registers every distlang command with OpenCode", () => {
  assert.deepEqual(distlangCommands.map((command) => command.name), [
    "distlang-start",
    "distlang-stop",
    "distlang-status",
    "distlang-view",
    "distlang-view-local",
  ]);
  for (const command of distlangCommands) {
    assert.ok(distlangCommandNames.includes(command.name));
    assert.ok(command.description);
    assert.ok(command.action);
  }
});

test("passes command arguments through to the matching action", () => {
  assert.deepEqual(commandInvocation({ name: "distlang-view", action: "view" }, "ses_123"), {
    name: "distlang",
    action: "view",
    args: ["ses_123"],
    raw: "/distlang-view ses_123",
  });
  assert.deepEqual(commandInvocation({ name: "distlang-status", action: "status" }, ""), {
    name: "distlang",
    action: "status",
    args: [],
    raw: "/distlang-status",
  });
  assert.deepEqual(commandInvocation({ name: "distlang-view", action: "view" }, undefined), {
    name: "distlang",
    action: "view",
    args: [],
    raw: "/distlang-view",
  });
});

test("keeps the legacy /distlang subcommand form", () => {
  assert.deepEqual(legacyCommandInvocation("status"), { name: "distlang", args: ["status"], raw: "/distlang status" });
  assert.deepEqual(legacyCommandInvocation("  view   ses_123 "), { name: "distlang", args: ["view", "ses_123"], raw: "/distlang view ses_123" });
  assert.deepEqual(legacyCommandInvocation("view-local"), { name: "distlang", args: ["view-local"], raw: "/distlang view-local" });
  assert.deepEqual(legacyCommandInvocation(""), { name: "distlang", args: [], raw: "/distlang" });
});

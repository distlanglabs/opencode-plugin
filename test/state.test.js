import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readPluginState, writePluginState } from "../src/state.js";

test("capture requires explicit enablement and preserves saved settings", async () => {
  const dir = await mkdtemp(join(tmpdir(), "distlang-state-"));
  const old = process.env.DISTLANG_OPENCODE_STATE_FILE;
  process.env.DISTLANG_OPENCODE_STATE_FILE = join(dir, "state.json");
  try {
    assert.equal((await readPluginState()).enabled, false);
    await writeFile(process.env.DISTLANG_OPENCODE_STATE_FILE, "{}");
    assert.equal((await readPluginState()).enabled, false);
    await writePluginState(true);
    assert.equal((await readPluginState()).enabled, true);
    await writePluginState(false);
    assert.equal((await readPluginState()).enabled, false);
  } finally {
    if (old === undefined) delete process.env.DISTLANG_OPENCODE_STATE_FILE;
    else process.env.DISTLANG_OPENCODE_STATE_FILE = old;
    await rm(dir, { recursive: true, force: true });
  }
});

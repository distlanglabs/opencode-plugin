import assert from "node:assert/strict";
import test from "node:test";
import { createRecorder, parseModelIdentities } from "../src/recorder.js";
import { createV2Bridge, systemContributors } from "../src/v2.js";

// Event and hook shapes below are the ones OpenCode 2.4 sends.
const directory = "/tmp/fixture";
const sessionID = "ses_db82162bbffe1qfuWhmZEUGetR";
const userID = "msg_247de9d4f001P8RBd1ngB13hFt";
const assistantID = "msg_247dea078001YC93L5JGXablvb";
const started = 1796502102146;

function createFixture() {
  const recorder = createRecorder({ project: { name: "fixture" }, directory });
  const bridge = createV2Bridge(recorder);
  return { recorder, bridge };
}

function usage(input, output, cacheRead = 0) {
  return { input, output, reasoning: 0, cache: { read: cacheRead, write: 0 } };
}

test("OpenCode 2 step events preserve the matching declared identity", () => {
  const revision = "e123c583d8cea643b7fec941d9b4b925a4ca4c2b";
  const modelIdentities = parseModelIdentities(JSON.stringify([{ provider: "modal", model: "endpoint", repository: "zai-org/GLM-5.4", revision, adapter: null }]));
  const recorder = createRecorder({ directory, modelIdentities });
  const bridge = createV2Bridge(recorder);
  bridge.prompt({ sessionID, messageID: userID, prompt: { text: "Hello" } });
  bridge.stepStarted({ created: started, data: { sessionID, assistantMessageID: assistantID, model: { providerID: "modal", id: "endpoint" }, started } });
  bridge.stepEnded({ created: started + 30, data: { sessionID, assistantMessageID: assistantID, finish: "stop", tokens: usage(10, 2) } });
  const step = recorder.snapshotSession(sessionID, "success", started + 40).interactions[0].steps[0];
  assert.equal(step.payload_json.model_identity.revision, revision);
  assert.equal(step.payload_json.model_identity.confidence, "declared");
});

test("records a prompt, a tool call, a file edit, and the model call that requested them", () => {
  const { recorder, bridge } = createFixture();

  bridge.prompt({ sessionID, messageID: userID, prompt: { text: "Create probe-target.txt" }, delivery: "steer" });
  bridge.context({
    sessionID,
    agent: "build",
    model: { providerID: "openai", id: "gpt-6.2-astra-fast" },
    system: [
      { type: "text", text: "You are an AI agent running in OpenCode." },
      {
        type: "text",
        text: "# Code Mode\nUse search.\nToday is 2026-12-05.",
        metadata: { experimental: { instructions: [{ key: "core/codemode", text: "Use search." }, { key: "core/date", text: "Today is 2026-12-05." }] } },
      },
    ],
  });
  bridge.stepStarted({
    type: "session.step.started",
    created: started,
    data: { sessionID, assistantMessageID: assistantID, agent: "build", model: { id: "gpt-6.2-astra-fast", providerID: "openai" }, started },
  });
  bridge.stepFirstToken({ type: "session.step.first-token", created: started + 4000, data: { sessionID, assistantMessageID: assistantID } });
  bridge.toolBefore({ tool: "shell", sessionID, messageID: assistantID, id: "call_a7454b26", input: { command: "printf ok > probe-target.txt" }, codemode: false });
  bridge.toolAfter({
    tool: "shell",
    status: "completed",
    sessionID,
    messageID: assistantID,
    id: "call_a7454b26",
    result: { output: { exitCode: 0 }, content: [{ type: "text", text: "8\n" }], metadata: { status: "completed" } },
  });
  assert.equal(bridge.consumeDirty(sessionID), true);

  const snapshot = bridge.stepEnded({
    type: "session.step.ended",
    created: started + 9000,
    data: { sessionID, assistantMessageID: assistantID, finish: "tool-calls", cost: 0.012, tokens: usage(217, 22, 5120), files: ["probe-target.txt"] },
  });
  assert.deepEqual(snapshot, { sessionID });

  const payload = recorder.snapshotSession(sessionID, "success", started + 10000);
  const interaction = payload.interactions[0];
  assert.equal(interaction.prompt, "Create probe-target.txt");
  assert.deepEqual(
    interaction.steps.map((step) => step.kind),
    ["tool_call", "file_edit", "llm_call"],
  );

  const [toolStep, fileStep, llmStep] = interaction.steps;
  assert.equal(toolStep.tool_name, "shell");
  assert.equal(toolStep.payload_json.call_id, "call_a7454b26");
  assert.equal(toolStep.payload_json.parent_llm_step_id, llmStep.id);
  assert.equal(toolStep.payload_json.relationship, "requested_by_model");

  assert.equal(fileStep.payload_json.file_path, "probe-target.txt");
  assert.equal(fileStep.payload_json.parent_tool_step_id, toolStep.id);
  assert.equal(fileStep.payload_json.relationship, "caused_by_tool");

  assert.equal(llmStep.provider, "openai");
  assert.equal(llmStep.model, "gpt-6.2-astra-fast");
  assert.equal(llmStep.input_tokens, 5337);
  assert.equal(llmStep.cached_tokens, 5120);
  assert.equal(llmStep.cost_usd, 0.012);
  assert.equal(llmStep.first_token_at, new Date(started + 4000).toISOString());
  assert.equal(llmStep.first_token_latency_ms, 4000);
  assert.equal(llmStep.payload_json.message_id, assistantID);
  assert.equal(llmStep.payload_json.parent_message_id, userID);
  assert.equal(llmStep.payload_json.caused_by.type, "tool_result");
  assert.equal(llmStep.payload_json.caused_by.step_id, toolStep.id);
  // Details are sorted by estimated tokens, largest first.
  assert.deepEqual(
    llmStep.details.map((detail) => detail.category),
    ["instructions", "system_prompt", "user_prompt", "tool_output"],
  );
});

test("uses the step's finished text as the model response", () => {
  const { recorder, bridge } = createFixture();
  bridge.prompt({ sessionID, messageID: userID, prompt: { text: "Say hello" }, delivery: "steer" });
  bridge.stepStarted({ created: started, data: { sessionID, assistantMessageID: assistantID, agent: "build", model: { providerID: "openai", id: "m" }, started } });
  bridge.textEnded({ created: started + 10, data: { sessionID, assistantMessageID: assistantID, ordinal: 0, text: "Hello" } });
  bridge.textEnded({ created: started + 20, data: { sessionID, assistantMessageID: assistantID, ordinal: 1, text: "world" } });
  bridge.stepEnded({ created: started + 30, data: { sessionID, assistantMessageID: assistantID, finish: "stop", cost: 0, tokens: usage(10, 2) } });

  const llmStep = recorder.snapshotSession(sessionID, "success", started + 40).interactions[0].steps[0];
  assert.equal(llmStep.kind, "llm_call");
  assert.equal(llmStep.title, "Hello\nworld");
  assert.equal(llmStep.first_token_at, null);
});

test("marks a failed model call as an error step", () => {
  const { recorder, bridge } = createFixture();
  bridge.prompt({ sessionID, messageID: userID, prompt: { text: "Try again" }, delivery: "steer" });
  const snapshot = bridge.stepFailed({
    created: started,
    data: { sessionID, assistantMessageID: assistantID, error: { message: "rate limited" }, cost: 0, tokens: usage(5, 0) },
  });
  assert.deepEqual(snapshot, { sessionID });
  const payload = recorder.snapshotSession(sessionID, "error", started + 10);
  assert.equal(payload.interactions[0].steps[0].status, "error");
  assert.equal(payload.session.status, "error");
});

test("marks a failed tool call as an error step", () => {
  const { recorder, bridge } = createFixture();
  bridge.prompt({ sessionID, messageID: userID, prompt: { text: "Run it" }, delivery: "steer" });
  bridge.toolBefore({ tool: "shell", sessionID, messageID: assistantID, id: "call_1", input: {}, codemode: false });
  bridge.toolAfter({ tool: "shell", status: "error", sessionID, messageID: assistantID, id: "call_1", error: { message: "exit 1" } });
  const toolStep = recorder.snapshotSession(sessionID, "success", Date.now()).interactions[0].steps[0];
  assert.equal(toolStep.status, "error");
});

test("marks steps as plan mode when the session uses the plan agent", () => {
  const { recorder, bridge } = createFixture();
  bridge.prompt({ sessionID, messageID: userID, prompt: { text: "Plan the change" }, delivery: "steer" });
  bridge.stepStarted({ created: started, data: { sessionID, assistantMessageID: assistantID, agent: "plan", model: { providerID: "openai", id: "m" }, started } });
  bridge.toolBefore({ tool: "read", sessionID, messageID: assistantID, id: "call_1", input: {}, codemode: false });
  bridge.toolAfter({ tool: "read", status: "completed", sessionID, messageID: assistantID, id: "call_1", result: { content: "contents" } });
  bridge.stepEnded({ created: started, data: { sessionID, assistantMessageID: assistantID, finish: "tool-calls", cost: 0, tokens: usage(1, 1) } });

  const interaction = recorder.snapshotSession(sessionID, "success", Date.now()).interactions[0];
  assert.equal(interaction.mode, "plan");
  assert.deepEqual(interaction.steps.map((step) => step.phase), ["plan", "plan"]);
});

test("tracks the session title and reports whether a session changed", () => {
  const { recorder, bridge } = createFixture();
  bridge.prompt({ sessionID, messageID: userID, prompt: { text: "Hello" }, delivery: "steer" });
  assert.equal(bridge.hasTitle(sessionID), false);
  bridge.sessionRenamed({ type: "session.renamed", created: started, data: { sessionID, title: "Create probe-target.txt file" } });
  assert.equal(bridge.hasTitle(sessionID), true);
  assert.equal(bridge.consumeDirty(sessionID), true);
  assert.equal(bridge.consumeDirty(sessionID), false);

  const payload = recorder.snapshotSession(sessionID, "success", Date.now());
  assert.equal(payload.session.summary, "Create probe-target.txt file");

  bridge.sessionDeleted({ type: "session.deleted", created: started, data: { sessionID } });
  assert.equal(recorder.snapshotSession(sessionID, "success", Date.now()), null);
});

test("labels system instructions by source and keeps the remaining system text", () => {
  const contributors = systemContributors([
    { type: "text", text: "You are an AI agent running in OpenCode." },
    {
      type: "text",
      text: "# Code Mode\nSearch first. Be careful.",
      metadata: { experimental: { instructions: [{ key: "core/codemode", text: "Search first." }] } },
    },
    { type: "text", text: "# Your Model\n- Name: GPT" },
    { type: "text", text: "   " },
  ]);
  assert.deepEqual(
    contributors.map((contributor) => [contributor.category, contributor.label, contributor.text]),
    [
      ["system_prompt", "OpenCode system prompt", "You are an AI agent running in OpenCode."],
      ["instructions", "Instruction core/codemode", "Search first."],
      ["instructions", "Code Mode", "# Code Mode\n Be careful."],
      ["instructions", "Your Model", "# Your Model\n- Name: GPT"],
    ],
  );
});

// Translates OpenCode 2 hooks and server events into recorder calls.
//
// OpenCode 2 reports a session as a sequence of steps. Each model call is one
// step with its own assistant message ID, and tools, text, and usage arrive as
// separate hooks and events. This module keeps that per-session bookkeeping so
// the recorder can keep building the session, interaction, and step payloads.

function configuredValue(value, fallback = "") {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : fallback;
}

function isPlanAgent(agent) {
  return /plan/i.test(configuredValue(agent, ""));
}

function modeHint(state) {
  return state.plan ? { mode: "plan" } : {};
}

function headingLabel(text, index) {
  const heading = String(text || "")
    .split("\n")
    .map((line) => line.replace(/^#+\s*/, "").trim())
    .find((line) => line !== "");
  return configuredValue(heading, `System instruction ${index + 1}`);
}

export function systemContributors(parts) {
  const contributors = [];
  (Array.isArray(parts) ? parts : []).forEach((part, index) => {
    const text = typeof part?.text === "string" ? part.text : "";
    const instructions = Array.isArray(part?.metadata?.experimental?.instructions) ? part.metadata.experimental.instructions : [];
    let own = text;
    for (const instruction of instructions) {
      const instructionText = typeof instruction?.text === "string" ? instruction.text : "";
      if (!instructionText.trim()) {
        continue;
      }
      if (own.includes(instructionText)) {
        own = own.replace(instructionText, "");
      }
      contributors.push({
        category: "instructions",
        label: `Instruction ${configuredValue(instruction?.key, "source")}`,
        text: instructionText,
      });
    }
    if (own.trim()) {
      contributors.push({
        category: index === 0 ? "system_prompt" : "instructions",
        label: index === 0 ? "OpenCode system prompt" : headingLabel(own, index),
        text: own,
      });
    }
  });
  return contributors;
}

function toolOutput(result) {
  if (!result || typeof result !== "object") {
    return {};
  }
  const output = {};
  if (typeof result.content === "string") {
    output.text = result.content;
  } else if (Array.isArray(result.content)) {
    output.content = result.content;
  }
  if (result.metadata && typeof result.metadata === "object") {
    output.metadata = result.metadata;
  }
  return output;
}

function assistantText(state, assistantMessageID) {
  return Array.from(state.texts.get(assistantMessageID)?.values() || []).filter(Boolean).join("\n");
}

function assistantInfo(sessionID, assistantMessageID, state, step, details, created) {
  return {
    id: assistantMessageID,
    sessionID,
    role: "assistant",
    providerID: step?.providerID,
    modelID: step?.modelID,
    time: { created: step?.startedAt ?? created },
    firstTokenAt: step?.firstTokenAt,
    text: assistantText(state, assistantMessageID),
    ...details,
    ...modeHint(state),
  };
}

export function createV2Bridge(recorder) {
  const sessions = new Map();
  const dirty = new Set();

  function sessionState(sessionID) {
    let state = sessions.get(sessionID);
    if (!state) {
      state = { plan: false, title: "", steps: new Map(), texts: new Map() };
      sessions.set(sessionID, state);
    }
    return state;
  }

  function markDirty(sessionID) {
    dirty.add(sessionID);
  }

  function noteAgent(state, agent) {
    if (configuredValue(agent, "")) {
      state.plan = isPlanAgent(agent);
    }
  }

  function recordStepEnd(sessionID, assistantMessageID, details, created) {
    const state = sessionState(sessionID);
    const step = state.steps.get(assistantMessageID) || { startedAt: created, firstTokenAt: null };
    markDirty(sessionID);
    const observed = recorder.observeAssistantMessage({
      type: "message.updated",
      info: assistantInfo(sessionID, assistantMessageID, state, step, details, created),
    });
    state.steps.delete(assistantMessageID);
    state.texts.delete(assistantMessageID);
    return observed?.finalized ? { sessionID } : null;
  }

  return {
    sessionCreated(event) {
      const data = event?.data || {};
      const sessionID = configuredValue(data.sessionID, "");
      if (!sessionID) {
        return null;
      }
      noteAgent(sessionState(sessionID), data.agent);
      return recorder.observeSessionCreated({ sessionID, info: { id: sessionID, title: data.title, time: event.created } });
    },

    sessionRenamed(event) {
      const data = event?.data || {};
      const sessionID = configuredValue(data.sessionID, "");
      const title = configuredValue(data.title, "");
      if (!sessionID || !title) {
        return null;
      }
      sessionState(sessionID).title = title;
      markDirty(sessionID);
      return recorder.setSessionTitle(sessionID, title);
    },

    sessionDeleted(event) {
      const sessionID = configuredValue(event?.data?.sessionID, "");
      if (!sessionID) {
        return null;
      }
      sessions.delete(sessionID);
      dirty.delete(sessionID);
      recorder.discardSession(sessionID);
      return { sessionID };
    },

    // ctx.session.hook("prompt"): every admitted user prompt, with its message ID.
    prompt(event) {
      const sessionID = configuredValue(event?.sessionID, "");
      const messageID = configuredValue(event?.messageID, "");
      if (!sessionID || !messageID) {
        return null;
      }
      const state = sessionState(sessionID);
      markDirty(sessionID);
      return recorder.observeUserMessage({
        info: { id: messageID, sessionID, role: "user", text: event.prompt?.text ?? "" },
        ...modeHint(state),
      });
    },

    // ctx.session.hook("context"): the assembled system instructions for a model call.
    context(event) {
      const sessionID = configuredValue(event?.sessionID, "");
      if (!sessionID) {
        return null;
      }
      const state = sessionState(sessionID);
      noteAgent(state, event.agent);
      if ((Array.isArray(event.system) ? event.system : []).some((part) => /plan mode/i.test(String(part?.text || "")))) {
        state.plan = true;
      }
      markDirty(sessionID);
      return recorder.observeSystemPrompt(sessionID, systemContributors(event.system));
    },

    stepStarted(event) {
      const data = event?.data || {};
      const sessionID = configuredValue(data.sessionID, "");
      const assistantMessageID = configuredValue(data.assistantMessageID, "");
      if (!sessionID || !assistantMessageID) {
        return null;
      }
      const state = sessionState(sessionID);
      noteAgent(state, data.agent);
      state.steps.set(assistantMessageID, {
        startedAt: Number.isFinite(data.started) ? data.started : event.created,
        firstTokenAt: null,
        providerID: configuredValue(data.model?.providerID, ""),
        modelID: configuredValue(data.model?.id, ""),
      });
      return { sessionID, assistantMessageID };
    },

    stepFirstToken(event) {
      const data = event?.data || {};
      const step = sessions.get(configuredValue(data.sessionID, ""))?.steps.get(configuredValue(data.assistantMessageID, ""));
      if (!step || step.firstTokenAt != null) {
        return null;
      }
      step.firstTokenAt = Number.isFinite(event.created) ? event.created : null;
      return { sessionID: data.sessionID, assistantMessageID: data.assistantMessageID };
    },

    textEnded(event) {
      const data = event?.data || {};
      const state = sessions.get(configuredValue(data.sessionID, ""));
      const assistantMessageID = configuredValue(data.assistantMessageID, "");
      if (!state || !assistantMessageID) {
        return null;
      }
      let parts = state.texts.get(assistantMessageID);
      if (!parts) {
        parts = new Map();
        state.texts.set(assistantMessageID, parts);
      }
      parts.set(data.ordinal, typeof data.text === "string" ? data.text : "");
      return { sessionID: data.sessionID, assistantMessageID };
    },

    // session.step.ended: the model call finished, with its usage and changed files.
    stepEnded(event) {
      const data = event?.data || {};
      const sessionID = configuredValue(data.sessionID, "");
      const assistantMessageID = configuredValue(data.assistantMessageID, "");
      if (!sessionID || !assistantMessageID) {
        return null;
      }
      const state = sessionState(sessionID);
      // Edits are recorded before this step's model call, so each edit keeps the
      // tool call that caused it as its parent instead of the call that follows it.
      for (const file of Array.isArray(data.files) ? data.files : []) {
        if (typeof file !== "string" || !file.trim()) {
          continue;
        }
        recorder.observeFileEdited({ file, sessionID, ...modeHint(state) });
      }
      return recordStepEnd(sessionID, assistantMessageID, {
        tokens: data.tokens,
        cost: data.cost,
        finish: configuredValue(data.finish, "stop"),
      }, event.created);
    },

    stepFailed(event) {
      const data = event?.data || {};
      const sessionID = configuredValue(data.sessionID, "");
      const assistantMessageID = configuredValue(data.assistantMessageID, "");
      if (!sessionID || !assistantMessageID) {
        return null;
      }
      return recordStepEnd(sessionID, assistantMessageID, {
        tokens: data.tokens,
        cost: data.cost,
        error: data.error || { message: "model call failed" },
      }, event.created);
    },

    // ctx.tool.hook("execute.before" | "execute.after")
    toolBefore(event) {
      const sessionID = configuredValue(event?.sessionID, "");
      const callID = configuredValue(event?.id, "");
      if (!sessionID || !callID) {
        return null;
      }
      const state = sessionState(sessionID);
      markDirty(sessionID);
      return recorder.observeToolBefore({
        sessionID,
        callID,
        tool: configuredValue(event.tool, "unknown"),
        messageID: configuredValue(event.messageID, ""),
        ...modeHint(state),
      });
    },

    toolAfter(event) {
      const sessionID = configuredValue(event?.sessionID, recorder.activeSessionID());
      if (!sessionID) {
        return null;
      }
      const state = sessionState(sessionID);
      markDirty(sessionID);
      const output = toolOutput(event.result);
      if (event.status === "error" || (typeof event.result?.metadata?.exit === "number" && event.result.metadata.exit !== 0)) {
        output.error = event.error || { message: "tool failed" };
      }
      return recorder.observeToolAfter(
        {
          sessionID,
          callID: configuredValue(event?.id, ""),
          tool: configuredValue(event.tool, "unknown"),
          messageID: configuredValue(event.messageID, ""),
          ...modeHint(state),
        },
        output,
      );
    },

    setTitle(sessionID, title) {
      const state = sessions.get(configuredValue(sessionID, ""));
      if (state && configuredValue(title, "")) {
        state.title = title;
      }
    },

    hasTitle(sessionID) {
      return configuredValue(sessions.get(configuredValue(sessionID, ""))?.title, "") !== "";
    },

    // Sessions changed since their last upload. Execution-end events use this to
    // avoid uploading the same snapshot twice when session.idle also arrives.
    consumeDirty(sessionID) {
      const isDirty = dirty.has(sessionID);
      dirty.delete(sessionID);
      return isDirty;
    },
  };
}

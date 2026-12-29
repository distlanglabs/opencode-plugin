import { Plugin } from "@opencode/plugin";
import { appendFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import { createRecorder, extractSessionTitle, parseModelIdentities } from "./recorder.js";
import { createV2Bridge } from "./v2.js";
import { commandInvocation, distlangCommands, legacyCommandInvocation } from "./command.js";
import { distlangCommandInfo, ensureLocalAgentDebugger, fetchAgentDebuggerSessions, fetchLocalAgentDebuggerSessions, getAuthStatus, localAgentDebuggerUrl, loginWithDistlang, logoutWithDistlang, resolveDistlangBinary, supportsDistlangMcp, uploadAgentDebuggerPayload, uploadLocalAgentDebuggerPayload } from "./distlang.js";
import { pluginStatePath, readPluginState, writePluginState } from "./state.js";

// Server events the plugin records. Anything else on the event stream is ignored.
const recordedEventTypes = [
  "session.created",
  "session.renamed",
  "session.deleted",
  "session.step.started",
  "session.step.first-token",
  "session.step.ended",
  "session.step.failed",
  "session.text.ended",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.idle",
];

function configuredValue(value, fallback = "") {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : fallback;
}

function debugEnabled() {
  const value = configuredValue(process.env.DISTLANG_OPENCODE_DEBUG, "").toLowerCase();
  return value === "1" || value === "true" || value === "yes" || value === "on";
}

function debugLogFile() {
  return configuredValue(process.env.DISTLANG_OPENCODE_LOG_FILE, "");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Details of a failed distlang CLI run, so the log shows whether the process was
// killed or exited with an error.
function commandFailure(error) {
  if (!error || typeof error !== "object") {
    return {};
  }
  return {
    exitCode: Number.isFinite(error.code) ? error.code : undefined,
    signal: typeof error.signal === "string" ? error.signal : undefined,
    killed: error.killed === true || undefined,
    stderr: typeof error.stderr === "string" && error.stderr.trim() ? error.stderr.trim().slice(0, 500) : undefined,
  };
}

// OpenCode stops a plugin's subprocesses when it unloads the plugin, which
// rejects the pending CLI call. Such an upload was cut off, not rejected by the
// server, so it is retried from the cleanup function.
class UploadInterruptedError extends Error {}

function interrupted(error) {
  return Boolean(error) && typeof error === "object" && (typeof error.signal === "string" || error.killed === true);
}

function interruptedError(error) {
  return new UploadInterruptedError(String(error));
}

export default Plugin.define({
  id: "distlang-agent-debugger",
  async setup(ctx) {
    const debug = debugEnabled();
    const recorder = createRecorder({
      project: undefined,
      directory: ctx.location.directory,
      modelIdentities: parseModelIdentities(process.env.DISTLANG_MODEL_IDENTITIES),
    });
    const bridge = createV2Bridge(recorder);
    const controller = new AbortController();
    const pendingUploads = new Set();
    const uploadQueues = new Map();
    const unfinishedUploads = new Map();
    const knownDirectories = new Map();
    const knownSessions = new Set();
    let loggedInit = false;
    let authWarningLogged = false;
    let distlangMissingLogged = false;
    let mcpBinary = "";
    if ((await readPluginState()).enabled) {
      const resolved = await resolveDistlangBinary({ installIfMissing: false }).catch(() => null);
      if (resolved && await supportsDistlangMcp(resolved.path)) mcpBinary = resolved.path;
    }
    await ctx.mcp.transform((editor) => {
      // Never overwrite a user-configured server.
      if (mcpBinary && !editor.get("distlang")) {
        editor.set("distlang", { type: "local", command: [mcpBinary, "mcp"] });
      }
    });
    if (mcpBinary) await ctx.mcp.reload().catch(() => {});

    async function log(level, message, extra = undefined) {
      const line = JSON.stringify({
        ts: new Date().toISOString(),
        service: "distlang-agent-debugger",
        level,
        message,
        extra,
      });
      const outputPath = debugLogFile();
      if (outputPath) {
        await appendFile(outputPath, `${line}\n`).catch(() => {});
      }
      const consoleLine = `[distlang-agent-debugger] ${level}: ${message}`;
      if (level === "error" || level === "warn") {
        console.error(consoleLine);
      } else {
        console.log(consoleLine);
      }
    }

    async function debugLog(message, extra = undefined) {
      if (!debug) {
        return;
      }
      await log("debug", message, extra);
    }

    async function logInit() {
      if (loggedInit) {
        return;
      }
      loggedInit = true;
      await log(debug ? "debug" : "info", "Distlang OpenCode Agent Debugger plugin initialized", {
        debug,
        opencode: ctx.app?.version,
        statePath: pluginStatePath(),
        distlang: distlangCommandInfo(),
      });
    }

    async function uploadEnabled() {
      const state = await readPluginState();
      return state.enabled !== false;
    }

    async function logCommandResult(level, message, extra = undefined) {
      await log(level, message, extra);
    }

    function dashboardBaseUrl() {
      return configuredValue(process.env.DISTLANG_DASHBOARD_URL, "https://dash.distlang.com").replace(/\/+$/, "");
    }

    function sessionUrl(sessionID) {
      const id = configuredValue(sessionID, "");
      return id ? `${dashboardBaseUrl()}/agent-debugger/sessions/${encodeURIComponent(id)}` : "";
    }

    function agentDebuggerUrl() {
      return `${dashboardBaseUrl()}/agent-debugger`;
    }

    function openerCommand() {
      if (process.platform === "darwin") return { command: "open", args: [] };
      if (process.platform === "win32") return { command: "cmd", args: ["/c", "start", ""] };
      return { command: "xdg-open", args: [] };
    }

    function openUrl(url) {
      const { command, args } = openerCommand();
      return new Promise((resolve) => {
        try {
          const child = spawn(command, [...args, url], { detached: true, stdio: "ignore" });
          child.on("error", () => resolve(false));
          child.unref();
          resolve(true);
        } catch {
          resolve(false);
        }
      });
    }

    function commandArgument(invocation, action) {
      const args = Array.isArray(invocation?.args) ? invocation.args : [];
      if (configuredValue(invocation?.action, "")) {
        return configuredValue(args[0], "");
      }
      return configuredValue(args[0], "").toLowerCase() === action ? configuredValue(args[1], "") : configuredValue(args[0], "");
    }

    function sessionsFromResponse(response) {
      const candidates = [
        response?.body?.sessions,
        response?.sessions,
        response?.body?.data?.sessions,
        response?.data?.sessions,
        response?.body?.items,
        response?.items,
      ];
      for (const candidate of candidates) {
        if (Array.isArray(candidate)) return candidate;
      }
      return [];
    }

    function firstSessionID(response) {
      for (const session of sessionsFromResponse(response)) {
        const id = configuredValue(session?.id, configuredValue(session?.session_id, ""));
        if (id) return id;
      }
      return "";
    }

    async function ensureCommandAuth(source, action, state = null, resolved = null) {
      let auth = await getAuthStatus();
      if (!auth || auth.ok !== true || auth.logged_in !== true) {
        await logCommandResult("info", "Opening browser for Distlang login", { source, action, state, distlang: resolved });
        await loginWithDistlang();
        auth = await getAuthStatus();
      }
      return auth;
    }

    async function handleDistlangCommand(invocation, source) {
      const requestedAction = configuredValue(invocation.action, configuredValue(invocation.args[0], "status")).toLowerCase();
      const action = requestedAction;
      if (!["status", "start", "stop", "login", "logout", "view", "view-local"].includes(action)) {
        await logCommandResult("warn", "Unknown Distlang command. Use /distlang-status, /distlang-start, /distlang-stop, /distlang-view, or /distlang-view-local", {
          source,
          action: requestedAction,
          command_hint: "/distlang-status | /distlang-start | /distlang-stop | /distlang-view | /distlang-view-local",
        });
        return;
      }
      if (action === "start" || action === "login") {
        const stateBefore = await readPluginState();
        authWarningLogged = false;
        let resolved = null;
        let auth = null;
        try {
          resolved = await resolveDistlangBinary({ installIfMissing: true });
        } catch (error) {
          await logCommandResult("warn", "Distlang install/resolve failed; capture state unchanged", { source, action, error: String(error) });
          return;
        }
        try {
          auth = await ensureCommandAuth(source, action, stateBefore, resolved);
          if (!auth?.ok || !auth?.logged_in) throw new Error("Distlang login was not completed");
        } catch (error) {
          await logCommandResult("warn", "Distlang login failed; capture state unchanged", { source, action, state: stateBefore, distlang: resolved, error: String(error) });
          return;
        }
        if (action === "login") {
          await logCommandResult("info", "Signed in to Distlang", { source, action });
          return;
        }
        const state = await writePluginState(true);
        if (await supportsDistlangMcp(resolved.path)) {
          mcpBinary = resolved.path;
          try {
            await ctx.mcp.reload();
          } catch (error) {
            await logCommandResult("warn", "Capture enabled, but MCP reload failed", { source, action, error: String(error) });
          }
        } else {
          await logCommandResult("warn", "Capture enabled, but this Distlang CLI does not support MCP; install a version with distlang mcp", { source, action });
        }
        await logCommandResult("info", "Distlang Agent Debugger uploads enabled", {
          source,
          action,
          state,
          distlang: resolved,
          auth,
        });
        return;
      }

      if (action === "stop") {
        const state = await writePluginState(false);
        authWarningLogged = false;
        await logCommandResult("info", "Distlang Agent Debugger uploads disabled; still signed in", { source, action, state });
        return;
      }
      if (action === "logout") {
        try {
          await logoutWithDistlang();
          await logCommandResult("info", "Signed out of Distlang", { source, action });
        } catch (error) {
          await logCommandResult("warn", "Distlang sign out failed", { source, action, error: String(error) });
        }
        return;
      }

      if (action === "view-local") {
        const state = await readPluginState();
        authWarningLogged = false;
        let local = null;
        let sessions = null;
        try {
          local = await ensureLocalAgentDebugger();
          sessions = await fetchLocalAgentDebuggerSessions().catch((error) => ({ error: String(error) }));
        } catch (error) {
          await logCommandResult("warn", "Unable to start local Distlang Agent Debugger", {
            source,
            action,
            state,
            error: String(error),
            install_hint: "Install from https://distlang.com/agent-debugger/install or put distlang-agent-debugger on PATH.",
          });
          return;
        }
        const url = localAgentDebuggerUrl();
        const opened = await openUrl(url);
        await logCommandResult("info", `Open local Distlang Agent Debugger: ${url}`, {
          source,
          action,
          state,
          local,
          sessions,
          url,
          opened,
        });
        return;
      }

      if (action === "view") {
        const state = await readPluginState();
        let resolved = null;
        let auth = null;
        let sessions = null;
        try {
          resolved = await resolveDistlangBinary({ installIfMissing: true });
          auth = await ensureCommandAuth(source, action, state, resolved);
          sessions = await fetchAgentDebuggerSessions();
        } catch (error) {
          await logCommandResult("warn", "Unable to open Distlang Agent Debugger session", { source, action, state, distlang: resolved, error: String(error) });
          return;
        }
        const sessionID = commandArgument(invocation, action) || firstSessionID(sessions);
        const url = sessionID ? sessionUrl(sessionID) : agentDebuggerUrl();
        const opened = await openUrl(url);
        if (!sessionID) {
          await logCommandResult("info", `Open Distlang Agent Debugger: ${url}`, {
            source,
            action,
            state,
            distlang: resolved,
            auth,
            session_id: null,
            url,
            opened,
            fallback: "agent_debugger_overview",
            sessions,
          });
          return;
        }
        await logCommandResult("info", `Open Distlang Agent Debugger session: ${url}`, {
          source,
          action,
          state,
          distlang: resolved,
          auth,
          session_id: sessionID,
          url,
          opened,
          sessions,
        });
        return;
      }

      const state = await readPluginState();
      let resolved = null;
      let auth = null;
      let sessions = null;
      let resolutionError = null;
      try {
        resolved = await resolveDistlangBinary({ installIfMissing: true });
        auth = await getAuthStatus();
        sessions = await fetchAgentDebuggerSessions();
      } catch (error) {
        resolutionError = String(error);
      }
      await logCommandResult("info", "Distlang Agent Debugger status", {
        source,
        action,
        state,
        distlang: resolved,
        auth,
        sessions,
        error: resolutionError,
        command_hint: "/distlang-status | /distlang-start | /distlang-stop | /distlang-view",
      });
    }

    async function runCommand(invocation, source) {
      await logInit();
      try {
        await handleDistlangCommand(invocation, source);
      } catch (error) {
        await log("error", "Distlang command failed", { source, action: invocation?.action, error: String(error) });
      }
    }

    async function uploadPayloadToLocal(payload, sessionID, result, reason) {
      let local = null;
      try {
        local = await ensureLocalAgentDebugger();
        const response = await uploadLocalAgentDebuggerPayload(payload);
        await debugLog("Local Agent Debugger upload response received", { sessionID, result, reason, response, local });
        if (!response.ok) {
          await log("warn", "Local Agent Debugger upload failed", { sessionID, result, reason, response, local });
          return false;
        }
        if (reason !== "cloud_auth_unavailable") {
          await log("info", "Saved Agent Debugger session locally", { sessionID, result, reason, local, response });
        } else {
          await debugLog("Agent Debugger session saved locally because cloud auth is unavailable", { sessionID, result, local, response });
        }
        return true;
      } catch (error) {
        await log("warn", "Local Agent Debugger upload failed", {
          sessionID,
          result,
          reason,
          local,
          error: String(error),
          install_hint: "Run /distlang-view-local after installing distlang-agent-debugger.",
        });
        return false;
      }
    }

    // Uploads one snapshot. The result says whether it reached the cloud, the
    // local Agent Debugger, or neither. A shutdown that kills the Distlang CLI
    // mid-upload throws, so the snapshot can be retried from the cleanup function.
    async function uploadPayload(payload, sessionID, result) {
      if (!(await uploadEnabled())) {
        await debugLog("Distlang Agent Debugger uploads are disabled", { state: await readPluginState(), sessionID, result });
        return "skipped";
      }
      let authAvailable = false;
      try {
        authAvailable = await ensureAuthStatus();
      } catch (error) {
        throw interruptedError(error);
      }
      if (!authAvailable) {
        return (await uploadPayloadToLocal(payload, sessionID, result, "cloud_auth_unavailable")) ? "local" : "failed";
      }
      let response;
      try {
        response = await uploadAgentDebuggerPayload(payload);
      } catch (error) {
        if (interrupted(error)) {
          throw interruptedError(error);
        }
        await log("warn", "Agent Debugger upload failed; trying local fallback", { sessionID, result, ...commandFailure(error), error: String(error) });
        return (await uploadPayloadToLocal(payload, sessionID, result, "cloud_upload_error")) ? "local" : "failed";
      }
      await debugLog("Agent Debugger upload response received", { sessionID, result, response });
      if (!response.ok) {
        await log("warn", "Agent Debugger upload failed", { sessionID, result, response });
        return (await uploadPayloadToLocal(payload, sessionID, result, "cloud_upload_failed")) ? "local" : "failed";
      }
      await debugLog("Agent Debugger session uploaded", { sessionID, result, response });
      return "uploaded";
    }

    async function ensureAuthStatus() {
      if (!(await uploadEnabled())) {
        await debugLog("Distlang Agent Debugger uploads are disabled", { state: await readPluginState() });
        return false;
      }
      try {
        const resolved = await resolveDistlangBinary({ installIfMissing: true });
        const payload = await getAuthStatus();
        const authAvailable = payload && payload.ok === true && payload.logged_in === true;
        await debugLog("Distlang auth status resolved", { authAvailable, payload, distlang: resolved });
        if (!authAvailable && !authWarningLogged) {
          authWarningLogged = true;
          await log("warn", "Distlang Agent Debugger upload disabled: run `/distlang-start` to sign in and enable uploads", {
            auth: payload,
            command_hint: "/distlang-start",
          });
        } else if (authAvailable) {
          authWarningLogged = false;
        }
        return authAvailable;
      } catch (error) {
        if (interrupted(error)) {
          throw interruptedError(error);
        }
        if (error && typeof error === "object" && error.code === "ENOENT") {
          if (!distlangMissingLogged) {
            distlangMissingLogged = true;
            await log("warn", "distlang CLI not found; Agent Debugger upload disabled", { distlang: distlangCommandInfo() });
          }
        } else if (!authWarningLogged) {
          authWarningLogged = true;
          await log("warn", "Distlang Agent Debugger auth check failed; upload disabled", { ...commandFailure(error), error: String(error) });
        }
        return false;
      }
    }

    async function refreshSessionMetadata(sessionID) {
      if (bridge.hasTitle(sessionID) || typeof ctx.session?.get !== "function") {
        return;
      }
      try {
        const session = await ctx.session.get({ sessionID });
        const title = extractSessionTitle(session);
        if (title) {
          bridge.setTitle(sessionID, title);
          recorder.setSessionTitle(sessionID, title);
          await debugLog("OpenCode session metadata refreshed", { sessionID, titleLength: title.length });
        }
      } catch (error) {
        await debugLog("OpenCode session metadata refresh failed", { sessionID, error: String(error) });
      }
    }

    async function uploadSessionSnapshot(sessionID, result) {
      let payload;
      try {
        await refreshSessionMetadata(sessionID);
        payload = recorder.snapshotSession(sessionID, result, Date.now());
      } catch (error) {
        await log("error", "Agent Debugger session snapshot failed", { sessionID, result, error: String(error) });
        return true;
      }
      if (!payload) {
        await debugLog("No payload produced during session snapshot", { sessionID, result });
        return true;
      }
      await debugLog("Prepared Agent Debugger session snapshot", {
        sessionID,
        result,
        interactions: Array.isArray(payload.interactions) ? payload.interactions.length : 0,
        steps: Array.isArray(payload.interactions) ? payload.interactions.reduce((total, interaction) => total + (Array.isArray(interaction.steps) ? interaction.steps.length : 0), 0) : 0,
        project: payload.project,
      });
      try {
        await uploadPayload(payload, sessionID, result);
      } catch (error) {
        if (error instanceof UploadInterruptedError) {
          await debugLog("Agent Debugger upload interrupted", { sessionID, result, error: error.message });
          return false;
        }
        throw error;
      }
      return true;
    }

    // Snapshots of one session upload in order, so an older snapshot can never
    // overwrite a newer one. The task builds its payload when it runs. A snapshot
    // that was cut off by shutdown stays in `unfinishedUploads` for the cleanup
    // function to retry.
    function scheduleSnapshot(sessionID, result) {
      const scheduled = { result };
      unfinishedUploads.set(sessionID, scheduled);
      const previous = uploadQueues.get(sessionID) || Promise.resolve();
      const run = previous
        .catch(() => {})
        .then(() => uploadSessionSnapshot(sessionID, result))
        .then((settled) => {
          if (settled && unfinishedUploads.get(sessionID) === scheduled) {
            unfinishedUploads.delete(sessionID);
          }
        })
        .catch((error) => log("error", "Agent Debugger session upload failed", { sessionID, result, error: String(error) }))
        .then(() => {
          pendingUploads.delete(run);
          if (uploadQueues.get(sessionID) === run) {
            uploadQueues.delete(sessionID);
          }
        });
      uploadQueues.set(sessionID, run);
      pendingUploads.add(run);
    }

    // OpenCode stops the subprocesses a plugin started before it runs the cleanup
    // function, but subprocesses started from cleanup run normally. This sends
    // each cut-off snapshot directly, without the usual auth check, because the
    // server is shutting down. An unauthenticated request fails and is logged.
    async function retryInterruptedUploads() {
      if (unfinishedUploads.size === 0) {
        return;
      }
      const waiting = [...unfinishedUploads];
      await debugLog("Retrying snapshots interrupted by shutdown", { sessions: waiting.map(([sessionID]) => sessionID) });
      await Promise.allSettled(
        waiting.map(async ([sessionID, { result }]) => {
          try {
            if (!(await uploadEnabled())) {
              return;
            }
            const payload = recorder.snapshotSession(sessionID, result, Date.now());
            if (!payload) {
              return;
            }
            const response = await uploadAgentDebuggerPayload(payload);
            await log(response.ok ? "info" : "warn", response.ok ? "Agent Debugger session uploaded" : "Agent Debugger upload failed", {
              sessionID,
              result,
              retried: true,
              status: response.status,
            });
            if (!response.ok) {
              await uploadPayloadToLocal(payload, sessionID, result, "cloud_upload_failed");
            }
          } catch (error) {
            await log("warn", "Agent Debugger upload retry failed", { sessionID, result, ...commandFailure(error), error: String(error) });
            const payload = recorder.snapshotSession(sessionID, result, Date.now());
            if (payload) await uploadPayloadToLocal(payload, sessionID, result, "cloud_upload_error");
          }
        }),
      );
      unfinishedUploads.clear();
    }

    async function finishExecution(sessionID, result, type) {
      if (!sessionID) {
        return;
      }
      // A failed execution always uploads so the error status is not lost. Other
      // end events only upload when something changed since the last snapshot,
      // because session.execution.succeeded and session.idle both arrive.
      if (result !== "error" && !bridge.consumeDirty(sessionID)) {
        await debugLog(`${type} observed without new session data`, { sessionID });
        return;
      }
      bridge.consumeDirty(sessionID);
      await debugLog(`${type} observed`, { sessionID, result });
      scheduleSnapshot(sessionID, result);
    }

    async function handleEvent(event) {
      await logInit();
      const data = event.data || {};
      switch (event.type) {
        case "session.created":
          bridge.sessionCreated(event);
          return;
        case "session.renamed":
          bridge.sessionRenamed(event);
          return;
        case "session.deleted":
          bridge.sessionDeleted(event);
          return;
        case "session.step.started":
          bridge.stepStarted(event);
          return;
        case "session.step.first-token":
          bridge.stepFirstToken(event);
          return;
        case "session.text.ended":
          bridge.textEnded(event);
          await debugLog("session.text.ended observed", { sessionID: data.sessionID });
          return;
        case "session.step.ended":
        case "session.step.failed": {
          const failed = event.type === "session.step.failed";
          const observed = failed ? bridge.stepFailed(event) : bridge.stepEnded(event);
          if (observed) {
            bridge.consumeDirty(data.sessionID);
            await debugLog(failed ? "assistant step failed" : "assistant step finalized", observed);
            scheduleSnapshot(observed.sessionID, "success");
          }
          return;
        }
        case "session.execution.succeeded":
          await finishExecution(data.sessionID, "success", event.type);
          return;
        case "session.execution.failed":
          await finishExecution(data.sessionID, "error", event.type);
          return;
        case "session.execution.interrupted":
          await finishExecution(data.sessionID, "success", event.type);
          return;
        case "session.idle":
          await finishExecution(data.sessionID, "success", event.type);
          return;
        default:
      }
    }

    // The event stream is server-wide. Only record sessions that belong to the
    // directory this plugin instance was loaded for.
    function canonicalDirectory(directory) {
      const cached = knownDirectories.get(directory);
      if (cached) {
        return cached;
      }
      let canonical = path.resolve(directory);
      try {
        canonical = realpathSync(directory);
      } catch {
        // Keep the resolved path when the directory does not exist yet.
      }
      knownDirectories.set(directory, canonical);
      return canonical;
    }

    function belongsHere(event) {
      const directory = event.location?.directory;
      if (typeof directory !== "string" || !directory) {
        return knownSessions.has(event.data?.sessionID);
      }
      const matches = canonicalDirectory(directory) === pluginDirectory;
      if (matches && event.data?.sessionID) knownSessions.add(event.data.sessionID);
      return matches;
    }

    const pluginDirectory = canonicalDirectory(ctx.location.directory);

    await ctx.tool.hook("execute.before", (event) => {
      knownSessions.add(event.sessionID);
      const observed = bridge.toolBefore(event);
      if (observed) {
        void debugLog("tool.execute.before observed", observed);
      }
    });
    await ctx.tool.hook("execute.after", (event) => {
      knownSessions.add(event.sessionID);
      const observed = bridge.toolAfter(event);
      if (observed) {
        void debugLog("tool.execute.after observed", { ...observed, status: event.status });
      }
    });
    await ctx.session.hook("prompt", (event) => {
      knownSessions.add(event.sessionID);
      void logInit();
      const observed = bridge.prompt(event);
      if (observed) {
        void debugLog("user message observed", observed);
      }
    });
    await ctx.session.hook("context", (event) => {
      knownSessions.add(event.sessionID);
      void logInit();
      const observed = bridge.context(event);
      if (observed) {
        void debugLog("session context observed", observed);
      }
    });

    await ctx.command.transform((editor) => {
      for (const command of distlangCommands) {
        editor.add({
          name: command.name,
          description: command.description,
          execute: ({ prompt }) => runCommand(commandInvocation(command, prompt?.text), command.name),
        });
      }
      editor.add({
        name: "distlang",
        description: "Manage Distlang Agent Debugger uploads (status, start, stop, view)",
        execute: ({ prompt }) => runCommand(legacyCommandInvocation(prompt?.text), "distlang"),
      });
    });

    void (async () => {
      while (!controller.signal.aborted) {
        try {
          for await (const event of ctx.event.subscribe({ types: recordedEventTypes, signal: controller.signal })) {
            if (!belongsHere(event)) {
              continue;
            }
            try {
              await handleEvent(event);
            } catch (error) {
              await log("error", "Agent Debugger event handling failed", { type: event.type, error: String(error) });
            }
          }
        } catch (error) {
          if (controller.signal.aborted) {
            return;
          }
          await log("warn", "OpenCode event stream ended; resubscribing", { error: String(error) });
        }
        if (controller.signal.aborted) {
          return;
        }
        await sleep(2000);
      }
    })();

    await logInit();

    return async () => {
      const waiting = pendingUploads.size;
      await debugLog("Plugin unloading", { pendingUploads: waiting });
      controller.abort();
      await Promise.allSettled([...pendingUploads]);
      await retryInterruptedUploads();
      await debugLog("Plugin cleanup finished", { pendingUploads: waiting });
    };
  },
});

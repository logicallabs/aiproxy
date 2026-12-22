import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { docker, dockerConfig } from "./model-test.js";

const MAX_BYTES = 256 * 1024;
const MAX_LIFETIME_MS = 15 * 60 * 1000;
const IDLE_MS = 5 * 60 * 1000;
let session;

function removeContainer(current) {
  if (current.cleanup) return current.cleanup;
  current.cleanup = (async () => {
    clearTimeout(current.idleTimer);
    clearTimeout(current.lifetimeTimer);
    if (current.child) current.child.kill();
    try {
      await docker(["rm", "-f", current.name]);
    } catch (error) {
      const message = String(error.stderr || "");
      if (message.includes("removal of container") && message.includes("already in progress")) {
        let removed = false;
        for (let attempt = 0; attempt < 20; attempt++) {
          try {
            await docker(["inspect", current.name]);
          } catch (inspectError) {
            if (!/no such/i.test(String(inspectError.stderr || ""))) throw inspectError;
            removed = true;
            break;
          }
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        if (!removed) throw error;
      } else if (!message.includes("No such container")) {
        throw error;
      }
    } finally {
      if (session === current) session = undefined;
    }
  })();
  return current.cleanup;
}

function resetIdleTimer(current) {
  clearTimeout(current.idleTimer);
  current.idleTimer = setTimeout(() => {
    removeContainer(current).catch(error => console.error("RPL session cleanup failed:", error.message));
  }, IDLE_MS);
  current.idleTimer.unref();
}

function receive(current, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error("RPL session timed out.")), timeoutMs);
    const finish = (error, value) => {
      clearTimeout(timer);
      current.pending = undefined;
      if (error) reject(error);
      else resolve(value);
    };
    current.pending = finish;
  });
}

function attach(current) {
  const { executable, env } = dockerConfig();
  const child = spawn(executable, ["start", "-a", "-i", current.name], { env, stdio: ["pipe", "pipe", "pipe"] });
  current.child = child;
  let buffer = "", stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-4096); });
  child.stdout.on("data", chunk => {
    buffer += chunk;
    if (Buffer.byteLength(buffer) > MAX_BYTES) {
      current.pending?.(new Error("RPL session output exceeded 256 KiB."));
      child.kill();
      return;
    }
    let newline;
    while ((newline = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      try {
        const result = JSON.parse(line);
        if (!current.pending) throw new Error("Unexpected RPL session response.");
        current.pending(null, result);
      } catch (error) {
        current.pending?.(new Error(`Invalid RPL session response: ${error.message}`));
        child.kill();
      }
    }
  });
  child.stdin.on("error", error => current.pending?.(new Error(`RPL session input failed: ${error.message}`)));
  child.on("error", error => current.pending?.(new Error(`Unable to start RPL session: ${error.message}`)));
  child.on("close", code => {
    current.pending?.(new Error(`RPL browser exited (${code}): ${stderr.slice(-1000)}`));
    if (session === current) {
      removeContainer(current).catch(error => console.error("RPL session cleanup failed:", error.message));
    }
  });
}

async function startRplSession(model) {
  if (!model || typeof model !== "object" || Array.isArray(model)) return { error: "Model must be an object." };
  if (Buffer.byteLength(JSON.stringify(model)) > MAX_BYTES) return { error: "Model exceeds 256 KiB." };
  if (session) return { error: "An RPL session is already running." };
  const current = { name: `nuwebkit-rpl-${randomUUID()}`, token: randomUUID(), queue: Promise.resolve() };
  session = current;
  try {
    await docker([
      "create", "-i", "--rm", "--name", current.name, "--network=none", "--read-only",
      "--tmpfs", "/tmp:rw,nosuid,size=256m", "--memory=1g", "--cpus=1",
      "--pids-limit=256", "--cap-drop=ALL", "--security-opt=no-new-privileges",
      "--user=65534:65534", "--log-driver=none", "--env", "HOME=/tmp",
      "--env", "NWK_RPL_SESSION=1", "nuwebkit-browser-test:local"
    ]);
    attach(current);
    const ready = receive(current, 60000);
    current.child.stdin.write(`${JSON.stringify(model)}\n`);
    const result = await ready;
    if (result.status !== "ready") throw new Error(result.error || "Browser did not report readiness.");
    current.lifetimeTimer = setTimeout(() => {
      removeContainer(current).catch(error => console.error("RPL session cleanup failed:", error.message));
    }, MAX_LIFETIME_MS);
    current.lifetimeTimer.unref();
    resetIdleTimer(current);
    return { status: "ready", session: current.token };
  } catch (error) {
    try {
      await removeContainer(current);
    } catch (cleanupError) {
      return { error: `RPL startup failed: ${error.message}; cleanup failed: ${cleanupError.message}` };
    }
    return { error: `RPL startup failed: ${error.message}` };
  }
}

function withSession(token, action) {
  const current = session;
  if (!current || typeof token !== "string" || token !== current.token) {
    return Promise.resolve({ error: "RPL session is not available. Start a session in Studio." });
  }
  if ((current.queued || 0) >= 16) return Promise.resolve({ error: "RPL session command queue is full." });
  current.queued = (current.queued || 0) + 1;
  const operation = current.queue.then(async () => {
    if (session !== current) return { error: "RPL session is closed." };
    resetIdleTimer(current);
    try {
      return await action(current);
    } catch (error) {
      try {
        await removeContainer(current);
      } catch (cleanupError) {
        return { error: `${error.message}; RPL cleanup failed: ${cleanupError.message}` };
      }
      return { error: `${error.message} RPL session closed.` };
    }
  });
  current.queue = operation.finally(() => { current.queued--; }).then(() => undefined);
  return operation;
}

function executeRpl(token, rpl) {
  if (typeof rpl !== "string" || !rpl.trim() || rpl.length > 4096) {
    return Promise.resolve({ error: "RPL must be a non-empty string of at most 4096 characters." });
  }
  return withSession(token, async current => {
    const pending = receive(current, 15000);
    current.child.stdin.write(`${JSON.stringify({ rpl })}\n`);
    const result = await pending;
    if (result.status === "error" && result.command === rpl && typeof result.error === "string") {
      return { error: result.error };
    }
    if (result.status !== "completed" || result.command !== rpl || typeof result.response !== "string") {
      throw new Error(result.error || "Invalid RPL response.");
    }
    return result;
  });
}

function stopRplSession(token) {
  return withSession(token, async current => {
    await removeContainer(current);
    return { status: "closed" };
  });
}

export { startRplSession, executeRpl, stopRplSession };

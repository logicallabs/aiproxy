import { spawn, execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { toJsonResponse } from "../core/http.js";

const execFileAsync = promisify(execFile);
const MAX_BYTES = 256 * 1024;
const TIMEOUT_MS = 15000;
let running = false;

function dockerConfig() {
  const bundled = `${homedir()}/.docker/bin/docker`;
  const executable = process.env.DOCKER_BIN || (existsSync(bundled) ? bundled : "docker");
  return { executable, env: { ...process.env, PATH: `${homedir()}/.docker/bin:${process.env.PATH || ""}` } };
}

async function docker(args, options = {}) {
  const { executable, env } = dockerConfig();
  return execFileAsync(executable, args, { env, timeout: 10000, maxBuffer: MAX_BYTES, ...options });
}

function startContainer(name, input, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    const { executable, env } = dockerConfig();
    const child = spawn(executable, ["start", "-a", "-i", name], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "", settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(new Error(`${label} exceeded ${timeoutMs / 1000} seconds.`));
    }, timeoutMs);
    const collect = (target, chunk) => {
      if (target === "stdout") stdout += chunk;
      else stderr += chunk;
      if (Buffer.byteLength(stdout) + Buffer.byteLength(stderr) > MAX_BYTES) {
        child.kill();
        finish(new Error("Model test output exceeded the limit."));
      }
    };
    child.stdout.on("data", chunk => collect("stdout", chunk));
    child.stderr.on("data", chunk => collect("stderr", chunk));
    child.stdin.on("error", error => finish(new Error(`Unable to send model to container: ${error.message}`)));
    child.on("error", error => finish(new Error(`Unable to start Docker: ${error.message}`)));
    child.on("close", code => {
      if (code !== 0) return finish(new Error(`Model container exited with code ${code}: ${stderr.slice(0, 1000)}`));
      try {
        const result = JSON.parse(stdout);
        finish(null, result);
      } catch {
        finish(new Error(`Model container returned invalid output: ${stderr.slice(0, 1000)}`));
      }
    });
    child.stdin.end(JSON.stringify(input));
  });
}

async function executeIsolatedTest(input, browser = false) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { error: "Model test arguments must be an object." };
  const encoded = JSON.stringify(input);
  if (Buffer.byteLength(encoded) > MAX_BYTES) return { error: "Model test input exceeds 256 KiB." };
  if (running) return { error: "Another local model test is already running." };
  running = true;
  const name = `nuwebkit-test-${randomUUID()}`;
  const timeoutMs = browser ? 60000 : TIMEOUT_MS;
  const label = browser ? "Browser test" : "Model test";
  let result;
  let created = false;
  try {
    await docker([
      "create", "-i", "--name", name, "--network=none", "--read-only",
      "--tmpfs", browser ? "/tmp:rw,nosuid,size=256m" : "/tmp:rw,noexec,nosuid,size=16m",
      browser ? "--memory=1g" : "--memory=256m", "--cpus=1",
      browser ? "--pids-limit=256" : "--pids-limit=64", "--cap-drop=ALL", "--security-opt=no-new-privileges",
      "--user=65534:65534", "--log-driver=none",
      ...(browser ? ["--env", "HOME=/tmp", "nuwebkit-browser-test:local"] : ["nuwebkit-model-test:local"])
    ]);
    created = true;
    result = await startContainer(name, input, timeoutMs, label);
  } catch (error) {
    result = { error: `Local model test failed: ${error.message}` };
  } finally {
    try {
      // Remove even after create fails or times out: Docker may have created it.
      await docker(["rm", "-f", name]);
    } catch (error) {
      if (created || !String(error.stderr || "").includes("No such container")) {
        result = { error: `Local model test cleanup failed for ${name}: ${error.message}` };
      }
    }
    running = false;
  }
  return result;
}

const executeModelTest = input => executeIsolatedTest(input);
const executeBrowserModelTest = input => executeIsolatedTest(input, true);

function isAllowedModelTestRequest(req) {
  const origin = process.env.MODEL_TEST_ORIGIN || "http://localhost:3210";
  return ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress)
    && /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(origin)
    && req.headers.origin === origin;
}

async function handleFinalModelTest(req, executor = executeModelTest) {
  if (!isAllowedModelTestRequest(req)) {
    return toJsonResponse(403, { error: "Local model testing is unavailable for this request." });
  }
  let bytes = 0;
  const chunks = [];
  try {
    for await (const chunk of req) {
      bytes += chunk.length;
      if (bytes <= MAX_BYTES) chunks.push(chunk);
    }
  } catch (error) {
    return toJsonResponse(400, { error: `Unable to read model test request: ${error.message}` });
  }
  if (bytes > MAX_BYTES) return toJsonResponse(413, { error: "Model test input exceeds 256 KiB." });
  let input;
  try {
    input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return toJsonResponse(400, { error: "Model test request must contain valid JSON." });
  }
  if (input?.clientTools === true) {
    return toJsonResponse(400, { error: "Browser tool requests must use a provider endpoint." });
  }
  try {
    return toJsonResponse(200, await executor(input));
  } catch (error) {
    return toJsonResponse(500, { error: `Local model test failed: ${error.message}` });
  }
}

export { docker, dockerConfig, executeModelTest, executeBrowserModelTest, isAllowedModelTestRequest, handleFinalModelTest };

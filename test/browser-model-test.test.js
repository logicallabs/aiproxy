import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { execFileSync, spawn } from "node:child_process";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { executeBrowserModelTest } from "../src/node/model-test.js";
import { startRplSession, executeRpl, stopRplSession } from "../src/node/rpl-session.js";
import { proxyProviderRequest } from "../src/core/proxy.js";

async function loadModel(name) {
  const path = fileURLToPath(new URL(`../../numerus-nuwebkit/public/common/studio/model_library/models/${name}.html`, import.meta.url));
  const html = await readFile(path, "utf8");
  return Object.fromEntries(["project", "main", "patch", "turtle"].map(field => {
    const id = `nwk${field[0].toUpperCase()}${field.slice(1)}`;
    const match = html.match(new RegExp(`<script[^>]*id="${id}"[^>]*>([\\s\\S]*?)</script>`));
    assert.ok(match, `missing ${id}`);
    return [field, match[1]];
  }));
}

test("RPL browser session keeps state and serializes successive streams", { timeout: 90000 }, async () => {
  const model = await loadModel("Forest");
  model.project += '\nProject.spys = [{code: "UNB", legend: "Unburned"}, {code: "BUR", legend: "Burning"}];';
  const started = await startRplSession(model);
  assert.equal(started.status, "ready", JSON.stringify(started));
  try {
    assert.match((await executeRpl("invalid-token", "get PRB")).error, /not available/);
    const [first, second] = await Promise.all([
      executeRpl(started.session, "set PRB 0.1 restart get PRB"),
      executeRpl(started.session, "get PRB")
    ]);
    assert.equal(first.status, "completed", JSON.stringify(first));
    assert.equal(Number(first.response.replace(/[\[\]\s]/g, "")), 0.1);
    assert.equal(second.status, "completed", JSON.stringify(second));
    assert.equal(Number(second.response.replace(/[\[\]\s]/g, "")), 0.1);
    const stepped = await executeRpl(started.session, "step get XTM");
    assert.equal(stepped.status, "completed", JSON.stringify(stepped));
    assert.equal(Number(stepped.response.replace(/[\[\]\s]/g, "")), 1);
    const trail = await executeRpl(started.session, "trail LCT");
    assert.equal(trail.status, "completed", JSON.stringify(trail));
    assert.match(trail.response, /^\[\n[\s\S]*\]\n$/);
    const getChart = await executeRpl(started.session, "get LCT");
    assert.equal(getChart.status, "completed", JSON.stringify(getChart));
    assert.equal(getChart.response, trail.response);
    const spy = await executeRpl(started.session, "get UNB");
    assert.equal(spy.status, "completed", JSON.stringify(spy));
    const chartValues = trail.response.match(/-?\d+(?:\.\d+)?/g).map(Number);
    assert.equal(Number(spy.response.replace(/[\[\]\s]/g, "")), chartValues.at(-1));
    assert.match((await executeRpl(started.session, "get MISSING")).error, /Unknown input, line chart, or spy: MISSING/);
    const responses = [
      { candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "run_rpl", args: { command: "set PRB 0.5 restart get PRB" } } }] } }] },
      { candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "run_rpl", args: { command: "get PRB" } } }] } }] },
      { candidates: [{ content: { parts: [{ text: "done" }] } }] }
    ];
    const result = await proxyProviderRequest({
      provider: "gemini",
      config: { GEMINI_API_KEY: "test", GEMINI_URL: "https://upstream.example/gemini", UPSTREAM_TIMEOUT_MS: 1000 },
      body: JSON.stringify({ contents: [], rplSession: started.session, tools: [{ functionDeclarations: [{ name: "run_rpl" }] }] }),
      rplCommand: executeRpl,
      fetchImpl: async (url, options) => {
        assert.ok(!options.body.includes(started.session));
        return new Response(JSON.stringify(responses.shift()), { status: 200 });
      }
    });

    assert.equal(result.status, 200, result.body);
    const trace = JSON.parse(result.body).toolCalls;
    assert.deepEqual(trace.map(call => call.command), ["set PRB 0.5 restart get PRB", "get PRB"]);
    assert.deepEqual(trace.map(call => Number(call.result.response.replace(/[\[\]\s]/g, ""))), [0.5, 0.5]);
  } finally {
    const closed = await stopRplSession(started.session);
    assert.equal(closed.status, "closed", JSON.stringify(closed));
  }
  assert.match((await executeRpl(started.session, "get PRB")).error, /not available/);
});

test("RPL continuation preserves state, inputs, and trails across runs", { timeout: 90000 }, async () => {
  const model = await loadModel("Forest");
  model.project += "\nProject.dt = 0.5; Project.maxTime = 0.5;";
  model.main = model.main
    .replace("this.stopWhenTrue = () => this.flip.size == 0;", "this.stopWhenTrue = () => false;")
    .replace('this.show("LCT", FState.Unburned.count, FState.Burning.count, FState.Burnt.count);',
      'this.show("LCT", this.getParam("PRB"), FState.Burning.count, FState.Burnt.count);');
  const started = await startRplSession(model);
  assert.equal(started.status, "ready", JSON.stringify(started));
  const command = async text => {
    const result = await executeRpl(started.session, text);
    assert.equal(result.status, "completed", JSON.stringify(result));
    return result.response;
  };
  try {
    assert.match((await executeRpl(started.session, "run")).error, /preceding run_for/);
    assert.match((await executeRpl(started.session, "run_for 1.5")).error, /positive integer/);
    assert.equal(Number((await command("set PRB 0.1 run_for 2 get XTM")).replace(/[\[\]\s]/g, "")), 1);
    assert.equal(Number((await command("set PRB 0.5 run get XTM")).replace(/[\[\]\s]/g, "")), 2);
    const trail = (await command("trail LCT")).replace(/[\[\]]/g, "").trim().split(/\s+/).map(Number);
    assert.ok(trail.length >= 4, JSON.stringify(trail));
    assert.deepEqual(trail.slice(-4), [0.1, 0.1, 0.5, 0.5]);
    assert.equal(Number((await command("run_for 1 get XTM")).replace(/[\[\]\s]/g, "")), 2.5);
  } finally {
    await stopRplSession(started.session);
  }
});

test("RPL reports an early model stop without closing the session", { timeout: 90000 }, async () => {
  const model = await loadModel("Forest");
  model.main = model.main.replace("this.stopWhenTrue = () => this.flip.size == 0;", "this.stopWhenTrue = () => this.currentTime >= 2;");
  const started = await startRplSession(model);
  assert.equal(started.status, "ready", JSON.stringify(started));
  try {
    assert.match((await executeRpl(started.session, "run_for 5")).error, /stopped before completing 5 steps/);
    const result = await executeRpl(started.session, "get XTM");
    assert.equal(result.status, "completed", JSON.stringify(result));
    assert.equal(Number(result.response.replace(/[\[\]\s]/g, "")), 2);
  } finally {
    await stopRplSession(started.session);
  }
});

test("RPL continues an SD model with fractional time steps", { timeout: 90000 }, async () => {
  const started = await startRplSession(await loadModel("SDSir"));
  assert.equal(started.status, "ready", JSON.stringify(started));
  const command = async text => {
    const result = await executeRpl(started.session, text);
    assert.equal(result.status, "completed", JSON.stringify(result));
    return result.response;
  };
  try {
    const stepped = Number((await command("step get XTM")).replace(/[\[\]\s]/g, ""));
    assert.ok(Math.abs(stepped - 0.1) < 1e-9, String(stepped));
    const firstResponse = await command("run_for 3 get XTM");
    const first = Number(firstResponse.replace(/[\[\]\s]/g, ""));
    assert.ok(Math.abs(first - 0.4) < 1e-9, JSON.stringify(firstResponse));
    const prefix = (await command("trail SIR")).replace(/[\[\]]/g, "").trim().split(/\s+/);
    const second = Number((await command("set Beta 5 run get XTM")).replace(/[\[\]\s]/g, ""));
    assert.ok(Math.abs(second - 0.7) < 1e-9, String(second));
    const trail = (await command("trail SIR")).replace(/[\[\]]/g, "").trim().split(/\s+/);
    assert.deepEqual(trail.slice(0, prefix.length), prefix);
    assert.equal(trail.length, prefix.length + 3);
  } finally {
    await stopRplSession(started.session);
  }
});

test("local RPL endpoints enforce origin and run a browser session", { timeout: 90000 }, async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../src/node/server.js", import.meta.url))], {
    env: { HOME: homedir(), PATH: process.env.PATH || "", PORT: "0", ...(process.env.DOCKER_BIN ? { DOCKER_BIN: process.env.DOCKER_BIN } : {}) },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let token, port;
  try {
    port = await new Promise((resolve, reject) => {
      let output = "";
      const timer = setTimeout(() => reject(new Error("Test proxy did not start.")), 10000);
      child.once("error", error => { clearTimeout(timer); reject(error); });
      child.once("exit", code => { clearTimeout(timer); reject(new Error(`Test proxy exited: ${code}`)); });
      child.stdout.on("data", chunk => {
        output += chunk;
        const match = output.match(/Unified server running on http:\/\/localhost:(\d+)/);
        if (match) { clearTimeout(timer); resolve(Number(match[1])); }
      });
    });
    const post = (path, body, origin = "http://localhost:3210") => fetch(`http://127.0.0.1:${port}${path}`, {
      method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify(body)
    });
    const forbidden = await post("/api/rpl/start", {}, "https://example.invalid");
    assert.equal(forbidden.status, 403);
    const started = await (await post("/api/rpl/start", await loadModel("Forest"))).json();
    assert.equal(started.status, "ready", JSON.stringify(started));
    token = started.session;
    const result = await (await post("/api/rpl/command", { session: token, command: "set PRB 0.1 restart get PRB" })).json();
    assert.equal(result.status, "completed", JSON.stringify(result));
    assert.equal(Number(result.response.replace(/[\[\]\s]/g, "")), 0.1);
    const stopped = await (await post("/api/rpl/stop", { session: token })).json();
    assert.equal(stopped.status, "closed", JSON.stringify(stopped));
    token = undefined;
  } finally {
    if (token && port) {
      await fetch(`http://127.0.0.1:${port}/api/rpl/stop`, {
        method: "POST", headers: { "content-type": "application/json", origin: "http://localhost:3210" },
        body: JSON.stringify({ session: token })
      });
    }
    if (child.exitCode === null) {
      child.kill();
      await new Promise(resolve => child.once("exit", resolve));
    }
  }
});

test("RPL sets toggle inputs and closes a session after a command timeout", { timeout: 90000 }, async () => {
  const started = await startRplSession(await loadModel("Agents"));
  assert.equal(started.status, "ready", JSON.stringify(started));
  try {
    const enabled = await executeRpl(started.session, "set WRBNCE 1 get WRBNCE");
    assert.equal(enabled.status, "completed", JSON.stringify(enabled));
    assert.equal(Number(enabled.response.replace(/[\[\]\s]/g, "")), 1);
    const disabled = await executeRpl(started.session, "set WRBNCE 0 get WRBNCE");
    assert.equal(disabled.status, "completed", JSON.stringify(disabled));
    assert.equal(Number(disabled.response.replace(/[\[\]\s]/g, "")), 0);
    const timedOut = await executeRpl(started.session, "sleep 11000");
    assert.match(timedOut.error, /timed out/i);
    assert.doesNotMatch(timedOut.error, /cleanup failed/i);
    assert.match((await executeRpl(started.session, "get WRBNCE")).error, /not available/);
  } finally {
    await stopRplSession(started.session);
  }
});

test("browser experiment changes inputs and reads the running model", async () => {
  const model = await loadModel("Forest");
  model.main = model.main.replace(
    'this.show("LCT", FState.Unburned.count, FState.Burning.count, FState.Burnt.count);',
    'this.show("LCT", this.getParam("PRB"), FState.Burning.count, FState.Burnt.count);'
  );
  const result = await executeBrowserModelTest({
    ...model, outputs: ["LCT"],
    experiments: [{ inputs: [{ code: "PRB", value: 0.1 }], steps: 2 }, { inputs: [{ code: "PRB", value: 0.5 }], steps: 2 }, { steps: 1 }]
  });

  assert.equal(result.status, "completed", JSON.stringify(result));
  assert.deepEqual(result.experiments.map(item => Number(item.inputs.PRB)), [0.1, 0.5, 0.3]);
  for (const [index, experiment] of result.experiments.slice(0, 2).entries()) {
    assert.deepEqual(experiment.snapshots.map(snapshot => snapshot.step), [0, 1, 2]);
    assert.deepEqual(experiment.snapshots.map(snapshot => Number(snapshot.time)), [0, 1, 2], JSON.stringify(result));
    assert.ok(experiment.snapshots[2].outputs.LCT.length > 0);
    assert.equal(Number(experiment.snapshots[2].outputs.LCT.at(-1)), [0.1, 0.5][index]);
  }
  const invalid = await executeBrowserModelTest({
    ...model, outputs: [], experiments: [{ inputs: [{ code: "UNKNOWN", value: 1 }], steps: 1 }]
  });
  assert.equal(invalid.status, "error");
  assert.match(invalid.error, /Unknown input: UNKNOWN/);
});

test("browser experiments apply toggles and step models without charts", async () => {
  const model = await loadModel("Agents");
  const result = await executeBrowserModelTest({
    ...model, outputs: [], experiments: [{ inputs: [{ code: "WRBNCE", value: 1 }], steps: 1 }]
  });
  assert.equal(result.status, "completed", JSON.stringify(result));
  assert.equal(Number(result.experiments[0].inputs.WRBNCE), 1);
  assert.deepEqual(result.experiments[0].snapshots.map(snapshot => Number(snapshot.time)), [0, 1], JSON.stringify(result));
});

test("browser experiments do not report success when model stepping fails", async () => {
  const model = await loadModel("Forest");
  model.main = model.main.replace("super.update();", 'super.update(); if (this.clock.time >= 1) throw new Error("test step failure");');
  const result = await executeBrowserModelTest({ ...model, outputs: [], experiments: [{ steps: 1 }] });
  assert.equal(result.status, "error", JSON.stringify(result));
  assert.match(result.error, /step failure|did not advance/i);
});

test("browser initialization failures include the underlying import error, not just a timeout", async () => {
  const model = await loadModel("Forest");
  model.main += '\nimport "/runtime/common/api/missing-browser-test-module.js";';
  const result = await executeBrowserModelTest({ ...model, outputs: [], experiments: [{ steps: 0 }] });
  assert.equal(result.status, "error", JSON.stringify(result));
  assert.match(result.error, /Browser initialization failed/);
  assert.match(result.error, /missing-browser-test-module|Import Error|Failed to fetch dynamically imported module/i);
});

test("browser experiments reject script-closing tags before template insertion", async () => {
  const model = await loadModel("Forest");
  for (const fields of [
    { main: `${model.main}\n// </script>` },
    { project: '{"name":"\\u003c/script>"}' }
  ]) {
    const result = await executeBrowserModelTest({
      ...model, ...fields, outputs: [], experiments: [{ steps: 0 }]
    });
    assert.equal(result.status, "error", JSON.stringify(result));
    assert.match(result.error, /script-closing tag/i);
  }
});

test("nonterminating browser models remain isolated and are removed after timeout", { timeout: 80000 }, async () => {
  const docker = process.env.DOCKER_BIN || `${homedir()}/.docker/bin/docker`;
  const pending = executeBrowserModelTest({
    project: "while (true) {}", main: "main", patch: "patch", turtle: "turtle",
    outputs: [], experiments: [{ steps: 1 }]
  });
  let id = "";
  for (let i = 0; i < 50 && !id; i++) {
    await new Promise(resolve => setTimeout(resolve, 100));
    id = execFileSync(docker, ["ps", "-q", "--filter", "name=nuwebkit-test-"], { encoding: "utf8" }).trim();
  }
  assert.ok(id, "isolated model container should be running");
  const container = JSON.parse(execFileSync(docker, ["inspect", id], { encoding: "utf8" }))[0];
  assert.equal(container.HostConfig.NetworkMode, "none");
  assert.equal(container.HostConfig.ReadonlyRootfs, true);
  assert.equal(container.HostConfig.Memory, 1024 * 1024 * 1024);
  assert.equal(container.HostConfig.PidsLimit, 256);
  assert.ok(container.HostConfig.CapDrop.includes("ALL"));
  assert.equal(container.Config.User, "65534:65534");
  assert.equal(container.Mounts.length, 0);
  const result = await pending;
  assert.match(result.error, /Browser test exceeded 60 seconds/);
  assert.equal(execFileSync(docker, ["ps", "-aq", "--filter", `id=${id}`], { encoding: "utf8" }).trim(), "");
});

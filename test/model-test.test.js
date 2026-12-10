import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { execFileSync, spawn } from "node:child_process";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { executeModelTest, isAllowedModelTestRequest } from "../src/node/model-test.js";

const studio = process.env.NUWEBKIT_STUDIO_DIR
  || fileURLToPath(new URL("../../numerus-nuwebkit/public/common/studio", import.meta.url));

async function modelFromHtml(path) {
  const html = await readFile(path, "utf8");
  return Object.fromEntries(["project", "main", "patch", "turtle"].map(name => {
    const id = `nwk${name[0].toUpperCase()}${name.slice(1)}`;
    const match = html.match(new RegExp(`<script[^>]*id="${id}"[^>]*>([\\s\\S]*?)</script>`));
    assert.ok(match, `missing ${id}`);
    return [name, match[1]];
  }));
}

test("local test authorization requires both loopback and exact Studio origin", () => {
  const request = (address, origin) => ({ socket: { remoteAddress: address }, headers: { origin } });
  assert.equal(isAllowedModelTestRequest(request("127.0.0.1", "http://localhost:3210")), true);
  assert.equal(isAllowedModelTestRequest(request("192.0.2.1", "http://localhost:3210")), false);
  assert.equal(isAllowedModelTestRequest(request("127.0.0.1", "https://evil.example")), false);
  assert.equal(isAllowedModelTestRequest(request("127.0.0.1", undefined)), false);
  const original = process.env.MODEL_TEST_ORIGIN;
  try {
    process.env.MODEL_TEST_ORIGIN = "https://evil.example";
    assert.equal(isAllowedModelTestRequest(request("127.0.0.1", "https://evil.example")), false);
  } finally {
    if (original === undefined) delete process.env.MODEL_TEST_ORIGIN;
    else process.env.MODEL_TEST_ORIGIN = original;
  }
});

test("isolated runner observes cell changes and agent movement", async () => {
  const forest = await modelFromHtml(`${studio}/model_library/models/Forest.html`);
  const forestResult = await executeModelTest({ ...forest, steps: 3 });
  assert.equal(forestResult.status, "completed", JSON.stringify(forestResult));
  assert.equal(forestResult.snapshots.length, 4);
  assert.ok(forestResult.snapshots.slice(1).some(s => s.changedCells > 0), JSON.stringify(forestResult));

  const agents = await modelFromHtml(`${studio}/model_library/models/Agents.html`);
  const agentResult = await executeModelTest({ ...agents, steps: 3 });
  assert.equal(agentResult.status, "completed", JSON.stringify(agentResult));
  assert.ok(agentResult.snapshots[0].agents > 0);
  assert.ok(agentResult.snapshots.slice(1).some(s => s.changedAgentPositions));
});

test("state-machine reference example runs and reports its documented transitions", async () => {
  const text = await readFile(`${studio}/ai/sysinstruct/state_machine.md`, "utf8");
  const reference = text.match(/<ReferenceModel>([\s\S]*?)<\/ReferenceModel>/)?.[1];
  assert.ok(reference, "missing reference model");
  const blocks = [...reference.matchAll(/\*\*(Project|Main|Patch|Turtle)\*\*\s*```javascript\n([\s\S]*?)\n```/g)];
  assert.deepEqual(blocks.map(match => match[1]), ["Project", "Main", "Patch", "Turtle"]);
  const model = Object.fromEntries(blocks.map(([, name, code]) => [name.toLowerCase(), code]));
  const result = await executeModelTest({ ...model, steps: 2 });
  assert.equal(result.status, "completed", JSON.stringify(result));
  assert.deepEqual(result.snapshots.map(snapshot => snapshot.agents), [3, 3, 3]);
  const counts = result.snapshots.map(snapshot =>
    Object.fromEntries(snapshot.displays.map(({ code, content }) => [code, content[0]])));
  assert.deepEqual(counts, [{ GREEN: 3, RED: 0 }, { GREEN: 0, RED: 3 }, { GREEN: 3, RED: 0 }]);
});

test("isolated runner reports startup center observations for odd Cartesian grids", async () => {
  const agents = await modelFromHtml(`${studio}/model_library/models/Agents.html`);
  const project = agents.project.replace("rowDim: 64", "rowDim: 5").replace("colDim: 64", "colDim: 5")
    .replace('start: "random"', "start: [[0, 2.5, 2.5, 0, 1, 0, 1, 0]]");
  const centered = await executeModelTest({ ...agents, project, steps: 1 });
  assert.equal(centered.status, "completed", JSON.stringify(centered));
  assert.equal(centered.snapshots[0].agents, 1);
  assert.equal(centered.snapshots[0].centerAgents, 1);
  assert.equal(centered.snapshots[1].initialAgentsRemaining, 1);
  const offCenter = await executeModelTest({ ...agents, project: project.replace("2.5, 2.5", "1.5, 2.5"), steps: 1 });
  assert.equal(offCenter.status, "completed", JSON.stringify(offCenter));
  assert.equal(offCenter.snapshots[0].centerAgents, 0);
  const even = await executeModelTest({ ...agents, project: project.replace("colDim: 5", "colDim: 4"), steps: 1 });
  assert.equal(even.status, "completed", JSON.stringify(even));
  assert.equal(even.snapshots[0].centerAgents, null);
  assert.equal(even.snapshots[0].centerColor, null);
});

test("isolated runner initializes patchCenter agents in the center", async () => {
  const agents = await modelFromHtml(`${studio}/model_library/models/Agents.html`);
  const project = agents.project.replace("rowDim: 64", "rowDim: 5").replace("colDim: 64", "colDim: 5")
    .replace('start: "random"', 'start: "patchCenter"');
  const result = await executeModelTest({ ...agents, project, steps: 1 });
  assert.equal(result.status, "completed", JSON.stringify(result));
  assert.ok(result.snapshots[0].agents > 0);
  assert.equal(result.snapshots[0].centerAgents, result.snapshots[0].agents);
});

test("isolated observations capture a deterministic trap trigger after one step", async () => {
  const agents = await modelFromHtml(`${studio}/model_library/models/Agents.html`);
  const project = agents.project.replace('visitMode: "A"', 'visitMode: "C/A"')
    .replace("rowDim: 64", "rowDim: 5").replace("colDim: 64", "colDim: 5")
    .replace('start: "random"', "start: [[0, 2.5, 2.5, 0, 1, 0, 1, 0]]");
  const main = agents.main.replace("this.initializePatches(this.patchApp);", "this.initializePatches(this.patchApp); this.visitAll = true;");
  const patch = agents.patch.replace("init() {}", "init() { this.color = 1; }").replace(
    "patchStep() {super.patchStep();}",
    "patchStep() { super.patchStep(); if (this.color === 1 && this.myTurtles().length === 1) { this.color = 2; this.main.createTurtleFromPatch(this, this.main.turtleApp, () => {}); } }"
  );
  const result = await executeModelTest({ ...agents, project, main, patch, steps: 1 });
  assert.equal(result.status, "completed", JSON.stringify(result));
  assert.equal(result.snapshots[0].centerColor, 1);
  assert.equal(result.snapshots[0].centerAgents, 1);
  assert.equal(result.snapshots[1].centerColor, 2);
  assert.equal(result.snapshots[1].agents, 2);
  assert.equal(result.snapshots[1].initialAgentsRemaining, 1);
  const failingPatch = patch.replace(
    "if (this.color === 1 && this.myTurtles().length === 1)",
    'if (this.color === 2) throw new Error("later step failed"); if (this.color === 1 && this.myTurtles().length === 1)'
  );
  const laterFailure = await executeModelTest({ ...agents, project, main, patch: failingPatch, steps: 2 });
  assert.equal(laterFailure.status, "error", JSON.stringify(laterFailure));
  assert.match(laterFailure.error, /later step failed/);
  assert.equal(laterFailure.snapshots.length, 2);
  assert.equal(laterFailure.snapshots[1].centerColor, 2);
  assert.equal(laterFailure.snapshots[1].agents, 2);
});

test("local HTTP endpoint runs the exact draft and rejects unauthorized origins", async (t) => {
  const server = spawn(process.execPath, ["src/node/server.js"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: { ...process.env, PORT: "0", MODEL_TEST_ORIGIN: "http://localhost:3210" },
    stdio: ["ignore", "pipe", "pipe"]
  });
  t.after(() => {
    if (server.exitCode !== null) return;
    server.kill();
    return new Promise(resolve => server.once("exit", resolve));
  });
  const port = await new Promise((resolve, reject) => {
    let output = "";
    server.stdout.on("data", chunk => {
      output += chunk;
      const match = output.match(/Unified server running on http:\/\/localhost:(\d+)/);
      if (match) resolve(Number(match[1]));
    });
    server.once("error", reject);
    server.once("exit", code => reject(new Error(`Test proxy exited: ${code}`)));
  });
  const model = await modelFromHtml(`${studio}/model_library/models/Forest.html`);
  const submit = (body, origin) => fetch(`http://127.0.0.1:${port}/api/test-model`, {
    method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify(body)
  });
  const forbidden = await submit(model, "https://evil.example");
  assert.equal(forbidden.status, 403);
  const valid = await submit(model, "http://localhost:3210");
  assert.equal(valid.status, 200);
  assert.equal((await valid.json()).status, "completed");
  const invalid = await submit({ ...model, project: "not valid javascript" }, "http://localhost:3210");
  assert.equal((await invalid.json()).status, "error");
});

test("isolated runner reports malformed and nonterminating models", async () => {
  const model = await modelFromHtml(`${studio}/model_library/models/Forest.html`);
  const invalid = await executeModelTest({ ...model, project: "not valid javascript" });
  assert.equal(invalid.status, "error");
  assert.ok(invalid.error);
  const unsupported = await executeModelTest({
    ...model, project: 'const Project = { cell: { rowDim: 1, colDim: 1 }, upload: {} };'
  });
  assert.equal(unsupported.status, "unsupported");
  assert.match(unsupported.error, /not supported/);
  const pending = executeModelTest({ ...model, project: "while (true) {}" });
  await new Promise(resolve => setTimeout(resolve, 1000));
  const docker = process.env.DOCKER_BIN || `${homedir()}/.docker/bin/docker`;
  const id = execFileSync(docker, ["ps", "-q", "--filter", "name=nuwebkit-test-"], { encoding: "utf8" }).trim();
  assert.ok(id, "isolated model container should be running");
  const inspection = JSON.parse(execFileSync(docker, ["inspect", id], { encoding: "utf8" }))[0];
  assert.equal(inspection.HostConfig.NetworkMode, "none");
  assert.equal(inspection.HostConfig.ReadonlyRootfs, true);
  assert.equal(inspection.HostConfig.Memory, 256 * 1024 * 1024);
  assert.equal(inspection.HostConfig.PidsLimit, 64);
  assert.ok(inspection.HostConfig.CapDrop.includes("ALL"));
  assert.equal(inspection.Config.User, "65534:65534");
  assert.equal(inspection.Mounts.length, 0);
  const loop = await pending;
  assert.match(loop.error, /exceeded 15 seconds/);
  const containers = execFileSync(docker, ["ps", "-aq", "--filter", "name=nuwebkit-test-"], { encoding: "utf8" });
  assert.equal(containers.trim(), "");
});

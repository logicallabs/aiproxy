import { writeFile } from "node:fs/promises";
import { Console } from "node:console";
import vm from "node:vm";
import { pathToFileURL } from "node:url";
import { SimDispatcher } from "./nuwebkit/api/simdispatcher.js";
import { ParamManager } from "./nuwebkit/api/parammanager.js";

const CODE_FIELDS = ["project", "main", "patch", "turtle"];
globalThis.console = new Console({ stdout: process.stderr, stderr: process.stderr });

class UnsupportedModelError extends Error {}

function projectFromSource(source) {
  const text = source.trim();
  if (text.startsWith("{")) return JSON.parse(text);
  return new vm.Script(`${text}\n;Project`, { filename: "project.js" }).runInNewContext({});
}

function numberOrParameter(value, inputs, label) {
  const resolved = typeof value === "string" ? inputs.get(value) : value;
  if (!Number.isFinite(resolved)) throw new Error(`${label} must resolve to a number.`);
  return resolved;
}

async function loadClass(name, source) {
  const rewritten = source.replace(/(["'])@nwk\/(api|js)\//g, "$1/opt/nuwebkit/$2/");
  const path = `/tmp/${name}.mjs`;
  await writeFile(path, rewritten);
  const module = await import(pathToFileURL(path).href);
  if (typeof module.default !== "function") throw new Error(`${name} must export a default class.`);
  return module.default;
}

function snapshot(main, reply, previous, center, initialAgents) {
  const patches = main.patches.toList();
  const colors = patches.map(p => p.color);
  const turtles = main.turtles ? [...main.turtles.values()] : [];
  const positions = turtles.map(t => [t.id, t.location.x, t.location.y]);
  const counts = {};
  for (const color of colors) counts[color] = (counts[color] || 0) + 1;
  return {
    time: main.currentTime,
    colors: counts,
    changedCells: previous ? colors.filter((color, i) => color !== previous.colors[i]).length : null,
    agents: turtles.length,
    centerAgents: center && positions.every(([, x, y]) => Number.isFinite(x) && Number.isFinite(y))
      ? positions.filter(([, x, y]) => Math.floor(x) === center.x && Math.floor(y) === center.y).length : null,
    centerColor: center && Number.isInteger(main.patches.get(center.x, center.y).color)
      ? main.patches.get(center.x, center.y).color : null,
    initialAgentsRemaining: turtles.filter(turtle => initialAgents.has(turtle)).length,
    changedAgentPositions: previous ? JSON.stringify(positions) !== JSON.stringify(previous.positions) : null,
    reportedCellUpdates: Array.isArray(reply?.cellUpdates) ? reply.cellUpdates.length : 0,
    displays: reply?.data || reply?.content || []
  };
}

async function run(input) {
  for (const field of CODE_FIELDS) {
    if (typeof input[field] !== "string" || !input[field].trim()) throw new Error(`${field} must be a non-empty string.`);
  }
  const steps = input.steps ?? 5;
  if (!Number.isInteger(steps) || steps < 1 || steps > 10) throw new Error("steps must be an integer from 1 to 10.");
  const project = projectFromSource(input.project);
  const visitMode = project?.visitMode || "C";
  if (!project?.cell || !["C", "A", "C_A", "A_C", "C/A", "A/C"].includes(visitMode)) {
    throw new UnsupportedModelError("This smoke test supports cell and agent models with a supported visitMode.");
  }
  if (project.rams || project.upload) throw new UnsupportedModelError("Projects with rams or upload inputs are not supported by this smoke test.");
  const inputs = new Map((project.inputs || []).flat().filter(i => i.code)
    .map(i => [i.code, i.type === "dualrange" ? [i.lvalue, i.hvalue] : i.value]));
  if (!inputs.has("dt")) inputs.set("dt", project.dt ?? 1);
  inputs.set("frame", "mainframe");
  const rows = numberOrParameter(project.cell.rowDim, inputs, "rowDim");
  const cols = numberOrParameter(project.cell.colDim, inputs, "colDim");
  if (!Number.isInteger(rows) || !Number.isInteger(cols) || rows < 1 || cols < 1 || rows > 128 || cols > 128) {
    throw new UnsupportedModelError("This smoke test requires integer grid dimensions between 1 and 128.");
  }
  const start = project.cell.start ?? [];
  if (!Array.isArray(start) || start.some(Array.isArray)) throw new UnsupportedModelError("This smoke test requires cell.start to be a flat array.");
  const manager = new ParamManager();
  for (const [code, value] of inputs) manager.put(code, value);
  let initialization;
  if (project.cell.initialization !== undefined) {
    manager.bindEnum(project.cell.initialization, ["model", "paint"], mode => { initialization = mode; }, "cell.initialization");
  }
  const [Main, Patch, Turtle] = await Promise.all(["main", "patch", "turtle"].map(name => loadClass(name, input[name])));
  const replies = [];
  const dispatcher = new SimDispatcher({ reply: message => replies.push(message) }, Main, Patch, Turtle);
  const dcodes = [...(project.spys || []).flat(), ...(project.displays || []).flat()].map(d => d.code).filter(Boolean);
  const agent = project.agent;
  dispatcher.receive({
    op: "initCells", rowdim: rows, coldim: cols, csize: project.cell.cellSize ?? 5,
    topology: project.cell.topology || "cart", boundary: project.cell.boundary ?? "Wrap",
    dt: project.dt ?? 1, icodes: [...inputs.keys()], params: [...inputs.values()], dcodes,
    simspeed: 1, visitMode, paletteLength: project.cell.palette?.length || 0,
    content: start, ...(initialization === undefined ? {} : { initialization }),
    ...(project.maxTime ? { maxTime: project.maxTime } : {}),
    ...(project.lifecycle === "legacy" ? {} : { lifecycle: "aligned", awaitAgents: !!agent })
  });
  if (agent) {
    const count = numberOrParameter(agent.count ?? 0, inputs, "agent.count");
    if (!Number.isInteger(count) || count < 0 || count > 1000) throw new Error("agent.count must be between 0 and 1000.");
    const defaults = agent.defaults;
    if (defaults && typeof defaults.shape !== "string") throw new Error("agent.defaults.shape must be a string.");
    dispatcher.receive({
      op: "initAgents", count: agent.count ?? 0, paletteLength: agent.palette?.length || 0,
      defaults: defaults ? [defaults.color, defaults.size, defaults.shape.toLowerCase() === "circle" ? 0 : 1, defaults.speed, defaults.theta] : null,
      edge: agent.edge, wallBounce: agent.wallBounce, wallColor: agent.wallColor,
      agentGrid: agent.agentGrid, movement: agent.movement, collisions: agent.collisions,
      motion: agent.motion, content: agent.start || []
    });
  }
  const main = dispatcher.mainApp;
  const center = (project.cell.topology || "cart") === "cart" && rows % 2 === 1 && cols % 2 === 1
    ? { x: Math.floor(cols / 2), y: Math.floor(rows / 2) } : null;
  const initialAgents = new Set(main.turtles ? [...main.turtles.values()] : []);
  const result = [];
  const takeSnapshot = () => {
    const prior = result.length ? { colors: mainPreviousColors, positions: mainPreviousPositions } : null;
    result.push(snapshot(main, replies.at(-1), prior, center, initialAgents));
    mainPreviousColors = main.patches.toList().map(p => p.color);
    mainPreviousPositions = main.turtles ? [...main.turtles.values()].map(t => [t.id, t.location.x, t.location.y]) : [];
  };
  let mainPreviousColors, mainPreviousPositions;
  let stopped = false;
  takeSnapshot();
  for (let i = 0; i < steps; i++) {
    try {
      dispatcher.receive({ op: "step" });
      const reply = replies.at(-1);
      if (reply?.op === "error") throw new Error(`${reply.header}: ${reply.content}`);
      takeSnapshot();
      if (reply?.quit) { stopped = true; break; }
    } catch (error) {
      return { status: "error", error: error.message, snapshots: result };
    }
  }
  return { status: "completed", stopped, note: "Runtime smoke test only; results do not establish behavioral correctness.", snapshots: result };
}

try {
  let data = "";
  for await (const chunk of process.stdin) data += chunk;
  const input = JSON.parse(data);
  const result = await run(input);
  process.stdout.write(JSON.stringify(result));
} catch (error) {
  process.stdout.write(JSON.stringify({ status: error instanceof UnsupportedModelError ? "unsupported" : "error", error: error.message }));
}

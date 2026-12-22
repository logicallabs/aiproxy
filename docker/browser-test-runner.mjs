import { spawn } from "node:child_process";
import { Console } from "node:console";
import { createInterface } from "node:readline";
import { chromium } from "playwright-core";

globalThis.console = new Console({ stdout: process.stderr, stderr: process.stderr });

function validate(input, session = false) {
  for (const field of ["project", "main", "patch", "turtle"]) {
    if (typeof input?.[field] !== "string" || !input[field].trim()) throw new Error(`${field} must be a non-empty string.`);
    if (/<\/script/i.test(input[field])) throw new Error(`${field} contains a script-closing tag that this browser test cannot safely load.`);
  }
  if (session) return;
  if (!Array.isArray(input.experiments) || input.experiments.length < 1 || input.experiments.length > 3) {
    throw new Error("Provide between one and three experiments.");
  }
  for (const experiment of input.experiments) {
    if (!experiment || typeof experiment !== "object" || Array.isArray(experiment)
        || !Number.isInteger(experiment.steps) || experiment.steps < 0 || experiment.steps > 10) {
      throw new Error("Each experiment requires an integer steps value from 0 to 10.");
    }
    if (experiment.inputs !== undefined && (!Array.isArray(experiment.inputs) || experiment.inputs.length > 30)) {
      throw new Error("Experiment inputs must be an array of up to 30 code and value pairs.");
    }
    const seen = new Set();
    for (const setting of experiment.inputs || []) {
      if (!setting || typeof setting.code !== "string" || !setting.code || seen.has(setting.code)
          || typeof setting.value !== "number" || !Number.isFinite(setting.value)) {
        throw new Error("Each input setting requires a unique code and a finite numeric value.");
      }
      seen.add(setting.code);
    }
  }
  if (!Array.isArray(input.outputs) || input.outputs.length > 10 || input.outputs.some(x => typeof x !== "string" || !x)) {
    throw new Error("outputs must be an array of up to ten display codes.");
  }
}

async function waitForServer(url, child) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (child.exitCode !== null) throw new Error(`Runtime server exited with code ${child.exitCode}.`);
    try {
      if ((await fetch(url)).ok) return;
    } catch (error) {
      if (error.name !== "TypeError") throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`Runtime server did not start: ${url}`);
}

async function run(input, commands = null) {
  validate(input, Boolean(commands));
  const children = [];
  let browser;
  try {
    const start = (script, env) => {
      const child = spawn(process.execPath, [script], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
      child.stdout.pipe(process.stderr);
      child.stderr.pipe(process.stderr);
      children.push(child);
      return child;
    };
    const staticServer = start("/opt/nuwebkit/scripts/dev-proxy.mjs", { PORT: "5510" });
    await waitForServer("http://127.0.0.1:5510/common/html/index.html", staticServer);
    const proxy = start("/opt/nuwebkit/scripts/xtndproxy.mjs", {
      PORT: "3210", ROOT_URL: "http://127.0.0.1:5510", RUNTIME_URL: "http://127.0.0.1:5510"
    });
    await waitForServer("http://127.0.0.1:3210/runtime/common/html/index.html", proxy);
    browser = await chromium.launch({
      executablePath: "/usr/bin/chromium",
      headless: true,
      args: ["--no-sandbox", "--disable-dev-shm-usage"]
    });
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.stack || error.message));
    page.on("console", message => {
      if (message.type() === "error" && !message.text().startsWith("Failed to load resource:")) errors.push(message.text());
    });
    page.on("response", response => {
      if (response.status() >= 400 && ["script", "stylesheet"].includes(response.request().resourceType())) {
        errors.push(`Failed to load ${response.request().resourceType()}: ${response.url()} (HTTP ${response.status()})`);
      }
    });
    page.on("requestfailed", request => {
      if (["script", "stylesheet"].includes(request.resourceType())) errors.push(`Failed to load ${request.resourceType()}: ${request.url()}`);
    });
    await page.addInitScript(() => {
      window.__nwkFrameReady = false;
      window.__nwkRuntimeErrors = [];
      window.addEventListener("message", event => {
        if (event.data?.header === "frameinitialized" && event.data.content === "mainframe") window.__nwkFrameReady = true;
        if (event.data?.header === "errorDialog") window.__nwkRuntimeErrors.push(event.data.content);
      });
    });
    await page.goto("http://127.0.0.1:3210/runtime/common/html/reference.html");
    const project = await page.evaluate(source => {
      const text = source.trim();
      const value = text.startsWith("{") ? JSON.parse(text) : new Function(`${text}\n;return Project`)();
      return JSON.parse(JSON.stringify(value));
    }, input.project);
    if (!project || typeof project.name !== "string" || !project.name.trim()) throw new Error("Project requires a name.");
    if (/<\/script/i.test(JSON.stringify(project))) throw new Error("Project contains a script-closing tag that this browser test cannot safely load.");
    if (project.net || project.cell?.topology === "hex") {
      throw new Error("The browser test does not yet support network or hexagonal models.");
    }
    if (project.upload || project.autoPreset || project.rams || project.autorun || project.batch || project.connect === false) {
      throw new Error("The browser test does not yet support upload, autoPreset, RAM, autorun, batch, or disabled connection configuration.");
    }
    const definitions = (project.inputs || []).flat();
    const inputs = definitions.map(({ code, type = "slider", value, min, max, step, legend }) =>
      ({ code, type, value, min, max, step, legend }));
    if (inputs.some(item => !item.code || !["slider", "toggle"].includes(item.type))) {
      throw new Error("Only coded slider and toggle inputs are currently supported.");
    }
    for (const experiment of input.experiments || []) {
      for (const { code, value } of experiment.inputs || []) {
        const def = inputs.find(item => item.code === code);
        if (!def) throw new Error(`Unknown input: ${code}.`);
        if (def.type === "toggle" && value !== 0 && value !== 1) throw new Error(`${code} must be 0 or 1.`);
        if (def.type === "slider" && (value < def.min || value > def.max)) throw new Error(`${code} is outside its input range.`);
      }
    }
    const displays = (project.displays || []).flat().filter(item => item.code && item.type === "linechart").map(item => item.code);
    for (const code of input.outputs || []) if (!displays.includes(code)) throw new Error(`Unknown line chart: ${code}.`);
    project.rcport = 8090;
    const body = new URLSearchParams({
      abmProjectData: JSON.stringify(project), abmMainData: input.main,
      abmPatchData: input.patch, abmTurtleData: input.turtle, abmDocData: ""
    }).toString();
    await page.setContent(`<form method="POST" action="http://127.0.0.1:3210/browser-test"></form>`);
    await page.evaluate(body => {
      const form = document.querySelector("form");
      for (const [name, value] of new URLSearchParams(body)) {
        const element = document.createElement("input");
        element.type = "hidden";
        element.name = name;
        element.value = value;
        form.appendChild(element);
      }
      form.submit();
    }, body);
    await page.waitForURL("**/browser-test", { timeout: 10000 });
    const frame = page.frameLocator("#mainframe");
    let initializationStage = "waiting for the model frame";
    try {
      await page.waitForFunction(() => window.__nwkFrameReady, null, { timeout: 15000 });
      const mainFrame = page.frame({ url: /\/browser-test\/main\.html/ });
      if (!mainFrame) throw new Error("Main model frame was not created.");
      initializationStage = "connecting the model runtime";
      await mainFrame.evaluate(async () => {
        const { RemAPI } = await import("/runtime/common/js/remAPI.js");
        window.__nwkRemoteReady = () => RemAPI.isRuntimeReady();
      });
      await mainFrame.waitForFunction(() => window.__nwkRemoteReady(), null, { timeout: 15000 });
    } catch (error) {
      const runtimeErrors = await page.evaluate(() => window.__nwkRuntimeErrors);
      throw new Error(`Browser initialization failed (${initializationStage}): ${
        [...errors, ...runtimeErrors.map(item => JSON.stringify(item)), error.message].join("; ")
      }`);
    }
    if (errors.length) throw new Error(`Browser initialization failed: ${errors.join("; ")}`);
    const initializationErrors = await page.evaluate(() => window.__nwkRuntimeErrors);
    if (initializationErrors.length) throw new Error(`Browser initialization failed: ${JSON.stringify(initializationErrors)}`);
    if (commands) {
      process.stdout.write(`${JSON.stringify({ status: "ready" })}\n`);
      for await (const line of commands) {
        const request = JSON.parse(line);
        if (request.command === "close") break;
        if (typeof request.rpl !== "string" || !request.rpl.trim() || request.rpl.length > 4096) {
          process.stdout.write(`${JSON.stringify({ error: "RPL must be a non-empty string of at most 4096 characters." })}\n`);
          continue;
        }
        const response = await frame.locator("body").evaluate(async (_, rpl) => {
          const { Interpreter } = await import("/runtime/common/js/remInterp.js");
          return await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("RPL command timed out.")), 10000);
            try {
              Interpreter.eval(rpl.trim(), { send: value => { clearTimeout(timer); resolve(value); } });
            } catch (error) {
              clearTimeout(timer);
              reject(error);
            }
          });
        }, request.rpl);
        const runtimeErrors = await page.evaluate(() => window.__nwkRuntimeErrors);
        if (errors.length || runtimeErrors.length) {
          throw new Error(`Browser model error: ${[...errors, ...runtimeErrors.map(item => JSON.stringify(item))].join("; ")}`);
        }
        const rplError = response.match(/^\[\nERROR: ([\s\S]*?)\n\]\n$/);
        if (rplError) {
          process.stdout.write(`${JSON.stringify({ status: "error", command: request.rpl, error: rplError[1] })}\n`);
          continue;
        }
        process.stdout.write(`${JSON.stringify({ status: "completed", command: request.rpl, response })}\n`);
      }
      return;
    }
    const results = [];
    for (const experiment of input.experiments) {
      const result = await frame.locator("body").evaluate(async (_, arg) => {
        const { Remote, RemAPI } = await import("/runtime/common/js/remAPI.js");
        if (!RemAPI.isRuntimeReady()) throw new Error("The runtime is not connected.");
        const bounded = (promise, label) => Promise.race([
          promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timed out.`)), 5000))
        ]);
        const values = Object.fromEntries(arg.inputs.map(definition => [definition.code, definition.value]));
        for (const { code, value } of arg.experiment.inputs || []) values[code] = value;
        for (const [code, value] of Object.entries(values)) {
          if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`Input ${code} does not have a numeric default.`);
          const element = Array.from(document.querySelectorAll("[data-code]")).find(el => el.dataset.code === code);
          if (!element) throw new Error(`Input control not found: ${code}.`);
          if (element.type === "checkbox") element.checked = Boolean(value);
          else element.value = String(value);
          element.dispatchEvent(new Event("change", { bubbles: true }));
          const actual = await bounded(Remote.retrieve(code), `Reading ${code}`);
          if (Number(actual) !== value) throw new Error(`${code} requested ${value}, but the model reports ${actual}.`);
        }
        await bounded(Remote.restart(), "Initialization");
        const observedInputs = {};
        for (const definition of arg.inputs) {
          const actual = await bounded(Remote.retrieve(definition.code), `Reading ${definition.code}`);
          if (Number(actual) !== values[definition.code]) throw new Error(`${definition.code} changed during initialization: ${actual}.`);
          observedInputs[definition.code] = actual;
        }
        const snapshots = [];
        for (let step = 0; step <= arg.experiment.steps; step++) {
          if (step) await bounded(Remote.step(), `Step ${step}`);
          const time = await bounded(Remote.retrieve("XTM"), "Reading time");
          if (step && Number(time) <= Number(snapshots.at(-1).time)) {
            throw new Error(`Step ${step} did not advance simulation time; the model may have stopped or failed.`);
          }
          const outputs = {};
          for (const code of arg.outputs) outputs[code] = await bounded(Remote.trail(code), `Reading ${code}`);
          snapshots.push({ step, time, outputs });
        }
        return { inputs: observedInputs, snapshots };
      }, { experiment, inputs, outputs: input.outputs });
      if (errors.length) throw new Error(`Browser model error: ${errors.join("; ")}`);
      const runtimeErrors = await page.evaluate(() => window.__nwkRuntimeErrors);
      if (runtimeErrors.length) throw new Error(`Browser model error: ${JSON.stringify(runtimeErrors)}`);
      results.push(result);
    }
    return {
      status: "completed", inputs, experiments: results,
      note: "Disposable browser runtime; remote control enabled for testing. Display trails are rounded to three decimal places. Observations do not verify chart rendering or model correctness."
    };
  } finally {
    if (browser) await browser.close();
    for (const child of children) child.kill();
  }
}

try {
  if (process.env.NWK_RPL_SESSION === "1") {
    setTimeout(() => process.exit(1), 15 * 60 * 1000).unref();
    const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
    const iterator = lines[Symbol.asyncIterator]();
    const first = await iterator.next();
    if (first.done) throw new Error("Missing session model.");
    await run(JSON.parse(first.value), iterator);
  } else {
    let data = "";
    for await (const chunk of process.stdin) data += chunk;
    process.stdout.write(JSON.stringify(await run(JSON.parse(data))));
  }
} catch (error) {
  process.stdout.write(JSON.stringify({ status: "error", error: error.message }) + (process.env.NWK_RPL_SESSION === "1" ? "\n" : ""));
}

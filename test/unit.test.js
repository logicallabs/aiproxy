import assert from "node:assert/strict";
import test from "node:test";
import { Readable } from "node:stream";
import { createHash } from "node:crypto";

import {
  PROMPTS,
  assertChatGPTHistory,
  assertDeepSeekHistory,
  assertGeminiHistory,
  assertOpenRouterHistory,
  createChatGPTAssistant,
  createDeepSeekAssistant,
  createGeminiAssistant,
  createOpenRouterAssistant,
  requestWithRetry,
  runPrompt
} from "./support.js";
import worker from "../src/worker/worker.js";
import { proxyProviderRequest } from "../src/core/proxy.js";
import { executeDocumentTool } from "../src/core/document-tools.js";
import { handleFinalModelTest } from "../src/node/model-test.js";

function finalTestRequest(body, origin = "http://localhost:3210", address = "127.0.0.1") {
  const req = Readable.from([Buffer.from(body)]);
  req.socket = { remoteAddress: address };
  req.headers = { origin };
  return req;
}

test("final-draft endpoint enforces local origin and bounds before execution", async () => {
  let executions = 0;
  const executor = async () => { executions++; return { status: "completed" }; };
  for (const [req, status] of [
    [finalTestRequest("{}", "https://evil.example"), 403],
    [finalTestRequest("{}", "http://localhost:3210", "192.0.2.1"), 403],
    [finalTestRequest("{"), 400],
    [finalTestRequest("x".repeat(256 * 1024 + 1)), 413]
  ]) {
    const response = await handleFinalModelTest(req, executor);
    assert.equal(response.status, status);
    assert.ok(JSON.parse(response.body).error);
  }
  assert.equal(executions, 0);
});

test("final-draft endpoint executes the supplied model and surfaces failures", async () => {
  const model = { project: "project", main: "main", patch: "patch", turtle: "turtle" };
  const result = await handleFinalModelTest(finalTestRequest(JSON.stringify(model)), async input => {
    assert.deepEqual(input, model);
    return { status: "error", error: "bad code" };
  });
  assert.equal(result.status, 200);
  assert.deepEqual(JSON.parse(result.body), { status: "error", error: "bad code" });
  const failure = await handleFinalModelTest(finalTestRequest("{}"), async () => { throw new Error("offline"); });
  assert.equal(failure.status, 500);
  assert.match(JSON.parse(failure.body).error, /offline/);
});

const fastRetryOptions = {
  delayBaseMs: 0,
  waitFn: async () => {},
  onRetry: () => {}
};

test("requestWithRetry retries transient failures and eventually succeeds", async () => {
  let attempts = 0;

  const answer = await requestWithRetry("Gemini", async () => {
    attempts += 1;
    if (attempts < 3) {
      throw new Error("This model is currently experiencing high demand.");
    }
    return "ok";
  }, fastRetryOptions);

  assert.equal(answer, "ok");
  assert.equal(attempts, 3);
});

test("requestWithRetry stops immediately on non-transient errors", async () => {
  let attempts = 0;

  await assert.rejects(
    requestWithRetry("Gemini", async () => {
      attempts += 1;
      throw new Error("Missing API key");
    }, fastRetryOptions),
    /Missing API key/
  );

  assert.equal(attempts, 1);
});

test("runPrompt records Gemini history on successful two-turn conversation", async () => {
  const assistant = createGeminiAssistant();
  const responses = ["4", "40"];

  await runPrompt("Gemini", assistant, PROMPTS[0], async () => responses.shift(), "Gemini response did not include any text.", fastRetryOptions);
  await runPrompt("Gemini", assistant, PROMPTS[1], async () => responses.shift(), "Gemini response did not include any text.", fastRetryOptions);

  assertGeminiHistory(assistant.history, PROMPTS);
});

test("runPrompt records ChatGPT history on successful two-turn conversation", async () => {
  const assistant = createChatGPTAssistant();
  const responses = ["2 + 2 equals 4.", "4 multiplied by 10 equals 40."];

  await runPrompt("ChatGPT", assistant, PROMPTS[0], async () => responses.shift(), "ChatGPT response did not include any text.", fastRetryOptions);
  await runPrompt("ChatGPT", assistant, PROMPTS[1], async () => responses.shift(), "ChatGPT response did not include any text.", fastRetryOptions);

  assertChatGPTHistory(assistant.messages, PROMPTS);
});

test("runPrompt records OpenRouter history on successful two-turn conversation", async () => {
  const assistant = createOpenRouterAssistant();
  const responses = ["2 + 2 equals 4.", "4 multiplied by 10 equals 40."];

  await runPrompt("OpenRouter", assistant, PROMPTS[0], async () => responses.shift(), "OpenRouter response did not include any text.", fastRetryOptions);
  await runPrompt("OpenRouter", assistant, PROMPTS[1], async () => responses.shift(), "OpenRouter response did not include any text.", fastRetryOptions);

  assertOpenRouterHistory(assistant.messages, PROMPTS);
});

test("runPrompt records DeepSeek history on successful two-turn conversation", async () => {
  const assistant = createDeepSeekAssistant();
  const responses = ["2 + 2 equals 4.", "4 multiplied by 10 equals 40."];

  await runPrompt("DeepSeek", assistant, PROMPTS[0], async () => responses.shift(), "DeepSeek response did not include any text.", fastRetryOptions);
  await runPrompt("DeepSeek", assistant, PROMPTS[1], async () => responses.shift(), "DeepSeek response did not include any text.", fastRetryOptions);

  assertDeepSeekHistory(assistant.messages, PROMPTS);
});

test("runPrompt rolls back failed Gemini user turns", async () => {
  const assistant = createGeminiAssistant();

  await assert.rejects(
    runPrompt(
      "Gemini",
      assistant,
      PROMPTS[0],
      async () => {
        throw new Error("HTTP 500");
      },
      "Gemini response did not include any text.",
      fastRetryOptions
    ),
    /HTTP 500/
  );

  assert.deepEqual(assistant.history, []);
});

test("runPrompt rolls back failed ChatGPT user turns", async () => {
  const assistant = createChatGPTAssistant();

  await assert.rejects(
    runPrompt(
      "ChatGPT",
      assistant,
      PROMPTS[0],
      async () => {
        throw new Error("HTTP 500");
      },
      "ChatGPT response did not include any text.",
      fastRetryOptions
    ),
    /HTTP 500/
  );

  assert.deepEqual(assistant.messages, [{ role: "system", content: assistant.system_instruction.content }]);
});

test("runPrompt rolls back failed OpenRouter user turns", async () => {
  const assistant = createOpenRouterAssistant();

  await assert.rejects(
    runPrompt(
      "OpenRouter",
      assistant,
      PROMPTS[0],
      async () => {
        throw new Error("HTTP 500");
      },
      "OpenRouter response did not include any text.",
      fastRetryOptions
    ),
    /HTTP 500/
  );

  assert.deepEqual(assistant.messages, [{ role: "system", content: assistant.system_instruction.content }]);
});

test("runPrompt rolls back failed DeepSeek user turns", async () => {
  const assistant = createDeepSeekAssistant();

  await assert.rejects(
    runPrompt(
      "DeepSeek",
      assistant,
      PROMPTS[0],
      async () => {
        throw new Error("HTTP 500");
      },
      "DeepSeek response did not include any text.",
      fastRetryOptions
    ),
    /HTTP 500/
  );

  assert.deepEqual(assistant.messages, [{ role: "system", content: assistant.system_instruction.content }]);
});

test("runPrompt rejects empty model text and rolls back the pending user turn", async () => {
  const assistant = createGeminiAssistant();

  await assert.rejects(
    runPrompt(
      "Gemini",
      assistant,
      PROMPTS[0],
      async () => "   ",
      "Gemini response did not include any text.",
      fastRetryOptions
    ),
    /did not include any text/
  );

  assert.deepEqual(assistant.history, []);
});

const workerEnv = {
  GEMINI_API_KEY: "test",
  GEMINI_URL: "https://upstream.example/gemini",
  GITHUB_TOKEN: "test",
  GH_URL: "https://upstream.example/github",
  UPSTREAM_TIMEOUT_MS: 1000
};

async function postToWorker(path, rawBody, upstreamData) {
  const originalFetch = globalThis.fetch;
  let upstreamRequest;
  globalThis.fetch = async (url, options) => {
    upstreamRequest = { url, ...options };
    return new Response(JSON.stringify(upstreamData), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  };

  try {
    const response = await worker.fetch(new Request(`https://proxy.example${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: rawBody
    }), workerEnv);
    return {
      response,
      data: await response.json(),
      upstreamRequest
    };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test("Worker merges Gemini responseFormat into generationConfig", async () => {
  const responseFormat = { responseMimeType: "application/json", responseSchema: { type: "OBJECT" } };
  const { response, data, upstreamRequest } = await postToWorker(
    "/api/gemprompt",
    JSON.stringify({ contents: [], generationConfig: { temperature: 0.2 }, responseFormat }),
    { candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }] }
  );

  assert.equal(response.status, 200);
  const forwarded = JSON.parse(upstreamRequest.body);
  assert.equal(forwarded.responseFormat, undefined);
  assert.deepEqual(forwarded.generationConfig, { temperature: 0.2, ...responseFormat });
  assert.equal(data.text, '{"ok":true}');
});

test("Worker maps OpenAI responseFormat and returns structured text verbatim", async () => {
  const responseFormat = { type: "json_schema", json_schema: { name: "result", schema: { type: "object" } } };
  const structuredText = '{"value":"literal \\\\n"}';
  const { response, data, upstreamRequest } = await postToWorker(
    "/api/ghprompt",
    JSON.stringify({ model: "test", messages: [], responseFormat }),
    { choices: [{ message: { content: structuredText } }] }
  );

  assert.equal(response.status, 200);
  const forwarded = JSON.parse(upstreamRequest.body);
  assert.equal(forwarded.responseFormat, undefined);
  assert.deepEqual(forwarded.response_format, responseFormat);
  assert.equal(data.text, structuredText);
});

test("Worker strips null responseFormat and forwards legacy bodies byte-for-byte", async () => {
  const rawBody = '{ "model": "test", "messages": [], "responseFormat": null }';
  const { response, upstreamRequest } = await postToWorker(
    "/api/ghprompt",
    rawBody,
    { choices: [{ message: { content: "ok" } }] }
  );

  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(upstreamRequest.body), { model: "test", messages: [] });

  const legacyRawBody = '{ "model": "test", "messages": [] }';
  const legacy = await postToWorker(
    "/api/ghprompt",
    legacyRawBody,
    { choices: [{ message: { content: "ok" } }] }
  );
  assert.equal(legacy.upstreamRequest.body, legacyRawBody);
});

test("Worker rejects a non-object responseFormat without calling upstream", async () => {
  const originalFetch = globalThis.fetch;
  let called = false;
  globalThis.fetch = async () => {
    called = true;
    throw new Error("upstream should not be called");
  };

  try {
    const response = await worker.fetch(new Request("https://proxy.example/api/gemprompt", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ contents: [], responseFormat: "json" })
    }), workerEnv);

    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /responseFormat/);
    assert.equal(called, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

const documentationTools = [
  { name: "fetch_document", parameters: { type: "object" } },
  { name: "search_docs", parameters: { type: "object" } }
];

test("browser handoff preserves mixed tool ordering, native IDs and provider settings", async () => {
  for (const provider of ["gemini", "github"]) {
    const gemini = provider === "gemini";
    const model = { project: "p", main: "m", patch: "a", turtle: "t" };
    const names = ["fetch_document", "test_model", "fetch_document", "run_rpl"];
    const args = [{ url: "https://nuwebkit.models.numerus.app/common/doc/reference.md" }, model,
      { url: "https://nuwebkit.models.numerus.app/common/doc/reference.md" }, { command: "get XTM" }];
    const assistant = gemini
      ? { role: "model", parts: names.map((name, i) => ({ thoughtSignature: `sig${i}`, functionCall: { name, args: args[i], ...(i === 1 ? { id: "native-id" } : {}) } })) }
      : { role: "assistant", tool_calls: names.map((name, i) => ({ id: `id${i}`, type: "function", function: { name, arguments: JSON.stringify(args[i]) } })) };
    const requests = [];
    let docs = 0, executions = 0;
    const fetchImpl = async (_url, options) => {
      requests.push(JSON.parse(options.body));
      return Response.json(requests.length === 1
        ? gemini ? { candidates: [{ content: assistant }] } : { choices: [{ message: assistant }] }
        : gemini ? { candidates: [{ content: { parts: [{ text: "done" }] } }] } : { choices: [{ message: { content: "done" } }] });
    };
    const options = { provider, config: workerEnv, fetchImpl,
      documentFetchImpl: async () => { docs++; return new Response("Reference", { headers: { "content-type": "text/plain" } }); },
      modelTest: () => { executions++; }, rplCommand: () => { executions++; } };
    const tools = names.map(name => ({ name, parameters: { type: "object" } }));
    const body = gemini ? { contents: [], tools: [{ functionDeclarations: tools }], responseFormat: { responseMimeType: "application/json" } }
      : { messages: [], tools: tools.map(tool => ({ type: "function", function: tool })), responseFormat: { type: "json_object" } };
    const send = async input => {
      const response = await proxyProviderRequest({ ...options, body: JSON.stringify(input) });
      return { status: response.status, data: JSON.parse(response.body) };
    };
    let result = await send({ ...body, clientTools: true, enableLocalModelTests: true, rplSession: "browser-session", requireModelTest: true });
    assert.equal(result.status, 200);
    assert.equal(result.data.clientToolCalls[0].id, gemini ? "native-id" : "id1");
    assert.deepEqual(result.data.toolCalls.map(call => call.name), ["fetch_document"]);
    assert.equal(docs, 1);
    result = await send({ clientTools: true, continuation: result.data.continuation, clientToolResults: [{ id: gemini ? "native-id" : "id1", result: { status: "completed" } }] });
    assert.equal(result.data.clientToolCalls[0].id, gemini ? "client-0-3" : "id3");
    assert.deepEqual(result.data.toolCalls.map(call => call.name), names.slice(0, 3));
    assert.deepEqual(result.data.toolCalls[1].testedModel, model);
    assert.equal(docs, 2);
    result = await send({ clientTools: true, continuation: result.data.continuation,
      clientToolResults: [{ id: gemini ? "client-0-3" : "id3", result: { response: "5" } }] });
    assert.equal(result.data.text, "done");
    assert.deepEqual(result.data.toolCalls.map(call => call.name), names);
    assert.equal(executions, 0);
    const final = requests[1];
    assert.equal(final.clientTools, undefined);
    assert.equal(final.enableLocalModelTests, undefined);
    assert.equal(final.rplSession, undefined);
    if (gemini) {
      assert.deepEqual(final.contents[0], assistant);
      assert.equal(final.contents[1].parts[1].functionResponse.id, "native-id");
      assert.equal(final.contents[1].parts[3].functionResponse.id, undefined);
      assert.equal(final.generationConfig.responseMimeType, "application/json");
      assert.equal(final.toolConfig, undefined);
    } else {
      assert.equal(final.messages[2].tool_call_id, "id1");
      assert.deepEqual(final.response_format, { type: "json_object" });
      assert.equal(final.tool_choice, undefined);
    }
  }
});

test("browser continuation validates IDs, size, endpoint and result without running Node tools", async () => {
  const tool = { name: "test_model", parameters: { type: "object" } };
  let upstream = 0, execution = 0;
  const opts = { provider: "github", config: workerEnv, fetchImpl: async (url) => {
    assert.equal(url, workerEnv.GH_URL);
    upstream++;
    return Response.json({ choices: [{ message: { tool_calls: [{ id: "one", type: "function", function: { name: "test_model", arguments: "{}" } }] } }] });
  }, modelTest: () => { execution++; }, browserModelTest: () => { execution++; }, rplCommand: () => { execution++; } };
  const send = async input => {
    const response = await proxyProviderRequest({ ...opts, body: JSON.stringify(input) });
    return response.status;
  };
  const initial = await proxyProviderRequest({ ...opts, body: JSON.stringify({ clientTools: true, enableLocalModelTests: true,
    messages: [], tools: [{ type: "function", function: tool }] }) });
  const state = JSON.parse(initial.body).continuation;
  for (const input of [
    { continuation: state, clientToolResults: [{ id: "one", result: {} }] },
    { clientTools: true, continuation: state, clientToolResults: [{ id: "wrong", result: {} }] },
    { clientTools: true, continuation: state, clientToolResults: [{ id: "one", result: "not-an-object" }] },
    { clientTools: true, continuation: state, clientToolResults: [{ id: "one", result: { data: "x".repeat(256 * 1024) } }] },
    { clientTools: true, continuation: { ...state, provider: "gemini" }, clientToolResults: [{ id: "one", result: {} }] },
    { clientTools: true, continuation: { ...state, upstreamUrl: "https://attacker.example/" }, clientToolResults: [{ id: "one", result: {} }] },
    { clientTools: true, continuation: { ...state, settings: { ...state.settings, upstreamUrl: "https://attacker.example/", modelTest: true } }, clientToolResults: [{ id: "one", result: {} }] },
    { clientTools: true, continuation: { ...state, payload: { ...state.payload, clientTools: false } }, clientToolResults: [{ id: "one", result: {} }] },
    { clientTools: true, continuation: { ...state, padding: "x".repeat(2 * 1024 * 1024) }, clientToolResults: [{ id: "one", result: {} }] },
    { clientTools: true, continuation: state, clientToolResults: [{ id: "one", result: {} }], responseFormat: {} }
  ]) assert.equal(await send(input), 400);
  assert.equal(await send({ clientTools: true, messages: [], padding: "x".repeat(2 * 1024 * 1024) }), 413);
  assert.equal(await send({ clientTools: true, continuation: state,
    clientToolResults: [{ id: "one", result: {} }], padding: "x".repeat(3 * 1024 * 1024) }), 413);
  assert.equal(upstream, 1);
  assert.equal(execution, 0);
  const direct = await handleFinalModelTest(finalTestRequest('{"clientTools":true}'), () => { execution++; });
  assert.equal(direct.status, 400);
  assert.equal(execution, 0);
});

test("one mixed provider round allows more than ten handoffs and retains all traces on failure", async () => {
  const calls = [
    { name: "fetch_document", args: { url: "https://nuwebkit.models.numerus.app/common/doc/reference.md" } },
    ...Array.from({ length: 6 }, (_, index) => ({ name: "run_rpl", args: { command: `get X${index}` } })),
    { name: "test_model", args: { project: "p", main: "m", patch: "a", turtle: "t" } },
    { name: "fetch_document", args: { url: "https://nuwebkit.models.numerus.app/common/doc/reference.md" } },
    ...Array.from({ length: 6 }, (_, index) => ({ name: "run_rpl", args: { command: `get Y${index}` } })),
    { name: "test_model_browser", args: {} }
  ];
  let upstream = 0, documentCalls = 0, nodeExecutions = 0;
  const opts = { provider: "github", config: workerEnv,
    fetchImpl: async (url, options) => {
      assert.equal(url, workerEnv.GH_URL);
      upstream++;
      if (upstream === 1) return Response.json({ choices: [{ message: { role: "assistant", tool_calls: calls.map((call, index) => ({
        id: `c${index}`, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) }
      })) } }] });
      const messages = JSON.parse(options.body).messages;
      assert.deepEqual(messages.slice(1).map(message => message.tool_call_id), calls.map((_, index) => `c${index}`));
      return Response.json({ error: { message: "provider failed" } }, { status: 503 });
    },
    documentFetchImpl: async () => { documentCalls++; return new Response("Reference", { headers: { "content-type": "text/plain" } }); },
    modelTest: () => { nodeExecutions++; }, browserModelTest: () => { nodeExecutions++; }, rplCommand: () => { nodeExecutions++; }
  };
  const send = async input => {
    const response = await proxyProviderRequest({ ...opts, body: JSON.stringify(input) });
    return { status: response.status, data: JSON.parse(response.body) };
  };
  let response = await send({ clientTools: true, enableLocalModelTests: true, enableBrowserModelTests: true,
    rplSession: "browser-session", messages: [],
    tools: [...new Set(calls.map(call => call.name))].map(name => ({ type: "function", function: { name } })) });
  let handoffs = 0;
  while (response.data.clientToolCalls) {
    const [call] = response.data.clientToolCalls;
    assert.equal(response.data.continuation.round, 0);
    handoffs++;
    response = await send({ clientTools: true, continuation: response.data.continuation,
      clientToolResults: [{ id: call.id, result: { status: "completed", call: call.id } }] });
  }
  assert.equal(handoffs, 14);
  assert.equal(response.status, 503);
  assert.match(response.data.error, /provider failed/);
  assert.deepEqual(response.data.toolCalls.map(call => call.name), calls.map(call => call.name));
  assert.equal(response.data.toolCalls[1].result.call, "c1");
  assert.equal(response.data.toolCalls.at(-1).result.call, `c${calls.length - 1}`);
  assert.equal(documentCalls, 2);
  assert.equal(nodeExecutions, 0);
  assert.equal(upstream, 2);
});

test("provider rounds are counted across RPL handoffs and a tool after the last round is rejected", async () => {
  const requests = [];
  const opts = { provider: "github", config: workerEnv, fetchImpl: async (_url, options) => {
    requests.push(JSON.parse(options.body));
    const id = `c${requests.length}`;
    return Response.json({ choices: [{ message: { role: "assistant", tool_calls: [
      { id, type: "function", function: { name: "run_rpl", arguments: '{"command":"get XTM"}' } }
    ] } }] });
  }, rplCommand: () => { throw new Error("Node executor must not run"); } };
  const send = async input => {
    const response = await proxyProviderRequest({ ...opts, body: JSON.stringify(input) });
    return { status: response.status, data: JSON.parse(response.body) };
  };
  let response = await send({ clientTools: true, rplSession: "browser-session", messages: [],
    tools: [{ type: "function", function: { name: "run_rpl" } }] });
  for (let round = 0; round < 12; round++) {
    assert.equal(response.data.continuation.round, round);
    assert.equal(response.data.clientToolCalls[0].id, `c${round + 1}`);
    response = await send({ clientTools: true, continuation: response.data.continuation,
      clientToolResults: [{ id: `c${round + 1}`, result: { response: `${round}` } }] });
  }
  assert.equal(response.status, 502);
  assert.match(response.data.error, /tool-call limit/);
  assert.equal(response.data.toolLimitReached, true);
  assert.equal(response.data.toolCalls.length, 20);
  assert.deepEqual(response.data.toolCalls.slice(0, 12).map(call => call.result.response), Array.from({ length: 12 }, (_, i) => `${i}`));
  assert.ok(response.data.toolCalls.slice(12).every(call => /RPL command limit/.test(call.result.error)));
  assert.equal(requests.length, 21);
  assert.equal(requests[20].tool_choice, "none");
});

test("browser handoffs preserve results on upstream errors and enforce experiment success", async () => {
  for (const scenario of ["upstream-error", "empty-experiment", "completed"]) {
    let count = 0;
    const tool = { name: "test_model_browser", parameters: { type: "object" } };
    const options = { provider: "github", config: workerEnv, fetchImpl: async () => {
      count++;
      if (count === 1) return Response.json({ choices: [{ message: { tool_calls: [
        { id: "call", type: "function", function: { name: tool.name, arguments: "{}" } }
      ] } }] });
      return scenario === "upstream-error" ? Response.json({ error: { message: "provider failed" } }, { status: 503 })
        : Response.json({ choices: [{ message: { content: "done" } }] });
    } };
    const first = await proxyProviderRequest({ ...options, body: JSON.stringify({ clientTools: true,
      enableLocalModelTests: true, enableBrowserModelTests: true, requireBrowserExperiment: true,
      messages: [], tools: [{ type: "function", function: tool }] }) });
    const response = await proxyProviderRequest({ ...options, body: JSON.stringify({ clientTools: true,
      continuation: JSON.parse(first.body).continuation,
      clientToolResults: [{ id: "call", result: { status: "completed",
        experiments: scenario === "completed" ? [{ snapshots: [{}] }] : [] } }] }) });
    const data = JSON.parse(response.body);
    assert.equal(response.status, scenario === "completed" ? 200 : scenario === "upstream-error" ? 503 : 502);
    assert.equal(data.toolCalls[0].result.status, "completed");
    if (scenario === "completed") assert.equal(data.text, "done");
    else assert.match(data.error, scenario === "upstream-error" ? /provider failed/ : /experiment did not complete/);
  }
});

test("Worker accepts browser tools without Node executors and enforces per-tool and round limits", async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (_url, options) => {
    requests.push(JSON.parse(options.body));
    const number = requests.length;
    return Response.json(number <= 20
      ? { choices: [{ message: { role: "assistant", tool_calls: [
        { id: `c${number}`, type: "function", function: { name: "test_model", arguments: "{}" } }
      ] } }] }
      : { choices: [{ message: { content: "final" } }] });
  };
  const send = async input => {
    const response = await worker.fetch(new Request("https://proxy.example/api/ghprompt", {
      method: "POST", body: JSON.stringify(input)
    }), workerEnv);
    return { status: response.status, data: await response.json() };
  };
  try {
    let response = await send({ clientTools: true, enableLocalModelTests: true, messages: [],
      tools: [{ type: "function", function: { name: "test_model" } }] });
    for (let i = 0; i < 8; i++) {
      assert.equal(response.status, 200);
      assert.equal(response.data.clientToolCalls[0].id, `c${i + 1}`);
      response = await send({ clientTools: true, continuation: response.data.continuation,
        clientToolResults: [{ id: `c${i + 1}`, result: { status: "completed" } }] });
    }
    assert.equal(response.data.text, "final");
    assert.equal(response.data.toolLimitReached, true);
    assert.equal(response.data.toolCalls.length, 20);
    assert.match(response.data.toolCalls[8].result.error, /limit exceeded/);
    assert.equal(requests.length, 21);
    assert.equal(requests[20].tool_choice, "none");
    assert.ok(requests.every(body => !("clientTools" in body) && !("clientToolResults" in body)));
  } finally { globalThis.fetch = originalFetch; }
});

test("RPL calls require an authorized session and never expose its token to providers", async () => {
  for (const provider of ["gemini", "github"]) {
    const gemini = provider === "gemini";
    const tool = { name: "run_rpl", parameters: { type: "object" } };
    const body = gemini
      ? { contents: [], tools: [{ functionDeclarations: [tool] }] }
      : { messages: [], tools: [{ type: "function", function: tool }] };
    const call = gemini
      ? { candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "run_rpl", args: { command: "get XTM" } } }] } }] }
      : { choices: [{ message: { role: "assistant", tool_calls: [{ id: "1", type: "function", function: { name: "run_rpl", arguments: '{"command":"get XTM"}' } }] } }] };
    const final = gemini ? { candidates: [{ content: { parts: [{ text: "done" }] } }] }
      : { choices: [{ message: { content: "done" } }] };
    let invocations = 0;
    for (const [enabled, authorized] of [[false, true], [true, false], [true, true]]) {
      const responses = [call, final], requests = [];
      const result = await proxyProviderRequest({
        provider, config: workerEnv, body: JSON.stringify({ ...body, ...(enabled ? { rplSession: "secret-session" } : {}) }),
        rplCommand: authorized ? async (token, command) => {
          invocations++;
          assert.equal(token, "secret-session");
          assert.equal(command, "get XTM");
          return { status: "completed", command, response: "[\n0\n]\n" };
        } : undefined,
        fetchImpl: async (url, options) => {
          requests.push(options.body);
          return new Response(JSON.stringify(responses.shift()), { status: 200 });
        }
      });
      if (enabled && !authorized) {
        assert.equal(result.status, 403);
        assert.equal(requests.length, 0);
      } else {
        assert.equal(result.status, 200);
        assert.ok(requests.every(request => !request.includes("secret-session")));
        const trace = JSON.parse(result.body).toolCalls[0];
        assert.equal(trace.command, "get XTM");
        if (enabled) assert.equal(trace.result.response, "[\n0\n]\n");
        else assert.match(trace.result.error, /not enabled/);
      }
    }
    assert.equal(invocations, 1);
  }
});

test("RPL trace retains completed commands if a later call in the same response is invalid", async () => {
  const result = await proxyProviderRequest({
    provider: "gemini", config: workerEnv,
    body: JSON.stringify({ contents: [], rplSession: "token", tools: [{ functionDeclarations: [{ name: "run_rpl" }] }] }),
    rplCommand: async (token, command) => ({ status: "completed", command, response: "[\n0\n]\n" }),
    fetchImpl: async () => new Response(JSON.stringify({
      candidates: [{ content: { role: "model", parts: [
        { functionCall: { name: "run_rpl", args: { command: "get XTM" } } },
        { functionCall: { name: "not_declared", args: {} } }
      ] } }]
    }), { status: 200 })
  });
  assert.equal(result.status, 502);
  const body = JSON.parse(result.body);
  assert.match(body.error, /Undeclared tool/);
  assert.equal(body.toolCalls[0].command, "get XTM");
  assert.equal(body.toolCalls[0].result.response, "[\n0\n]\n");
});

test("Required RPL calls force only run_rpl for the first response and reject bypasses", async () => {
  for (const provider of ["gemini", "github"]) {
    const gemini = provider === "gemini";
    const tools = ["run_rpl", "search_docs"].map(name => ({ name, parameters: { type: "object" } }));
    const body = {
      rplSession: "token", requireRplCall: true,
      ...(gemini ? {
        contents: [], tools: [{ functionDeclarations: tools }],
        toolConfig: { functionCallingConfig: { mode: "AUTO" } },
        generationConfig: { temperature: 0.1 }, responseFormat: { responseMimeType: "application/json" }
      } : { messages: [], tools: tools.map(fn => ({ type: "function", function: fn })), tool_choice: "auto" })
    };
    const call = name => gemini
      ? { candidates: [{ content: { role: "model", parts: [{ functionCall: { name, args: { command: "get XTM" } } }] } }] }
      : { choices: [{ message: { role: "assistant", tool_calls: [
        { id: "call", type: "function", function: { name, arguments: '{"command":"get XTM"}' } }
      ] } }] };
    const final = gemini ? { candidates: [{ content: { parts: [{ text: "Report" }] } }] }
      : { choices: [{ message: { content: "Report" } }] };
    for (const first of [call("run_rpl"), call("search_docs"), final]) {
      const responses = [first, final], requests = [];
      let executions = 0;
      const response = await proxyProviderRequest({
        provider, body: JSON.stringify(body), config: workerEnv,
        rplCommand: async () => { executions++; return { error: "RPL session expired" }; },
        fetchImpl: async (url, options) => {
          requests.push(JSON.parse(options.body));
          return new Response(JSON.stringify(responses.shift()), { status: 200 });
        }
      });
      assert.equal(requests[0].requireRplCall, undefined);
      assert.equal(requests[0].rplSession, undefined);
      if (gemini) {
        assert.deepEqual(requests[0].toolConfig.functionCallingConfig,
          { mode: "ANY", allowedFunctionNames: ["run_rpl"] });
        assert.deepEqual(requests[0].generationConfig, { temperature: 0.1 });
      } else assert.deepEqual(requests[0].tool_choice, { type: "function", function: { name: "run_rpl" } });
      const data = JSON.parse(response.body);
      if (executions) {
        assert.equal(response.status, 200);
        assert.equal(data.toolCalls[0].result.error, "RPL session expired");
        if (gemini) {
          assert.deepEqual(requests[1].toolConfig, body.toolConfig);
          assert.equal(requests[1].generationConfig.responseMimeType, "application/json");
        } else assert.equal(requests[1].tool_choice, "auto");
      } else {
        assert.equal(response.status, 502);
        assert.match(data.error, /required run_rpl.*rejected/i);
        assert.deepEqual(data.toolCalls, []);
      }
    }
    for (const invalid of [
      { ...body, requireRplCall: "true" },
      { ...body, rplSession: undefined },
      { ...body, tools: [] },
      { ...body, requireModelTest: true },
      { ...body, requireBrowserExperiment: true }
    ]) {
      const response = await proxyProviderRequest({
        provider, body: JSON.stringify(invalid), config: workerEnv, rplCommand: async () => ({}),
        fetchImpl: async () => { throw new Error("Invalid requests must not reach the provider"); }
      });
      assert.equal(response.status, 400);
      assert.match(JSON.parse(response.body).error, /requireRplCall/);
    }
  }
});

test("model testing requires opt-in and an authorized Node executor, and stays out of upstream payloads", async () => {
  for (const provider of ["gemini", "github"]) {
    const gemini = provider === "gemini";
    const tool = { name: "test_model", parameters: { type: "object" } };
    const body = gemini
      ? { contents: [], tools: [{ functionDeclarations: [tool] }] }
      : { messages: [], tools: [{ type: "function", function: tool }] };
    const call = gemini
      ? { candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "test_model", args: { steps: 3 } } }] } }] }
      : { choices: [{ message: { role: "assistant", tool_calls: [{ id: "1", type: "function", function: { name: "test_model", arguments: '{"steps":3}' } }] } }] };
    const final = gemini
      ? { candidates: [{ content: { parts: [{ text: "done" }] } }] }
      : { choices: [{ message: { content: "done" } }] };
    let invocations = 0;
    for (const [enabled, authorized] of [[false, true], [true, false], [true, true]]) {
      const payload = { ...body, enableLocalModelTests: enabled };
      const requests = [];
      const responses = [call, final];
      const result = await proxyProviderRequest({
        provider, body: JSON.stringify(payload), config: workerEnv,
        modelTest: authorized ? async args => { invocations++; assert.equal(args.steps, 3); return { status: "completed" }; } : undefined,
        fetchImpl: async (url, options) => {
          requests.push(JSON.parse(options.body));
          return new Response(JSON.stringify(responses.shift()), { status: 200 });
        }
      });
      if (enabled && !authorized) {
        assert.equal(result.status, 403);
        assert.equal(requests.length, 0);
      } else {
        assert.equal(result.status, 200);
        assert.ok(requests.every(request => !("enableLocalModelTests" in request)));
        const trace = JSON.parse(result.body).toolCalls[0].result;
        if (enabled) assert.equal(trace.status, "completed");
        else assert.match(trace.error, /not enabled/);
      }
    }
    assert.equal(invocations, 1);
  }
});

test("browser experiments require opt-in and preserve exact-draft evidence", async () => {
  for (const provider of ["gemini", "github"]) {
    const gemini = provider === "gemini";
    const model = { project: "project", main: "main", patch: "patch", turtle: "turtle", outputs: [], experiments: [{ steps: 1 }] };
    const tool = { name: "test_model_browser", parameters: { type: "object" } };
    const body = gemini
      ? { contents: [], tools: [{ functionDeclarations: [tool] }] }
      : { messages: [], tools: [{ type: "function", function: tool }] };
    const call = gemini
      ? { candidates: [{ content: { role: "model", parts: [{ functionCall: { name: tool.name, args: model } }] } }] }
      : { choices: [{ message: { role: "assistant", tool_calls: [{ id: "1", type: "function", function: { name: tool.name, arguments: JSON.stringify(model) } }] } }] };
    const final = gemini ? { candidates: [{ content: { parts: [{ text: "done" }] } }] }
      : { choices: [{ message: { content: "done" } }] };
    let invocations = 0;
    for (const [enabled, authorized] of [[false, true], [true, false], [true, true]]) {
      const responses = [call, final], requests = [];
      const response = await proxyProviderRequest({
        provider, config: workerEnv, body: JSON.stringify({ ...body, enableBrowserModelTests: enabled }),
        browserModelTest: authorized ? async args => { invocations++; assert.deepEqual(args, model); return { status: "completed", experiments: [] }; } : undefined,
        fetchImpl: async (url, options) => {
          requests.push(JSON.parse(options.body));
          return new Response(JSON.stringify(responses.shift()), { status: 200 });
        }
      });
      if (enabled && !authorized) {
        assert.equal(response.status, 403);
        assert.equal(requests.length, 0);
      } else {
        assert.equal(response.status, 200);
        assert.ok(requests.every(request => !("enableBrowserModelTests" in request)));
        const trace = JSON.parse(response.body).toolCalls[0];
        if (!enabled) assert.match(trace.result.error, /not enabled/);
        else {
          assert.equal(trace.result.status, "completed");
          assert.equal(trace.modelFingerprint, createHash("sha256").update(JSON.stringify([
            model.project, model.main, model.patch, model.turtle
          ])).digest("hex"));
          assert.equal(trace.testedModel.project, model.project);
        }
      }
    }
    assert.equal(invocations, 1);
  }
});

test("model-test traces identify the exact tested draft without changing tool results", async () => {
  for (const provider of ["gemini", "github"]) {
    const model = { project: "project", main: "main", patch: "patch", turtle: "turtle", steps: 2 };
    const tool = { name: "test_model", parameters: { type: "object" } };
    const gemini = provider === "gemini";
    const body = gemini
      ? { contents: [], tools: [{ functionDeclarations: [tool] }], enableLocalModelTests: true }
      : { messages: [], tools: [{ type: "function", function: tool }], enableLocalModelTests: true };
    const call = gemini
      ? { candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "test_model", args: model } }] } }] }
      : { choices: [{ message: { role: "assistant", tool_calls: [{ id: "1", type: "function", function: { name: "test_model", arguments: JSON.stringify(model) } }] } }] };
    const final = gemini ? { candidates: [{ content: { parts: [{ text: "done" }] } }] }
      : { choices: [{ message: { content: "done" } }] };
    const result = { status: "error", error: "Invalid or unexpected token" };
    const requests = [], responses = [call, final];
    const response = await proxyProviderRequest({
      provider, body: JSON.stringify(body), config: workerEnv, modelTest: async () => result,
      fetchImpl: async (url, options) => {
        requests.push(JSON.parse(options.body));
        return new Response(JSON.stringify(responses.shift()), { status: 200 });
      }
    });
    const trace = JSON.parse(response.body).toolCalls[0];
    assert.deepEqual(trace.testedModel, {
      project: model.project, main: model.main, patch: model.patch, turtle: model.turtle
    });
    assert.equal(trace.modelFingerprint, createHash("sha256").update(JSON.stringify([
      model.project, model.main, model.patch, model.turtle
    ])).digest("hex"));
    assert.equal(trace.steps, 2);
    assert.deepEqual(trace.result, result);
    const received = gemini ? requests[1].contents.at(-1).parts[0].functionResponse.response
      : JSON.parse(requests[1].messages.at(-1).content);
    assert.deepEqual(received, result);
  }
});

test("model-test traces exclude source without opt-in or above the size bound", async () => {
  const tool = { name: "test_model", parameters: { type: "object" } };
  for (const [enabled, size] of [[false, 10], [true, 256 * 1024]]) {
    const model = { project: "x".repeat(size), main: "main", patch: "patch", turtle: "turtle" };
    const responses = [
      { choices: [{ message: { role: "assistant", tool_calls: [
        { id: "1", type: "function", function: { name: "test_model", arguments: JSON.stringify(model) } }
      ] } }] },
      { choices: [{ message: { content: "done" } }] }
    ];
    const response = await proxyProviderRequest({
      provider: "github", config: workerEnv,
      body: JSON.stringify({ messages: [], tools: [{ type: "function", function: tool }], enableLocalModelTests: enabled }),
      modelTest: async () => ({ status: "error", error: "Input too large" }),
      fetchImpl: async () => new Response(JSON.stringify(responses.shift()), { status: 200 })
    });
    const trace = JSON.parse(response.body).toolCalls[0];
    assert.ok(trace.modelFingerprint);
    assert.equal(trace.testedModel, undefined);
  }
});

async function runToolExchange(provider, body, responses, documentFetchImpl) {
  const requests = [];
  const result = await proxyProviderRequest({
    provider,
    body: JSON.stringify(body),
    config: workerEnv,
    documentFetchImpl: documentFetchImpl || (async (url) => new Response(`Documentation for ${url}: patch turtleStep Store.`, {
      status: 200,
      headers: { "Content-Type": "text/markdown" }
    })),
    fetchImpl: async (url, options) => {
      requests.push({ url, body: JSON.parse(options.body) });
      assert.ok(responses.length, "Unexpected upstream request");
      return new Response(JSON.stringify(responses.shift()), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }
  });
  return { status: result.status, data: JSON.parse(result.body), requests };
}

test("Gemini tool calls preserve model parts and return document results before final text", async () => {
  const modelContent = {
    role: "model",
    parts: [
      { functionCall: { name: "fetch_document", args: { url: "https://nuwebkit.models.numerus.app/common/api/index.json" } }, thoughtSignature: "signature" },
      { functionCall: { name: "search_docs", args: { query: "patch" } } }
    ]
  };
  const result = await runToolExchange("gemini", {
    contents: [{ role: "user", parts: [{ text: "Build a model" }] }],
    tools: [{ functionDeclarations: documentationTools }],
    responseFormat: { responseMimeType: "application/json" }
  }, [
    { candidates: [{ content: modelContent }] },
    { candidates: [{ content: { parts: [{ text: '{"project":"ok"}' }] } }] }
  ]);
  assert.equal(result.status, 200);
  assert.equal(result.data.text, '{"project":"ok"}');
  assert.deepEqual(result.data.toolCalls.map((call) => call.name), ["fetch_document", "search_docs"]);
  assert.match(result.data.toolCalls[0].result.contentPreview, /Documentation for/);
  assert.equal(result.requests.length, 2);
  assert.deepEqual(result.requests[1].body.contents[1], modelContent);
  const parts = result.requests[1].body.contents[2].parts;
  assert.deepEqual(parts.map((part) => part.functionResponse.name), ["fetch_document", "search_docs"]);
  assert.match(parts[0].functionResponse.response.content, /Documentation for/);
  assert.ok(parts[1].functionResponse.response.matches.length > 0);
  assert.equal(result.requests[1].body.generationConfig.responseMimeType, "application/json");
});

test("OpenAI-compatible tool calls preserve IDs and return document results", async () => {
  const assistantMessage = {
    role: "assistant",
    content: null,
    tool_calls: [
      { id: "call-1", type: "function", function: { name: "fetch_document", arguments: '{"url":"https://nuwebkit.models.numerus.app/common/api/index.json"}' } },
      { id: "call-2", type: "function", function: { name: "search_docs", arguments: '{"query":"patch"}' } }
    ]
  };
  const result = await runToolExchange("github", {
    model: "test",
    messages: [{ role: "user", content: "Build a model" }],
    tools: documentationTools.map((fn) => ({ type: "function", function: fn }))
  }, [
    { choices: [{ message: assistantMessage }] },
    { choices: [{ message: { role: "assistant", content: "final answer" } }] }
  ]);
  assert.equal(result.status, 200);
  assert.equal(result.data.text, "final answer");
  assert.deepEqual(result.data.toolCalls.map((call) => call.name), ["fetch_document", "search_docs"]);
  assert.deepEqual(result.requests[1].body.messages[1], assistantMessage);
  const results = result.requests[1].body.messages.slice(2);
  assert.deepEqual(results.map((message) => message.tool_call_id), ["call-1", "call-2"]);
  assert.equal(results[0].role, "tool");
  assert.match(JSON.parse(results[0].content).content, /Documentation for/);
  assert.equal(results[1].role, "tool");
  assert.ok(JSON.parse(results[1].content).matches.length > 0);
});

test("Document failures are returned to the model and shown in the tool trace", async () => {
  const result = await runToolExchange("github", {
    model: "test",
    messages: [],
    tools: documentationTools.map((fn) => ({ type: "function", function: fn }))
  }, [
    { choices: [{ message: { role: "assistant", tool_calls: [
      { id: "call-1", type: "function", function: {
        name: "fetch_document", arguments: '{"url":"https://nuwebkit.models.numerus.app/missing"}'
      } }
    ] } }] },
    { choices: [{ message: { content: "document unavailable" } }] }
  ], async () => new Response("Not found", { status: 404 }));
  assert.equal(result.status, 200);
  assert.match(result.data.toolCalls[0].result.error, /HTTP 404/);
  assert.match(JSON.parse(result.requests[1].body.messages[1].content).error, /HTTP 404/);
});

test("Tool orchestration rejects invalid or undeclared calls without another upstream request", async () => {
  const tools = documentationTools.map((fn) => ({ type: "function", function: fn }));
  for (const [name, args, expected] of [
    ["fetch_document", "{", /Invalid JSON arguments/],
    ["search_docs", '{"query":""}', /non-empty string/],
    ["other_tool", "{}", /Undeclared tool/]
  ]) {
    const result = await runToolExchange("github", { model: "test", messages: [], tools }, [{
      choices: [{ message: { role: "assistant", tool_calls: [
        { id: "call-1", type: "function", function: { name, arguments: args } }
      ] } }]
    }]);
    assert.equal(result.status, 502);
    assert.match(result.data.error, expected);
    assert.equal(result.requests.length, 1);
  }
});

test("Tool orchestration requests final progress at the limit for OpenAI-compatible providers", async () => {
  const body = {
    model: "test",
    messages: [],
    tools: documentationTools.map((fn) => ({ type: "function", function: fn }))
  };
  const call = { choices: [{ message: { role: "assistant", tool_calls: [
    { id: "call-1", type: "function", function: { name: "search_docs", arguments: '{"query":"patch"}' } }
  ] } }] };
  const bounded = await runToolExchange("github", body, [
    ...Array(20).fill(call),
    { choices: [{ message: { content: "Progress; further testing needed." } }] }
  ]);
  assert.equal(bounded.status, 200);
  assert.equal(bounded.data.text, "Progress; further testing needed.");
  assert.equal(bounded.data.toolLimitReached, true);
  assert.equal(bounded.data.toolCalls.length, 20);
  assert.equal(bounded.requests.length, 21);
  assert.notEqual(bounded.requests[19].body.tool_choice, "none");
  const finalRequest = bounded.requests[20].body;
  assert.equal(finalRequest.tool_choice, "none");
  assert.match(finalRequest.messages.at(-1).content, /limit.*reached/i);
  assert.equal(finalRequest.messages.at(-2).role, "tool");

  const ignored = await runToolExchange("github", body, Array(21).fill(call));
  assert.equal(ignored.status, 502);
  assert.match(ignored.data.error, /after the tool-call limit/i);
  assert.equal(ignored.data.toolLimitReached, true);
  assert.equal(ignored.data.toolCalls.length, 20);
  assert.equal(ignored.requests.length, 21);

  const missing = await runToolExchange("github", body, [call, { choices: [{ message: { content: null } }] }]);
  assert.equal(missing.status, 502);
  assert.match(missing.data.error, /no final text/i);
  assert.equal(missing.data.toolCalls.length, 1);
});

test("Gemini receives tool results and a finalization instruction at the limit", async () => {
  const body = {
    contents: [{ role: "user", parts: [{ text: "Build a model" }] }],
    tools: [{ functionDeclarations: documentationTools }],
    requireToolCall: true,
    responseFormat: { responseMimeType: "application/json" }
  };
  const call = { candidates: [{ content: { role: "model", parts: [
    { functionCall: { name: "search_docs", args: { query: "patch" } }, thoughtSignature: "signature" }
  ] } }] };
  const bounded = await runToolExchange("gemini", body, [
    ...Array(20).fill(call),
    { candidates: [{ content: { parts: [{ text: '{"message":"Further testing needed."}' }] } }] }
  ]);
  assert.equal(bounded.status, 200);
  assert.equal(bounded.data.toolLimitReached, true);
  assert.equal(bounded.data.toolCalls.length, 20);
  assert.equal(bounded.data.text, '{"message":"Further testing needed."}');
  assert.notEqual(bounded.requests[19].body.toolConfig?.functionCallingConfig?.mode, "NONE");
  const finalRequest = bounded.requests[20].body;
  assert.equal(finalRequest.toolConfig.functionCallingConfig.mode, "NONE");
  assert.equal(finalRequest.generationConfig.responseMimeType, "application/json");
  assert.equal(finalRequest.contents.at(-1).parts[0].functionResponse.name, "search_docs");
  assert.match(finalRequest.contents.at(-1).parts[1].text, /limit.*reached/i);
});

test("Tool-enabled requests report no calls and legacy requests keep their response shape", async () => {
  const response = { choices: [{ message: { content: "ok" } }] };
  const tools = documentationTools.map((fn) => ({ type: "function", function: fn }));
  const withTools = await runToolExchange("github", { model: "test", messages: [], tools }, [response]);
  assert.deepEqual(withTools.data, { text: "ok", toolCalls: [] });
  const legacy = await runToolExchange("github", { model: "test", messages: [] }, [response]);
  assert.deepEqual(legacy.data, { text: "ok" });
});

test("Tool orchestration carries multiple rounds forward in one conversation", async () => {
  const toolCall = (id, name, args) => ({ choices: [{ message: {
    role: "assistant",
    tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }]
  } }] });
  const result = await runToolExchange("github", {
    model: "test",
    messages: [{ role: "user", content: "Build a model" }],
    tools: documentationTools.map((fn) => ({ type: "function", function: fn }))
  }, [
    toolCall("call-1", "search_docs", { query: "patch" }),
    toolCall("call-2", "fetch_document", { url: "https://nuwebkit.models.numerus.app/common/api/index.json" }),
    { choices: [{ message: { content: "finished" } }] }
  ]);
  assert.equal(result.status, 200);
  assert.equal(result.data.text, "finished");
  assert.deepEqual(result.requests[2].body.messages.map((message) => message.role),
    ["user", "assistant", "tool", "assistant", "tool"]);
  assert.deepEqual(result.requests[2].body.messages.filter((message) => message.role === "tool")
    .map((message) => message.tool_call_id), ["call-1", "call-2"]);
});

test("Required Gemini tool call is forced only for the first provider response", async () => {
  const toolConfig = { functionCallingConfig: { mode: "AUTO" } };
  const result = await runToolExchange("gemini", {
    contents: [{ role: "user", parts: [{ text: "Test" }] }],
    tools: [{ functionDeclarations: documentationTools }],
    toolConfig,
    generationConfig: { temperature: 0.2 },
    responseFormat: { responseMimeType: "application/json", responseSchema: { type: "OBJECT" } },
    requireToolCall: true
  }, [
    { candidates: [{ content: { role: "model", parts: [
      { functionCall: { name: "search_docs", args: { query: "patch" } } }
    ] } }] },
    { candidates: [{ content: { parts: [{ text: "done" }] } }] }
  ]);
  assert.equal(result.status, 200);
  assert.equal(result.requests[0].body.toolConfig.functionCallingConfig.mode, "ANY");
  assert.equal(result.requests[0].body.requireToolCall, undefined);
  assert.deepEqual(result.requests[0].body.generationConfig, { temperature: 0.2 });
  assert.deepEqual(result.requests[1].body.toolConfig, toolConfig);
  assert.deepEqual(result.requests[1].body.generationConfig, {
    temperature: 0.2, responseMimeType: "application/json", responseSchema: { type: "OBJECT" }
  });
  assert.equal(result.data.toolCalls[0].name, "search_docs");
});

test("Required OpenAI-compatible tool call is forced only for the first provider response", async () => {
  const result = await runToolExchange("github", {
    model: "test",
    messages: [{ role: "user", content: "Test" }],
    tools: documentationTools.map((fn) => ({ type: "function", function: fn })),
    requireToolCall: true
  }, [
    { choices: [{ message: { role: "assistant", tool_calls: [
      { id: "call-1", type: "function", function: { name: "search_docs", arguments: '{"query":"patch"}' } }
    ] } }] },
    { choices: [{ message: { content: "done" } }] }
  ]);
  assert.equal(result.status, 200);
  assert.equal(result.requests[0].body.tool_choice, "required");
  assert.equal(result.requests[0].body.requireToolCall, undefined);
  assert.equal(result.requests[1].body.tool_choice, undefined);
});

test("Required tool mode rejects invalid requests and providers that make no call", async () => {
  for (const body of [
    { model: "test", messages: [], requireToolCall: true },
    { model: "test", messages: [], requireToolCall: "true" }
  ]) {
    const result = await runToolExchange("github", body, []);
    assert.equal(result.status, 400);
    assert.match(result.data.error, /requireToolCall/);
    assert.equal(result.requests.length, 0);
  }
  const result = await runToolExchange("github", {
    model: "test",
    messages: [],
    tools: documentationTools.map((fn) => ({ type: "function", function: fn })),
    requireToolCall: true
  }, [{ choices: [{ message: { content: "done" } }] }]);
  assert.equal(result.status, 502);
  assert.match(result.data.error, /did not make the required tool call/);
  assert.deepEqual(result.data.toolCalls, []);
});

test("Required model tests force the named tool, restore settings, and reject bypasses", async () => {
  for (const provider of ["gemini", "github"]) {
    const gemini = provider === "gemini";
    const model = { project: "project", main: "main", patch: "patch", turtle: "turtle" };
    const tools = [...documentationTools, { name: "test_model", parameters: { type: "object" } }];
    const choice = gemini
      ? { toolConfig: { functionCallingConfig: { mode: "AUTO" } },
          generationConfig: { temperature: 0.1 },
          responseFormat: { responseMimeType: "application/json" } }
      : { tool_choice: "auto" };
    const body = { ...choice, enableLocalModelTests: true, requireModelTest: true, requireToolCall: true,
      ...(gemini ? { contents: [], tools: [{ functionDeclarations: tools }] }
        : { messages: [], tools: tools.map(fn => ({ type: "function", function: fn })) }) };
    const call = (name, args) => gemini
      ? { candidates: [{ content: { role: "model", parts: [{ functionCall: { name, args } }] } }] }
      : { choices: [{ message: { role: "assistant", tool_calls: [
          { id: "call", type: "function", function: { name, arguments: JSON.stringify(args) } }
        ] } }] };
    const final = gemini
      ? { candidates: [{ content: { parts: [{ text: "Report" }] } }] }
      : { choices: [{ message: { content: "Report" } }] };
    for (const [first, expectedExecutions] of [
      [call("test_model", model), 1], [final, 0], [call("search_docs", { query: "patch" }), 0]
    ]) {
      const responses = [first, final], requests = [];
      let executions = 0;
      const response = await proxyProviderRequest({
        provider, body: JSON.stringify(body), config: workerEnv,
        modelTest: async () => { executions++; return { status: "error", error: "Runtime failure" }; },
        documentFetchImpl: async () => { throw new Error("Documentation cannot satisfy the requirement"); },
        fetchImpl: async (url, options) => {
          requests.push(JSON.parse(options.body));
          assert.ok(responses.length, "Unexpected provider retry");
          return new Response(JSON.stringify(responses.shift()), { status: 200 });
        }
      });
      assert.equal(requests[0].requireModelTest, undefined);
      assert.equal(requests[0].enableLocalModelTests, undefined);
      if (gemini) {
        assert.deepEqual(requests[0].toolConfig.functionCallingConfig,
          { mode: "ANY", allowedFunctionNames: ["test_model"] });
        assert.deepEqual(requests[0].generationConfig, { temperature: 0.1 });
      } else {
        assert.deepEqual(requests[0].tool_choice, { type: "function", function: { name: "test_model" } });
      }
      const data = JSON.parse(response.body);
      assert.equal(executions, expectedExecutions);
      if (expectedExecutions) {
        assert.equal(response.status, 200);
        assert.equal(executions, 1);
        assert.equal(data.toolCalls[0].result.status, "error", "A required call does not guarantee a pass");
        if (gemini) {
          assert.deepEqual(requests[1].toolConfig, choice.toolConfig);
          assert.deepEqual(requests[1].generationConfig,
            { temperature: 0.1, responseMimeType: "application/json" });
        } else assert.equal(requests[1].tool_choice, "auto");
      } else {
        assert.equal(response.status, 502);
        assert.match(data.error, /required test_model.*rejected/i);
        assert.equal(requests.length, 1);
        assert.deepEqual(data.toolCalls, []);
      }
    }
    for (const invalid of [
      { ...body, requireModelTest: "true" },
      { ...body, enableLocalModelTests: false },
      { ...body, tools: [] }
    ]) {
      const response = await proxyProviderRequest({
        provider, body: JSON.stringify(invalid), config: workerEnv, modelTest: async () => ({}),
        fetchImpl: async () => { throw new Error("Invalid requests must not reach the provider"); }
      });
      assert.equal(response.status, 400);
      assert.match(JSON.parse(response.body).error, /requireModelTest/);
    }
  }
});

test("Required browser experiments force execution and reject unmeasured reports", async () => {
  for (const provider of ["gemini", "github"]) {
    const gemini = provider === "gemini";
    const tools = ["test_model_browser", "test_model", "search_docs"].map(name => ({ name, parameters: { type: "object" } }));
    const body = {
      enableLocalModelTests: true, enableBrowserModelTests: true, requireBrowserExperiment: true,
      ...(gemini ? {
        contents: [], tools: [{ functionDeclarations: tools }],
        toolConfig: { functionCallingConfig: { mode: "AUTO" } },
        generationConfig: { temperature: 0.1 }, responseFormat: { responseMimeType: "application/json" }
      } : { messages: [], tools: tools.map(fn => ({ type: "function", function: fn })), tool_choice: "auto" })
    };
    const args = { project: "project", main: "main", patch: "patch", turtle: "turtle",
      outputs: ["POP"], experiments: [{ inputs: [{ code: "DENSITY", value: 0.1 }], steps: 0 }] };
    const call = name => gemini
      ? { candidates: [{ content: { role: "model", parts: [{ functionCall: { name, args } }] } }] }
      : { choices: [{ message: { role: "assistant", tool_calls: [
        { id: "browser", type: "function", function: { name, arguments: JSON.stringify(args) } }
      ] } }] };
    const final = gemini ? { candidates: [{ content: { parts: [{ text: "Report" }] } }] }
      : { choices: [{ message: { content: "Report" } }] };
    const completed = { status: "completed", experiments: [{ inputs: { DENSITY: 0.1 },
      snapshots: [{ step: 0, time: 0, outputs: { POP: ["1630.000"] } }] }] };
    for (const [first, result, status] of [
      [final, completed, 502], [call("test_model"), completed, 502],
      [call("search_docs"), completed, 502],
      [call("test_model_browser"), { status: "error", error: "Unknown line chart" }, 502],
      [call("test_model_browser"), { status: "completed", experiments: [] }, 502],
      [call("test_model_browser"), { status: "completed", experiments: [null] }, 502],
      [call("test_model_browser"), completed, 200]
    ]) {
      const responses = [first, final], requests = [];
      let executions = 0;
      const response = await proxyProviderRequest({
        provider, body: JSON.stringify(body), config: workerEnv,
        modelTest: async () => { throw new Error("Smoke testing cannot satisfy this requirement"); },
        browserModelTest: async () => { executions++; return result; },
        fetchImpl: async (url, options) => {
          requests.push(JSON.parse(options.body));
          assert.ok(responses.length, "Unexpected provider retry");
          return new Response(JSON.stringify(responses.shift()), { status: 200 });
        }
      });
      assert.equal(response.status, status);
      assert.equal(requests[0].requireBrowserExperiment, undefined);
      assert.equal(requests[0].enableBrowserModelTests, undefined);
      if (gemini) {
        assert.deepEqual(requests[0].toolConfig.functionCallingConfig,
          { mode: "ANY", allowedFunctionNames: ["test_model_browser"] });
        assert.deepEqual(requests[0].generationConfig, { temperature: 0.1 });
      } else assert.deepEqual(requests[0].tool_choice, { type: "function", function: { name: "test_model_browser" } });
      const data = JSON.parse(response.body);
      if (executions) {
        assert.deepEqual(data.toolCalls[0].result, result);
        if (gemini) {
          assert.deepEqual(requests[1].toolConfig, body.toolConfig);
          assert.deepEqual(requests[1].generationConfig, { temperature: 0.1, responseMimeType: "application/json" });
        } else assert.equal(requests[1].tool_choice, "auto");
      } else assert.deepEqual(data.toolCalls, []);
      if (status === 502) {
        assert.match(data.error, /required.*(?:test_model_browser|browser experiment).*rejected/i);
        assert.equal(data.text, undefined);
      } else assert.equal(data.text, "Report");
    }
    for (const invalid of [
      { ...body, requireBrowserExperiment: "true" }, { ...body, enableLocalModelTests: false },
      { ...body, enableBrowserModelTests: false }, { ...body, tools: [] }, { ...body, requireModelTest: true }
    ]) {
      const response = await proxyProviderRequest({
        provider, body: JSON.stringify(invalid), config: workerEnv,
        fetchImpl: async () => { throw new Error("Invalid requests must not reach the provider"); }
      });
      assert.equal(response.status, 400);
      assert.match(JSON.parse(response.body).error, /requireBrowserExperiment/);
    }
  }
});

test("Document retrieval pages long documents and caches them for the request", async () => {
  const content = "x".repeat(24005);
  let requests = 0;
  const fetchDocument = async () => {
    requests += 1;
    return new Response(content, { headers: { "Content-Type": "text/markdown" } });
  };
  const cache = new Map();
  const url = "https://nuwebkit.models.numerus.app/common/api/reference.md";
  const first = await executeDocumentTool("fetch_document", { url }, fetchDocument, cache);
  assert.equal(first.content.length, 24000);
  assert.equal(first.truncated, true);
  assert.equal(first.nextOffset, 24000);
  const second = await executeDocumentTool("fetch_document", { url, offset: first.nextOffset }, fetchDocument, cache);
  assert.equal(second.content, "xxxxx");
  assert.equal(second.truncated, false);
  assert.equal(requests, 1);
  const invalid = await executeDocumentTool("fetch_document", { url, offset: -1 }, fetchDocument, cache);
  assert.match(invalid.error, /offset/);
  const nullOffset = await executeDocumentTool("fetch_document", { url, offset: null }, fetchDocument, cache);
  assert.match(nullOffset.error, /offset/);
});

test("Document retrieval rejects unsafe hosts and redirects before making external requests", async () => {
  const visited = [];
  const fetchDocument = async (url) => {
    visited.push(url);
    return new Response(null, { status: 302, headers: { Location: "http://127.0.0.1/private" } });
  };
  const direct = await executeDocumentTool("fetch_document", {
    url: "https://nuwebkit.models.numerus.app.attacker.example/doc"
  }, fetchDocument, new Map());
  assert.match(direct.error, /not on an allowed HTTPS host/);
  assert.equal(visited.length, 0);
  const redirected = await executeDocumentTool("fetch_document", {
    url: "https://nuwebkit.models.numerus.app/doc"
  }, fetchDocument, new Map());
  assert.match(redirected.error, /not on an allowed HTTPS host/);
  assert.deepEqual(visited, ["https://nuwebkit.models.numerus.app/doc"]);
});

test("Document retrieval follows allowed redirects and reports HTTP, type and size errors", async () => {
  const url = "https://nuwebkit.models.numerus.app/common/api/index.json";
  const redirected = await executeDocumentTool("fetch_document", { url }, async (requested) =>
    requested === url
      ? new Response(null, { status: 308, headers: { Location: "/common/api/reference.md" } })
      : new Response("reference", { headers: { "Content-Type": "text/markdown" } }), new Map());
  assert.equal(redirected.url, "https://nuwebkit.models.numerus.app/common/api/reference.md");
  assert.equal(redirected.content, "reference");
  for (const [response, expected] of [
    [new Response("missing", { status: 404 }), /HTTP 404/],
    [new Response("not text", { headers: { "Content-Type": "application/pdf" } }), /content type/],
    [new Response("x".repeat(2 * 1024 * 1024 + 1), { headers: { "Content-Type": "text/plain" } }), /size limit/]
  ]) {
    const result = await executeDocumentTool("fetch_document", { url }, async () => response, new Map());
    assert.match(result.error, expected);
  }
});

test("NetLogo model library XML can be fetched and paged without accepting arbitrary binary URLs", async () => {
  const url = "https://www.netlogoweb.org/assets/modelslib/Sample%20Models/Computer%20Science/SmoothLife.nlogox";
  const content = '<?xml version="1.0"?><model version="7"><code><![CDATA[' + "x".repeat(24000) + "]]></code></model>";
  let requests = 0;
  const fetchDocument = async () => {
    requests++;
    return new Response(content, { headers: { "Content-Type": "application/octet-stream" } });
  };
  const cache = new Map();
  const first = await executeDocumentTool("fetch_document", { url }, fetchDocument, cache);
  const second = await executeDocumentTool("fetch_document", { url, offset: first.nextOffset }, fetchDocument, cache);
  assert.equal(first.content + second.content, content);
  assert.equal(second.truncated, false);
  assert.equal(requests, 1);
  for (const body of [new Uint8Array([0xff, 0x00]), "not a model", "<model>\0</model>"]) {
    const invalid = await executeDocumentTool("fetch_document", { url },
      async () => new Response(body, { headers: { "Content-Type": "application/octet-stream" } }), new Map());
    assert.match(invalid.error, /Document read failed|not valid XML text/);
  }
  for (const unsafeUrl of [
    "https://www.netlogoweb.org/other/model.nlogox",
    "https://www.netlogoweb.org/assets/modelslib/other.bin",
    "https://www.netlogoweb.org.attacker.example/assets/modelslib/model.nlogox"
  ]) {
    const rejected = await executeDocumentTool("fetch_document", { url: unsafeUrl }, fetchDocument, new Map());
    assert.match(rejected.error, /not on an allowed HTTPS host/);
  }
  const redirected = await executeDocumentTool("fetch_document", { url }, async () =>
    new Response(null, { status: 302, headers: { Location: "/private/model.nlogox" } }), new Map());
  assert.match(redirected.error, /not on an allowed HTTPS host/);
  const binary = await executeDocumentTool("fetch_document",
    { url: "https://nuwebkit.models.numerus.app/other.nlogox" },
    async () => new Response(content, { headers: { "Content-Type": "application/octet-stream" } }), new Map());
  assert.match(binary.error, /Unsupported document content type/);
});

test("Documentation search returns relevant bounded excerpts with source locations", async () => {
  let requests = 0;
  const fetchDocument = async (url) => {
    requests += 1;
    const content = url.includes("/api/")
      ? "API reference: turtleStep runs during the turtle lifecycle."
      : "Other reference information.";
    return new Response(content, { headers: { "Content-Type": "text/markdown" } });
  };
  const cache = new Map();
  const result = await executeDocumentTool("search_docs", { query: "How does turtleStep run?" }, fetchDocument, cache);
  assert.equal(requests, 3);
  assert.ok(result.matches.length > 0);
  assert.match(result.matches[0].url, /\/api\/reference\.md$/);
  assert.match(result.matches[0].excerpt, /turtleStep/);
  assert.ok(Number.isInteger(result.matches[0].offset));
  assert.ok(result.matches.every((match) => match.excerpt.length <= 600));
  const empty = await executeDocumentTool("search_docs", { query: "no_such_documentation_term" }, fetchDocument, cache);
  assert.deepEqual(empty.matches, []);
  assert.equal(requests, 3);
});
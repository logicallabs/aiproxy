import { toJsonResponse } from "./http.js";
import { executeDocumentTool } from "./document-tools.js";

const MAX_TOOL_ROUNDS = 20;
// Studio enforces the same per-tool limits in public/common/studio/ai/endpoints.js.
const CLIENT_TOOL_LIMITS = { test_model: 8, test_model_browser: 4, run_rpl: 12 };
const TOOL_LIMIT_ERRORS = {
  test_model: `Local model test limit exceeded (${CLIENT_TOOL_LIMITS.test_model} tests per request).`,
  test_model_browser: `Browser model test limit exceeded (${CLIENT_TOOL_LIMITS.test_model_browser} tests per request).`,
  run_rpl: `RPL command limit exceeded (${CLIENT_TOOL_LIMITS.run_rpl} per request).`
};
const TOOL_LIMIT_INSTRUCTION = "The tool-call limit for this request has been reached. "
  + "Return your best progress in the requested response format, clearly state that no further tools are available, "
  + "and identify any unverified changes. Do not claim that a draft was tested unless that exact draft was tested successfully.";

function traceResult(result) {
  if (typeof result.content !== "string") return result;
  const { content, ...metadata } = result;
  return { ...metadata, contentPreview: content.slice(0, 500) };
}

async function modelTestTrace(name, args, result, includeModel) {
  const fields = ["project", "main", "patch", "turtle"];
  const model = fields.map(field => args?.[field]);
  const trace = { name, result: traceResult(result), ...(name === "test_model" ? { steps: args?.steps ?? 5 } : {}) };
  if (model.every(value => typeof value === "string")) {
    const bytes = new TextEncoder().encode(JSON.stringify(model));
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    trace.modelFingerprint = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
    if (includeModel && bytes.length <= 256 * 1024) {
      trace.testedModel = Object.fromEntries(fields.map((field, index) => [field, model[index]]));
    }
  }
  return trace;
}

async function addToolResponses(provider, payload, data, fetchImpl, cache, modelTest, browserModelTest, rplCommand, trace) {
  const executeTool = (name, args) => name === "test_model"
    ? modelTest ? modelTest(args) : { error: "Local model testing is not enabled for this request." }
    : name === "test_model_browser"
      ? browserModelTest ? browserModelTest(args) : { error: "Browser model testing is not enabled for this request." }
    : name === "run_rpl"
      ? rplCommand ? rplCommand(args?.command) : { error: "RPL session is not enabled for this request." }
    : executeDocumentTool(name, args, fetchImpl, cache);
  const traceTool = (name, args, result) => name === "test_model" || name === "test_model_browser"
    ? modelTestTrace(name, args, result, Boolean(name === "test_model" ? modelTest : browserModelTest))
    : { name, ...(name === "run_rpl" ? { command: args?.command } : {}), result: traceResult(result) };
  if (provider === "gemini") {
    const content = data?.candidates?.[0]?.content;
    const calls = content?.parts?.filter((part) => part.functionCall);
    if (!calls?.length) return false;
    if (!Array.isArray(payload.contents) || !Array.isArray(payload.tools)) {
      throw new Error("Gemini returned a tool call without a valid tool-enabled conversation.");
    }
    const responses = [];
    for (const { functionCall } of calls) {
      const { name, args, id } = functionCall;
      const declared = payload.tools.some((tool) =>
        tool.functionDeclarations?.some((fn) => fn.name === name));
      if (!declared) throw new Error(`Undeclared tool requested: ${name}`);
      const result = await executeTool(name, args);
      trace.push(await traceTool(name, args, result));
      const functionResponse = { name, response: result };
      if (id !== undefined) functionResponse.id = id;
      responses.push({ functionResponse });
    }
    payload.contents.push(content, { role: "user", parts: responses });
    return;
  }

  const message = data?.choices?.[0]?.message;
  const calls = message?.tool_calls;
  if (!calls?.length) return false;
  if (!Array.isArray(payload.messages) || !Array.isArray(payload.tools)) {
    throw new Error("Provider returned a tool call without a valid tool-enabled conversation.");
  }
  const responses = [];
  for (const call of calls) {
    const { id, type, function: fn } = call;
    if (type !== "function" || typeof id !== "string" || !id || !fn) {
      throw new Error("Provider returned an invalid tool call.");
    }
    if (!payload.tools.some((tool) => tool.type === "function" && tool.function?.name === fn.name)) {
      throw new Error(`Undeclared tool requested: ${fn.name}`);
    }
    let args;
    try {
      args = JSON.parse(fn.arguments);
    } catch {
      throw new Error(`Invalid JSON arguments for ${fn.name}.`);
    }
    const result = await executeTool(fn.name, args);
    trace.push(await traceTool(fn.name, args, result));
    responses.push({ role: "tool", tool_call_id: id, content: JSON.stringify(result) });
  }
  payload.messages.push(message, ...responses);
}

function createTimeoutSignal(timeoutMs) {
  if (typeof AbortSignal === "undefined" || typeof AbortSignal.timeout !== "function") {
    return undefined;
  }
  return AbortSignal.timeout(timeoutMs);
}

function isTimeoutError(error) {
  return error && (error.name === "TimeoutError" || error.name === "AbortError");
}

async function parseUpstreamJson(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function prepareRequestBody(provider, rawBody) {
  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return { body: rawBody };
  }

  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return { body: rawBody, payload };
  }

  const hasClientTools = Object.prototype.hasOwnProperty.call(payload, "clientTools");
  if (hasClientTools && typeof payload.clientTools !== "boolean") {
    return { error: "clientTools must be a boolean." };
  }
  const clientTools = payload.clientTools === true;
  delete payload.clientTools;
  if ("continuation" in payload || "clientToolResults" in payload) {
    return { error: "Unexpected continuation or clientToolResults." };
  }
  const hasResponseFormat = Object.prototype.hasOwnProperty.call(payload, "responseFormat");
  const hasRequireToolCall = Object.prototype.hasOwnProperty.call(payload, "requireToolCall");
  const hasRequireModelTest = Object.prototype.hasOwnProperty.call(payload, "requireModelTest");
  const hasRequireBrowserTest = Object.prototype.hasOwnProperty.call(payload, "requireBrowserExperiment");
  const hasModelTest = Object.prototype.hasOwnProperty.call(payload, "enableLocalModelTests");
  const hasBrowserTest = Object.prototype.hasOwnProperty.call(payload, "enableBrowserModelTests");
  const hasRplSession = Object.prototype.hasOwnProperty.call(payload, "rplSession");
  const hasRequireRpl = Object.prototype.hasOwnProperty.call(payload, "requireRplCall");
  if (!hasClientTools && !hasResponseFormat && !hasRequireToolCall && !hasRequireModelTest && !hasRequireBrowserTest && !hasModelTest && !hasBrowserTest && !hasRplSession && !hasRequireRpl) return { body: rawBody, payload };

  const rplSession = payload.rplSession;
  delete payload.rplSession;
  if (hasRplSession && (typeof rplSession !== "string" || !rplSession || rplSession.length > 128)) {
    return { error: "rplSession must be a non-empty session identifier." };
  }

  const enableLocalModelTests = payload.enableLocalModelTests;
  const requiredModelTest = payload.requireModelTest;
  const requiredBrowserExperiment = payload.requireBrowserExperiment;
  const requiredRplCall = payload.requireRplCall;
  delete payload.requireRplCall;
  if (hasRequireRpl && typeof requiredRplCall !== "boolean") {
    return { error: "requireRplCall must be a boolean." };
  }
  if (requiredRplCall && (requiredModelTest || requiredBrowserExperiment)) {
    return { error: "requireRplCall cannot be combined with a required model test or browser experiment." };
  }
  if (requiredRplCall && (!rplSession || !Array.isArray(payload.tools) || !payload.tools.some(tool => provider === "gemini"
    ? tool?.functionDeclarations?.some(fn => fn.name === "run_rpl")
    : tool?.type === "function" && tool.function?.name === "run_rpl"))) {
    return { error: "requireRplCall requires an RPL session and a declared run_rpl function." };
  }
  delete payload.requireBrowserExperiment;
  if (hasRequireBrowserTest && typeof requiredBrowserExperiment !== "boolean") {
    return { error: "requireBrowserExperiment must be a boolean." };
  }
  if (requiredBrowserExperiment && requiredModelTest) {
    return { error: "Select either requireBrowserExperiment or requireModelTest, not both." };
  }
  if (requiredBrowserExperiment && (enableLocalModelTests !== true || payload.enableBrowserModelTests !== true
      || !Array.isArray(payload.tools) || !payload.tools.some(tool => provider === "gemini"
        ? tool?.functionDeclarations?.some(fn => fn.name === "test_model_browser")
        : tool?.type === "function" && tool.function?.name === "test_model_browser"))) {
    return { error: "requireBrowserExperiment requires enabled local model tests, enabled browser experiments and a declared test_model_browser function." };
  }
  const requiredTestTool = requiredBrowserExperiment ? "test_model_browser" : requiredModelTest ? "test_model" : requiredRplCall ? "run_rpl" : undefined;
  if (hasRequireModelTest && typeof requiredModelTest !== "boolean") {
    return { error: "requireModelTest must be a boolean." };
  }
  delete payload.requireModelTest;
  if (requiredModelTest && (enableLocalModelTests !== true || !Array.isArray(payload.tools)
      || !payload.tools.some(tool => provider === "gemini"
        ? tool?.functionDeclarations?.some(fn => fn.name === "test_model")
        : tool?.type === "function" && tool.function?.name === "test_model"))) {
    return { error: "requireModelTest requires enabled local model tests and a declared test_model function." };
  }
  if (hasModelTest && typeof enableLocalModelTests !== "boolean") {
    return { error: "enableLocalModelTests must be a boolean." };
  }
  delete payload.enableLocalModelTests;
  const enableBrowserModelTests = payload.enableBrowserModelTests;
  if (hasBrowserTest && typeof enableBrowserModelTests !== "boolean") {
    return { error: "enableBrowserModelTests must be a boolean." };
  }
  delete payload.enableBrowserModelTests;

  if (hasResponseFormat) {
    const responseFormat = payload.responseFormat;
    delete payload.responseFormat;
    if (responseFormat !== null) {
      if (typeof responseFormat !== "object" || Array.isArray(responseFormat)) {
        return { error: "responseFormat must be a JSON object." };
      }
      if (provider === "gemini") {
        const generationConfig = payload.generationConfig;
        payload.generationConfig = {
          ...(generationConfig !== null && typeof generationConfig === "object" && !Array.isArray(generationConfig)
            ? generationConfig
            : {}),
          ...responseFormat
        };
      } else {
        payload.response_format = responseFormat;
      }
    }
  }

  let requiredToolCall = false;
  let originalToolChoice;
  let hadToolChoice = false;
  let originalGenerationConfig;
  let hadGenerationConfig = false;
  if (hasRequireToolCall || requiredTestTool) {
    requiredToolCall = hasRequireToolCall ? payload.requireToolCall : false;
    delete payload.requireToolCall;
    if (typeof requiredToolCall !== "boolean") {
      return { error: "requireToolCall must be a boolean." };
    }
    requiredToolCall ||= !!requiredTestTool;
    if (requiredToolCall) {
      const tools = payload.tools;
      const hasFunctions = Array.isArray(tools) && tools.some((tool) =>
        tool && typeof tool === "object" && (provider === "gemini"
          ? Array.isArray(tool.functionDeclarations) && tool.functionDeclarations.length > 0
          : tool.type === "function" && tool.function));
      if (!hasFunctions) return { error: "requireToolCall requires at least one declared function." };
      const choiceKey = provider === "gemini" ? "toolConfig" : "tool_choice";
      hadToolChoice = Object.prototype.hasOwnProperty.call(payload, choiceKey);
      originalToolChoice = payload[choiceKey];
      if (provider === "gemini") {
        const config = payload.toolConfig;
        const functionConfig = config?.functionCallingConfig;
        if ((config != null && (typeof config !== "object" || Array.isArray(config)))
            || (functionConfig != null && (typeof functionConfig !== "object" || Array.isArray(functionConfig)))) {
          return { error: "toolConfig and functionCallingConfig must be JSON objects." };
        }
        payload.toolConfig = { ...config, functionCallingConfig: {
          ...functionConfig, mode: "ANY", ...(requiredTestTool ? { allowedFunctionNames: [requiredTestTool] } : {})
        } };
        hadGenerationConfig = Object.prototype.hasOwnProperty.call(payload, "generationConfig");
        originalGenerationConfig = payload.generationConfig;
        if (originalGenerationConfig != null && typeof originalGenerationConfig === "object"
            && !Array.isArray(originalGenerationConfig)) {
          const { responseMimeType, responseSchema, responseJsonSchema, responseFormat, ...generationConfig } = originalGenerationConfig;
          payload.generationConfig = generationConfig;
        }
      } else {
        payload.tool_choice = requiredTestTool
          ? { type: "function", function: { name: requiredTestTool } }
          : "required";
      }
    }
  }

  return {
    body: JSON.stringify(payload), payload, requiredToolCall, requiredTestTool, requiredBrowserExperiment, originalToolChoice, hadToolChoice,
    originalGenerationConfig, hadGenerationConfig, enableLocalModelTests, enableBrowserModelTests, rplSession, clientTools
  };
}

function buildGeminiUrl(config, token) {
  if (config.GEMINI_URL) {
    if (/([?&])key=/.test(config.GEMINI_URL)) {
      return config.GEMINI_URL;
    }

    const separator = config.GEMINI_URL.includes("?") ? "&" : "?";
    return `${config.GEMINI_URL}${separator}key=${encodeURIComponent(token)}`;
  }

  if (!config.GEMINI_MODEL) {
    return null;
  }

  return `${config.GEMINI_API_BASE}/v1beta/models/${encodeURIComponent(config.GEMINI_MODEL)}:generateContent?key=${encodeURIComponent(token)}`;
}

function getProviderConfig(provider, config) {
  switch (provider) {
    case "gemini":
      {
        const upstreamUrl = buildGeminiUrl(config, config.GEMINI_API_KEY || "");
      return {
        token: config.GEMINI_API_KEY,
        tokenName: "GEMINI_API_KEY",
        upstreamUrl,
        upstreamUrlName: "GEMINI_URL",
        buildHeaders: () => ({ "Content-Type": "application/json" }),
        extractText: (data) => {
          return data?.candidates?.[0]?.content?.parts?.[0]?.text || "No response text returned.";
        }
      };
      }
    case "github":
      return {
        token: config.GITHUB_TOKEN,
        tokenName: "GITHUB_TOKEN",
        upstreamUrl: config.GH_URL,
        upstreamUrlName: "GH_URL",
        buildHeaders: (token) => ({
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`
        }),
        extractText: (data) => {
          return data?.choices?.[0]?.message?.content || "No response text returned.";
        }
      };
    case "openrouter":
      return {
        token: config.OPENROUTER_API_KEY,
        tokenName: "OPENROUTER_API_KEY",
        upstreamUrl: config.OPENROUTER_URL,
        upstreamUrlName: "OPENROUTER_URL",
        buildHeaders: (token) => ({
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`
        }),
        extractText: (data) => {
          return data?.choices?.[0]?.message?.content || "No response text returned.";
        }
      };
    case "deepseek":
      return {
        token: config.DEEPSEEK_API_KEY,
        tokenName: "DEEPSEEK_API_KEY",
        upstreamUrl: config.DEEPSEEK_URL,
        upstreamUrlName: "DEEPSEEK_URL",
        buildHeaders: (token) => ({
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`
        }),
        extractText: (data) => {
          return data?.choices?.[0]?.message?.content || "No response text returned.";
        }
      };
    default:
      return null;
  }
}

function validateProviderConfig(providerConfig) {
  if (!providerConfig) {
    return toJsonResponse(404, { error: "Unknown API route." });
  }

  if (!providerConfig.token) {
    return toJsonResponse(500, { error: `Missing ${providerConfig.tokenName} environment variable.` });
  }

  if (!providerConfig.upstreamUrl) {
    return toJsonResponse(500, { error: `Missing ${providerConfig.upstreamUrlName} environment variable.` });
  }

  return null;
}

const MAX_CONTINUATION_BYTES = 2 * 1024 * 1024;
const MAX_CLIENT_RESULT_BYTES = 256 * 1024;
const MAX_CLIENT_REQUEST_BYTES = MAX_CONTINUATION_BYTES + MAX_CLIENT_RESULT_BYTES + 4096;
const jsonBytes = value => new TextEncoder().encode(JSON.stringify(value)).length;
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);

function clientRound(provider, payload, data, round) {
  const assistant = provider === "gemini" ? data?.candidates?.[0]?.content : data?.choices?.[0]?.message;
  const rawCalls = provider === "gemini" ? assistant?.parts?.filter(part => part.functionCall) : assistant?.tool_calls;
  if (!rawCalls?.length) return null;
  if (!Array.isArray(rawCalls) || rawCalls.length > 100) throw new Error("Too many tool calls in a provider response.");
  if (!Array.isArray(payload.tools) || !Array.isArray(provider === "gemini" ? payload.contents : payload.messages)) {
    throw new Error("Provider returned a tool call without a valid tool-enabled conversation.");
  }
  const ids = new Set();
  const calls = rawCalls.map((raw, index) => {
    const fn = provider === "gemini" ? raw.functionCall : raw.function;
    const id = provider === "gemini" ? (fn?.id ?? `client-${round}-${index}`) : raw.id;
    const name = fn?.name;
    if (typeof id !== "string" || !id || ids.has(id) || typeof name !== "string"
        || (provider !== "gemini" && raw.type !== "function")) throw new Error("Provider returned an invalid tool call.");
    ids.add(id);
    if (!payload.tools.some(tool => provider === "gemini"
      ? tool?.functionDeclarations?.some(declaration => declaration.name === name)
      : tool?.type === "function" && tool.function?.name === name)) {
      throw new Error(`Undeclared tool requested: ${name}`);
    }
    let args;
    try { args = provider === "gemini" ? (fn.args ?? {}) : JSON.parse(fn.arguments); }
    catch { throw new Error(`Invalid JSON arguments for ${name}.`); }
    if (!isObject(args)) throw new Error(`Invalid arguments for ${name}.`);
    return { id, name, arguments: args, ...(provider === "gemini" && fn.id !== undefined ? { nativeId: fn.id } : {}) };
  });
  return { assistant, calls, responses: [], index: 0 };
}

function validClientState(state, provider) {
  if (!isObject(state) || state.version !== 1 || state.provider !== provider
      || Object.keys(state).some(key => !["version", "provider", "payload", "round", "trace", "settings", "counts", "pending"].includes(key))
      || !isObject(state.payload) || !Array.isArray(state.payload.tools)
      || !Array.isArray(provider === "gemini" ? state.payload.contents : state.payload.messages)
      || !isObject(state.settings) || !Array.isArray(state.trace) || state.trace.length > 1000
      || !Number.isInteger(state.round) || state.round < 0 || state.round >= MAX_TOOL_ROUNDS
      || !isObject(state.counts) || !Object.keys(CLIENT_TOOL_LIMITS).every(name =>
        Number.isInteger(state.counts[name]) && state.counts[name] >= 0 && state.counts[name] <= CLIENT_TOOL_LIMITS[name])
      || !isObject(state.pending) || !isObject(state.pending.assistant) || !Array.isArray(state.pending.calls)
      || !Array.isArray(state.pending.responses) || !Number.isInteger(state.pending.index)
      || state.pending.index < 0 || state.pending.index >= state.pending.calls.length
      || state.pending.responses.length !== state.pending.index || state.pending.calls.length > 100
      || state.trace.some(trace => !isObject(trace) || !isObject(trace.result))) return false;
  if (Object.keys(state.settings).some(key => !["requiredToolCall", "requiredTestTool", "requiredBrowserExperiment",
    "originalToolChoice", "hadToolChoice", "originalGenerationConfig", "hadGenerationConfig",
    "enableLocalModelTests", "enableBrowserModelTests", "rplSession"].includes(key))
      || Object.keys(state.counts).some(key => !Object.hasOwn(CLIENT_TOOL_LIMITS, key))) return false;
  if (["clientTools", "continuation", "clientToolResults", "enableLocalModelTests", "enableBrowserModelTests",
    "rplSession", "requireRplCall", "requireModelTest", "requireBrowserExperiment", "requireToolCall", "responseFormat"]
    .some(key => Object.hasOwn(state.payload, key))) return false;
  for (const key of ["requiredToolCall", "requiredBrowserExperiment", "hadToolChoice", "hadGenerationConfig",
    "enableLocalModelTests", "enableBrowserModelTests"]) {
    if (state.settings[key] !== undefined && typeof state.settings[key] !== "boolean") return false;
  }
  if (state.settings.requiredTestTool !== undefined && !Object.hasOwn(CLIENT_TOOL_LIMITS, state.settings.requiredTestTool)) return false;
  if (state.settings.rplSession !== undefined && (typeof state.settings.rplSession !== "string"
      || !state.settings.rplSession || state.settings.rplSession.length > 128)) return false;
  try {
    const data = provider === "gemini" ? { candidates: [{ content: state.pending.assistant }] }
      : { choices: [{ message: state.pending.assistant }] };
    const reconstructed = clientRound(provider, state.payload, data, state.round);
    if (!reconstructed || JSON.stringify(reconstructed.calls) !== JSON.stringify(state.pending.calls)) return false;
  } catch { return false; }
  const ids = new Set();
  for (const call of state.pending.calls) {
    if (!isObject(call) || typeof call.id !== "string" || !call.id || ids.has(call.id)
        || typeof call.name !== "string" || !isObject(call.arguments)
        || (call.nativeId !== undefined && typeof call.nativeId !== "string")
        || !state.payload.tools.some(tool => provider === "gemini"
          ? tool?.functionDeclarations?.some(fn => fn.name === call.name)
          : tool?.type === "function" && tool.function?.name === call.name)) return false;
    ids.add(call.id);
  }
  const name = state.pending.calls[state.pending.index].name;
  return Object.hasOwn(CLIENT_TOOL_LIMITS, name) && state.counts[name] > 0
    && Boolean(name === "test_model" ? state.settings.enableLocalModelTests
      : name === "test_model_browser" ? state.settings.enableBrowserModelTests : state.settings.rplSession);
}

async function proxyClientTools({ provider, providerConfig, config, fetchImpl, documentFetchImpl, prepared, incoming }) {
  let state;
  if (incoming) {
    if (Object.keys(incoming).some(key => !["clientTools", "continuation", "clientToolResults"].includes(key))
        || !isObject(incoming.continuation) || jsonBytes(incoming.continuation) > MAX_CONTINUATION_BYTES
        || !validClientState(incoming.continuation, provider)
        || !Array.isArray(incoming.clientToolResults) || incoming.clientToolResults.length !== 1) {
      return toJsonResponse(400, { error: "Invalid or oversized client tool continuation." });
    }
    state = incoming.continuation;
    const result = incoming.clientToolResults[0];
    if (!isObject(result) || Object.keys(result).some(key => !["id", "result"].includes(key))
        || result.id !== state.pending.calls[state.pending.index].id || !isObject(result.result)
        || jsonBytes(result.result) > MAX_CLIENT_RESULT_BYTES) {
      return toJsonResponse(400, { error: "Invalid or oversized client tool result." });
    }
  } else {
    state = {
      version: 1, provider, payload: prepared.payload, round: 0, trace: [],
      settings: {
        requiredToolCall: prepared.requiredToolCall, requiredTestTool: prepared.requiredTestTool,
        requiredBrowserExperiment: prepared.requiredBrowserExperiment,
        originalToolChoice: prepared.originalToolChoice, hadToolChoice: prepared.hadToolChoice,
        originalGenerationConfig: prepared.originalGenerationConfig, hadGenerationConfig: prepared.hadGenerationConfig,
        enableLocalModelTests: prepared.enableLocalModelTests, enableBrowserModelTests: prepared.enableBrowserModelTests,
        rplSession: prepared.rplSession
      },
      counts: { test_model: 0, test_model_browser: 0, run_rpl: 0 }
    };
  }
  const { payload, settings, trace } = state;
  const cache = new Map();
  const withTrace = result => ({ ...result, toolCalls: trace, ...(state.toolLimitReached ? { toolLimitReached: true } : {}) });
  const record = async (call, result, executed = false) => {
    trace.push(call.name === "test_model" || call.name === "test_model_browser"
      ? await modelTestTrace(call.name, call.arguments, result, executed)
      : { name: call.name, ...(call.name === "run_rpl" ? { command: call.arguments.command } : {}), result: traceResult(result) });
    state.pending.responses.push(provider === "gemini"
      ? { functionResponse: { name: call.name, response: result, ...(call.nativeId !== undefined ? { id: call.nativeId } : {}) } }
      : { role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
    state.pending.index++;
  };
  try {
    if (incoming) await record(state.pending.calls[state.pending.index], incoming.clientToolResults[0].result, true);
    for (;;) {
      if (state.pending) {
        while (state.pending.index < state.pending.calls.length) {
          const call = state.pending.calls[state.pending.index];
          if (Object.hasOwn(CLIENT_TOOL_LIMITS, call.name)) {
            const enabled = call.name === "test_model" ? settings.enableLocalModelTests
              : call.name === "test_model_browser" ? settings.enableBrowserModelTests : settings.rplSession;
            let error;
            if (!enabled) error = call.name === "test_model" ? "Local model testing is not enabled for this request."
              : call.name === "test_model_browser" ? "Browser model testing is not enabled for this request."
                : "RPL session is not enabled for this request.";
            else if (state.counts[call.name] >= CLIENT_TOOL_LIMITS[call.name]) {
              error = TOOL_LIMIT_ERRORS[call.name];
            }
            if (error) { await record(call, { error }); continue; }
            state.counts[call.name]++;
            if (jsonBytes(state) > MAX_CONTINUATION_BYTES) {
              return toJsonResponse(502, withTrace({ error: "Client tool continuation exceeds the size limit." }));
            }
            return toJsonResponse(200, { clientToolCalls: [{ id: call.id, name: call.name, arguments: call.arguments }],
              continuation: state, toolCalls: trace });
          }
          const result = await executeDocumentTool(call.name, call.arguments, documentFetchImpl, cache);
          await record(call, result);
        }
        if (provider === "gemini") payload.contents.push(state.pending.assistant, { role: "user", parts: state.pending.responses });
        else payload.messages.push(state.pending.assistant, ...state.pending.responses);
        delete state.pending;
        if (state.round === 0 && settings.requiredToolCall) {
          const choiceKey = provider === "gemini" ? "toolConfig" : "tool_choice";
          if (settings.hadToolChoice) payload[choiceKey] = settings.originalToolChoice;
          else delete payload[choiceKey];
          if (provider === "gemini") {
            if (settings.hadGenerationConfig) payload.generationConfig = settings.originalGenerationConfig;
            else delete payload.generationConfig;
          }
        }
        if (state.round === MAX_TOOL_ROUNDS - 1) {
          state.toolLimitReached = true;
          if (provider === "gemini") {
            payload.contents.at(-1).parts.push({ text: TOOL_LIMIT_INSTRUCTION });
            payload.toolConfig = { ...payload.toolConfig, functionCallingConfig: { mode: "NONE" } };
          } else {
            payload.messages.push({ role: "user", content: TOOL_LIMIT_INSTRUCTION });
            payload.tool_choice = "none";
          }
        }
        state.round++;
      }
      const response = await fetchImpl(providerConfig.upstreamUrl, {
        method: "POST", headers: providerConfig.buildHeaders(providerConfig.token), body: JSON.stringify(payload),
        signal: createTimeoutSignal(config.UPSTREAM_TIMEOUT_MS)
      });
      const data = await parseUpstreamJson(response);
      if (!response.ok) return toJsonResponse(response.status, withTrace({ error: data?.error?.message || `Upstream API error (HTTP ${response.status})` }));
      const round = clientRound(provider, payload, data, state.round);
      if (state.round === 0 && settings.requiredTestTool && !round?.calls.some(call => call.name === settings.requiredTestTool)) {
        const rejected = settings.requiredTestTool === "run_rpl" ? "Response rejected." : "Test report rejected.";
        return toJsonResponse(502, withTrace({ error: `Provider did not call the required ${settings.requiredTestTool} tool. ${rejected}` }));
      }
      if (!round) {
        if (settings.requiredBrowserExperiment && !trace.some(call => call.name === "test_model_browser"
            && call.result?.status === "completed" && Array.isArray(call.result.experiments) && call.result.experiments.length > 0
            && call.result.experiments.every(experiment => Array.isArray(experiment?.snapshots) && experiment.snapshots.length > 0))) {
          return toJsonResponse(502, withTrace({ error: "Required browser experiment did not complete successfully. Test report rejected; see tool results." }));
        }
        if (state.round === 0 && settings.requiredToolCall) return toJsonResponse(502, withTrace({ error: "Provider did not make the required tool call." }));
        const text = state.round === 0 ? providerConfig.extractText(data) : provider === "gemini"
          ? data?.candidates?.[0]?.content?.parts?.filter(part => !part.thought && typeof part.text === "string").map(part => part.text).join("")
          : data?.choices?.[0]?.message?.content;
        if (typeof text !== "string" || !text.trim()) return toJsonResponse(502, withTrace({ error: "Provider returned no final text after tool calls." }));
        return toJsonResponse(200, withTrace({ text }));
      }
      if (state.round >= MAX_TOOL_ROUNDS) return toJsonResponse(502, withTrace({ error: "Provider requested another tool after the tool-call limit was reached." }));
      state.pending = round;
    }
  } catch (error) {
    return toJsonResponse(isTimeoutError(error) ? 504 : 502, withTrace({
      error: isTimeoutError(error) ? `Upstream request timed out after ${config.UPSTREAM_TIMEOUT_MS} ms.` : error?.message || "Upstream request failed."
    }));
  }
}

async function proxyProviderRequest({ provider, body, config, fetchImpl = fetch, documentFetchImpl = fetch, modelTest, browserModelTest, rplCommand }) {
  const providerConfig = getProviderConfig(provider, config);
  const validationError = validateProviderConfig(providerConfig);
  if (validationError) {
    return validationError;
  }

  let incoming;
  try { incoming = JSON.parse(body); } catch { /* Preserve legacy pass-through. */ }
  if (isObject(incoming) && (incoming.clientTools === true || "continuation" in incoming || "clientToolResults" in incoming)
      && new TextEncoder().encode(body).length > MAX_CLIENT_REQUEST_BYTES) {
    return toJsonResponse(413, { error: "Client tools request exceeds the size limit." });
  }
  if (isObject(incoming) && ("continuation" in incoming || "clientToolResults" in incoming)) {
    if (incoming.clientTools !== true) return toJsonResponse(400, { error: "clientTools must be true for a continuation." });
    return proxyClientTools({ provider, providerConfig, config, fetchImpl, documentFetchImpl, incoming });
  }
  const preparedBody = prepareRequestBody(provider, body);
  if (preparedBody.error) {
    return toJsonResponse(400, { error: preparedBody.error });
  }
  if (preparedBody.clientTools) {
    if (!isObject(preparedBody.payload)) return toJsonResponse(400, { error: "Invalid client tools request." });
    if (new TextEncoder().encode(body).length > MAX_CONTINUATION_BYTES) {
      return toJsonResponse(413, { error: "Client tools request exceeds the size limit." });
    }
    return proxyClientTools({ provider, providerConfig, config, fetchImpl, documentFetchImpl, prepared: preparedBody });
  }
  if (preparedBody.enableLocalModelTests && !modelTest) {
    return toJsonResponse(403, { error: "Local model testing is unavailable for this request." });
  }
  if (preparedBody.enableBrowserModelTests && !browserModelTest) {
    return toJsonResponse(403, { error: "Browser model testing is unavailable for this request." });
  }
  if (preparedBody.rplSession && !rplCommand) {
    return toJsonResponse(403, { error: "RPL sessions are unavailable for this request." });
  }

  const toolCalls = [];
  const documentCache = new Map();
  let toolLimitReached = false;
  let modelTestCount = 0;
  const boundedModelTest = preparedBody.enableLocalModelTests ? async (args) => {
    if (modelTestCount >= CLIENT_TOOL_LIMITS.test_model) return { error: TOOL_LIMIT_ERRORS.test_model };
    modelTestCount++;
    return modelTest(args);
  } : undefined;
  let browserTestCount = 0;
  const boundedBrowserTest = preparedBody.enableBrowserModelTests ? async args => {
    if (browserTestCount >= CLIENT_TOOL_LIMITS.test_model_browser) return { error: TOOL_LIMIT_ERRORS.test_model_browser };
    browserTestCount++;
    return browserModelTest(args);
  } : undefined;
  let rplCount = 0;
  const boundedRpl = preparedBody.rplSession ? async command => {
    if (rplCount >= CLIENT_TOOL_LIMITS.run_rpl) return { error: TOOL_LIMIT_ERRORS.run_rpl };
    rplCount++;
    return rplCommand(preparedBody.rplSession, command);
  } : undefined;
  const toolEnabled = Array.isArray(preparedBody.payload?.tools);
  const resultWithTrace = (result) => toolEnabled
    ? { ...result, toolCalls, ...(toolLimitReached ? { toolLimitReached: true } : {}) }
    : result;
  try {
    let upstreamBody = preparedBody.body;
    const payload = preparedBody.payload;
    for (let round = 0; ; round += 1) {
      const response = await fetchImpl(providerConfig.upstreamUrl, {
        method: "POST",
        headers: providerConfig.buildHeaders(providerConfig.token),
        body: upstreamBody,
        signal: createTimeoutSignal(config.UPSTREAM_TIMEOUT_MS)
      });

      const data = await parseUpstreamJson(response);
      if (!response.ok) {
        const message = data?.error?.message || `Upstream API error (HTTP ${response.status})`;
        return toJsonResponse(response.status, resultWithTrace({ error: message }));
      }

      const hasToolCalls = provider === "gemini"
        ? data?.candidates?.[0]?.content?.parts?.some((part) => part.functionCall)
        : data?.choices?.[0]?.message?.tool_calls?.length > 0;
      if (round === 0 && preparedBody.requiredTestTool) {
        const requestedModelTest = provider === "gemini"
          ? data?.candidates?.[0]?.content?.parts?.some(part => part.functionCall?.name === preparedBody.requiredTestTool)
          : data?.choices?.[0]?.message?.tool_calls?.some(call => call.function?.name === preparedBody.requiredTestTool);
        if (!requestedModelTest) {
          const rejected = preparedBody.requiredTestTool === "run_rpl" ? "Response rejected." : "Test report rejected.";
          return toJsonResponse(502, resultWithTrace({ error: `Provider did not call the required ${preparedBody.requiredTestTool} tool. ${rejected}` }));
        }
      }
      if (!hasToolCalls) {
        if (preparedBody.requiredBrowserExperiment && !toolCalls.some(call =>
          call.name === "test_model_browser" && call.result?.status === "completed"
          && Array.isArray(call.result.experiments) && call.result.experiments.length > 0
          && call.result.experiments.every(experiment => Array.isArray(experiment?.snapshots) && experiment.snapshots.length > 0))) {
          return toJsonResponse(502, resultWithTrace({ error: "Required browser experiment did not complete successfully. Test report rejected; see tool results." }));
        }
        if (round === 0 && preparedBody.requiredToolCall) {
          return toJsonResponse(502, resultWithTrace({ error: "Provider did not make the required tool call." }));
        }
        if (round > 0) {
          const text = provider === "gemini"
            ? data?.candidates?.[0]?.content?.parts?.filter((part) => !part.thought && typeof part.text === "string")
              .map((part) => part.text).join("")
            : data?.choices?.[0]?.message?.content;
          if (typeof text !== "string" || !text.trim()) {
            return toJsonResponse(502, resultWithTrace({ error: "Provider returned no final text after tool calls." }));
          }
          return toJsonResponse(200, resultWithTrace({ text }));
        }
        return toJsonResponse(200, resultWithTrace({ text: providerConfig.extractText(data) }));
      }
      if (round >= MAX_TOOL_ROUNDS) {
        return toJsonResponse(502, resultWithTrace({ error: "Provider requested another tool after the tool-call limit was reached." }));
      }
      if (!payload) throw new Error("Provider returned tool calls for an invalid request body.");
      await addToolResponses(provider, payload, data, documentFetchImpl, documentCache,
        boundedModelTest, boundedBrowserTest, boundedRpl, toolCalls);
      if (round === 0 && preparedBody.requiredToolCall) {
        const choiceKey = provider === "gemini" ? "toolConfig" : "tool_choice";
        if (preparedBody.hadToolChoice) payload[choiceKey] = preparedBody.originalToolChoice;
        else delete payload[choiceKey];
        if (provider === "gemini") {
          if (preparedBody.hadGenerationConfig) payload.generationConfig = preparedBody.originalGenerationConfig;
          else delete payload.generationConfig;
        }
      }
      if (round === MAX_TOOL_ROUNDS - 1) {
        toolLimitReached = true;
        if (provider === "gemini") {
          payload.contents.at(-1).parts.push({ text: TOOL_LIMIT_INSTRUCTION });
          payload.toolConfig = { ...payload.toolConfig, functionCallingConfig: { mode: "NONE" } };
        } else {
          payload.messages.push({ role: "user", content: TOOL_LIMIT_INSTRUCTION });
          payload.tool_choice = "none";
        }
      }
      upstreamBody = JSON.stringify(payload);
    }
  } catch (error) {
    if (isTimeoutError(error)) {
      return toJsonResponse(504, resultWithTrace({ error: `Upstream request timed out after ${config.UPSTREAM_TIMEOUT_MS} ms.` }));
    }

    return toJsonResponse(502, resultWithTrace({ error: error?.message || "Upstream request failed." }));
  }
}

export {
  getProviderConfig,
  proxyProviderRequest
};

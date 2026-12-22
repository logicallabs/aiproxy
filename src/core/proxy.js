import { toJsonResponse } from "./http.js";
import { executeDocumentTool } from "./document-tools.js";

const MAX_TOOL_ROUNDS = 10;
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

  const hasResponseFormat = Object.prototype.hasOwnProperty.call(payload, "responseFormat");
  const hasRequireToolCall = Object.prototype.hasOwnProperty.call(payload, "requireToolCall");
  const hasRequireModelTest = Object.prototype.hasOwnProperty.call(payload, "requireModelTest");
  const hasRequireBrowserTest = Object.prototype.hasOwnProperty.call(payload, "requireBrowserExperiment");
  const hasModelTest = Object.prototype.hasOwnProperty.call(payload, "enableLocalModelTests");
  const hasBrowserTest = Object.prototype.hasOwnProperty.call(payload, "enableBrowserModelTests");
  const hasRplSession = Object.prototype.hasOwnProperty.call(payload, "rplSession");
  const hasRequireRpl = Object.prototype.hasOwnProperty.call(payload, "requireRplCall");
  if (!hasResponseFormat && !hasRequireToolCall && !hasRequireModelTest && !hasRequireBrowserTest && !hasModelTest && !hasBrowserTest && !hasRplSession && !hasRequireRpl) return { body: rawBody, payload };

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
    originalGenerationConfig, hadGenerationConfig, enableLocalModelTests, enableBrowserModelTests, rplSession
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

async function proxyProviderRequest({ provider, body, config, fetchImpl = fetch, documentFetchImpl = fetch, modelTest, browserModelTest, rplCommand }) {
  const providerConfig = getProviderConfig(provider, config);
  const validationError = validateProviderConfig(providerConfig);
  if (validationError) {
    return validationError;
  }

  const preparedBody = prepareRequestBody(provider, body);
  if (preparedBody.error) {
    return toJsonResponse(400, { error: preparedBody.error });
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
    if (modelTestCount >= 4) return { error: "Local model test limit exceeded (4 tests per request)." };
    modelTestCount++;
    return modelTest(args);
  } : undefined;
  let browserTestCount = 0;
  const boundedBrowserTest = preparedBody.enableBrowserModelTests ? async args => {
    if (browserTestCount >= 2) return { error: "Browser model test limit exceeded (2 tests per request)." };
    browserTestCount++;
    return browserModelTest(args);
  } : undefined;
  let rplCount = 0;
  const boundedRpl = preparedBody.rplSession ? async command => {
    if (rplCount >= 12) return { error: "RPL command limit exceeded (12 per request)." };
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

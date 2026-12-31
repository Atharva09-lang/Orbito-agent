import { getGroqClient } from "../config/groq.js";
import { getNvidiaClient } from "../config/nvidia.js";
import { getGeminiClient } from "../config/gemini.js";
import { estimateMessagesTokens } from "./token-budget.service.js";
import { createStreamTimer } from "./stream-timing.service.js";

const DEFAULT_PROVIDER = "groq";
const MAX_PACING_WAIT_MS = 15000;
const PACING_BUFFER_MS = 250;

const PROVIDERS = {
  groq: {
    label: "Groq",
    model: "openai/gpt-oss-120b",
    getClient: getGroqClient,
    maxTokensField: "max_completion_tokens",
    supportsReasoningEffort: true,
    supportsResponseFormat: true,
    supportsStreamUsage: true
  },

  nvidia: {
    label: "NVIDIA",
    model: "nvidia/nemotron-3.5-super-vl-120b-a12b",
    getClient: getNvidiaClient,
    maxTokensField: "max_tokens",
    supportsReasoningEffort: true,
    defaultReasoningEffort: "low",
    supportsResponseFormat: false,
    supportsStreamUsage: true
  },

  gemini: {
    label: "Gemini",
    model: "gemini-4-hydrogen",
    getClient: getGeminiClient,
    maxTokensField: "max_tokens",
    supportsReasoningEffort: true,
    defaultReasoningEffort: "low",
    supportsResponseFormat: false,
    supportsStreamUsage: true
  }
};

const rateLimitStates = new Map();

const RATE_LIMIT_HEADERS = [
  "x-ratelimit-limit-tokens",
  "x-ratelimit-remaining-tokens",
  "x-ratelimit-reset-tokens",
  "retry-after"
];

function getProvider(providerName = DEFAULT_PROVIDER) {
  const provider = PROVIDERS[providerName];

  if (!provider) {
    throw new Error(`Unsupported LLM provider: ${providerName}`);
  }

  return {
    ...provider,
    key: providerName
  };
}

function getRateLimitState(providerName) {
  if (!rateLimitStates.has(providerName)) {
    rateLimitStates.set(providerName, {
      limit: null,
      remaining: null,
      resetAt: 0
    });
  }

  return rateLimitStates.get(providerName);
}

function readHeader(headers, name) {
  if (!headers) {
    return null;
  }

  if (typeof headers.get === "function") {
    return headers.get(name);
  }

  return headers[name] ?? headers[name.toLowerCase()] ?? null;
}

function parseHeaderNumber(value) {
  if (
    value === null ||
    value === undefined ||
    String(value).trim() === ""
  ) {
    return null;
  }

  const number = Number(value);

  return Number.isFinite(number) ? number : null;
}

function parseResetDuration(value) {
  if (!value) {
    return null;
  }

  let totalMs = 0;
  let matched = false;

  const units = {
    ms: 1,
    s: 1000,
    m: 60000,
    h: 3600000
  };

  for (const [, amount, unit] of String(value).matchAll(
    /([\d.]+)(ms|h|m|s)/gi
  )) {
    const number = Number(amount);

    if (!Number.isFinite(number)) {
      continue;
    }

    matched = true;
    totalMs += number * units[unit.toLowerCase()];
  }

  return matched ? totalMs : null;
}

function updateRateLimitState(providerName, headers) {
  if (!headers) {
    return;
  }

  const state = getRateLimitState(providerName);

  const limit = parseHeaderNumber(
    readHeader(headers, "x-ratelimit-limit-tokens")
  );

  const remaining = parseHeaderNumber(
    readHeader(headers, "x-ratelimit-remaining-tokens")
  );

  const resetMs = parseResetDuration(
    readHeader(headers, "x-ratelimit-reset-tokens")
  );

  if (limit !== null && limit > 0) {
    state.limit = limit;
  }

  if (remaining !== null) {
    state.remaining = remaining;
  }

  if (resetMs !== null) {
    state.resetAt = Date.now() + resetMs;
  }
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function paceRequest(providerName, purpose, requiredTokens) {
  const state = getRateLimitState(providerName);

  if (
    state.limit !== null &&
    requiredTokens > state.limit
  ) {
    console.warn(
      `[${providerName} Pacing] ${purpose}: estimated ${requiredTokens} tokens exceeds the ${state.limit} token limit`
    );
  }

  if (
    state.remaining === null ||
    requiredTokens <= state.remaining
  ) {
    return;
  }

  const remainingWait = state.resetAt - Date.now();

  if (remainingWait <= 0) {
    state.remaining = state.limit;
    state.resetAt = 0;
    return;
  }

  const pauseMs = Math.min(
    remainingWait + PACING_BUFFER_MS,
    MAX_PACING_WAIT_MS
  );

  console.log(
    `[${providerName} Pacing] ${purpose}: waiting ${Math.round(pauseMs)}ms`
  );

  await wait(pauseMs);

  if (Date.now() >= state.resetAt) {
    state.remaining = state.limit;
    state.resetAt = 0;
  }
}

function formatRateLimits(headers) {
  return RATE_LIMIT_HEADERS
    .map(
      (name) =>
        `${name}=${readHeader(headers, name) ?? "unavailable"}`
    )
    .join(" | ");
}

function formatUsage(usage) {
  if (!usage) {
    return "unavailable";
  }

  const value = (field) =>
    Number.isFinite(field) ? field : "unavailable";

  const parts = [
    `prompt=${value(usage.prompt_tokens)}`,
    `completion=${value(usage.completion_tokens)}`,
    `total=${value(usage.total_tokens)}`
  ];

  const reasoningTokens =
    usage.completion_tokens_details?.reasoning_tokens;

  if (Number.isFinite(reasoningTokens)) {
    parts.push(`reasoning=${reasoningTokens}`);
  }

  return parts.join(" | ");
}

function logUsage({
  provider,
  purpose,
  status,
  usage,
  headers,
  error,
  estimatedPromptTokens,
  finishReason
}) {
  try {
    const lines = [
      `[${provider.label} Usage] ${purpose} | ${status.toUpperCase()}`,
      `  time: ${new Date().toISOString()}`,
      `  model: ${provider.model}`,
      `  tokens: ${formatUsage(usage)}`,
      `  estimated prompt: ~${estimatedPromptTokens ?? "unavailable"}`,
      `  rate limits: ${formatRateLimits(headers)}`
    ];

    if (finishReason === "length") {
      lines.push(
        "  warning: response stopped at the completion token limit"
      );
    }

    if (error) {
      const safeMessage = String(
        error.message ?? "unavailable"
      )
        .replace(/org_[A-Za-z0-9]+/g, "org_[redacted]")
        .replace(/gsk_[A-Za-z0-9]+/g, "gsk_[redacted]")
        .replace(/nvapi-[A-Za-z0-9_-]+/g, "nvapi-[redacted]")
        .replace(/AIza[A-Za-z0-9_-]+/g, "AIza[redacted]");

      lines.push(
        `  error: status=${error.status ?? "unavailable"}` +
        ` | code=${error.code ?? "unavailable"}` +
        ` | type=${error.type ?? "unavailable"}` +
        ` | message=${safeMessage}`
      );
    }

    console.log(lines.join("\n"));
  } catch (logError) {
    console.error(
      `[${provider.label} Usage] Logging failed:`,
      logError.message
    );
  }
}

function validateInput(messages, tools) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new Error("Messages must be a non-empty array");
  }

  if (!Array.isArray(tools)) {
    throw new Error("Tools must be an array");
  }
}

function buildRequest(
  provider,
  messages,
  tools,
  options,
  stream = false
) {
  const request = {
    model: provider.model,
    messages,
    stream,
    ...(tools.length > 0 && {
      tools,
      tool_choice: "auto"
    })
  };

  const maxTokens = options.maxCompletionTokens;

  if (Number.isInteger(maxTokens) && maxTokens > 0) {
    request[provider.maxTokensField] = maxTokens;
  }

  const reasoningEffort =
    options.reasoningEffort ?? provider.defaultReasoningEffort;

  if (
    provider.supportsReasoningEffort &&
    reasoningEffort
  ) {
    request.reasoning_effort = reasoningEffort;
  }

  if (
    !stream &&
    provider.supportsResponseFormat &&
    options.responseFormat
  ) {
    request.response_format = options.responseFormat;
  }

  if (stream) {
    if (provider.supportsStreamUsage) {
      request.stream_options = {
        include_usage: true
      };
    }
  }

  return request;
}

function collectToolCall(toolCalls, delta) {
  const index = Number.isInteger(delta.index)
    ? delta.index
    : toolCalls.length;

  if (!toolCalls[index]) {
    toolCalls[index] = {
      id: "",
      type: "function",
      function: {
        name: "",
        arguments: ""
      }
    };
  }

  const toolCall = toolCalls[index];

  if (delta.id) {
    toolCall.id = delta.id;
  }

  if (delta.type) {
    toolCall.type = delta.type;
  }

  if (delta.function?.name) {
    toolCall.function.name += delta.function.name;
  }

  if (delta.function?.arguments) {
    toolCall.function.arguments += delta.function.arguments;
  }
}

export async function generateResponse(
  messages,
  tools = [],
  options = {}
) {
  validateInput(messages, tools);

  const provider = getProvider(options.provider);
  const purpose = options.purpose || "unspecified";

  const estimatedPromptTokens =
    estimateMessagesTokens(messages, tools);

  await paceRequest(
    provider.key,
    purpose,
    estimatedPromptTokens +
      (options.maxCompletionTokens ?? 0)
  );

  let response;
  let rawResponse;

  try {
    const client = provider.getClient();

    ({
      data: response,
      response: rawResponse
    } = await client.chat.completions
      .create(
        buildRequest(provider, messages, tools, options)
      )
      .withResponse());

  } catch (error) {
    updateRateLimitState(provider.key, error?.headers);

    logUsage({
      provider,
      purpose,
      status: "failed",
      usage: null,
      headers: error?.headers,
      error,
      estimatedPromptTokens
    });

    if (
      error?.status === 400 &&
      provider.supportsResponseFormat &&
      options.responseFormat
    ) {
      console.warn(
        `[${provider.label} Usage] ${purpose}: retrying without response_format`
      );

      return generateResponse(messages, tools, {
        ...options,
        responseFormat: undefined
      });
    }

    throw error;
  }

  updateRateLimitState(provider.key, rawResponse?.headers);

  const choice = response.choices?.[0];

  logUsage({
    provider,
    purpose,
    status: "success",
    usage: response.usage,
    headers: rawResponse?.headers,
    estimatedPromptTokens,
    finishReason: choice?.finish_reason
  });

  return {
    content: choice?.message?.content ?? "",
    toolCalls: choice?.message?.tool_calls ?? [],
    finishReason: choice?.finish_reason ?? null,
    usage: response.usage ?? null,
    provider: provider.key,
    model: provider.model
  };
}

export async function streamResponse(
  messages,
  onChunk,
  options = {}
) {
  const tools = options.tools ?? [];

  validateInput(messages, tools);

  if (typeof onChunk !== "function") {
    throw new Error("onChunk must be a function");
  }

  const provider = getProvider(options.provider);
  const purpose = options.purpose || "streaming_response";

  const estimatedPromptTokens =
    estimateMessagesTokens(messages, tools);

  await paceRequest(
    provider.key,
    purpose,
    estimatedPromptTokens +
      (options.maxCompletionTokens ?? 0)
  );

  const timer = createStreamTimer(
    provider.label,
    provider.model,
    purpose
  );

  let content = "";
  let usage = null;
  let finishReason = null;

  const toolCalls = [];

  let rawResponse;

  try {
    const client = provider.getClient();

    const result = await client.chat.completions
      .create(
        buildRequest(provider, messages, tools, options, true)
      )
      .withResponse();

    const stream = result.data;
    rawResponse = result.response;

    updateRateLimitState(provider.key, rawResponse?.headers);

    for await (const chunk of stream) {
      const choice = chunk.choices?.[0];
      const delta = choice?.delta;

      if (
        typeof delta?.content === "string" &&
        delta.content.length > 0
      ) {
        timer.recordChunk();

        content += delta.content;
        onChunk(delta.content);
      }

      for (const toolDelta of delta?.tool_calls ?? []) {
        collectToolCall(toolCalls, toolDelta);
      }

      if (choice?.finish_reason) {
        finishReason = choice.finish_reason;
      }

      if (chunk.usage) {
        usage = chunk.usage;
      }
    }

    timer.log("success");

    logUsage({
      provider,
      purpose,
      status: "success",
      usage,
      headers: rawResponse?.headers,
      estimatedPromptTokens,
      finishReason
    });

    return {
      content,
      toolCalls: toolCalls.filter(Boolean),
      finishReason,
      usage,
      provider: provider.key,
      model: provider.model
    };

  } catch (error) {
    updateRateLimitState(provider.key, error?.headers);

    timer.log("failed");

    logUsage({
      provider,
      purpose,
      status: "failed",
      usage,
      headers: error?.headers ?? rawResponse?.headers,
      error,
      estimatedPromptTokens,
      finishReason
    });

    throw error;
  }
}
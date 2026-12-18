
import { getGroqClient } from "../config/groq.js";
import { estimateMessagesTokens } from "./token-budget.service.js";

const MODEL = "openai/gpt-oss-120b";

const MAX_PACING_WAIT_MS = 15000;

const rateLimitState = {
  limit: null,
  remaining: null,
  resetAt: 0
};

const RATE_LIMIT_HEADERS = [
  "x-ratelimit-limit-tokens",
  "x-ratelimit-remaining-tokens",
  "x-ratelimit-reset-tokens",
  "retry-after"
];

function readHeader(headers, name) {
  if (!headers) {
    return null;
  }

  if (typeof headers.get === "function") {
    return headers.get(name);
  }

  return headers[name] ?? null;
}

function parseResetDuration(value) {
  if (!value) {
    return null;
  }

  let totalMs = 0;
  let matched = false;

  for (const [, amount, unit] of String(value).matchAll(/([\d.]+)(ms|h|m|s)/g)) {
    const number = Number(amount);

    if (!Number.isFinite(number)) {
      continue;
    }

    matched = true;
    totalMs += number * { ms: 1, s: 1000, m: 60000, h: 3600000 }[unit];
  }

  return matched ? totalMs : null;
}

function updateRateLimitState(headers) {
  const limit = Number(readHeader(headers, "x-ratelimit-limit-tokens"));
  const remaining = Number(readHeader(headers, "x-ratelimit-remaining-tokens"));
  const resetMs = parseResetDuration(readHeader(headers, "x-ratelimit-reset-tokens"));

  if (Number.isFinite(limit) && limit > 0) {
    rateLimitState.limit = limit;
  }

  if (Number.isFinite(remaining)) {
    rateLimitState.remaining = remaining;
    rateLimitState.resetAt = Date.now() + (resetMs ?? 0);
  }
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function paceRequest(purpose, requiredTokens) {
  const { limit, remaining, resetAt } = rateLimitState;

  if (limit && requiredTokens > limit) {
    console.warn(
      `[Groq Pacing] ${purpose}: estimated ${requiredTokens} tokens exceeds the ${limit} TPM limit`
    );
  }

  if (remaining === null || requiredTokens <= remaining) {
    return;
  }

  const waitMs = Math.min(Math.max(resetAt - Date.now(), 0) + 250, MAX_PACING_WAIT_MS);

  if (resetAt <= Date.now()) {
    return;
  }

  console.log(
    `[Groq Pacing] ${purpose}: needs ~${requiredTokens} tokens, ` +
    `${remaining} remaining, waiting ${Math.round(waitMs)}ms`
  );

  await wait(waitMs);
  rateLimitState.remaining = null;
}

function formatRateLimits(headers) {
  return RATE_LIMIT_HEADERS
    .map((name) => `${name}=${readHeader(headers, name) ?? "unavailable"}`)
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

function logTokenUsage({ purpose, status, usage, headers, error, estimatedPromptTokens, finishReason }) {
  try {
    const lines = [
      `[Groq Usage] ${purpose} | ${status.toUpperCase()}`,
      `  time: ${new Date().toISOString()}`,
      `  model: ${MODEL}`,
      `  tokens: ${formatUsage(usage)}`,
      `  estimated prompt: ~${estimatedPromptTokens ?? "unavailable"}`,
      `  rate limits: ${formatRateLimits(headers)}`
    ];

    if (finishReason === "length") {
      lines.push("  warning: response stopped at the completion token limit");
    }

    if (error) {
      lines.push(
        `  error: status=${error.status ?? "unavailable"}` +
        ` | code=${error.code ?? "unavailable"}` +
        ` | type=${error.type ?? "unavailable"}` +
        ` | message=${String(error.message ?? "unavailable").replace(/org_[A-Za-z0-9]+/g, "org_[redacted]")}`
      );
    }

    console.log(lines.join("\n"));
  } catch (logError) {
    console.error("[Groq Usage] Logging failed:", logError.message);
  }
}
function buildRequest(messages, tools = [], options = {}, stream = false) {
  return {
    model: MODEL,
    messages,
    ...(tools.length > 0 && {
      tools,
      tool_choice: "auto"
    }),
    ...(options.maxCompletionTokens && {
      max_completion_tokens: options.maxCompletionTokens
    }),
    ...(options.reasoningEffort && {
      reasoning_effort: options.reasoningEffort
    }),
    ...(!stream && options.responseFormat && {
      response_format: options.responseFormat
    }),
    ...(stream && {
      stream: true,
      stream_options: { include_usage: true }
    })
  };
}
export async function generateResponse(messages, tools = [], options = {}) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new Error("Messages must be a non-empty array");
  }

  const purpose = options.purpose || "unspecified";
  const estimatedPromptTokens = estimateMessagesTokens(messages, tools);

  const request = buildRequest(messages, tools, options);

  await paceRequest(
    purpose,
    estimatedPromptTokens + (options.maxCompletionTokens ?? 0)
  );

  let response;
  let rawResponse;

  try {
    const groq = getGroqClient();

    ({ data: response, response: rawResponse } = await groq.chat.completions
      .create(request)
      .withResponse());
  } catch (error) {
    updateRateLimitState(error?.headers);

    logTokenUsage({
      purpose,
      status: "failed",
      usage: null,
      headers: error?.headers,
      error,
      estimatedPromptTokens
    });

    if (error?.status === 400 && options.responseFormat) {
      console.warn(`[Groq Usage] ${purpose}: retrying without response_format`);

      return generateResponse(messages, tools, {
        ...options,
        responseFormat: undefined
      });
    }

    throw error;
  }

  updateRateLimitState(rawResponse?.headers);

  logTokenUsage({
    purpose,
    status: "success",
    usage: response.usage,
    headers: rawResponse?.headers,
    estimatedPromptTokens,
    finishReason: response.choices?.[0]?.finish_reason
  });

  const choice = response.choices?.[0];

  return {
    content: choice?.message?.content ?? "",
    toolCalls: choice?.message?.tool_calls ?? [],
    finishReason: choice?.finish_reason,
    usage: response.usage ?? null
  };
}


function collectToolCall(toolCalls, delta) {
  const index = delta.index;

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

export async function streamResponse(messages, onChunk, options = {}) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new Error("Messages must be a non-empty array");
  }

  if (typeof onChunk !== "function") {
    throw new Error("onChunk must be a function");
  }

  const tools = options.tools ?? [];

  if (!Array.isArray(tools)) {
    throw new Error("Tools must be an array");
  }

  const purpose = options.purpose || "streaming_response";
  const estimatedPromptTokens = estimateMessagesTokens(messages, tools);

  await paceRequest(
    purpose,
    estimatedPromptTokens + (options.maxCompletionTokens ?? 0)
  );

  let content = "";
  let usage = null;
  let finishReason = null;

  const toolCalls = [];

  try {
    const groq = getGroqClient();

    const { data: stream, response: rawResponse } =
      await groq.chat.completions
        .create(buildRequest(messages, tools, options, true))
        .withResponse();

    for await (const chunk of stream) {
      const choice = chunk.choices?.[0];
      const delta = choice?.delta;

      if (typeof delta?.content === "string" && delta.content.length > 0) {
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

    updateRateLimitState(rawResponse?.headers);

    logTokenUsage({
      purpose,
      status: "success",
      usage,
      headers: rawResponse?.headers,
      estimatedPromptTokens,
      finishReason
    });

    return {
      content,
      toolCalls,
      finishReason,
      usage
    };

  } catch (error) {
    updateRateLimitState(error?.headers);

    logTokenUsage({
      purpose,
      status: "failed",
      usage,
      headers: error?.headers,
      error,
      estimatedPromptTokens
    });

    throw error;
  }
}


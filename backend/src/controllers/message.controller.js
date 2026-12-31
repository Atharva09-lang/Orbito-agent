
import {
  createMessage,
  updateAssistantMessage,
  getConversationMessages,
  getRecentConversationMessages,
  markMessageFailed
} from "../repositories/message.repository.js";

import { runAgent } from "../services/agent.service.js";
import { extractAndSaveMemories } from "../services/memory.service.js";
import {
  getConversationSummary,
  updateConversationSummary
} from "../services/conversation-summary.service.js";
import {
  TOKEN_BUDGETS,
  trimMessagesToBudget
} from "../services/token-budget.service.js";

const HISTORY_MESSAGE_LIMIT = 50;

const SUPPORTED_PROVIDERS = ["groq", "nvidia", "gemini"];

function validateProvider(provider) {
  return (
    typeof provider === "string" &&
    SUPPORTED_PROVIDERS.includes(provider)
  );
}

function isTokenLimitError(error) {
  if (error?.status === 429 || error?.status === 413) {
    return true;
  }

  const details =
    `${error?.code ?? ""} ${error?.type ?? ""} ${error?.message ?? ""}`;

  return /rate_limit|context_length|request_too_large|tokens? per|token limit/i.test(
    details
  );
}

function startEventStream(res) {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");

  res.flushHeaders();
}

function sendStreamEvent(res, event, data) {
  res.write(
    `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
  );
}

function isStreamingRequest(req) {
  return req.headers.accept?.includes("text/event-stream") ?? false;
}

function selectHistory(history, summary) {
  const coversUntil = summary?.coversUntil
    ? new Date(summary.coversUntil).getTime()
    : null;

  const unsummarized =
    coversUntil === null
      ? history
      : history.filter(
          (message) =>
            new Date(message.created_at).getTime() > coversUntil
        );

  const { kept, dropped, usedTokens } = trimMessagesToBudget(
    unsummarized,
    TOKEN_BUDGETS.history
  );

  console.log(
    `[History] Sending ${kept.length} of ${history.length} messages ` +
      `(~${usedTokens} estimated tokens, budget ${TOKEN_BUDGETS.history}, ` +
      `summary: ${summary ? "yes" : "no"}, newly dropped: ${dropped.length})`
  );

  return { kept, dropped };
}

function getErrorResponse(error, fallbackMessage) {
  if (
    error?.code === "GROQ_NOT_CONFIGURED" ||
    error?.code === "NVIDIA_NOT_CONFIGURED" ||
    error?.code === "GEMINI_NOT_CONFIGURED"
  ) {
    return {
      status: 503,
      message: "AI service is not configured."
    };
  }

  if (isTokenLimitError(error)) {
    return {
      status: 429,
      message: "Token limit exceeded. Please try again later."
    };
  }

  return {
    status: error?.status >= 400 && error?.status < 600
      ? error.status
      : 500,
    message: fallbackMessage
  };
}

function handleStreamError(res, error, fallbackMessage) {
  const response = getErrorResponse(error, fallbackMessage);

  sendStreamEvent(res, "error", {
    success: false,
    message: response.message
  });

  return res.end();
}

export async function createMessageController(req, res) {
  let userMessage = null;
  let assistantMessage = null;

  try {
    const {
      content,
      role = "user",
      metadata = {},
      provider = "groq"
    } = req.body;

    const conversationId = req.params.conversationId;

    if (role !== "user") {
      return res.status(400).json({
        success: false,
        message: "Only user messages are allowed."
      });
    }

    if (typeof content !== "string" || !content.trim()) {
      return res.status(400).json({
        success: false,
        message: "Message content is required."
      });
    }

    if (!validateProvider(provider)) {
      return res.status(400).json({
        success: false,
        message: "Invalid AI provider selected."
      });
    }

    userMessage = await createMessage(
      req.user.id,
      conversationId,
      "user",
      content.trim(),
      metadata
    );

    if (!userMessage) {
      return res.status(404).json({
        success: false,
        message: "Conversation not found."
      });
    }

    await extractAndSaveMemories(
      req.user.id,
      content.trim(),
      userMessage.id,
      provider
    );

    const [history, summary] = await Promise.all([
      getRecentConversationMessages(
        req.user.id,
        conversationId,
        HISTORY_MESSAGE_LIMIT
      ),
      getConversationSummary(req.user.id, conversationId)
    ]);

    const { kept, dropped } = selectHistory(history, summary);

    const messages = kept.map(({ role, content }) => ({
      role,
      content
    }));

    const isStreaming = isStreamingRequest(req);

    if (isStreaming) {
      startEventStream(res);
    }

    const aiResponse = await runAgent(messages, {
      userId: req.user.id,
      conversationId,
      messageId: userMessage.id,
      historyMessageIds: kept.map((message) => message.id),
      conversationSummary: summary?.content ?? null,
      provider,
      ...(isStreaming && {
        onChunk: (chunk) => {
          sendStreamEvent(res, "chunk", {
            content: chunk
          });
        }
      })
    });

    assistantMessage = await createMessage(
      req.user.id,
      conversationId,
      "assistant",
      aiResponse.content,
      {
        usage: aiResponse.usage,
        finishReason: aiResponse.finishReason,
        provider
      }
    );

    if (!assistantMessage) {
      throw new Error("Assistant message could not be saved.");
    }

    if (isStreaming) {
      sendStreamEvent(res, "done", {
        success: true,
        data: {
          userMessage,
          assistantMessage
        }
      });

      res.end();
    } else {
      res.status(201).json({
        success: true,
        message: "AI response generated successfully.",
        data: {
          userMessage,
          assistantMessage
        }
      });
    }

    if (dropped.length >= TOKEN_BUDGETS.summaryMinMessages) {
      updateConversationSummary(
        req.user.id,
        conversationId,
        summary,
        dropped,
        provider
      ).catch((summaryError) => {
        console.error(
          "Summary update failed:",
          summaryError.message
        );
      });
    }

    return;

  } catch (error) {
    console.error("Message controller error:", error);

    if (userMessage && !assistantMessage) {
      try {
        await markMessageFailed(req.user.id, userMessage.id);
      } catch (markError) {
        console.error(
          "Failed to mark message as failed:",
          markError.message
        );
      }
    }

    if (res.headersSent) {
      return handleStreamError(
        res,
        error,
        "Failed to process message."
      );
    }

    const response = getErrorResponse(
      error,
      "Failed to process message."
    );

    return res.status(response.status).json({
      success: false,
      message: response.message
    });
  }
}

export async function getMessagesController(req, res) {
  try {
    const conversationId = req.params.conversationId;

    const messages = await getConversationMessages(
      req.user.id,
      conversationId
    );

    return res.status(200).json({
      success: true,
      data: messages
    });

  } catch (error) {
    console.error("Get messages error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch messages."
    });
  }
}

export async function regenerateMessageController(req, res) {
  try {
    const userId = req.user.id;
    const { conversationId, messageId } = req.params;
    const { provider: requestProvider } = req.body ?? {};

    const [history, summary] = await Promise.all([
      getRecentConversationMessages(
        userId,
        conversationId,
        HISTORY_MESSAGE_LIMIT
      ),
      getConversationSummary(userId, conversationId)
    ]);

    if (history.length < 2) {
      return res.status(404).json({
        success: false,
        message: "Message history not found."
      });
    }

    const assistantMessage = history[history.length - 1];
    const previousMessage = history[history.length - 2];

    if (
      assistantMessage.id !== messageId ||
      assistantMessage.role !== "assistant" ||
      previousMessage.role !== "user"
    ) {
      return res.status(400).json({
        success: false,
        message: "Only the latest assistant response can be regenerated."
      });
    }

    const provider =
      requestProvider ??
      assistantMessage.metadata?.provider ??
      "groq";

    if (!validateProvider(provider)) {
      return res.status(400).json({
        success: false,
        message: "Invalid AI provider selected."
      });
    }

    const originalUserMessage = previousMessage;
    const previousHistory = history.slice(0, -1);

    const { kept } = selectHistory(previousHistory, summary);

    const messages = [
      ...kept.filter(
        (message) => message.id !== originalUserMessage.id
      ),
      originalUserMessage
    ].map(({ role, content }) => ({
      role,
      content
    }));

    const isStreaming = isStreamingRequest(req);

    if (isStreaming) {
      startEventStream(res);
    }

    const aiResponse = await runAgent(messages, {
      userId,
      conversationId,
      messageId: originalUserMessage.id,
      historyMessageIds: kept.map((message) => message.id),
      conversationSummary: summary?.content ?? null,
      provider,
      ...(isStreaming && {
        onChunk: (chunk) => {
          sendStreamEvent(res, "chunk", {
            content: chunk
          });
        }
      })
    });

    const updatedMessage = await updateAssistantMessage(
      userId,
      conversationId,
      messageId,
      aiResponse.content,
      {
        usage: aiResponse.usage,
        finishReason: aiResponse.finishReason,
        provider
      }
    );

    if (!updatedMessage) {
      if (isStreaming) {
        sendStreamEvent(res, "error", {
          success: false,
          message: "Assistant message could not be updated."
        });

        return res.end();
      }

      return res.status(404).json({
        success: false,
        message: "Assistant message could not be updated."
      });
    }

    if (isStreaming) {
      sendStreamEvent(res, "done", {
        success: true,
        data: {
          assistantMessage: updatedMessage
        }
      });

      return res.end();
    }

    return res.status(200).json({
      success: true,
      message: "AI response regenerated successfully.",
      data: {
        assistantMessage: updatedMessage
      }
    });

  } catch (error) {
    console.error("Regenerate message error:", error);

    if (res.headersSent) {
      return handleStreamError(
        res,
        error,
        "Failed to regenerate response."
      );
    }

    const response = getErrorResponse(
      error,
      "Failed to regenerate response."
    );

    return res.status(response.status).json({
      success: false,
      message: response.message
    });
  }
}

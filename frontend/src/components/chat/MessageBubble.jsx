
import { useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'

function MessageBubble({
  message,
  onRegenerate,
  isRegenerating = false,
}) {
  const isUser = message.role === 'user'
  const [copied, setCopied] = useState(false)

  const formattedTime = message.created_at
    ? new Date(message.created_at).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
      })
    : ''

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(message.content || '')
      setCopied(true)
    } catch {
      setCopied(false)
    }
  }

  return (
    <div className={`message-row ${isUser ? 'user-row' : 'assistant-row'}`}>
      {!isUser && <div className="message-avatar">M</div>}

      <div className="message-content-wrapper">
        <div className={`message-bubble ${isUser ? 'user-bubble' : 'assistant-bubble'}`}>
          <ReactMarkdown remarkPlugins={[remarkGfm]}>
            {message.content || ''}
          </ReactMarkdown>
        </div>

        <div className={`message-meta ${isUser ? 'user-meta' : 'assistant-meta'}`}>
          {formattedTime && (
            <span className="message-timestamp">{formattedTime}</span>
          )}

          {!isUser && (
            <>
              <button
                className="message-copy-button"
                onClick={handleCopy}
                title="Copy response"
                type="button"
              >
                {copied ? '✓' : '⧉'}
              </button>

              {onRegenerate && (
                <button
                  className="message-regenerate-button"
                  onClick={() => onRegenerate(message.id)}
                  disabled={isRegenerating}
                  title="Regenerate response"
                  type="button"
                >
                  ⟳
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  )
}

export default MessageBubble

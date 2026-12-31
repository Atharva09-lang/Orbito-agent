
import { useState } from 'react'
import ReminderForm from '../reminders/ReminderForm'

function ChatInput({
  value,
  onChange,
  onSend,
  onReminderCreated,
  selectedProvider = 'groq',
  onProviderChange,
  disabled = false,
}) {
  const [showReminderForm, setShowReminderForm] = useState(false)

  const providers = [
    { value: 'groq', label: 'Groq' },
    { value: 'nvidia', label: 'NVIDIA' },
    { value: 'gemini', label: 'Gemini' },
  ]

  const handleKeyDown = (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      onSend()
    }
  }

  return (
    <>
      <div className="input-container">
        <textarea
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="Message Orbito..."
          rows="1"
          disabled={disabled}
        />

        <div className="chat-controls">
          <select
            className="provider-select"
            value={selectedProvider}
            onChange={(event) => onProviderChange(event.target.value)}
            disabled={disabled}
            aria-label="Select AI provider"
            title="Select AI provider"
          >
            {providers.map((provider) => (
              <option key={provider.value} value={provider.value}>
                {provider.label}
              </option>
            ))}
          </select>

          <button
            type="button"
            className="reminder-btn"
            onClick={() => setShowReminderForm(true)}
            disabled={disabled}
            title="Set a reminder"
            aria-label="Set a reminder"
          >
            ⏰
          </button>

          <button
            type="button"
            className="send-btn"
            onClick={onSend}
            disabled={disabled || !value.trim()}
            aria-label="Send message"
          >
            ↑
          </button>
        </div>
      </div>

      {showReminderForm && (
        <div className="reminder-modal-overlay">
          <ReminderForm
            onClose={() => setShowReminderForm(false)}
            onCreated={onReminderCreated}
          />
        </div>
      )}
    </>
  )
}

export default ChatInput

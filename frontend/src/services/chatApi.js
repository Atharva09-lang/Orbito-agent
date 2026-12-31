import { getApiToken } from './authClient'

const API_BASE_URL =
  import.meta.env.VITE_API_BASE_URL || 'http://localhost:5000/api'

const NETWORK_RETRIES = 4
const NETWORK_RETRY_DELAY_MS = 1000

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function apiRequest(endpoint, options = {}) {
  const method = (options.method || 'GET').toUpperCase()
  const canRetryNetworkError = method === 'GET'

  for (let attempt = 1; ; attempt++) {
    const token = await getApiToken()

    let response

    try {
      response = await fetch(`${API_BASE_URL}${endpoint}`, {
        ...options,
        headers: {
          'Content-Type': 'application/json',
          ...options.headers,
          Authorization: `Bearer ${token}`,
        },
      })
    } catch {
      if (canRetryNetworkError && attempt < NETWORK_RETRIES) {
        await wait(NETWORK_RETRY_DELAY_MS * attempt)
        continue
      }

      const error = new Error('Unable to connect to the server.')
      error.code = 'NETWORK_ERROR'
      throw error
    }

    const data = await response.json().catch(() => null)

    if (!response.ok) {
      if (response.status === 401 && attempt === 1) {
        await wait(1500)
        continue
      }

      const error = new Error(
        data?.message ||
          data?.error ||
          `Request failed (${response.status})`
      )

      error.status = response.status
      error.code = data?.code

      throw error
    }

    return data
  }
}

async function streamRequest(endpoint, options = {}, onChunk) {
  let response

  for (let attempt = 1; ; attempt++) {
    const token = await getApiToken()

    try {
      response = await fetch(`${API_BASE_URL}${endpoint}`, {
        ...options,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          ...options.headers,
          Authorization: `Bearer ${token}`,
        },
      })
    } catch {
      const error = new Error('Unable to connect to the server.')
      error.code = 'NETWORK_ERROR'
      throw error
    }

    if (!response.ok) {
      const data = await response.json().catch(() => null)

      if (response.status === 401 && attempt === 1) {
        await wait(1500)
        continue
      }

      const error = new Error(
        data?.message ||
          data?.error ||
          `Request failed (${response.status})`
      )

      error.status = response.status
      error.code = data?.code

      throw error
    }

    break
  }

  if (!response.body) {
    throw new Error('Streaming response body is unavailable.')
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()

  let buffer = ''
  let result = null

  const processEvent = (eventText) => {
    const lines = eventText.split(/\r?\n/)

    let eventName = 'message'
    const dataLines = []

    for (const line of lines) {
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim()
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trim())
      }
    }

    if (!dataLines.length) return

    let payload

    try {
      payload = JSON.parse(dataLines.join('\n'))
    } catch {
      throw new Error('Invalid streaming response received.')
    }

    if (eventName === 'error') {
      const error = new Error(
        payload.message ||
          'AI provider failed to generate a response.'
      )

      error.code = payload.code
      throw error
    }

    if (eventName === 'chunk') {
      if (typeof payload.content === 'string') {
        onChunk?.(payload.content)
      }

      return
    }

    if (eventName === 'done') {
      if (!payload.success) {
        throw new Error(
          payload.message || 'AI response generation failed.'
        )
      }

      result = payload.data
    }
  }

  try {
    while (true) {
      const { value, done } = await reader.read()

      if (done) break

      buffer += decoder.decode(value, { stream: true })

      const events = buffer.split(/\r?\n\r?\n/)

      buffer = events.pop() || ''

      for (const event of events) {
        processEvent(event)
      }
    }

    buffer += decoder.decode()

    if (buffer.trim()) {
      processEvent(buffer)
    }
  } finally {
    reader.releaseLock()
  }

  if (!result) {
    throw new Error(
      'The server did not send a completed AI response.'
    )
  }

  return {
    data: result,
  }
}



export const getConversations = () =>
  apiRequest('/conversations')

export const createConversation = (title) =>
  apiRequest('/conversations', {
    method: 'POST',
    body: JSON.stringify({ title }),
  })

export const getMessages = (conversationId) =>
  apiRequest(`/messages/${conversationId}`)

export const deleteConversation = (conversationId) =>
  apiRequest(`/conversations/${conversationId}`, {
    method: 'DELETE',
  })



export const sendMessageToBackend = (
  conversationId,
  content,
  provider = 'groq'
) =>
  apiRequest(`/messages/${conversationId}`, {
    method: 'POST',
    body: JSON.stringify({
      content,
      role: 'user',
      metadata: {},
      provider,
    }),
  })

export const regenerateMessageOnBackend = (
  conversationId,
  messageId,
  provider = 'groq'
) =>
  apiRequest(
    `/messages/${conversationId}/${messageId}/regenerate`,
    {
      method: 'POST',
      body: JSON.stringify({ provider }),
    }
  )



export const sendMessageToBackendStream = (
  conversationId,
  content,
  onChunk,
  provider = 'groq'
) =>
  streamRequest(
    `/messages/${conversationId}`,
    {
      method: 'POST',
      body: JSON.stringify({
        content,
        role: 'user',
        metadata: {},
        provider,
      }),
    },
    onChunk
  )

export const regenerateMessageOnBackendStream = (
  conversationId,
  messageId,
  onChunk,
  provider = 'groq'
) =>
  streamRequest(
    `/messages/${conversationId}/${messageId}/regenerate`,
    {
      method: 'POST',
      body: JSON.stringify({ provider }),
    },
    onChunk
  )



export { apiRequest, streamRequest }

export default apiRequest
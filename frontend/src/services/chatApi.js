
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

      const error = new Error(
        'Unable to reach the server. Please try again in a moment.'
      )

      error.code = 'NETWORK_ERROR'
      throw error
    }

    const data = await response.json().catch(() => null)

    if (!response.ok) {
      if (response.status === 401 && attempt === 1) {
        await wait(1500)
        continue
      }

      throw new Error(
        data?.message || data?.error || 'Something went wrong.'
      )
    }

    return data
  }
}


function parseSSEFrame(frame, onChunk) {
  let event = 'message'
  const dataLines = []

  for (const line of frame.split('\n')) {
    if (line.startsWith('event:')) {
      event = line.slice(6).trim()
    } else if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trimStart())
    }
  }

  if (dataLines.length === 0) {
    return null
  }

  let payload

  try {
    payload = JSON.parse(dataLines.join('\n'))
  } catch {
    throw new Error('Invalid streaming response from server.')
  }

  if (event === 'chunk') {
    if (payload.content) {
      onChunk(payload.content)
    }

    return null
  }

  if (event === 'error') {
    throw new Error(payload.message || 'Streaming request failed.')
  }

  if (event === 'done') {
    return payload
  }

  return null
}


async function readEventStream(response, onChunk) {
  if (!response.body) {
    throw new Error('Streaming is not supported by this response.')
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()

  let buffer = ''

  try {
    while (true) {
      const { value, done } = await reader.read()

      if (done) {
        break
      }

      buffer += decoder.decode(value, { stream: true })
      buffer = buffer.replace(/\r\n/g, '\n')

      let boundary

      while ((boundary = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)

        const result = parseSSEFrame(frame, onChunk)

        if (result) {
          return result
        }
      }
    }

    buffer += decoder.decode()
    buffer = buffer.replace(/\r\n/g, '\n')

    if (buffer.trim()) {
      const result = parseSSEFrame(buffer, onChunk)

      if (result) {
        return result
      }
    }

    throw new Error('Stream ended before completion.')
  } finally {
    reader.releaseLock()
  }
}

async function streamRequest(endpoint, options, onChunk) {
  for (let attempt = 1; ; attempt++) {
    const token = await getApiToken()

    let response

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
      const error = new Error(
        'Unable to reach the server. Please try again in a moment.'
      )

      error.code = 'NETWORK_ERROR'
      throw error
    }

    if (!response.ok) {
      const data = await response.json().catch(() => null)

      if (response.status === 401 && attempt === 1) {
        await wait(1500)
        continue
      }

      throw new Error(
        data?.message || data?.error || 'Something went wrong.'
      )
    }

    return readEventStream(response, onChunk)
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

export const sendMessageToBackend = (conversationId, content) =>
  apiRequest(`/messages/${conversationId}`, {
    method: 'POST',
    body: JSON.stringify({
      content,
      role: 'user',
      metadata: {},
    }),
  })


export const sendMessageToBackendStream = (
  conversationId,
  content,
  onChunk
) =>
  streamRequest(
    `/messages/${conversationId}`,
    {
      method: 'POST',
      body: JSON.stringify({
        content,
        role: 'user',
        metadata: {},
      }),
    },
    onChunk
  )

export const regenerateMessageOnBackend = (
  conversationId,
  messageId
) =>
  apiRequest(
    `/messages/${conversationId}/${messageId}/regenerate`,
    {
      method: 'POST',
    }
  )


export const regenerateMessageOnBackendStream = (
  conversationId,
  messageId,
  onChunk
) =>
  streamRequest(
    `/messages/${conversationId}/${messageId}/regenerate`,
    {
      method: 'POST',
    },
    onChunk
  )

export const deleteConversation = (conversationId) =>
  apiRequest(`/conversations/${conversationId}`, {
    method: 'DELETE',
  })

export default apiRequest

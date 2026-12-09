
import { useEffect, useState } from 'react'
import {
  getConversations,
  createConversation,
  getMessages,
  sendMessageToBackend,
  regenerateMessageOnBackend,
  deleteConversation as deleteConversationRequest,
} from '../services/chatApi'

function useChat() {
  const [conversations, setConversations] = useState([])
  const [activeConversationId, setActiveConversationId] = useState(null)
  const [messages, setMessages] = useState([])
  const [input, setInput] = useState('')
  const [isTyping, setIsTyping] = useState(false)
  const [error, setError] = useState('')
  const [connectionStatus, setConnectionStatus] = useState('checking')

  useEffect(() => {
    const loadConversations = async () => {
      try {
        const result = await getConversations()
        setConversations(result.conversations || [])
        setConnectionStatus('connected')
      } catch (err) {
        setError(err.message)
        setConnectionStatus(
          err.code === 'NETWORK_ERROR' ? 'offline' : 'connected'
        )
      }
    }

    loadConversations()
  }, [])

  const createNewChat = () => {
    if (isTyping) return
    setActiveConversationId(null)
    setMessages([])
    setInput('')
    setError('')
  }

  const selectConversation = async (conversationId) => {
    if (isTyping) return

    setActiveConversationId(conversationId)
    setMessages([])
    setInput('')
    setError('')

    try {
      const result = await getMessages(conversationId)
      setMessages(result.data || [])
      setConnectionStatus('connected')
    } catch (err) {
      setError(err.message)
      setConnectionStatus(
        err.code === 'NETWORK_ERROR' ? 'offline' : 'connected'
      )
    }
  }

  const deleteConversation = async (conversationId) => {
    if (isTyping) return

    setError('')

    try {
      await deleteConversationRequest(conversationId)
      setConnectionStatus('connected')

      setConversations((previous) =>
        previous.filter((conversation) => conversation.id !== conversationId)
      )

      if (activeConversationId === conversationId) {
        setActiveConversationId(null)
        setMessages([])
        setInput('')
      }
    } catch (err) {
      setError(err.message || 'Failed to delete conversation.')
      setConnectionStatus(
        err.code === 'NETWORK_ERROR' ? 'offline' : 'connected'
      )
    }
  }

  const sendMessage = async () => {
    const content = input.trim()

    if (!content || isTyping) return

    setInput('')
    setError('')
    setIsTyping(true)

    const temporaryMessage = {
      id: crypto.randomUUID(),
      role: 'user',
      content,
      created_at: new Date().toISOString(),
    }

    setMessages((previous) => [...previous, temporaryMessage])

    try {
      let conversationId = activeConversationId

      if (!conversationId) {
        const result = await createConversation(content.slice(0, 100))
        const conversation = result.conversation

        conversationId = conversation?.id || conversation?.conversation_id

        if (!conversationId) {
          throw new Error('Conversation ID was not returned by the server.')
        }

        setActiveConversationId(conversationId)
        setConversations((previous) => [conversation, ...previous])
      }

      const result = await sendMessageToBackend(conversationId, content)

      const userMessage = result.data?.userMessage
      const assistantMessage = result.data?.assistantMessage

      if (!assistantMessage) {
        throw new Error('The server did not return an AI response.')
      }

      setConnectionStatus('connected')

      setMessages((previous) => [
        ...previous.filter((message) => message.id !== temporaryMessage.id),
        userMessage || temporaryMessage,
        assistantMessage,
      ])
    } catch (err) {
      setError(err.message || 'Failed to send message.')
      setConnectionStatus(
        err.code === 'NETWORK_ERROR' ? 'offline' : 'connected'
      )
    } finally {
      setIsTyping(false)
    }
  }


  const regenerateMessage = async (messageId) => {
  if (isTyping || !activeConversationId) return

  setError('')
  setIsTyping(true)

  try {
    const result = await regenerateMessageOnBackend(
      activeConversationId,
      messageId
    )

    const updatedMessage = result.data?.assistantMessage

    if (!updatedMessage) {
      throw new Error('The server did not return the regenerated response.')
    }

    setMessages((previous) =>
      previous.map((message) =>
        message.id === updatedMessage.id
          ? updatedMessage
          : message
      )
    )

    setConnectionStatus('connected')
  } catch (err) {
    setError(err.message || 'Failed to regenerate response.')
    setConnectionStatus(
      err.code === 'NETWORK_ERROR' ? 'offline' : 'connected'
    )
  } finally {
    setIsTyping(false)
  }
}
  return {
    connectionStatus,
    conversations,
    setConversations,
    activeConversationId,
    messages,
    input,
    setInput,
    isTyping,
    setIsTyping,
    error,
    createNewChat,
    selectConversation,
    deleteConversation,
    sendMessage,
    regenerateMessage,
  }
}

export default useChat

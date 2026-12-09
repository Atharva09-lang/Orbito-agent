
import pool from "../config/database.js";
import { extractKeywords } from "../utils/keywords.js";

// Save a new message
export async function createMessage(
  userId,
  conversationId,
  role,
  content,
  metadata = {}
) {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const query = `
      INSERT INTO messages (
        conversation_id,
        role,
        content,
        metadata
      )
      SELECT c.id, $3, $4, $5
      FROM conversations c
      WHERE c.user_id = $1 AND c.id = $2
      RETURNING id, conversation_id, role, content, metadata, created_at
    `;

    const { rows } = await client.query(query, [
      userId,
      conversationId,
      role,
      content,
      metadata
    ]);

    if (rows.length === 0) {
      await client.query("ROLLBACK");
      return null;
    }

    await client.query(
      `UPDATE conversations
       SET updated_at = NOW()
       WHERE id = $1 AND user_id = $2`,
      [conversationId, userId]
    );

    await client.query("COMMIT");

    return rows[0];
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      console.error("Transaction rollback failed:", rollbackError.message);
    }

    throw error;
  } finally {
    client.release();
  }
}

//reGenerate a message

export async function updateAssistantMessage(
  userId,
  conversationId,
  messageId,
  content,
  metadata = {}
) {
   const result = await pool.query(
    `UPDATE messages AS m
    SET content = $1,
        metadata = $2
    FROM conversations AS c
    WHERE m.conversation_id = c.id
      AND c.id = $3
      AND c.user_id = $4
      AND m.id = $5
      AND m.role = 'assistant'
      AND NOT EXISTS (
  SELECT 1
  FROM messages AS newer
  WHERE newer.conversation_id = m.conversation_id
    AND newer.created_at > m.created_at
    AND COALESCE(newer.metadata->>'type', '') <> 'summary'
)
    RETURNING m.id, m.conversation_id, m.role,
              m.content, m.metadata, m.created_at`,
    [content, metadata, conversationId, userId, messageId]
  )

   if(result.rows.length === 0) {
     return null
   }

   await pool.query(
    `UPDATE conversations
     SET updated_at = NOW()
     WHERE id = $1 AND user_id = $2`,
    [conversationId, userId]
  )

  return result.rows[0]
}

// Get conversation history
export async function getConversationMessages(
  userId,
  conversationId,
  limit = 50,
  offset = 0
) {
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    !Number.isInteger(offset) ||
    offset < 0
  ) {
    throw new Error("Invalid pagination values");
  }

  const query = `
    SELECT
      m.id,
      m.role,
      m.content,
      m.metadata,
      m.created_at
    FROM messages m
    INNER JOIN conversations c
      ON c.id = m.conversation_id
    WHERE c.id = $1 AND c.user_id = $2
      AND COALESCE(m.metadata->>'type', '') <> 'summary'
    ORDER BY m.created_at ASC
    LIMIT $3 OFFSET $4
  `;

  const { rows } = await pool.query(query, [
    conversationId,
    userId,
    limit,
    offset
  ]);

  return rows;
}


// Get messages across all conversations for a date range
export async function getUserMessagesByDate(
  userId,
  startDate,
  endDate,
  limit = 100,
  options = {}
) {
  const start = new Date(startDate);
  const end = new Date(endDate);

  if (
    !startDate ||
    !endDate ||
    !Number.isFinite(start.getTime()) ||
    !Number.isFinite(end.getTime()) ||
    start >= end
  ) {
    throw new Error("Invalid date range");
  }

  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw new Error("Invalid result limit");
  }

  const query = `
    SELECT
      m.id,
      m.conversation_id,
      c.title AS conversation_title,
      m.role,
      m.content,
      m.metadata,
      m.created_at
    FROM messages m
    INNER JOIN conversations c
      ON c.id = m.conversation_id
    WHERE c.user_id = $1
      AND m.created_at >= $2::timestamptz
      AND m.created_at < $3::timestamptz
      AND ($5::uuid IS NULL OR m.conversation_id <> $5::uuid)
      AND COALESCE(m.metadata->>'status', '') <> 'failed'
      AND COALESCE(m.metadata->>'type', '') <> 'summary'
    ORDER BY m.created_at ASC
    LIMIT $4
  `;

  const { rows } = await pool.query(query, [
    userId,
    startDate,
    endDate,
    limit,
    options.excludeConversationId ?? null
  ]);

  return rows;
}


// Search messages across all conversations by relevant keywords
export async function getUserMessagesByTopic(
  userId,
  searchQuery,
  limit = 30,
  options = {}
) {
  if (
    typeof searchQuery !== "string" ||
    !searchQuery.trim()
  ) {
    throw new Error("A valid search query is required");
  }

  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error("Invalid result limit");
  }

  const keywords = extractKeywords(searchQuery);

  if (keywords.length === 0) {
    throw new Error("No meaningful search keywords found");
  }

  const query = `
    SELECT
      m.id,
      m.conversation_id,
      c.title AS conversation_title,
      m.role,
      m.content,
      m.metadata,
      m.created_at,
      (
        SELECT COUNT(*)
        FROM unnest($2::text[]) AS k(word)
        WHERE (
          ' ' || regexp_replace(
            lower(m.content),
            '[^a-z0-9]+',
            ' ',
            'g'
          ) || ' '
        ) LIKE '% ' || k.word || ' %'
      ) AS match_count

    FROM messages m
    INNER JOIN conversations c
      ON c.id = m.conversation_id

    WHERE c.user_id = $1
      AND ($4::uuid IS NULL OR m.conversation_id <> $4::uuid)
      AND COALESCE(m.metadata->>'status', '') <> 'failed'
      AND COALESCE(m.metadata->>'type', '') <> 'summary'
      AND EXISTS (
        SELECT 1
        FROM unnest($2::text[]) AS k(word)
        WHERE (
          ' ' || regexp_replace(
            lower(m.content),
            '[^a-z0-9]+',
            ' ',
            'g'
          ) || ' '
        ) LIKE '% ' || k.word || ' %'
      )

    ORDER BY match_count DESC, m.created_at DESC
    LIMIT $3
  `;

  const { rows } = await pool.query(query, [
    userId,
    keywords,
    limit,
    options.excludeConversationId ?? null
  ]);

  return rows;
}


export async function getRecentConversationMessages(
  userId,
  conversationId,
  limit = 50
) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error("Invalid result limit");
  }

  const query = `
    SELECT id, role, content, metadata, created_at
    FROM (
      SELECT
        m.id,
        m.role,
        m.content,
        m.metadata,
        m.created_at
      FROM messages m
      INNER JOIN conversations c
        ON c.id = m.conversation_id
      WHERE c.id = $1
        AND c.user_id = $2
        AND COALESCE(m.metadata->>'status', '') <> 'failed'
        AND COALESCE(m.metadata->>'type', '') <> 'summary'
      ORDER BY m.created_at DESC
      LIMIT $3
    ) recent
    ORDER BY created_at ASC
  `;

  const { rows } = await pool.query(query, [
    conversationId,
    userId,
    limit
  ]);

  return rows;
}


export async function markMessageFailed(userId, messageId) {
  const query = `
    UPDATE messages m
    SET metadata = m.metadata || '{"status": "failed"}'::jsonb
    FROM conversations c
    WHERE m.id = $2
      AND c.id = m.conversation_id
      AND c.user_id = $1
    RETURNING m.id
  `;

  const { rows } = await pool.query(query, [userId, messageId]);

  return rows.length > 0;
}


export async function getLatestConversationSummary(userId, conversationId) {
  const query = `
    SELECT m.id, m.content, m.metadata, m.created_at
    FROM messages m
    INNER JOIN conversations c
      ON c.id = m.conversation_id
    WHERE c.id = $1
      AND c.user_id = $2
      AND m.role = 'system'
      AND m.metadata->>'type' = 'summary'
    ORDER BY m.created_at DESC
    LIMIT 1
  `;

  const { rows } = await pool.query(query, [conversationId, userId]);

  return rows[0] || null;
}

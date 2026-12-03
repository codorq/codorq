import { GLOBAL_TOPICS, channelAttentionPriority, isMessageRelevantToAgent, parseAudienceMetadata } from '../channel/namespace.js'
import type { ChannelAttentionItem } from '../core/workspace-view-types.js'

// A read-only reminder, not an unread count: channel_read has no durable read watermark.
// Do not call workspaceMyWork here: its check-in/ACK/wake bookkeeping is not a history read.
export function taskActivityAttention(
  workspaceId: string,
  agentId: string,
  roles: string[],
  read: (topic: string, limit: number) => ChannelAttentionItem[],
  now = Date.now()
) {
  const topics = new Set([
    `workspace/${workspaceId}/human`,
    `workspace/${workspaceId}/tasks`,
    `workspace/${workspaceId}/instructions`,
    `workspace/${workspaceId}/lead`,
    `workspace/${workspaceId}/agent/${agentId}`,
    ...roles.map(role => `workspace/${workspaceId}/role/${role}`),
    ...GLOBAL_TOPICS
  ])
  const threshold = new Date(now - 24 * 60 * 60 * 1000).toISOString()
  const ranked: Array<{ topic: string; priority: number; timestamp: string }> = []
  for (const topic of topics) {
    // Match the existing per-topic attention window; coalesce repeated posts to one topic.
    const relevant = read(topic, 20).filter(row => {
      const audience = parseAudienceMetadata(row.metadata)
      return row.metadata?.type === 'instruction' && (row.timestamp || '') > threshold &&
        isMessageRelevantToAgent(audience, agentId, roles)
    }).sort((left, right) =>
      channelAttentionPriority(topic, parseAudienceMetadata(left.metadata), left.metadata) -
      channelAttentionPriority(topic, parseAudienceMetadata(right.metadata), right.metadata) ||
      String(right.timestamp || '').localeCompare(String(left.timestamp || '')))
    const row = relevant[0]
    if (row) ranked.push({ topic, timestamp: row.timestamp || '', priority: channelAttentionPriority(topic, parseAudienceMetadata(row.metadata), row.metadata) })
  }
  ranked.sort((a, b) => a.priority - b.priority || b.timestamp.localeCompare(a.timestamp))
  if (!ranked.length) return undefined
  const boundedTopics = ranked.filter(row => Buffer.byteLength(JSON.stringify(row.topic)) <= 240).slice(0, 3)
  // Never echo message text, sender or arbitrary metadata. The fixed hint adds under 2 KiB.
  return {
    readRequired: true,
    instruction: 'At the next safe boundary, read workspace_my_work.inbox and channel_read before continuing. Checkpoint source work before applying an authorized priority change; running admitted work must honor its stop/completion/closure contract. Priority is not execution permission.',
    topics: boundedTopics.map(row => row.topic),
    truncated: ranked.length > boundedTopics.length,
    acknowledgement: 'none'
  }
}

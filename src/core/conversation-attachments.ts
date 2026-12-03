import { constants, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import type { TranscriptImageReference } from './conversation-log.js'
import type { StorageAdapter } from '../db/adapter.js'
import { conversationContentParts } from './conversation-image-references.js'

export const MAX_CONVERSATION_IMAGE_BYTES = 8 * 1024 * 1024
export const MAX_CONVERSATION_IMAGES = 8
const MAX_PIXELS = 40_000_000
const OPAQUE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
export interface AttachmentSourceRoot { root: string; basename?: RegExp }
export interface ConversationAttachmentDeps {
  getAdapter(): StorageAdapter
  dataDir?: string
  namespace?: string
  attachmentSourceRoots?: AttachmentSourceRoot[]
}
export interface ConversationAttachmentView {
  ordinal: number
  status: 'available' | 'unavailable'
  id?: string
  url?: string
}

/** Only bounded native clipboard locations, never arbitrary transcript paths or directory scans. */
export function conversationAttachmentSourceRoots(transcriptPath: string): AttachmentSourceRoot[] {
  return [
    { root: join(dirname(resolve(transcriptPath)), 'attachments') },
    { root: join(dirname(resolve(transcriptPath)), 'images') },
    { root: tmpdir(), basename: /^codex-clipboard-[A-Za-z0-9_-]+\.(?:png|jpe?g|gif)$/i }
  ]
}

async function query(adapter: StorageAdapter, sql: string, params: unknown[] = []): Promise<any[]> {
  if (adapter.engine === 'postgres') {
    let index = 0
    return (await adapter.requirePostgres().query(sql.replace(/\?/g, () => `$${++index}`), params)).rows
  }
  return adapter.requireSqlite().prepare(sql).all(...params as any[])
}
async function execute(adapter: StorageAdapter, sql: string, params: unknown[]): Promise<number> {
  if (adapter.engine === 'postgres') {
    let index = 0
    return (await adapter.requirePostgres().query(sql.replace(/\?/g, () => `$${++index}`), params)).rowCount ?? 0
  }
  return adapter.requireSqlite().prepare(sql).run(...params as any[]).changes
}

export function inspectConversationImage(bytes: Buffer): { mime: string; width: number; height: number } | undefined {
  let mime = ''
  let width = 0
  let height = 0
  if (bytes.length > MAX_CONVERSATION_IMAGE_BYTES) return undefined
  if (bytes.length >= 45 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) && bytes.toString('ascii', 12, 16) === 'IHDR') {
    mime = 'image/png'; width = bytes.readUInt32BE(16); height = bytes.readUInt32BE(20)
    let offset = 8
    let ended = false
    while (offset + 12 <= bytes.length) {
      const size = bytes.readUInt32BE(offset)
      if (size > bytes.length - offset - 12) return undefined
      const kind = bytes.toString('ascii', offset + 4, offset + 8)
      offset += size + 12
      if (kind === 'IEND') { ended = size === 0 && offset === bytes.length; break }
    }
    if (!ended) return undefined
  } else if (bytes.length >= 14 && /^(GIF87a|GIF89a)$/.test(bytes.toString('ascii', 0, 6)) && bytes.at(-1) === 0x3b) {
    mime = 'image/gif'; width = bytes.readUInt16LE(6); height = bytes.readUInt16LE(8)
  } else if (bytes.length >= 12 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9) {
    let offset = 2
    while (offset + 4 < bytes.length) {
      if (bytes[offset] !== 0xff) return undefined
      const marker = bytes[offset + 1]
      if (marker === 0xda || marker === 0xd9) break
      if (marker === 0xff) { offset++; continue }
      const size = bytes.readUInt16BE(offset + 2)
      if (size < 2 || offset + 2 + size > bytes.length) return undefined
      if ([0xc0, 0xc1, 0xc2].includes(marker) && size >= 8) {
        mime = 'image/jpeg'; height = bytes.readUInt16BE(offset + 5); width = bytes.readUInt16BE(offset + 7); break
      }
      offset += size + 2
    }
  }
  return mime && width > 0 && height > 0 && width * height <= MAX_PIXELS ? { mime, width, height } : undefined
}

function noSymlinkPath(path: string): boolean {
  let cursor = resolve(path)
  while (true) {
    if (lstatSync(cursor).isSymbolicLink()) return false
    const parent = dirname(cursor)
    if (parent === cursor) return true
    cursor = parent
  }
}
function readRaster(path: string): Buffer | undefined {
  let fd: number | undefined
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > MAX_CONVERSATION_IMAGE_BYTES || stat.size < 12) return undefined
    const buffer = Buffer.alloc(stat.size + 1)
    let length = 0
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, null)
      if (!count) break
      length += count
    }
    if (length !== stat.size || fstatSync(fd).size !== stat.size) return undefined
    const bytes = buffer.subarray(0, length)
    return inspectConversationImage(bytes) ? bytes : undefined
  } catch { return undefined }
  finally { if (fd !== undefined) closeSync(fd) }
}
export function normalizeOsPathAlias(path: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'darwin' ? path.replace(/^\/var\//, '/private/var/').replace(/^\/tmp\//, '/private/tmp/') : path
}
function trustedSource(path: string | undefined, roots: AttachmentSourceRoot[]): Buffer | undefined {
  if (!path || !isAbsolute(path) || /[\x00-\x1f\x7f]/.test(path) || path.split(/[\\/]/).includes('..')) return undefined
  try {
    const absolute = normalizeOsPathAlias(resolve(path))
    if (!noSymlinkPath(absolute)) return undefined
    const real = realpathSync(absolute)
    if (!roots.some(({ root, basename }) => {
      if (!existsSync(root)) return false
      const inside = relative(realpathSync(root), real)
      return inside !== '' && inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside) && (!basename || basename.test(inside))
    })) return undefined
    return readRaster(real)
  } catch { return undefined }
}
function storageDirectory(dataDir: string, create = false): string | undefined {
  try {
    // The OS's /tmp alias is normalized first; reject links below the owned data root.
    if (!create && !existsSync(dataDir)) return undefined
    if (create) mkdirSync(dataDir, { recursive: true, mode: 0o700 })
    const root = realpathSync(dataDir)
    const directory = join(root, 'conversation-attachments')
    if (existsSync(directory) && lstatSync(directory).isSymbolicLink()) return undefined
    if (!create && !existsSync(directory)) return undefined
    if (create && !existsSync(directory)) mkdirSync(directory, { mode: 0o700 })
    return directory
  } catch { return undefined }
}

export async function persistConversationAttachments(deps: ConversationAttachmentDeps, input: {
  workspaceId: string; lineageKey: string; sourceId: string; content: string; imageReferences?: TranscriptImageReference[]
}): Promise<void> {
  const parts = conversationContentParts(input.content).filter(part => part.kind === 'image').slice(0, MAX_CONVERSATION_IMAGES)
  if (parts.length === 0) return
  const adapter = deps.getAdapter()
  const [message] = await query(adapter, `SELECT m.id, m.content, w.namespace FROM conversation_messages m JOIN workspaces w ON w.id = m.workspace_id
    WHERE m.workspace_id = ? AND m.lineage_key = ? AND m.source_id = ? AND m.redaction_state = 'redacted'`, [input.workspaceId, input.lineageKey, input.sourceId])
  if (!message || message.content !== input.content || (deps.namespace && message.namespace !== deps.namespace)) return
  const directory = deps.dataDir ? storageDirectory(deps.dataDir, true) : undefined
  for (const part of parts) {
    const id = randomUUID()
    await execute(adapter, `INSERT INTO conversation_attachments (id, message_id, namespace, ordinal, status, created_at)
      VALUES (?, ?, ?, ?, 'unavailable', ?) ON CONFLICT (message_id, ordinal) DO NOTHING`, [id, message.id, message.namespace, part.sourceOrdinal, new Date().toISOString()])
    const [stored] = await query(adapter, 'SELECT id, status, sha256 FROM conversation_attachments WHERE message_id = ? AND ordinal = ?', [message.id, part.sourceOrdinal])
    if (!stored || !directory) continue
    if (stored.status === 'available') {
      const existing = await readConversationAttachment(deps, { id: stored.id, namespace: message.namespace, workspaceId: input.workspaceId, messageId: Number(message.id) })
      if (existing) continue
    }
    const ref = input.imageReferences?.find(ref => ref.ordinal === part.sourceOrdinal)
    // A pasted XML path, even with a clipboard-shaped basename, is not source provenance.
    let bytes: Buffer | undefined
    if (ref?.dataUrl && ref.dataUrl.length <= MAX_CONVERSATION_IMAGE_BYTES * 1.4 + 128) {
      const encoded = ref.dataUrl.match(/^data:(image\/(?:png|jpeg|gif));base64,([A-Za-z0-9+/]+={0,2})$/)
      if (encoded) {
        const decoded = Buffer.from(encoded[2], 'base64')
        if (inspectConversationImage(decoded)?.mime === encoded[1]) bytes = decoded
      }
    } else if (ref?.sourcePath) bytes = trustedSource(ref.sourcePath, deps.attachmentSourceRoots ?? [])
    if (!bytes) continue
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    // A missing blob may be restored from an exact trusted replay, never replaced with new bytes.
    if (stored.status === 'available' && stored.sha256 !== sha256) continue
    const image = inspectConversationImage(bytes)!
    const path = join(directory, stored.id)
    try {
      writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 })
    } catch {
      const existing = readRaster(path)
      if (!existing || !existing.equals(bytes)) continue
    }
    const changed = await execute(adapter, `UPDATE conversation_attachments SET status = 'available', mime = ?, bytes = ?, sha256 = ?
      WHERE id = ? AND EXISTS (SELECT 1 FROM conversation_messages m WHERE m.id = conversation_attachments.message_id AND m.redaction_state = 'redacted')`, [image.mime, bytes.length, sha256, stored.id])
    if (!changed) { try { unlinkSync(path) } catch { /* already removed */ } }
  }
}

export async function conversationAttachmentsForMessage(deps: ConversationAttachmentDeps, input: {
  namespace: string; workspaceId: string; messageId: number
}): Promise<ConversationAttachmentView[]> {
  const rows = await query(deps.getAdapter(), `SELECT a.id, a.ordinal, a.status FROM conversation_attachments a
    JOIN conversation_messages m ON m.id = a.message_id JOIN workspaces w ON w.id = m.workspace_id
    WHERE a.namespace = ? AND w.namespace = ? AND m.workspace_id = ? AND m.id = ? AND m.redaction_state = 'redacted'
    ORDER BY a.ordinal`, [input.namespace, input.namespace, input.workspaceId, input.messageId])
  return rows.map(row => ({ ordinal: Number(row.ordinal), status: row.status,
    ...(row.status === 'available' ? { id: row.id, url: `/api/conversation/attachments/${row.id}?${new URLSearchParams({ namespace: input.namespace, workspaceId: input.workspaceId, messageId: String(input.messageId) })}` } : {}) }))
}

export async function readConversationAttachment(deps: ConversationAttachmentDeps, input: {
  id: string; namespace: string; workspaceId: string; messageId: number
}): Promise<{ bytes: Buffer; mime: string } | undefined> {
  if (!OPAQUE_ID.test(input.id) || !deps.dataDir || !Number.isSafeInteger(input.messageId)) return undefined
  const [row] = await query(deps.getAdapter(), `SELECT a.mime, a.bytes, a.sha256 FROM conversation_attachments a
    JOIN conversation_messages m ON m.id = a.message_id JOIN workspaces w ON w.id = m.workspace_id
    WHERE a.id = ? AND a.namespace = ? AND w.namespace = ? AND m.workspace_id = ? AND m.id = ? AND m.redaction_state = 'redacted' AND a.status = 'available'`, [input.id, input.namespace, input.namespace, input.workspaceId, input.messageId])
  if (!row) return undefined
  const directory = storageDirectory(deps.dataDir)
  if (!directory) return undefined
  const path = join(directory, input.id)
  try { if (lstatSync(path).isSymbolicLink()) return undefined } catch { return undefined }
  const bytes = readRaster(path)
  if (!bytes || bytes.length !== Number(row.bytes) || createHash('sha256').update(bytes).digest('hex') !== row.sha256 || inspectConversationImage(bytes)?.mime !== row.mime) return undefined
  return { bytes, mime: row.mime }
}

/** Immediate cleanup after deletion; a grace period protects copies whose DB update is still in flight. */
export async function cleanupConversationAttachmentFiles(deps: ConversationAttachmentDeps, orphanGraceMs = 60_000): Promise<number> {
  if (!deps.dataDir) return 0
  const directory = storageDirectory(deps.dataDir)
  if (!directory) return 0
  const rows = await query(deps.getAdapter(), 'SELECT id FROM conversation_attachments')
  const retained = new Set(rows.map(row => row.id))
  let removed = 0
  for (const file of readdirSync(directory)) {
    if (!OPAQUE_ID.test(file) || retained.has(file)) continue
    const path = join(directory, file)
    try {
      const stat = lstatSync(path)
      if (Date.now() - stat.mtimeMs < orphanGraceMs) continue
      // Unlink a symlink itself; never follow it and never recursively traverse directories.
      if (stat.isFile() || stat.isSymbolicLink()) { unlinkSync(path); removed++ }
    } catch { /* concurrent deletion */ }
  }
  return removed
}

export async function conversationAttachmentIdsForMessages(adapter: StorageAdapter, messageIds: number[]): Promise<string[]> {
  if (messageIds.length === 0) return []
  const ids: string[] = []
  for (let offset = 0; offset < messageIds.length; offset += 200) {
    const batch = messageIds.slice(offset, offset + 200)
    const rows = await query(adapter, `SELECT id FROM conversation_attachments WHERE message_id IN (${batch.map(() => '?').join(',')})`, batch)
    ids.push(...rows.map(row => row.id))
  }
  return ids
}
export function removeConversationAttachmentFiles(deps: ConversationAttachmentDeps, ids: string[]): void {
  if (!deps.dataDir) return
  const directory = storageDirectory(deps.dataDir)
  if (!directory) return
  for (const id of ids) {
    if (!OPAQUE_ID.test(id)) continue
    try { unlinkSync(join(directory, id)) } catch { /* missing or already removed */ }
  }
}

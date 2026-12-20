// Integration test for dsh-session-cabinet host plugin, with a mock DSH host + sandbox HOME.
import { promises as fsp, existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { Readable } from 'node:stream'
import { createHash } from 'node:crypto'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'

const TEST = path.join(os.tmpdir(), 'dst-test')
const HOME = path.join(TEST, 'home')
const SESSIONS = path.join(HOME, 'sessions')
const CACHE = path.join(HOME, 'storages', 'session_projcache', 'sessions')
const WORK_A = path.join(TEST, 'work-a')
const WORK_B = path.join(TEST, 'work-b')
rmSync(TEST, { recursive: true, force: true })
mkdirSync(HOME, { recursive: true })
for (const d of [SESSIONS, CACHE, WORK_A, WORK_B, path.join(HOME, 'attachments', 'v1', 'objects'), path.join(HOME, 'rewind-snapshots')]) mkdirSync(d, { recursive: true })
process.env.DSH_HOME = HOME

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
const PNG_HASH = createHash('sha256').update(PNG).digest('hex')
mkdirSync(path.join(HOME, 'attachments', 'v1', 'objects', PNG_HASH.slice(0, 2)), { recursive: true })
writeFileSync(path.join(HOME, 'attachments', 'v1', 'objects', PNG_HASH.slice(0, 2), PNG_HASH), PNG)
const ATT_ID = 'sha256:' + PNG_HASH
const snapshotsById = new Map()

function encodeCwd(cwd) { return '--' + cwd.replace(/:/g, '').replace(/[\\/]/g, '-') + '--' }
function artifactPath(id, cwd) { return path.join(SESSIONS, encodeCwd(cwd), id, 'session.v4.jsonl.zstd') }

function writeSession({ id, cwd, title, parentSession, origin, delegationDepth = 0, text = 'hello world', withImage = false, withTools = false, legacyUser = false }) {
  const createdAt = Date.now() - 3600000
  const header = { type: 'session', version: 4, id, createdAt, cwd, isSeeded: false, delegationDepth }
  if (parentSession) header.parentSession = parentSession
  if (origin) header.origin = origin
  const events = []
  let seq = 0, now = Date.now()
  events.push({ type: 'turn/start', data: { turn: 1 }, seq: seq++, time: now })
  const userContent = [{ type: 'text', text }]
  if (withImage) userContent.push({ type: 'image', attachment: { attachmentId: ATT_ID, mediaType: 'image/png', width: 1, height: 1, bytes: PNG.length, name: 'dot.png' } })
  // Real DSH logs put the user message fields directly on data; the wrapped
  // { message } variant is kept behind legacyUser to test backwards compat.
  const userData = legacyUser
    ? { message: { id: 'u1', role: 'user', content: userContent }, source: { kind: 'user' } }
    : { id: 'u1', role: 'user', content: userContent, source: { kind: 'user' } }
  events.push({ type: 'user/message', data: userData, seq: seq++, time: now })
  events.push({ type: 'assistant/message', data: { turn: 1, step: 1, message: { id: 'a1', role: 'assistant', content: [{ type: 'reasoning', text: 'secret-thought' }, { type: 'text', text: 'answer for ' + title }], source: { kind: 'model', provider: 'x', model: 'y' } }, stream: [] }, seq: seq++, time: now })
  if (withTools) {
    events.push({ type: 'tool/call', data: { turn: 1, step: 1, callId: 'c1', name: 'demo_tool', arguments: '{"a":1}' }, seq: seq++, time: now })
    events.push({ type: 'tool/result', data: { turn: 1, step: 1, message: { id: 't1', role: 'tool', content: [{ type: 'text', text: 'tool-output-xyz' }], toolCallId: 'c1', isError: false }, meta: null }, seq: seq++, time: now })
  }
  events.push({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } }, seq: seq++, time: now })
  const lines = [JSON.stringify(header), ...events.map(e => JSON.stringify(e))].join('\n') + '\n'
  const fp = artifactPath(id, cwd)
  mkdirSync(path.dirname(fp), { recursive: true })
  writeFileSync(fp, zstdCompressSync(Buffer.from(lines, 'utf8')))
  writeFileSync(path.join(CACHE, id + '.json'), JSON.stringify({ version: 7, record: {
    identity: { formatVersion: 4, createdAt, cwd, isSeeded: false, inheritedEventCount: 0 },
    rows: { title: { ver: 1, seq: 0, val: title }, workingDirectory: { ver: 3, seq: 0, val: cwd }, sessionListMetadata: { val: { lastPromptAt: Date.now() } } },
  } }))
  mkdirSync(path.join(HOME, 'rewind-snapshots', id), { recursive: true })
  writeFileSync(path.join(HOME, 'rewind-snapshots', id, 'meta.json'), JSON.stringify({ id }))
  return fp
}

const ROOT = 'root-0000-aaaa', CHILD = 'child-0000-bbbb', GRAND = 'grand-0000-cccc'
const OTHER = 'other-0000-dddd'
const ROOT_ARCHIVED = 'arch-0000-eeee'
writeSession({ id: ROOT, cwd: WORK_A, title: '原始会话 root', text: '第一个问题', withImage: true, withTools: true })
writeSession({ id: CHILD, cwd: WORK_A, title: '子代理 one', parentSession: ROOT, origin: 'subagent', delegationDepth: 1, text: 'child task' })
writeSession({ id: GRAND, cwd: WORK_A, title: '孙代理 one', parentSession: CHILD, origin: 'subagent', delegationDepth: 2, text: 'grand task' })
writeSession({ id: OTHER, cwd: WORK_B, title: '另一个工作区的会话', text: 'other question with image', withImage: true })
writeSession({ id: ROOT_ARCHIVED, cwd: WORK_A, title: '已归档会话', text: 'archived text' })

async function scanSessions() {
  const out = []
  let projects = []
  try { projects = await fsp.readdir(SESSIONS, { withFileTypes: true }) } catch { return out }
  for (const p of projects) {
    if (!p.isDirectory()) continue
    let dirs = []
    try { dirs = await fsp.readdir(path.join(SESSIONS, p.name), { withFileTypes: true }) } catch { continue }
    for (const d of dirs) {
      if (!d.isDirectory()) continue
      const dir = path.join(SESSIONS, p.name, d.name)
      let names = []
      try { names = await fsp.readdir(dir) } catch { continue }
      const fn = names.find(n => n.startsWith('session.') && n.endsWith('.zstd'))
      if (!fn) continue
      const raw = zstdDecompressSync(await fsp.readFile(path.join(dir, fn))).toString('utf8')
      const header = JSON.parse(raw.split('\n')[0])
      out.push({ header, formatStatus: 'current', revision: 'rev-' + raw.length, eventCount: raw.split('\n').length - 1, sizeBytes: raw.length, location: { kind: 'jsonl', path: path.join(dir, fn) } })
    }
  }
  snapshotsById.clear()
  for (const s of out) snapshotsById.set(s.header.id, s)
  return out
}
await scanSessions()
const persistence = {
  async list() { return scanSessions() },
  async stat(id) { return (await scanSessions()).find(s => s.header.id === id) },
  locate(header) { return { kind: 'jsonl', path: artifactPath(header.id, header.cwd) } },
}

function makeWs(id, p, title) {
  return {
    id, path: p, title, record: { id, path: p, sessionIds: [] },
    // The real registry filters stored membership by the session's CURRENT cwd
    // (registry.sessionPaths override / header cwd), unlike record.sessionIds.
    get sessionIds() {
      return this.record.sessionIds.filter(sid => {
        const cwd = registry.sessionPaths.get(sid) || snapshotsById.get(sid)?.header.cwd || ''
        return path.resolve(cwd).toLowerCase() === path.resolve(p).toLowerCase()
      })
    },
    async attachSession(sid) {
      const snap = (await scanSessions()).find(s => s.header.id === sid)
      if (!snap) throw new Error('attachSession: no such session ' + sid)
      if (path.resolve(snap.header.cwd || '').toLowerCase() !== path.resolve(p).toLowerCase()) throw new Error('attachSession: cwd mismatch ' + snap.header.cwd + ' vs ' + p)
      if (!this.record.sessionIds.includes(sid)) this.record.sessionIds.push(sid)
    },
    async detachSession(sid) { this.record.sessionIds = this.record.sessionIds.filter(x => x !== sid) },
  }
}
const wsA = makeWs('ws-a', WORK_A, '工作区 A')
const wsB = makeWs('ws-b', WORK_B, '工作区 B')
wsA.record.sessionIds.push(ROOT, CHILD, GRAND, ROOT_ARCHIVED)
wsB.record.sessionIds.push(OTHER)
const registry = {
  list() { return [wsA, wsB] },
  sessionPaths: new Map(),
  archivedSessionIds: [ROOT_ARCHIVED],
  async archiveSession(id) { if (!this.archivedSessionIds.includes(id)) this.archivedSessionIds.push(id) },
  async unarchiveSession(id) { this.archivedSessionIds = this.archivedSessionIds.filter(x => x !== id) },
  async unpinSession() {},
  async enqueueOperation(fn) { return fn() },
}
const liveSessions = new Map()
const sessionsSvc = { get(id) { return liveSessions.get(id) }, list() { return [...liveSessions.values()] }, async flush() {} }
const agentsSvc = { store: new Map() }

const projectionCache = {
  requireTable() {
    return {
      get(id) { try { return JSON.parse(readFileSync(path.join(CACHE, id + '.json'), 'utf8')).record } catch { return undefined } },
      async put(id, rec) { writeFileSync(path.join(CACHE, id + '.json'), JSON.stringify({ version: 7, record: rec })) },
      async delete(id) { try { await fsp.rm(path.join(CACHE, id + '.json'), { force: true }) } catch {} },
    }
  },
}
let routeHandler = null
const ctx = {
  get(name) { return { sessionPersistence: persistence, workspaceRegistry: registry, sessions: sessionsSvc, agents: agentsSvc, webServer: { register(opts) { routeHandler = opts.handler; return () => {} } }, connection: undefined, sessionProjectionCache: projectionCache, dshHomePath: HOME }[name] },
  effect(fn) { return fn() },
  logger: { info() {}, warn(m) { console.log('[warn]', m) } },
  emit() {},
  waterfall() { return Promise.resolve([]) },
}

const mod = await import(new URL('../lib/index.js', import.meta.url).href)
mod.apply(ctx, { dataDir: path.join(HOME, 'session-toolkit') })
if (!routeHandler) throw new Error('route handler not registered')

async function call(route, body, peer = { principal: { kind: 'owner' } }) {
  const payload = body === undefined ? '' : JSON.stringify(body)
  const req = Readable.from(payload ? [Buffer.from(payload)] : [])
  req.url = '/session-toolkit/api' + route
  req.method = body === undefined ? 'GET' : 'POST'
  let status = 0, chunks = []
  const res = { writeHead(c) { status = c }, end(b) { if (b) chunks.push(Buffer.from(b)) } }
  await routeHandler(req, res, peer)
  const text = Buffer.concat(chunks).toString('utf8')
  let json = null
  try { json = JSON.parse(text) } catch {}
  return { status, json, text }
}

let passed = 0, failed = 0
function check(cond, label, extra = '') { if (cond) { passed++; console.log('PASS', label) } else { failed++; console.log('FAIL', label, extra) } }

// ---- auth ----
let r = await call('/state', undefined, null)
check(r.status === 503 || r.status === 401, 'no peer => auth rejected', r.status + ' ' + r.text.slice(0, 120))
r = await call('/state', undefined, { principal: { kind: 'guest' } })
check(r.status === 403, 'non-owner => 403', r.status)

// ---- state & sessions ----
r = await call('/state')
check(r.status === 200 && r.json.ok && r.json.result.settings.retentionDays === 10, '/state defaults', r.text.slice(0, 200))
check(r.json.result.workspaces.length === 2 && r.json.result.workspaces[0].title === '工作区 A', '/state workspaces')
r = await call('/sessions')
const list = r.json.result.sessions
check(r.status === 200 && list.length === 3, '/sessions lists 3 roots (subagents hidden)', JSON.stringify(list.map(s => s.id)))
const root0 = list.find(s => s.id === ROOT)
check(root0 && root0.title === '原始会话 root' && root0.archived === false && root0.workspaceId === 'ws-a', 'root listed with title/ws')
const arch0 = list.find(s => s.id === ROOT_ARCHIVED)
check(arch0 && arch0.archived === true, 'archived flag')

// ---- inspect ----
r = await call('/inspect', { sessionId: ROOT })
check(r.status === 200 && r.json.result.group.subagentCount === 2 && r.json.result.group.snapshotCount === 3, 'inspect group counts', r.text.slice(0, 300))
r = await call('/inspect', { sessionId: CHILD })
check(r.status === 400, 'inspect subagent root refused', r.status)

// ---- export preview & formats ----
r = await call('/export/preview', { sessionId: ROOT })
check(r.status === 200 && r.json.result.items.length === 2 && r.json.result.counts.toolCalls === 1, 'export preview', JSON.stringify(r.json?.result?.counts))
const preview = r.json.result
const userKey = preview.items.find(i => i.role === 'user').key
const asstKey = preview.items.find(i => i.role === 'assistant').key
check(preview.items.find(i => i.role === 'user').images === 1 && preview.items.find(i => i.role === 'assistant').hasReasoning === true, 'preview image/reasoning flags')
check(preview.items.find(i => i.role === 'user').snippet.includes('第一个问题'), 'preview reads real user/message shape (data.content, no message wrapper)', JSON.stringify(preview.items.find(i => i.role === 'user')))

for (const fmt of ['markdown', 'html', 'txt', 'json', 'docx', 'pdf', 'png']) {
  const t0 = Date.now()
  r = await call('/export', { sessionId: ROOT, format: fmt, keys: [userKey, asstKey], includeReasoning: true, includeTools: true })
  const dt = Date.now() - t0
  if (r.status !== 200 || !r.json.ok) { check(false, 'export ' + fmt, r.status + ' ' + (r.text || '').slice(0, 300)); continue }
  const buf = Buffer.from(r.json.result.base64, 'base64')
  check(buf.length === r.json.result.size && buf.length > 50, 'export ' + fmt + ' (' + buf.length + 'B, ' + dt + 'ms) ' + r.json.result.filename)
  if (fmt === 'markdown') { const s = buf.toString(); check(s.includes('secret-thought') && s.includes('tool-output-xyz') && s.includes('data:image/png;base64,'), 'md has reasoning/tools/inline image') }
  if (fmt === 'html') { const s = buf.toString(); check(s.startsWith('<!doctype html>') && s.includes('原始会话 root'), 'html content') }
  if (fmt === 'txt') check(buf.toString().includes('[思考过程]'), 'txt reasoning')
  if (fmt === 'json') { const j = JSON.parse(buf.toString()); check(j.schema === 'dsh-session-export/1' && j.messages.length === 4, 'json schema/messages', JSON.stringify(j.messages?.length)) }
  if (fmt === 'docx') check(buf.slice(0, 2).toString() === 'PK' && buf.includes(Buffer.from('word/document.xml')) && buf.includes(Buffer.from('secret-thought')), 'docx zip entries/content')
  if (fmt === 'pdf') check(buf.slice(0, 5).toString() === '%PDF-', 'pdf magic')
  if (fmt === 'png') check(buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'png magic')
}

r = await call('/export', { sessionId: ROOT, format: 'markdown', keys: [asstKey] })
{
  const s = Buffer.from(r.json.result.base64, 'base64').toString()
  check(r.status === 200 && !s.includes('secret-thought') && !s.includes('tool-output-xyz') && s.includes('answer for'), 'default export: no reasoning/tools, only selected key')
}
r = await call('/export', { sessionId: ROOT, format: 'exe' })
check(r.status === 400, 'unknown format rejected', r.status)
r = await call('/export', { sessionId: ROOT, format: 'markdown', keys: [] })
check(r.status === 500 || r.status === 400, 'empty selection rejected', r.status + ' ' + r.text.slice(0, 120))

// ---- settings ----
r = await call('/settings', { retentionDays: 5, scope: 'recommended', deleteSnapshots: false })
check(r.status === 200 && r.json.result.settings.retentionDays === 5 && r.json.result.settings.deleteSnapshots === true, 'settings scope=recommended forces snapshots true', r.text.slice(0, 200))
r = await call('/settings', { retentionDays: 5, scope: 'chat-only' })
check(r.status === 200 && r.json.result.settings.deleteSnapshots === false, 'settings chat-only => snapshots false')
r = await call('/settings', { retentionDays: 999 })
check(r.status === 400, 'settings out-of-range rejected', r.status)
r = await call('/settings', { retentionDays: 5, scope: 'recommended' })
check(r.status === 200 && r.json.result.settings.retentionDays === 5, 'keep retentionDays=5 for trash expiry test')

// ---- active session cannot be trashed ----
liveSessions.set(ROOT, { id: ROOT, activeTurn: 1 })
r = await call('/trash', { sessionIds: [ROOT] })
check(r.status === 409 && r.json.code === 'session-active', 'active session refused', r.status + ' ' + r.text.slice(0, 160))
liveSessions.delete(ROOT)
check(existsSync(artifactPath(ROOT, WORK_A)), 'active refusal leaves session intact')

// ---- trash root (cascades children + snapshots) ----
r = await call('/trash', { sessionIds: [ROOT] })
check(r.status === 200 && r.json.result.items.length === 1, 'trash root', r.status + ' ' + r.text.slice(0, 300))
const trashId = r.json?.result?.items?.[0]?.id
const item = r.json?.result?.items?.[0]
check(item && item.sessionCount === 3 && item.rootIds[0] === ROOT, 'trash item has 3 sessions', JSON.stringify(item))
check(item && item.remainingDays === 5 && item.expiresAt === item.createdAt + 5 * 86400000, 'expiresAt uses retentionDays=5')
check(!existsSync(artifactPath(ROOT, WORK_A)) && !existsSync(artifactPath(CHILD, WORK_A)) && !existsSync(artifactPath(GRAND, WORK_A)), 'trash moved all 3 session dirs away')
check(!existsSync(path.join(CACHE, ROOT + '.json')) && !existsSync(path.join(CACHE, CHILD + '.json')), 'trash removed projection caches from store')
check(existsSync(path.join(HOME, 'session-toolkit', 'trash', trashId, 'cache', ROOT + '.json')), 'trash kept projection cache for restore')
check(!existsSync(path.join(HOME, 'rewind-snapshots', ROOT)) && existsSync(path.join(HOME, 'session-toolkit', 'trash', trashId, 'snapshots', ROOT)), 'trash moved snapshots')
check(!wsA.sessionIds.includes(ROOT) && !wsA.sessionIds.includes(CHILD) && !wsA.sessionIds.includes(GRAND), 'trash detached memberships')
check(registry.archivedSessionIds.includes(ROOT_ARCHIVED), 'unrelated archive kept')
r = await call('/state')
check(r.json.result.trash.length === 1 && r.json.result.trash[0].id === trashId, '/state shows trash item')
r = await call('/sessions')
check(!r.json.result.sessions.some(s => s.id === ROOT), '/sessions hides trashed root')

// ---- restore ----
r = await call('/restore', { trashIds: [trashId] })
check(r.status === 200 && r.json.result.restored === 3 && r.json.result.warnings.length === 0, 'restore 3 sessions, no warnings', r.text.slice(0, 300))
check(existsSync(artifactPath(ROOT, WORK_A)) && existsSync(artifactPath(GRAND, WORK_A)), 'restored files at original paths')
check(wsA.sessionIds.includes(ROOT) && wsA.sessionIds.includes(CHILD) && wsA.sessionIds.includes(GRAND), 'restore re-attached memberships')
check(existsSync(path.join(HOME, 'rewind-snapshots', ROOT)), 'restore snapshots')
check(existsSync(path.join(CACHE, ROOT + '.json')), 'restore projection cache (title)')
check(!existsSync(path.join(HOME, 'session-toolkit', 'trash', trashId)), 'restore removes trash item dir')
r = await call('/sessions')
check(r.json.result.sessions.some(s => s.id === ROOT && s.title === '原始会话 root'), 'restored session visible again')

// ---- trash archived session ----
r = await call('/trash', { sessionIds: [ROOT_ARCHIVED] })
check(r.status === 200 && r.json.result.items[0].archived === true, 'trash archived root keeps archived flag', r.text.slice(0, 200))
const tid2 = r.json?.result?.items?.[0]?.id
check(!registry.archivedSessionIds.includes(ROOT_ARCHIVED), 'trash removes archived flag from registry')
r = await call('/restore', { trashIds: [tid2] })
check(r.status === 200 && r.json.result.warnings.length === 0 && registry.archivedSessionIds.includes(ROOT_ARCHIVED), 'restore re-applies archived flag', r.text.slice(0, 200))

// ---- chat-only scope keeps snapshots ----
r = await call('/settings', { scope: 'chat-only' })
r = await call('/trash', { sessionIds: [ROOT] })
const tid3 = r.json?.result?.items?.[0]?.id
check(r.status === 200 && existsSync(path.join(HOME, 'rewind-snapshots', ROOT)) && !existsSync(path.join(HOME, 'session-toolkit', 'trash', tid3, 'snapshots')), 'chat-only keeps snapshots on disk')
r = await call('/restore', { trashIds: [tid3] })
check(r.status === 200 && existsSync(path.join(HOME, 'rewind-snapshots', ROOT)), 'restore after chat-only trash')

// ---- purge with attachment ref tracking ----
r = await call('/settings', { scope: 'recommended' })
r = await call('/trash', { sessionIds: [ROOT] })
const tid4 = r.json?.result?.items?.[0]?.id
const attPath = path.join(HOME, 'attachments', 'v1', 'objects', PNG_HASH.slice(0, 2), PNG_HASH)
r = await call('/purge', { trashIds: [tid4] })
check(r.status === 200 && r.json.result.purged === 1 && r.json.result.removedAttachments === 0 && existsSync(attPath), 'purge keeps attachment still referenced', r.text.slice(0, 200))
check(!existsSync(path.join(HOME, 'rewind-snapshots', ROOT)) && !existsSync(path.join(HOME, 'rewind-snapshots', GRAND)), 'purge removes snapshots')
check(!existsSync(artifactPath(ROOT, WORK_A)), 'purge removes session files')
r = await call('/sessions')
check(!r.json.result.sessions.some(s => s.id === ROOT), 'purged root gone from list')
r = await call('/trash', { sessionIds: [OTHER] })
const tid5 = r.json?.result?.items?.[0]?.id
r = await call('/purge', { trashIds: [tid5] })
check(r.status === 200 && r.json.result.removedAttachments === 1 && !existsSync(attPath), 'purge removes attachment when unreferenced', r.text.slice(0, 200))
check(!wsB.sessionIds.includes(OTHER), 'OTHER detached from ws-b')

// ---- move workspace ----
r = await call('/move', { sessionId: ROOT_ARCHIVED, targetWorkspaceId: 'ws-b' })
check(r.status === 200 && r.json.result.moved === true, 'move to ws-b', r.status + ' ' + r.text.slice(0, 300))
const newPath = artifactPath(ROOT_ARCHIVED, WORK_B)
check(existsSync(newPath) && !existsSync(artifactPath(ROOT_ARCHIVED, WORK_A)), 'move relocated file to ws-b project dir')
{
  const raw = zstdDecompressSync(await fsp.readFile(newPath)).toString('utf8')
  const header = JSON.parse(raw.split('\n')[0])
  check(header.cwd === WORK_B && header.id === ROOT_ARCHIVED && header.version === 4, 'move rewrote header.cwd and preserved id/version', JSON.stringify(header))
  check(raw.includes('archived text') && raw.split('\n').length >= 4, 'move preserved events')
}
check(wsB.sessionIds.includes(ROOT_ARCHIVED) && !wsA.sessionIds.includes(ROOT_ARCHIVED), 'move updated filtered membership')
check(wsB.record.sessionIds.includes(ROOT_ARCHIVED) && !wsA.record.sessionIds.includes(ROOT_ARCHIVED), 'move detached stored membership from old workspace')
check(registry.archivedSessionIds.includes(ROOT_ARCHIVED), 'move kept archived flag')
{
  const cached = JSON.parse(readFileSync(path.join(CACHE, ROOT_ARCHIVED + '.json'), 'utf8')).record
  check(cached.identity.cwd === WORK_B && cached.rows.workingDirectory.val === WORK_B, 'move rebased projection cache cwd', JSON.stringify(cached.identity) + ' ' + JSON.stringify(cached.rows.workingDirectory))
  check(cached.rows.title.val === '已归档会话', 'move kept projection cache title')
}
r = await call('/move', { sessionId: ROOT_ARCHIVED, targetWorkspaceId: 'ws-b' })
check(r.status === 200 && r.json.result.moved === false, 'move to same workspace reports not-moved', r.status + ' ' + r.text.slice(0, 200))
liveSessions.set(ROOT_ARCHIVED, { id: ROOT_ARCHIVED, activeTurn: undefined })
r = await call('/move', { sessionId: ROOT_ARCHIVED, targetWorkspaceId: 'ws-a' })
check(r.status === 409 && r.json.code === 'session-live', 'live session move refused', r.status + ' ' + r.text.slice(0, 160))
liveSessions.delete(ROOT_ARCHIVED)
r = await call('/move', { sessionId: ROOT_ARCHIVED, targetWorkspaceId: 'ws-zzz' })
check(r.status === 404, 'move unknown workspace 404', r.status)

// ---- validation ----
r = await call('/trash', { sessionIds: ['../evil'] })
check(r.status === 400, 'bad id rejected', r.status)
r = await call('/trash', {})
check(r.status === 400, 'missing sessionIds rejected', r.status)
r = await call('/trash', { sessionIds: ['does-not-exist'] })
check(r.status === 404, 'unknown session 404', r.status + ' ' + r.text.slice(0, 120))
r = await call('/nope')
check(r.status === 404, 'unknown route 404', r.status)

// ---- legacy wrapped user/message shape stays readable ----
writeSession({ id: 'legacy-0000-ffff', cwd: WORK_A, title: '旧版用户消息包装', text: '旧包装里的问题', legacyUser: true })
r = await call('/export/preview', { sessionId: 'legacy-0000-ffff' })
check(r.status === 200 && r.json.result.items.length === 2 && r.json.result.items.some(i => i.role === 'user' && i.snippet.includes('旧包装里的问题')), 'legacy user/message wrapper still parsed', r.text.slice(0, 200))

console.log('\nRESULT passed=' + passed + ' failed=' + failed)
process.exit(failed ? 1 : 0)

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

// Minimal zstd frame-boundary scanner (standard frames produced by zstdCompressSync).
// Lets tests decode each frame separately like DSH's assertZstdHeaderFrame / readStoredLog.
function zstdFrameEnd(buf, start) {
  let off = start
  if (off + 4 > buf.length) throw new Error('truncated zstd magic')
  const magic = buf.readUInt32LE(off)
  if (magic === 0xFD2FB528) {
    off += 4
    if (off >= buf.length) throw new Error('truncated zstd descriptor')
    const d = buf[off++]
    const fcsFlag = d >> 6, single = (d >> 5) & 1, checksum = (d >> 2) & 1, dictFlag = d & 3
    if (d & 8) throw new Error('reserved zstd descriptor bit')
    if (!single) off += 1
    off += [0, 1, 2, 4][dictFlag]
    off += fcsFlag === 0 ? (single ? 1 : 0) : [0, 2, 4, 8][fcsFlag]
    for (;;) {
      if (off + 3 > buf.length) throw new Error('truncated zstd block header')
      const bh = buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16)
      off += 3
      const last = bh & 1, type = (bh >> 1) & 3, size = bh >>> 3
      if (type === 3) throw new Error('reserved zstd block type')
      off += type === 1 ? 1 : size
      if (off > buf.length) throw new Error('truncated zstd block')
      if (last) break
    }
    if (checksum) off += 4
    if (off > buf.length) throw new Error('truncated zstd checksum')
    return off
  }
  if ((magic & 0xFFFFFFF0) === 0x184D2A50) {
    const size = buf.readUInt32LE(off + 4)
    return off + 8 + size
  }
  throw new Error('unknown zstd frame magic at ' + off)
}
function zstdFrames(raw) {
  const out = []
  for (let off = 0; off < raw.length;) {
    const end = zstdFrameEnd(raw, off)
    out.push(raw.subarray(off, end))
    off = end
  }
  return out
}
// Decompress every frame independently and concatenate the plain bytes.
// Node 24's zstdDecompressSync already does this for a multi-frame buffer, but
// Node 22 only returns the first frame, so fixtures/tests must not rely on it.
function decodeAllFrames(raw) {
  return Buffer.concat(zstdFrames(raw).map(frame => zstdDecompressSync(frame)))
}
// Decode frame by frame like the real host. Throws if the first frame is not
// exactly the session header line (the host's assertZstdHeaderFrame contract).
function decodeHostLog(raw) {
  const frames = zstdFrames(raw)
  const first = zstdDecompressSync(frames[0]).toString('utf8')
  // Same contract as the real host's assertZstdHeaderFrame: the first frame
  // must end with a single newline and contain no other newline.
  if (!first.endsWith('\n') || first.indexOf('\n') !== first.length - 1) throw new Error('first zstd frame is not a pure header line')
  const headerText = first.slice(0, -1)
  const header = JSON.parse(headerText)
  if (header.type !== 'session') throw new Error('first zstd frame is not a session header')
  let eventsText = ''
  for (const f of frames.slice(1)) eventsText += zstdDecompressSync(f).toString('utf8')
  return { header, eventsText, frames }
}

function writeSession({ id, cwd, title, parentSession, origin, delegationDepth = 0, text = 'hello world', withImage = false, withTools = false, legacyUser = false, imageMediaType = 'image/png', withDirChange = false, reasoningOnly = false }) {
  const createdAt = Date.now() - 3600000
  const header = { type: 'session', version: 4, id, createdAt, cwd, isSeeded: false, delegationDepth }
  if (parentSession) header.parentSession = parentSession
  if (origin) header.origin = origin
  const events = []
  let seq = 0, now = Date.now()
  events.push({ type: 'turn/start', data: { turn: 1 }, seq: seq++, time: now })
  const userContent = [{ type: 'text', text }]
  if (withImage) userContent.push({ type: 'image', attachment: { attachmentId: ATT_ID, mediaType: imageMediaType, width: 1, height: 1, bytes: PNG.length, name: 'dot.png' } })
  // Real DSH logs put the user message fields directly on data; the wrapped
  // { message } variant is kept behind legacyUser to test backwards compat.
  const userData = legacyUser
    ? { message: { id: 'u1', role: 'user', content: userContent }, source: { kind: 'user' } }
    : { id: 'u1', role: 'user', content: userContent, source: { kind: 'user' } }
  events.push({ type: 'user/message', data: userData, seq: seq++, time: now })
  const assistantContent = reasoningOnly
    ? [{ type: 'reasoning', text: 'secret-thought' }]
    : [{ type: 'reasoning', text: 'secret-thought' }, { type: 'text', text: 'answer for ' + title }]
  events.push({ type: 'assistant/message', data: { turn: 1, step: 1, message: { id: 'a1', role: 'assistant', content: assistantContent, source: { kind: 'model', provider: 'x', model: 'y' } }, stream: [] }, seq: seq++, time: now })
  if (withTools) {
    events.push({ type: 'tool/call', data: { turn: 1, step: 1, callId: 'c1', name: 'demo_tool', arguments: '{"a":1}' }, seq: seq++, time: now })
    events.push({ type: 'tool/result', data: { turn: 1, step: 1, message: { id: 't1', role: 'tool', content: [{ type: 'text', text: 'tool-output-xyz' }], toolCallId: 'c1', isError: false }, meta: null }, seq: seq++, time: now })
  }
  if (withDirChange) events.push({ type: 'working-directory/change', data: { cwd }, seq: seq++, time: now })
  events.push({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } }, seq: seq++, time: now })
  const fp = artifactPath(id, cwd)
  mkdirSync(path.dirname(fp), { recursive: true })
  // Match DSH's on-disk layout: a pure-header zstd frame followed by an event frame.
  writeFileSync(fp, Buffer.concat([
    zstdCompressSync(Buffer.from(JSON.stringify(header) + '\n', 'utf8')),
    zstdCompressSync(Buffer.from(events.map(e => JSON.stringify(e)).join('\n') + '\n', 'utf8')),
  ]))
  writeFileSync(path.join(CACHE, id + '.json'), JSON.stringify({ version: 7, record: {
    identity: { formatVersion: 4, createdAt, cwd, isSeeded: false, inheritedEventCount: 0 },
    rows: { title: { ver: 1, seq: 0, val: title }, workingDirectory: { ver: 3, seq: 0, val: cwd }, sessionListMetadata: { val: { lastPromptAt: Date.now() } } },
  } }))
  mkdirSync(path.join(HOME, 'rewind-snapshots', id), { recursive: true })
  writeFileSync(path.join(HOME, 'rewind-snapshots', id, 'meta.json'), JSON.stringify({ id }))
  return fp
}

// Simulate the logs written by old cabinet versions (<= 0.1.7): header and
// events compressed together as ONE frame. zstdDecompressSync reads that one
// frame fine, but the host's frame-by-frame listing skips it as corrupt.
function makeLegacySingleFrame(fp) {
  const whole = decodeAllFrames(readFileSync(fp))
  writeFileSync(fp, zstdCompressSync(whole))
  return whole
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
      const fp = path.join(dir, fn)
      // Mirror the real host: a log whose first frame is not exactly one
      // header line is silently skipped by list()/stat().
      let decoded
      try { decoded = decodeHostLog(readFileSync(fp)) } catch { continue }
      const header = decoded.header
      const raw = JSON.stringify(header) + '\n' + decoded.eventsText
      out.push({ header, formatStatus: 'current', revision: 'rev-' + raw.length, eventCount: decoded.eventsText.split('\n').length - 1, sizeBytes: Buffer.byteLength(raw), location: { kind: 'jsonl', path: fp } })
    }
  }
  snapshotsById.clear()
  for (const s of out) snapshotsById.set(s.header.id, s)
  return out
}
await scanSessions()
const runtimeEvents = []
const heldLeases = new Set()
const tracker = { writers: new Map(), openHandles: new Set() }
function makeWriteHandle(id, opts = {}) {
  const handle = {
    id, access: 'write', closed: false,
    async flush() {
      runtimeEvents.push('writer-flush:' + id)
      if (opts.flushError) throw opts.flushError
    },
    async close() {
      runtimeEvents.push('writer-close:' + id)
      if (opts.closeError) throw opts.closeError
      if (handle.closed) return
      handle.closed = true
      tracker.writers.delete(id)
      tracker.openHandles.delete(handle)
      heldLeases.delete(id)
    },
  }
  tracker.writers.set(id, handle)
  tracker.openHandles.add(handle)
  heldLeases.add(id)
  return handle
}
const persistence = {
  async list() { return scanSessions() },
  async stat(id) { return (await scanSessions()).find(s => s.header.id === id) },
  locate(header) { return { kind: 'jsonl', path: artifactPath(header.id, header.cwd) } },
  tracker,
  // Mirrors JsonlSessionPersistence.acquireLease: an exclusive per-session
  // lease held for the whole life of a writer (Windows named semaphore, POSIX lock file).
  async acquireLease(id) {
    if (heldLeases.has(id)) throw new Error('会话租约已被占用')
    heldLeases.add(id)
    return { id, released: false, async release() { if (!this.released) { this.released = true; heldLeases.delete(id) } } }
  },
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
// Realistic host runtime: an open session may be idle (status idle) while its
// agent loop and writer handle are still alive and must be quiesced/closed.
const openRuntime = new Map()
const sessionsSvc = {
  store: new Map(),
  get(id) { return liveSessions.get(id) },
  list() { return [...liveSessions.values()] },
  async flush(session) {
    const rec = openRuntime.get(session.id)
    if (!rec || liveSessions.get(session.id) !== session) throw new Error(`session "${session.id}" is not live in this store`)
    runtimeEvents.push('service-flush:' + session.id)
    if (rec.opts.flushError) throw rec.opts.flushError
    if (rec.writer) await rec.writer.flush()
    return 1
  },
  detachEntered(entry) { return entry.detach() },
  async enqueueOperation(fn) { return fn() },
}
const agentsSvc = {
  store: new Map(),
  async detachEntered(entry) {
    const id = entry.id
    runtimeEvents.push('agent-detach:' + id)
    if (agentsSvc.store.get(id) === entry) {
      agentsSvc.store.delete(id)
      const rec = openRuntime.get(id)
      if (rec) { rec.agentDetached = true; if (rec.detached) openRuntime.delete(id) }
    }
  },
}
function openLive(id, opts = {}) {
  if (openRuntime.has(id) || heldLeases.has(id)) throw new Error('already open/busy: ' + id)
  const rec = { id, opts, agentDetached: false, detached: false, disposed: false }
  const session = { id, header: { id, cwd: snapshotsById.get(id)?.header.cwd }, activeTurn: opts.running || opts.busy ? 1 : undefined }
  const sessionEntry = {
    id, session,
    detach() {
      if (sessionsSvc.store.get(id) !== sessionEntry) return
      runtimeEvents.push('session-detach:' + id)
      sessionsSvc.store.delete(id)
      liveSessions.delete(id)
      rec.detached = true
      if (rec.agentDetached) openRuntime.delete(id)
    },
  }
  const agent = {
    status: opts.status || (opts.running ? 'running' : 'idle'),
    busy: opts.busy === true,
    cancel(cause, cancelOpts) {
      runtimeEvents.push('agent-cancel:' + id)
      rec.cancelled = { cause, cancelOpts }
      if (opts.cancelError) throw opts.cancelError
    },
    async whenIdle() {
      runtimeEvents.push('agent-whenIdle:' + id)
      if (opts.whenIdleDelayMs) await new Promise(r => setTimeout(r, opts.whenIdleDelayMs))
      if (opts.whenIdleError) throw opts.whenIdleError
      agent.status = 'idle'
    },
    scope: {
      async dispose() {
        runtimeEvents.push('agent-dispose:' + id)
        if (opts.disposeError) throw opts.disposeError
        rec.disposed = true
      },
    },
  }
  rec.agent = agent
  rec.session = session
  rec.sessionEntry = sessionEntry
  rec.agentEntry = { id, agent }
  sessionsSvc.store.set(id, sessionEntry)
  liveSessions.set(id, session)
  agentsSvc.store.set(id, rec.agentEntry)
  openRuntime.set(id, rec)
  if (opts.withWriter !== false) rec.writer = makeWriteHandle(id, opts)
  return rec
}
function forceCloseLive(id) {
  const rec = openRuntime.get(id)
  if (!rec) return
  if (rec.writer) { tracker.writers.delete(id); tracker.openHandles.delete(rec.writer); rec.writer.closed = true }
  heldLeases.delete(id)
  liveSessions.delete(id)
  sessionsSvc.store.delete(id)
  agentsSvc.store.delete(id)
  openRuntime.delete(id)
}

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
check(preview.items.find(i => i.role === 'assistant').hasText === true, 'preview marks text-bearing assistant as hasText')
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

// Reasoning-only replies: visible in preview, but only exportable with reasoning enabled.
{
  const RO = 'reason-0000-ffff'
  writeSession({ id: RO, cwd: WORK_A, title: '仅思考回复', text: '请分析', reasoningOnly: true })
  r = await call('/export/preview', { sessionId: RO })
  const pv = r.json?.result
  const ro = pv?.items.find(i => i.role === 'assistant')
  check(r.status === 200 && pv.items.length === 2 && ro && ro.hasReasoning === true && ro.hasText === false && ro.snippet === '（仅思考过程）', 'preview flags reasoning-only reply')
  r = await call('/export', { sessionId: RO, format: 'markdown', keys: [ro.key] })
  check(r.status === 500 || r.status === 400, 'reasoning-only reply excluded without reasoning option', r.status)
  r = await call('/export', { sessionId: RO, format: 'markdown', keys: [ro.key], includeReasoning: true })
  check(r.status === 200 && Buffer.from(r.json.result.base64, 'base64').toString().includes('secret-thought'), 'reasoning-only reply exports with reasoning option', r.status + ' ' + r.text.slice(0, 120))
}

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
openLive(ROOT, { running: true })
r = await call('/trash', { sessionIds: [ROOT] })
check(r.status === 409 && r.json.code === 'session-active', 'active session refused', r.status + ' ' + r.text.slice(0, 160))
forceCloseLive(ROOT)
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
  const raw = decodeAllFrames(await fsp.readFile(newPath)).toString('utf8')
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
openLive(ROOT_ARCHIVED)
r = await call('/move', { sessionId: ROOT_ARCHIVED, targetWorkspaceId: 'ws-a' })
check(r.status === 200 && r.json.result.moved === true, 'open but idle session move allowed', r.status + ' ' + r.text.slice(0, 200))
check(wsA.sessionIds.includes(ROOT_ARCHIVED) && !wsB.sessionIds.includes(ROOT_ARCHIVED), 'idle live move updated membership back to ws-a')
{
  const order = runtimeEvents.filter(e => e.endsWith(':' + ROOT_ARCHIVED) && !e.startsWith('writer-flush'))
  check(order.join('|') === ['agent-cancel', 'agent-whenIdle', 'agent-dispose', 'service-flush', 'writer-close', 'session-detach', 'agent-detach'].map(k => k + ':' + ROOT_ARCHIVED).join('|'), 'idle move quiesces, flushes and closes writer before detach', order.join(' > '))
  check(!openRuntime.has(ROOT_ARCHIVED) && !tracker.openHandles.size && !heldLeases.size, 'idle move leaves no live loop/writer/lease')
}
openLive(ROOT_ARCHIVED, { running: true })
r = await call('/move', { sessionId: ROOT_ARCHIVED, targetWorkspaceId: 'ws-b' })
check(r.status === 409 && r.json.code === 'session-active', 'running session move refused', r.status + ' ' + r.text.slice(0, 160))
check(openRuntime.has(ROOT_ARCHIVED) && tracker.writers.has(ROOT_ARCHIVED) && heldLeases.has(ROOT_ARCHIVED) && existsSync(artifactPath(ROOT_ARCHIVED, WORK_A)), 'running refusal leaves runtime/writer/file intact')
forceCloseLive(ROOT_ARCHIVED)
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

// ---- backend regressions (t4) ----
// H1: rewritten zstd logs must start with a pure-header frame, followed by a
// separate event frame; a real working-directory/change must be appended too.
{
  let decoded = null
  try { decoded = decodeHostLog(readFileSync(artifactPath(ROOT_ARCHIVED, WORK_A))) } catch (e) { decoded = { error: e.message } }
  check(decoded.frames && decoded.frames.length >= 2 && decoded.header.cwd === WORK_A && decoded.eventsText.includes('archived text'), 'moved zstd log has pure header first frame and separate event frame', decoded.error || JSON.stringify({ frames: decoded.frames?.length, cwd: decoded.header?.cwd }))
}
const WD_ID = 'wd-sync-0000-aaaa'
writeSession({ id: WD_ID, cwd: WORK_A, title: '工作目录同步', text: 'wd sync text', withDirChange: true })
wsA.record.sessionIds.push(WD_ID)
r = await call('/move', { sessionId: WD_ID, targetWorkspaceId: 'ws-b' })
{
  let decoded = null
  try { decoded = decodeHostLog(readFileSync(artifactPath(WD_ID, WORK_B))) } catch (e) { decoded = { error: e.message } }
  const events = decoded.eventsText ? decoded.eventsText.trim().split('\n').map(line => JSON.parse(line)) : []
  const changes = events.filter(e => e.type === 'working-directory/change')
  check(r.status === 200 && changes.length === 2 && changes[1].data.cwd === WORK_B && changes[1].seq === events.indexOf(changes[1]), 'move appends working-directory/change with correct seq and keeps header-only first frame', r.status + ' ' + (decoded.error || JSON.stringify(changes)))
}

// H2: partial restore must keep the trash entry and the un-restored copy.
const RP_ROOT = 'restore-root-1111', RP_CHILD = 'restore-child-2222'
writeSession({ id: RP_ROOT, cwd: WORK_A, title: '部分恢复 root', text: 'partial root' })
writeSession({ id: RP_CHILD, cwd: WORK_A, title: '部分恢复 child', parentSession: RP_ROOT, origin: 'subagent', delegationDepth: 1, text: 'partial child' })
wsA.record.sessionIds.push(RP_ROOT, RP_CHILD)
r = await call('/trash', { sessionIds: [RP_ROOT] })
check(r.status === 200 && r.json.result.items[0].sessionCount === 2, 'partial-restore fixture trashed root and child', r.status + ' ' + r.text.slice(0, 200))
const tidPartial = r.json?.result?.items?.[0]?.id
const partialDir = path.join(HOME, 'session-toolkit', 'trash', tidPartial)
const childTargetDir = path.dirname(artifactPath(RP_CHILD, WORK_A))
mkdirSync(childTargetDir, { recursive: true })
r = await call('/restore', { trashIds: [tidPartial] })
let partialMeta = null
try { partialMeta = JSON.parse(readFileSync(path.join(partialDir, 'meta.json'), 'utf8')) } catch {}
check(r.status === 200 && r.json.result.restored === 1 && r.json.result.partial === true && r.json.result.warnings.some(w => w.includes('目标位置已存在')), 'partial restore reports restored=1, partial=true and warning', r.text.slice(0, 300))
check(existsSync(artifactPath(RP_ROOT, WORK_A)) && existsSync(path.join(partialDir, 'sessions', RP_CHILD, 'session.v4.jsonl.zstd')) && partialMeta?.sessions?.length === 1 && partialMeta.sessions[0].id === RP_CHILD && typeof partialMeta.expiresAt === 'number', 'partial restore keeps trash item, remaining meta and unique child copy', JSON.stringify({ meta: partialMeta?.sessions, exists: existsSync(path.join(partialDir, 'sessions', RP_CHILD, 'session.v4.jsonl.zstd')) }))
rmSync(childTargetDir, { recursive: true, force: true })
r = await call('/restore', { trashIds: [tidPartial] })
check(r.status === 200 && r.json.result.restored === 1 && r.json.result.partial === false && r.json.result.warnings.length === 0 && existsSync(artifactPath(RP_CHILD, WORK_A)) && !existsSync(partialDir), 'retry restores remaining child and then removes empty trash item', r.status + ' ' + r.text.slice(0, 300))

// H3: cleanup errors abort the move (no new file, old file/membership intact).
const ERR_FLUSH = 'err-flush-0000-aa', ERR_CLOSE = 'err-close-0000-bb'
writeSession({ id: ERR_FLUSH, cwd: WORK_A, title: 'flush 失败', text: 'flush failure' })
writeSession({ id: ERR_CLOSE, cwd: WORK_A, title: 'close 失败', text: 'close failure' })
wsA.record.sessionIds.push(ERR_FLUSH, ERR_CLOSE)
openLive(ERR_FLUSH, { flushError: new Error('flush boom') })
r = await call('/move', { sessionId: ERR_FLUSH, targetWorkspaceId: 'ws-b' })
check(r.status === 409 && r.json.code === 'session-teardown-failed' && existsSync(artifactPath(ERR_FLUSH, WORK_A)) && !existsSync(artifactPath(ERR_FLUSH, WORK_B)) && wsA.record.sessionIds.includes(ERR_FLUSH) && !wsB.record.sessionIds.includes(ERR_FLUSH), 'flush failure aborts move before touching file/membership', r.status + ' ' + r.text.slice(0, 260))
check(!openRuntime.has(ERR_FLUSH) && !tracker.openHandles.size && !heldLeases.has(ERR_FLUSH), 'flush failure still releases scope, writer and both store entries', JSON.stringify({ open: [...openRuntime.keys()], handles: tracker.openHandles.size, leases: [...heldLeases] }))
openLive(ERR_CLOSE, { closeError: new Error('close boom') })
r = await call('/move', { sessionId: ERR_CLOSE, targetWorkspaceId: 'ws-b' })
check(r.status === 409 && r.json.code === 'session-teardown-failed' && existsSync(artifactPath(ERR_CLOSE, WORK_A)) && !existsSync(artifactPath(ERR_CLOSE, WORK_B)) && wsA.record.sessionIds.includes(ERR_CLOSE), 'writer close failure aborts move and keeps old file/membership', r.status + ' ' + r.text.slice(0, 260))
forceCloseLive(ERR_CLOSE)

// M2: move always takes a host lease (also on win32) and reports busy/unsupported.
heldLeases.add(ROOT_ARCHIVED)
r = await call('/move', { sessionId: ROOT_ARCHIVED, targetWorkspaceId: 'ws-b' })
check(r.status === 409 && r.json.code === 'session-busy' && heldLeases.has(ROOT_ARCHIVED) && existsSync(artifactPath(ROOT_ARCHIVED, WORK_A)) && !existsSync(artifactPath(ROOT_ARCHIVED, WORK_B)), 'external lease holder => session-busy, file untouched', r.status + ' ' + r.text.slice(0, 200))
heldLeases.delete(ROOT_ARCHIVED)
{
  const realAcquire = persistence.acquireLease
  delete persistence.acquireLease
  try { r = await call('/move', { sessionId: ROOT_ARCHIVED, targetWorkspaceId: 'ws-b' }) } finally { persistence.acquireLease = realAcquire }
  check(r.status === 503 && r.json.code === 'lease-unsupported' && existsSync(artifactPath(ROOT_ARCHIVED, WORK_A)), 'backend without acquireLease refuses move (also on win32)', r.status + ' ' + r.text.slice(0, 200))
}

// L2 / M3: export must whitelist image MIME and drop XML-1.0-illegal characters.
mkdirSync(path.dirname(attPath), { recursive: true })
writeFileSync(attPath, PNG)
const MIME_ID = 'mime-test-0000-aaaa'
writeSession({ id: MIME_ID, cwd: WORK_A, title: 'MIME 白名单', text: 'mime text', withImage: true, imageMediaType: 'image/png" onerror="alert(1)' })
r = await call('/export', { sessionId: MIME_ID, format: 'html', includeReasoning: false })
{
  const html = r.status === 200 ? Buffer.from(r.json.result.base64, 'base64').toString('utf8') : ''
  check(r.status === 200 && html.includes('data:image/png;base64,') && !html.includes('onerror'), 'unsafe attachment mediaType falls back to image/png in HTML export', r.status + ' ' + html.slice(0, 120))
}
const XML_ID = 'xml-test-0000-bbbb'
writeSession({ id: XML_ID, cwd: WORK_A, title: 'XML 清洗', text: 'xml-a\u0000b\u0001c\uFFFEend <&> \t tail' })
r = await call('/export', { sessionId: XML_ID, format: 'docx', includeReasoning: false })
{
  const zip = r.status === 200 ? Buffer.from(r.json.result.base64, 'base64').toString('utf8') : ''
  check(r.status === 200 && zip.includes('xml-abcend &lt;&amp;&gt; \t tail') && !zip.includes('xml-a\u0000b'), 'DOCX strips illegal XML control chars and keeps escaped text/tab', r.status + ' ' + r.text.slice(0, 120))
}

// L3: if any reference scan is incomplete, purge must keep candidate attachments.
const SCAN_TRASH = 'scan-trash-0000-aaaa', SCAN_OTHER = 'scan-other-0000-bbbb'
writeSession({ id: SCAN_TRASH, cwd: WORK_A, title: '待清理附件会话', text: 'scan trash', withImage: true })
writeSession({ id: SCAN_OTHER, cwd: WORK_A, title: '损坏的引用者', text: 'scan other', withImage: true })
r = await call('/trash', { sessionIds: [SCAN_TRASH] })
const tidScan = r.json?.result?.items?.[0]?.id
writeFileSync(artifactPath(SCAN_OTHER, WORK_A), Buffer.from('not a valid zstd frame'))
r = await call('/purge', { trashIds: [tidScan] })
check(r.status === 200 && r.json.result.purged === 1 && r.json.result.removedAttachments === 0 && existsSync(attPath) && r.json.result.warnings.some(w => w.includes('引用扫描不完整')), 'incomplete attachment scan keeps candidate attachments conservatively', r.status + ' ' + r.text.slice(0, 320))

// R4 (legacy framing): logs written by old cabinet versions hold header and
// events in ONE zstd frame. The host skips them, so the cabinet must repair
// them in place on listing without changing a single decoded byte.
const LEGACY_HEAL = 'legacy-heal-0000-aaaa'
writeSession({ id: LEGACY_HEAL, cwd: WORK_A, title: 'Legacy heal', text: 'legacy heal body' })
wsA.record.sessionIds.push(LEGACY_HEAL)
const fpLegacy = artifactPath(LEGACY_HEAL, WORK_A)
const legacyPlain = makeLegacySingleFrame(fpLegacy)
const beforeHealList = (await persistence.list()).map(s => (s?.header ?? s).id)
check(!beforeHealList.includes(LEGACY_HEAL), 'strict host skips legacy single-frame log before repair')
r = await call('/sessions', {})
let healedLegacy = null
try { healedLegacy = decodeHostLog(readFileSync(fpLegacy)) } catch (e) { healedLegacy = { error: e.message } }
check(r.status === 200 && r.json.result.sessions.some(s => s.id === LEGACY_HEAL), '/sessions lists legacy session after auto-repair', r.status + ' ' + r.text.slice(0, 220))
check(!!healedLegacy && healedLegacy.frames.length >= 2 && healedLegacy.header.id === LEGACY_HEAL && healedLegacy.header.cwd === WORK_A && healedLegacy.eventsText.includes('legacy heal body') && decodeAllFrames(readFileSync(fpLegacy)).equals(legacyPlain), 'repaired log is strict host-valid and decodes byte-identical to legacy payload', JSON.stringify(healedLegacy ? { frames: healedLegacy.frames.length, error: healedLegacy.error } : null))
const legacyDirEntries = await fsp.readdir(path.dirname(fpLegacy))
check(legacyDirEntries.every(n => !n.endsWith('.repair.tmp')), 'repair leaves no temp file behind')

// R5: a legacy-framed log is movable again through the normal cabinet path.
const LEGACY_MOVE = 'legacy-move-0000-bbbb'
writeSession({ id: LEGACY_MOVE, cwd: WORK_A, title: 'Legacy move', text: 'legacy move body' })
wsA.record.sessionIds.push(LEGACY_MOVE)
makeLegacySingleFrame(artifactPath(LEGACY_MOVE, WORK_A))
r = await call('/move', { sessionId: LEGACY_MOVE, targetWorkspaceId: 'ws-b' })
let movedLegacy = null
try { movedLegacy = decodeHostLog(readFileSync(artifactPath(LEGACY_MOVE, WORK_B))) } catch (e) { movedLegacy = { error: e.message } }
check(r.status === 200 && r.json.result?.moved === true && existsSync(artifactPath(LEGACY_MOVE, WORK_B)) && !existsSync(artifactPath(LEGACY_MOVE, WORK_A)), 'legacy single-frame session can be moved across workspaces', r.status + ' ' + r.text.slice(0, 260))
check(!!movedLegacy && movedLegacy.frames.length >= 2 && movedLegacy.header.cwd === WORK_B && movedLegacy.eventsText.includes('legacy move body'), 'moved legacy session has valid host framing and original content', JSON.stringify(movedLegacy ? { frames: movedLegacy.frames.length, error: movedLegacy.error } : null))

// R6: while another host holds the write lease, repair must not touch the log;
// once the lease is released the same scan retries and heals it.
const LEGACY_BUSY = 'legacy-busy-0000-cccc'
writeSession({ id: LEGACY_BUSY, cwd: WORK_A, title: 'Legacy busy', text: 'legacy busy body' })
wsA.record.sessionIds.push(LEGACY_BUSY)
const fpLegacyBusy = artifactPath(LEGACY_BUSY, WORK_A)
makeLegacySingleFrame(fpLegacyBusy)
const legacyBusyRaw = readFileSync(fpLegacyBusy)
heldLeases.add(LEGACY_BUSY)
try {
  r = await call('/sessions', {})
  check(r.status === 200 && !r.json.result.sessions.some(s => s.id === LEGACY_BUSY) && readFileSync(fpLegacyBusy).equals(legacyBusyRaw), 'leased legacy log is neither listed nor rewritten during repair scan', r.status + ' ' + r.text.slice(0, 200))
} finally { heldLeases.delete(LEGACY_BUSY) }
r = await call('/sessions', {})
let busyHealed = null
try { busyHealed = decodeHostLog(readFileSync(fpLegacyBusy)) } catch (e) { busyHealed = { error: e.message } }
check(r.status === 200 && r.json.result.sessions.some(s => s.id === LEGACY_BUSY) && !!busyHealed && busyHealed.frames.length >= 2 && busyHealed.eventsText.includes('legacy busy body'), 'legacy log is healed on a later scan after lease release', r.status + ' ' + (busyHealed?.error || ''))

// R7: a genuinely corrupt legacy-framed log is never rewritten or guessed at.
const BROKEN_LEGACY = 'legacy-broken-0000-dddd'
writeSession({ id: BROKEN_LEGACY, cwd: WORK_A, title: 'Broken legacy', text: 'broken legacy body' })
wsA.record.sessionIds.push(BROKEN_LEGACY)
const fpBroken = artifactPath(BROKEN_LEGACY, WORK_A)
const brokenText = decodeAllFrames(readFileSync(fpBroken)).toString('utf8').replace('"type":"user/message"', '"type":"user/message" CORRUPT')
check(brokenText.includes('CORRUPT'), 'broken fixture altered successfully')
writeFileSync(fpBroken, zstdCompressSync(Buffer.from(brokenText, 'utf8')))
const brokenRaw = readFileSync(fpBroken)
r = await call('/sessions', {})
check(r.status === 200 && !r.json.result.sessions.some(s => s.id === BROKEN_LEGACY) && readFileSync(fpBroken).equals(brokenRaw) && r.json.result.sessions.some(s => s.id === LEGACY_HEAL), 'undecodable/invalid legacy log is left byte-for-byte untouched while others list', r.status + ' ' + r.text.slice(0, 220))

// R8: restore from plugin-owned trash repairs an old single-frame log before
// putting it back, so the restored session is immediately host-visible.
const LEGACY_TRASH = 'legacy-trash-0000-eeee'
const fpLegacyTrash = writeSession({ id: LEGACY_TRASH, cwd: WORK_A, title: 'Legacy trash', text: 'legacy trash body' })
wsA.record.sessionIds.push(LEGACY_TRASH)
r = await call('/trash', { sessionIds: [LEGACY_TRASH] })
const legacyTrashId = r.json?.result?.items?.[0]?.id
const legacyTrashFile = path.join(HOME, 'session-toolkit', 'trash', legacyTrashId, 'sessions', LEGACY_TRASH, 'session.v4.jsonl.zstd')
let trashFixtureOk = false
if (legacyTrashId && existsSync(legacyTrashFile)) {
  const plain = decodeAllFrames(readFileSync(legacyTrashFile))
  writeFileSync(legacyTrashFile, zstdCompressSync(plain))
  try { decodeHostLog(readFileSync(legacyTrashFile)); trashFixtureOk = false } catch { trashFixtureOk = true }
}
let restoredLegacy = null
if (trashFixtureOk) {
  r = await call('/restore', { trashIds: [legacyTrashId] })
  try { restoredLegacy = decodeHostLog(readFileSync(fpLegacyTrash)) } catch (e) { restoredLegacy = { error: e.message } }
} else r = { status: 500, json: {}, text: 'trash fixture not created' }
check(trashFixtureOk && r.status === 200 && r.json.result?.restored === 1 && r.json.result?.warnings?.length === 0 && existsSync(fpLegacyTrash) && !!restoredLegacy && restoredLegacy.frames.length >= 2 && restoredLegacy.eventsText.includes('legacy trash body'), 'restore repairs legacy-framed log before returning it to the host', r.status + ' ' + r.text.slice(0, 240))
check(wsA.sessionIds.includes(LEGACY_TRASH) && (await call('/sessions')).json.result.sessions.some(s => s.id === LEGACY_TRASH), 'restored legacy session is attached and listed immediately')

// R9: retention must be an explicit integer in 0..365. Empty/whitespace
// strings used to coerce to 0 ("never clean up") by accident, and booleans /
// exponent strings used to slip through Number(); all must now be rejected
// without changing the stored setting.
const beforeBadSettings = (await call('/state')).json.result.settings.retentionDays
const badRetentions = ['', '   ', '1e2', '2.5', '5px', true, null, {}, [], -1, 366, 1.5]
const badRetentionResults = []
for (const value of badRetentions) {
  const bad = await call('/settings', { retentionDays: value })
  badRetentionResults.push({ value, status: bad.status })
}
check(badRetentionResults.every(x => x.status === 400), 'retentionDays rejects empty/non-digit/boolean/out-of-range values', JSON.stringify(badRetentionResults))
check((await call('/state')).json.result.settings.retentionDays === beforeBadSettings, 'rejected retention values leave the saved setting untouched')
r = await call('/settings', { retentionDays: '7' })
check(r.status === 200 && r.json.result.settings.retentionDays === 7, 'retentionDays still accepts a plain digit string', r.status + ' ' + r.text.slice(0, 160))
r = await call('/settings', { retentionDays: 0 })
check(r.status === 200 && r.json.result.settings.retentionDays === 0, 'retentionDays=0 (never auto-clean) remains valid', r.status + ' ' + r.text.slice(0, 160))

// R10: trash metadata is untrusted input. An item must be its own directory;
// a tampered meta.json id must not be listed, and purge/state must never follow
// a path outside the trash root or into a sibling item.
const TRASH_ROOT = path.join(HOME, 'session-toolkit', 'trash')
const outsideSentinel = path.join(HOME, 'session-toolkit', 'outside-sentinel.txt')
const tamperDir = path.join(TRASH_ROOT, 'tamper-a')
const taSentinel = path.join(tamperDir, 'keep.txt')
mkdirSync(tamperDir, { recursive: true })
mkdirSync(path.join(TRASH_ROOT, 'tamper-b'), { recursive: true })
writeFileSync(outsideSentinel, 'must stay')
writeFileSync(taSentinel, 'must stay')
writeFileSync(path.join(tamperDir, 'meta.json'), JSON.stringify({ schema: 1, id: '../outside-sentinel.txt', title: 'traversal', createdAt: Date.now(), sessions: [], attachments: [] }))
writeFileSync(path.join(TRASH_ROOT, 'tamper-b', 'meta.json'), JSON.stringify({ schema: 1, id: 'tamper-a', title: 'mismatch', createdAt: Date.now(), sessions: [], attachments: [] }))
const tamperedState = await call('/state')
check(tamperedState.status === 200 && !tamperedState.json.result.trash.some(t => t.id === '../outside-sentinel.txt' || t.id === 'tamper-a' || t.id === 'tamper-b'), 'tampered trash metadata is ignored by /state', tamperedState.text.slice(0, 220))
r = await call('/purge', { trashIds: ['../outside-sentinel.txt'] })
check(r.status === 200 && r.json.result.purged === 0 && existsSync(outsideSentinel), 'purge refuses an item id that escapes the trash root', r.status + ' ' + r.text.slice(0, 220))
r = await call('/purge', { trashIds: ['tamper-a'] })
check(r.status === 200 && r.json.result.purged === 0 && existsSync(taSentinel), 'purge ignores metadata whose id does not match its own directory', r.status + ' ' + r.text.slice(0, 220))

// R11: DSH stores the header and each event batch as independent concatenated
// zstd frames. Node 22's zstdDecompressSync returns only the first frame, so
// previews/exports/moves must decode every frame themselves.
const MULTI_FRAME = 'multi-frame-0000-ffff'
const fpMulti = writeSession({ id: MULTI_FRAME, cwd: WORK_A, title: 'Multi frame', text: 'multi-frame question', withTools: true })
wsA.record.sessionIds.push(MULTI_FRAME)
{
  const decoded = decodeHostLog(readFileSync(fpMulti))
  const evLines = decoded.eventsText.split('\n').filter(Boolean)
  const firstBatch = evLines.slice(0, 3).join('\n') + '\n'
  const secondBatch = evLines.slice(3).join('\n') + '\n'
  writeFileSync(fpMulti, Buffer.concat([
    zstdCompressSync(Buffer.from(JSON.stringify(decoded.header) + '\n', 'utf8')),
    zstdCompressSync(Buffer.from(firstBatch, 'utf8')),
    zstdCompressSync(Buffer.from(secondBatch, 'utf8')),
  ]))
  check(zstdFrames(readFileSync(fpMulti)).length === 3, 'multi-frame fixture has three zstd frames')
  r = await call('/export/preview', { sessionId: MULTI_FRAME })
  check(r.status === 200 && r.json.result?.items?.length === 2 && r.json.result?.counts?.toolCalls === 1, 'export preview decodes all concatenated zstd frames', r.status + ' ' + r.text.slice(0, 220))
  const multiKeys = (r.json.result?.items || []).map(it => it.key)
  r = await call('/export', { sessionId: MULTI_FRAME, format: 'markdown', keys: multiKeys, includeReasoning: true, includeTools: true })
  const multiMd = r.status === 200 && r.json.ok ? Buffer.from(r.json.result.base64, 'base64').toString('utf8') : ''
  check(r.status === 200 && multiMd.includes('multi-frame question') && multiMd.includes('tool-output-xyz'), 'export reads tool result from a later zstd frame', r.status + ' ' + r.text.slice(0, 220))
}

console.log('\nRESULT passed=' + passed + ' failed=' + failed)
process.exit(failed ? 1 : 0)

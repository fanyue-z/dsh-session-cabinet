// dsh-session-cabinet — host plugin
// 侧栏会话右键：移入回收站（可撤销/自动清理）、移动到其他工作区、导出（多格式）。
import { promises as fsp, existsSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { zstdDecompressSync, zstdCompressSync } from 'node:zlib'
import { randomUUID, randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { pathToFileURL } from 'node:url'

const execFileP = promisify(execFile)

export const name = 'dsh-session-cabinet'
export const inject = ['webServer', 'workspaceRegistry', 'sessionPersistence', 'sessions', 'agents']

const API_PREFIX = '/session-toolkit/api'
const MAX_BODY = 64 * 1024
const DAY = 24 * 60 * 60 * 1000
const ARTIFACT_NAMES = ['session.v4.jsonl.zstd', 'session.v4.jsonl', 'session.v3.jsonl.zstd', 'session.v3.jsonl', 'session.v2.jsonl.zstd', 'session.v2.jsonl', 'session.v1.jsonl.zstd', 'session.v1.jsonl', 'session.jsonl.zstd', 'session.jsonl']
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const SAFE_IMAGE_MIME = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/gif', 'image/webp', 'image/bmp', 'image/avif'])

// Serialize every destructive operation (move / trash / restore / purge) in
// this process. A module-level tail also covers plugin re-apply/reload.
let mutationQueue = Promise.resolve()
function withMutationLock(task) {
  const run = mutationQueue.then(() => task())
  mutationQueue = run.then(() => {}, () => {})
  return run
}

function assertId(id) {
  if (typeof id !== 'string' || !SESSION_ID_RE.test(id) || id.includes('..')) throw Object.assign(new Error('非法的会话 ID'), { status: 400 })
  return id
}
function assertWsId(id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(id)) throw Object.assign(new Error('非法的工作区 ID'), { status: 400 })
  return id
}
function isChildOrigin(origin) { return origin === 'subagent' || origin === 'side' }
function under(root, target) {
  const rel = path.relative(path.resolve(root), path.resolve(target))
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

// ---------------- zstd session-log framing ----------------
// DSH stores a session as concatenated zstd frames where the FIRST frame must
// decode to exactly one header line. Versions of this plugin up to 0.1.8 wrote
// a moved log as one frame containing header + events; that decodes fine with
// zstdDecompressSync but the host skips the log while listing sessions. These
// helpers detect that exact legacy layout and re-frame it byte-for-byte.
const ZSTD_FRAME_MAGIC = 0xFD2FB528

// Return the end offset of the standard zstd frame starting at `start`, or -1
// when the frame is truncated / malformed. Mirrors the host's frame scanner.
function zstdFrameEnd(buf, start = 0) {
  let off = start
  if (off < 0 || off + 4 > buf.length) return -1
  if (buf.readUInt32LE(off) !== ZSTD_FRAME_MAGIC) return -1
  off += 4
  if (off >= buf.length) return -1
  const d = buf[off++]
  if (d & 8) return -1 // reserved descriptor bit
  const fcsFlag = d >> 6, single = (d >> 5) & 1, checksum = (d >> 2) & 1, dictFlag = d & 3
  if (!single) off += 1
  off += [0, 1, 2, 4][dictFlag]
  off += fcsFlag === 0 ? (single ? 1 : 0) : [0, 2, 4, 8][fcsFlag]
  if (off > buf.length) return -1
  for (;;) {
    if (off + 3 > buf.length) return -1
    const bh = buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16)
    off += 3
    const last = bh & 1, type = (bh >> 1) & 3, size = bh >>> 3
    if (type === 3) return -1 // reserved block type
    off += type === 1 ? 1 : size
    if (off > buf.length) return -1
    if (last) break
  }
  if (checksum) off += 4
  return off <= buf.length ? off : -1
}

// Node 22's zstdDecompressSync stops after the first frame of a concatenated
// stream (Node 24 decodes them all). DSH logs store the session header and
// event batches in separate frames, so decode each frame explicitly and join
// the results. This keeps exports, moves and attachment scans working on both.
function decompressZstdFrames(buf) {
  const parts = []
  let off = 0
  while (off < buf.length) {
    const end = zstdFrameEnd(buf, off)
    if (end < 0) throw new Error('zstd 流中包含无法解析的压缩帧')
    parts.push(zstdDecompressSync(buf.subarray(off, end)))
    off = end
  }
  if (!parts.length) throw new Error('zstd 流为空')
  return Buffer.concat(parts)
}

// Decode only the first frame and report whether it is a pure header frame.
// Returns null when the first frame cannot be parsed/decoded at all.
function inspectZstdHeaderFrame(raw) {
  const end = zstdFrameEnd(raw, 0)
  if (end < 0) return null
  let first
  try { first = zstdDecompressSync(raw.subarray(0, end)) } catch { return null }
  if (first.length === 0) return null
  const nl = first.indexOf(10)
  const pureHeader = nl === first.length - 1
  return { pureHeader, headerText: pureHeader ? first.subarray(0, nl).toString('utf8') : '', end }
}

// Inspect one .zstd artifact and, only when it matches the legacy framing bug,
// replace it atomically with a header-only frame followed by one body frame.
// Returns 'already' | 'healed' | 'unrepairable' | 'absent' | 'error'. The
// caller must ensure no host writer owns the file (lease/quiescence).
async function healLegacyZstdFile(filePath, expectedId) {
  let raw
  try { raw = await fsp.readFile(filePath) } catch (e) { return e?.code === 'ENOENT' ? 'absent' : 'error' }
  const first = inspectZstdHeaderFrame(raw)
  if (first?.pureHeader) {
    let h
    try { h = JSON.parse(first.headerText) } catch { return 'unrepairable' }
    if (!h || typeof h !== 'object' || Array.isArray(h) || h.type !== 'session' || h.id !== expectedId) return 'unrepairable'
    return 'already'
  }
  // Only fully decompressible v4-style JSONL logs are eligible. Real
  // corruption (undecodable, non-UTF-8, malformed lines, wrong id) is left
  // byte-for-byte untouched instead of being guessed at.
  let plain
  try { plain = decompressZstdFrames(raw) } catch { return 'unrepairable' }
  const text = plain.toString('utf8')
  if (!Buffer.from(text, 'utf8').equals(plain)) return 'unrepairable'
  const nl = text.indexOf('\n')
  if (nl <= 0) return 'unrepairable'
  const headerLine = text.slice(0, nl)
  let header
  try { header = JSON.parse(headerLine) } catch { return 'unrepairable' }
  if (!header || typeof header !== 'object' || Array.isArray(header) || header.type !== 'session' || header.id !== expectedId) return 'unrepairable'
  const rest = text.slice(nl + 1)
  if (!rest) return 'unrepairable'
  const lines = rest.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  if (!lines.length) return 'unrepairable'
  for (const line of lines) {
    let ev
    try { ev = JSON.parse(line) } catch { return 'unrepairable' }
    if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return 'unrepairable'
  }
  // Preserve every byte of the decoded payload; only zstd frame boundaries change.
  const out = Buffer.concat([
    zstdCompressSync(Buffer.from(headerLine + '\n', 'utf8')),
    zstdCompressSync(Buffer.from(rest, 'utf8')),
  ])
  try {
    if (!decompressZstdFrames(out).equals(plain)) return 'unrepairable'
    const check = inspectZstdHeaderFrame(out)
    if (!check || !check.pureHeader || check.headerText !== headerLine) return 'unrepairable'
  } catch { return 'unrepairable' }
  const dir = path.dirname(filePath)
  const base = path.basename(filePath)
  const tmp = path.join(dir, '.' + base + '.' + randomBytes(4).toString('hex') + '.repair.tmp')
  let st
  try { st = await fsp.stat(filePath) } catch { return 'error' }
  try {
    await fsp.writeFile(tmp, out, { mode: st.mode })
    if (!(await fsp.readFile(tmp)).equals(out)) throw new Error('repair temp verification failed')
    await fsp.rename(tmp, filePath)
  } catch {
    await fsp.rm(tmp, { force: true }).catch(() => {})
    return 'error'
  }
  return 'healed'
}

export function apply(ctx, config = {}) {
  const getSvc = (n) => { try { return ctx.get(n) } catch { return undefined } }
  const registry = () => getSvc('workspaceRegistry')
  const persistence = () => getSvc('sessionPersistence')
  const sessionsSvc = () => getSvc('sessions')
  const agentsSvc = () => getSvc('agents')
  const webServer = () => getSvc('webServer')

  function home() {
    try {
      const h = getSvc('dshHomePath')
      if (typeof h === 'function') return h()
    } catch { /* ignore */ }
    const raw = (process.env.DSH_HOME || '').trim()
    if (raw) return path.resolve(raw.startsWith('~') ? path.join(os.homedir(), raw.slice(1)) : raw)
    return path.join(os.homedir(), '.dsh')
  }
  const dataDir = () => (typeof config.dataDir === 'string' && config.dataDir.trim()) ? config.dataDir.trim() : path.join(home(), 'session-toolkit')
  const trashRoot = () => path.join(dataDir(), 'trash')
  const settingsPath = () => path.join(dataDir(), 'settings.json')
  const exportTempDir = () => path.join(dataDir(), 'tmp')
  const sessionsRoot = () => path.join(home(), 'sessions')
  const snapshotsRoot = () => path.join(home(), 'rewind-snapshots')
  const attachmentsRoot = () => path.join(home(), 'attachments', 'v1', 'objects')
  const projCacheDir = () => path.join(home(), 'storages', 'session_projcache', 'sessions')

  const delay = (ms) => new Promise(r => setTimeout(r, ms))

  // ---------------- settings ----------------
  const DEFAULT_SETTINGS = { retentionDays: 10, deleteSnapshots: true, scope: 'recommended' }
  async function readSettings() {
    try {
      const raw = JSON.parse(await fsp.readFile(settingsPath(), 'utf8'))
      return { ...DEFAULT_SETTINGS, ...(raw && typeof raw === 'object' ? raw : {}) }
    } catch { return { ...DEFAULT_SETTINGS } }
  }
  function normalizeSettings(input, base) {
    const s = { ...base }
    if (input.retentionDays !== undefined) {
      const raw = input.retentionDays
      const n = typeof raw === 'number' ? raw : (typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN)
      if (!Number.isInteger(n) || n < 0 || n > 365) throw Object.assign(new Error('保留天数需为 0–365 的整数（0 表示永不自动清理）'), { status: 400 })
      s.retentionDays = n
    }
    if (input.deleteSnapshots !== undefined) s.deleteSnapshots = input.deleteSnapshots === true
    if (input.scope === 'recommended' || input.scope === 'chat-only' || input.scope === 'custom') s.scope = input.scope
    if (input.scope === 'recommended') s.deleteSnapshots = true
    if (input.scope === 'chat-only') s.deleteSnapshots = false
    return s
  }
  async function writeSettings(s) {
    await fsp.mkdir(dataDir(), { recursive: true })
    const tmp = settingsPath() + '.' + randomBytes(4).toString('hex') + '.tmp'
    await fsp.writeFile(tmp, JSON.stringify(s, null, 2), 'utf8')
    await fsp.rename(tmp, settingsPath())
    return s
  }

  // ---------------- misc helpers ----------------
  function getAgent(id) {
    try {
      const store = agentsSvc()?.store
      const entry = store?.get?.(id)
      return entry?.agent ?? entry
    } catch { return undefined }
  }
  async function isActive(id) {
    const s = sessionsSvc()?.get?.(id)
    if (s && s.activeTurn !== undefined && s.activeTurn !== null) return true
    const a = getAgent(id)
    if (a && (a.status === 'running' || a.busy === true)) return true
    try {
      if (typeof ctx.waterfall === 'function') {
        const list = await ctx.waterfall('workspace/session-activity', { sessionId: id }, () => Promise.resolve([]))
        if (Array.isArray(list) && list.length > 0) return true
      }
    } catch { /* activity probe unavailable */ }
    return false
  }
  async function attachWorkspaces() {
    const r = registry()
    try { return r?.list?.() ?? [] } catch { return [] }
  }
  const memberIds = (entity) => Array.isArray(entity?.sessionIds) ? entity.sessionIds : (Array.isArray(entity?.record?.sessionIds) ? entity.record.sessionIds : [])
  // Stored membership without the registry's cwd-based candidate filtering.
  // Needed while moving: after the session path is rebound to the target, the
  // filtered view no longer lists the id under its OLD workspace, yet the
  // stored record still owns it and must be detached.
  const storedMemberIds = (entity) => Array.isArray(entity?.record?.sessionIds) ? entity.record.sessionIds : memberIds(entity)
  function archivedSet() {
    try { return new Set(registry()?.archivedSessionIds ?? []) } catch { return new Set() }
  }
  async function listAllHeaders() {
    const p = persistence()
    if (!p || typeof p.list !== 'function') return []
    const snaps = await p.list()
    const headers = (snaps || []).map(s => s?.header ?? s).filter(h => h && typeof h.id === 'string')
    // The host silently skips logs written by old plugin versions (header and
    // events in one zstd frame). Look only at logs the host did NOT list, heal
    // the legacy layout, then re-ask the host so the session reappears in the
    // sidebar/plugin lists and can be moved or trashed again.
    let healed = []
    try { healed = await healUnlistedLegacyLogs(new Set(headers.map(h => h.id))) } catch (e) {
      try { ctx.logger?.warn?.('session-toolkit: legacy log repair scan failed: ' + (e?.message || e)) } catch { /* ignore */ }
    }
    if (healed.length) {
      try { ctx.logger?.info?.(`session-toolkit: repaired ${healed.length} legacy single-frame session log(s)`) } catch { /* ignore */ }
      try {
        const fresh = await p.list()
        return (fresh || []).map(s => s?.header ?? s).filter(h => h && typeof h.id === 'string')
      } catch { /* keep the original list */ }
    }
    return headers
  }
  async function titleOf(id) {
    try {
      const j = JSON.parse(await fsp.readFile(path.join(projCacheDir(), id + '.json'), 'utf8'))
      const t = j?.record?.rows?.title?.val
      if (typeof t === 'string' && t.trim()) return t.trim()
    } catch { /* no cache */ }
    return ''
  }
  async function cacheMap() {
    const map = new Map()
    let names = []
    try { names = await fsp.readdir(projCacheDir()) } catch { return map }
    const files = names.filter(n => n.endsWith('.json'))
    let next = 0
    // Read the projection cache with a small worker pool instead of one
    // blocking read per file; many sessions used to make the list noticeably
    // slower on high-latency disks.
    const worker = async () => {
      while (next < files.length) {
        const n = files[next++]
        const id = n.slice(0, -5)
        try {
          const j = JSON.parse(await fsp.readFile(path.join(projCacheDir(), n), 'utf8'))
          const rows = j?.record?.rows
          map.set(id, { title: typeof rows?.title?.val === 'string' ? rows.title.val : '', lastPromptAt: rows?.sessionListMetadata?.val?.lastPromptAt ?? null })
        } catch { /* skip bad cache */ }
      }
    }
    await Promise.all(Array.from({ length: Math.min(8, files.length) }, () => worker()))
    return map
  }
  async function sessionArtifact(id) {
    const p = persistence()
    let st
    try { st = await p.stat(id) } catch { st = undefined }
    let loc = st?.location?.path
    if (typeof loc !== 'string' || !loc) {
      // fallback: locate via header
      try {
        const headers = await listAllHeaders()
        const h = headers.find(x => x.id === id)
        if (h && typeof p.locate === 'function') loc = p.locate(h)?.path
      } catch { /* ignore */ }
    }
    if (typeof loc !== 'string' || !loc) throw Object.assign(new Error('未找到该会话的持久化文件'), { status: 404 })
    return { path: loc, dir: path.dirname(loc), filename: path.basename(loc), stat: st }
  }
  async function readLog(id) {
    const art = await sessionArtifact(id)
    let raw = await fsp.readFile(art.path)
    if (art.path.endsWith('.zstd')) {
      try { raw = decompressZstdFrames(raw) } catch (e) { throw new Error('会话日志解压失败：' + (e?.message || e)) }
    }
    const text = raw.toString('utf8')
    const lines = text.split('\n').filter(s => s.trim() !== '')
    if (!lines.length) throw new Error('会话日志为空')
    let header, events = []
    try { header = JSON.parse(lines[0]) } catch { throw new Error('会话日志头无法解析') }
    for (let i = 1; i < lines.length; i++) { try { events.push(JSON.parse(lines[i])) } catch { /* skip packed/bad rows */ } }
    return { header, events, path: art.path, dir: art.dir }
  }

  // ---------------- legacy log auto-repair ----------------
  const healJobs = new Map()
  // Signature (size:mtimeMs) of files already proven unrepairable, so a broken
  // or unrelated log is not re-read on every list request.
  const unrepairableLogs = new Map()

  // Heal one orphaned log under the host write lease. Active/attached sessions
  // and logs with live writers are skipped; the next scan retries them.
  function healOrphanLog(logPath, id, dir) {
    const running = healJobs.get(logPath)
    if (running) return running
    const job = (async () => {
      try {
        const p = persistence()
        if (!p || typeof p.acquireLease !== 'function') return 'skipped'
        if (await isActive(id)) return 'skipped'
        if (sessionsSvc()?.get?.(id) !== undefined || getAgent(id) !== undefined) return 'skipped'
        if (sessionWriters(p, id).length) return 'skipped'
        let lease
        try { lease = await p.acquireLease(id, undefined, dir) } catch { return 'skipped' }
        if (!lease || typeof lease.release !== 'function') {
          try { await lease?.release?.() } catch { /* ignore */ }
          return 'skipped'
        }
        try {
          // Re-check after acquiring the lease: a client may have opened the
          // session between the first check and lock acquisition.
          if (await isActive(id)) return 'skipped'
          if (sessionsSvc()?.get?.(id) !== undefined || getAgent(id) !== undefined) return 'skipped'
          return await healLegacyZstdFile(logPath, id)
        } finally {
          try { await lease.release() } catch { /* ignore */ }
        }
      } catch { return 'error' }
    })()
    healJobs.set(logPath, job)
    try { return job } finally { job.then(() => { if (healJobs.get(logPath) === job) healJobs.delete(logPath) }, () => { if (healJobs.get(logPath) === job) healJobs.delete(logPath) }) }
  }

  async function healUnlistedLegacyLogs(knownIds) {
    const healed = []
    let projects = []
    try { projects = await fsp.readdir(sessionsRoot(), { withFileTypes: true }) } catch { return healed }
    for (const proj of projects) {
      if (!proj.isDirectory()) continue
      let dirs = []
      try { dirs = await fsp.readdir(path.join(sessionsRoot(), proj.name), { withFileTypes: true }) } catch { continue }
      for (const d of dirs) {
        if (!d.isDirectory()) continue
        const id = d.name
        if (!SESSION_ID_RE.test(id) || id.includes('..') || knownIds.has(id)) continue
        const dir = path.join(sessionsRoot(), proj.name, id)
        let names = []
        try { names = await fsp.readdir(dir) } catch { continue }
        const fn = ARTIFACT_NAMES.find(n => names.includes(n))
        if (!fn || !fn.endsWith('.zstd')) continue
        const fp = path.join(dir, fn)
        let st
        try { st = await fsp.stat(fp) } catch { continue }
        if (!st.isFile()) continue
        const sig = st.size + ':' + st.mtimeMs
        if (unrepairableLogs.get(fp) === sig) continue
        const res = await healOrphanLog(fp, id, dir)
        if (res === 'healed') { healed.push(id); unrepairableLogs.delete(fp) }
        else if (res === 'unrepairable' || res === 'absent' || res === 'error') unrepairableLogs.set(fp, sig)
      }
    }
    return healed
  }

  // ---------------- trash ----------------
  async function readTrashItems() {
    let names = []
    try { names = await fsp.readdir(trashRoot(), { withFileTypes: true }) } catch { return [] }
    const out = []
    for (const d of names) {
      if (!d.isDirectory()) continue
      try {
        const meta = JSON.parse(await fsp.readFile(path.join(trashRoot(), d.name, 'meta.json'), 'utf8'))
        // A valid item is exactly its own directory. Never trust an id read
        // from meta.json for folder paths; mismatched/tampered metadata is
        // ignored instead of being listed or purged outside the trash root.
        if (!meta || typeof meta !== 'object' || Array.isArray(meta)) continue
        if (typeof meta.id !== 'string' || meta.id !== d.name) continue
        if (!Array.isArray(meta.sessions)) continue
        if (!under(trashRoot(), path.join(trashRoot(), d.name))) continue
        out.push(meta)
      } catch { /* partial / invalid — ignore */ }
    }
    out.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    return out
  }
  function summarizeTrash(m, now = Date.now()) {
    const expiresAt = typeof m.expiresAt === 'number' ? m.expiresAt : null
    return {
      id: m.id, title: m.title || '未命名会话', createdAt: m.createdAt, expiresAt,
      remainingDays: expiresAt === null ? null : Math.max(0, Math.ceil((expiresAt - now) / DAY)),
      sessionCount: (m.sessions || []).length, rootIds: m.rootIds || [],
      archived: !!m.archived, workspaceIds: m.workspaceIds || [],
    }
  }
  async function groupFor(roots) {
    const headers = await listAllHeaders()
    const byId = new Map(headers.map(h => [h.id, h]))
    const children = new Map()
    for (const h of headers) {
      if (!h.parentSession || !isChildOrigin(h.origin)) continue
      if (!children.has(h.parentSession)) children.set(h.parentSession, [])
      children.get(h.parentSession).push(h)
    }
    const out = []
    const seen = new Set()
    for (const rootId of roots) {
      const root = byId.get(rootId)
      if (!root) throw Object.assign(new Error('未找到会话：' + rootId), { status: 404 })
      if (root.origin === 'subagent' || root.origin === 'side') throw Object.assign(new Error('这是子代理/侧边会话，请对其主会话操作'), { status: 400 })
      if (seen.has(rootId)) continue
      const ids = [rootId]
      const queue = [rootId]
      for (let i = 0; i < queue.length; i++) {
        for (const c of children.get(queue[i]) || []) {
          if (seen.has(c.id) || c.id === rootId) continue
          seen.add(c.id); ids.push(c.id); queue.push(c.id)
        }
      }
      seen.add(rootId)
      out.push({ rootId, ids })
    }
    return out
  }
  async function collectAttachmentIds(ids) {
    const set = new Set()
    for (const id of ids) {
      try {
        const { events } = await readLog(id)
        const re = /sha256:[0-9a-f]{64}/g
        for (const ev of events) {
          if (ev?.type !== 'user/message' && ev?.type !== 'assistant/message' && ev?.type !== 'tool/result') continue
          const s = JSON.stringify(ev)
          let m; while ((m = re.exec(s))) set.add(m[0])
        }
      } catch (e) {
        // An incomplete attachment list must never be written into trash meta:
        // a later purge would treat referenced objects as unreferenced.
        throw Object.assign(new Error(`无法读取会话「${id}」的附件引用，已取消操作：${e?.message || e}`), { status: 500, code: 'attachment-scan-failed' })
      }
    }
    return [...set]
  }
  function sessionWriters(p, id) {
    const writers = new Set()
    try {
      const direct = p?.tracker?.writers?.get?.(id)
      if (direct) writers.add(direct)
      const handles = p?.tracker?.openHandles
      if (handles && typeof handles[Symbol.iterator] === 'function') {
        for (const h of handles) if (h.id === id && h.access === 'write') writers.add(h)
      }
    } catch { /* ignore */ }
    return [...writers]
  }
  async function withTimeout(promise, ms, label) {
    let timer
    try {
      await Promise.race([promise, new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(label + '超时')), ms) })])
    } finally { clearTimeout(timer) }
  }
  function teardownFail(message, code = 'session-teardown-failed', cause) {
    return Object.assign(new Error(message), { status: 409, code, cause })
  }
  // Close an open (not running) host session without leaving an AgentLoop or a
  // writer that still targets the old directory. The controller discards the
  // AgentHandle.dispose returned by agents.create/resume, so for a live agent
  // use its own quiesce methods: cancel(disposed) -> whenIdle -> scope.dispose.
  // Only after the runtime is quiescent flush, close handles and detach. Every
  // step is mandatory: a failure aborts the caller BEFORE any file is touched.
  async function teardownLive(id) {
    const p = persistence()
    const svc = sessionsSvc()
    const agents = agentsSvc()
    const s = svc?.get?.(id)
    const a = getAgent(id)
    const writers = sessionWriters(p, id)
    if (!s && !a && writers.length === 0) return
    // Validate capabilities before starting any destructive step.
    if (a) {
      if (typeof a.cancel !== 'function' || typeof a.whenIdle !== 'function' || typeof a.scope?.dispose !== 'function') {
        throw teardownFail('该会话仍由宿主运行时持有，且当前宿主无法安全卸载它；请先关闭会话后再试。', 'session-live-unsupported')
      }
    }
    if (s && typeof svc.flush !== 'function') throw teardownFail('当前宿主无法刷新会话，已取消操作。', 'session-live-unsupported')
    if (writers.some(w => typeof w.close !== 'function')) throw teardownFail('会话仍有无法关闭的写入句柄，已取消操作。', 'session-live-unsupported')

    // Mirror AgentLoop.handle.dispose as closely as the exposed API allows:
    // cancel -> await whenIdle -> dispose scope -> flush/close data -> detach.
    // Attempt every cleanup step even if an earlier one fails, then abort the
    // caller's file operation if anything failed.
    const failures = []
    const step = async (label, fn) => {
      try { await fn() } catch (e) { failures.push(label + '：' + (e?.message || e)) }
    }
    let idleOk = true
    if (a) {
      await step('取消会话运行时', () => a.cancel({ kind: 'disposed' }, { keepInbox: true }))
      await step('等待会话空闲', async () => {
        await withTimeout(Promise.resolve().then(() => a.whenIdle()), 30000, '等待会话空闲')
        if (a.status === 'running') throw new Error('会话仍在运行')
      })
      idleOk = failures.length === 0
      // Like the host disposer, always release the agent scope even when idle
      // waiting failed; otherwise its listeners/timers would live forever.
      await step('卸载会话运行时', () => withTimeout(Promise.resolve().then(() => a.scope.dispose()), 10000, '卸载会话运行时'))
    }
    if (s) {
      await step('刷新会话', () => withTimeout(Promise.resolve().then(() => svc.flush(s)), 10000, '刷新会话'))
    }
    for (const w of writers) {
      await step('关闭会话写入', () => withTimeout(Promise.resolve().then(() => w.close()), 10000, '关闭会话写入'))
    }
    if (sessionWriters(p, id).length) failures.push('关闭后仍检测到会话写入句柄')
    await step('等待持久化收尾', async () => {
      const retirement = p?.coordinator?.retirements?.get?.(id)
      if (retirement) await withTimeout(retirement, 10000, '等待持久化收尾')
    })

    // Detach session first: SessionStore emits api-session/removed. Detaching
    // the agent afterwards only emits agent/disposed (sessions.get is already
    // empty, so the controller does not publish api-session/added again).
    let sessionDetached = !s
    if (s) {
      const entry = svc.store?.get?.(id)
      if (entry === undefined && svc.store) sessionDetached = true
      else if (!entry || typeof entry.detach !== 'function') failures.push('宿主未提供会话分离接口')
      else {
        await step('分离会话', async () => {
          await withTimeout(Promise.resolve().then(() => entry.detach()), 5000, '分离会话')
          if (svc.store.get(id) === entry) {
            if (typeof svc.detachEntered !== 'function') throw new Error('会话仍在宿主内存中')
            await withTimeout(Promise.resolve().then(() => svc.detachEntered(entry)), 5000, '分离会话')
          }
          if (svc.store.get(id) === entry) throw new Error('会话仍在宿主内存中')
        })
        sessionDetached = svc.store?.get?.(id) !== entry
      }
    }
    if (a) {
      const store = agents?.store
      if (!store || typeof store.get !== 'function') failures.push('宿主未提供代理注册表')
      else {
        await step('分离代理', async () => {
          const entry = store.get(id)
          if (entry === undefined) return
          if (entry.agent === a && typeof agents.detachEntered === 'function') await withTimeout(Promise.resolve().then(() => agents.detachEntered(entry)), 5000, '分离代理')
          else if (entry === a || entry.agent === a) { if (store.delete(id) === false && typeof store.delete === 'function') throw new Error('无法从代理注册表删除') }
          else throw new Error('代理注册表条目与待卸载代理不一致')
          const left = store.get(id)
          if (left && (left === entry || left.agent === a || left === a)) throw new Error('代理仍在宿主内存中')
        })
      }
    }
    if (failures.length) {
      const unsupported = /未提供/.test(failures.join(''))
      throw teardownFail('会话运行时未能安全卸载，已取消操作：' + failures.join('；'), unsupported ? 'session-live-unsupported' : 'session-teardown-failed')
    }
  }
  async function removeFromWorkspacesAndArchive(id) {
    const r = registry()
    for (const entity of await attachWorkspaces()) {
      if (memberIds(entity).includes(id)) {
        try { await entity.detachSession(id) } catch (e) { ctx.logger?.warn?.('session-toolkit: detachSession: ' + (e?.message || e)) }
      }
    }
    try { if (typeof r?.unarchiveSession === 'function') await r.unarchiveSession(id) } catch { /* ignore */ }
    try { if (typeof r?.unpinSession === 'function') await r.unpinSession(id) } catch { /* ignore */ }
  }
  async function movePath(src, dst) {
    await fsp.mkdir(path.dirname(dst), { recursive: true })
    try { await fsp.rename(src, dst) } catch (e) {
      if (e?.code !== 'EXDEV') throw e
      await fsp.cp(src, dst, { recursive: true })
      await fsp.rm(src, { recursive: true, force: true })
    }
  }
  async function dirExists(p) { try { return (await fsp.stat(p)).isDirectory() } catch { return false } }

  async function moveToTrash(roots) {
    return withMutationLock(() => moveToTrashLocked(roots))
  }
  async function moveToTrashLocked(roots) {
    const settings = await readSettings()
    const groups = await groupFor(roots)
    const items = []
    for (const g of groups) {
      // validate
      for (const id of g.ids) assertId(id)
      const rootTitle = (await titleOf(g.rootId)) || '未命名会话'
      const sessions = []
      for (const id of g.ids) {
        const active = await isActive(id)
        if (active) {
          const t = (await titleOf(id)) || id
          throw Object.assign(new Error(`会话「${t}」正在运行，请先停止后再移入回收站`), { status: 409, code: 'session-active' })
        }
      }
      const trashId = `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`
      const itemDir = path.join(trashRoot(), trashId)
      const wsIds = []
      const arch = archivedSet()
      const archivedBefore = new Set(g.ids.filter(id => arch.has(id)))
      const wasArchived = archivedBefore.has(g.rootId)
      for (const entity of await attachWorkspaces()) {
        if (g.ids.some(id => memberIds(entity).includes(id))) wsIds.push(entity.id)
      }
      const attachments = await collectAttachmentIds(g.ids)
      const movedSessions = []
      const movedSnaps = []
      const movedCaches = []
      const touchedIds = []
      try {
        for (const id of g.ids) {
          const art = await sessionArtifact(id)
          if (!under(sessionsRoot(), art.dir)) throw new Error('会话目录不在 DSH 会话根目录内，已拒绝操作')
          // Live open/idle sessions are safely quiesced first; failures abort
          // the batch before its files or memberships are changed.
          await teardownLive(id)
          touchedIds.push(id)
          await removeFromWorkspacesAndArchive(id)
          const target = path.join(itemDir, 'sessions', id)
          await movePath(art.dir, target)
          movedSessions.push({ id, originalRel: path.relative(sessionsRoot(), art.dir), title: (await titleOf(id)) || '' })
          // projection cache file: 随会话一起移入回收站（恢复时再放回），避免残留标题与丢失标题
          try {
            const cacheFile = path.join(projCacheDir(), id + '.json')
            if (existsSync(cacheFile)) {
              await movePath(cacheFile, path.join(itemDir, 'cache', id + '.json'))
              movedCaches.push(id)
            }
          } catch { /* cache is derived data; safe to skip */ }
          if (!sessionsSvc()?.get?.(id)) { try { ctx.emit?.('api-session/removed', id) } catch { /* ignore */ } }
          // rewind snapshots
          if (settings.deleteSnapshots) {
            const snapSrc = path.join(snapshotsRoot(), id)
            if (await dirExists(snapSrc)) {
              await movePath(snapSrc, path.join(itemDir, 'snapshots', id))
              movedSnaps.push(id)
            }
          }
        }
        const createdAt = Date.now()
        const meta = {
          schema: 1, id: trashId, title: rootTitle, createdAt,
          expiresAt: settings.retentionDays > 0 ? createdAt + settings.retentionDays * DAY : null,
          rootIds: [g.rootId], sessions: movedSessions, workspaceIds: wsIds, archived: wasArchived, attachments,
        }
        await fsp.mkdir(itemDir, { recursive: true })
        await fsp.writeFile(path.join(itemDir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8')
        items.push(summarizeTrash(meta, createdAt))
      } catch (e) {
        // Roll back what was already moved/touched. Never delete the staging
        // directory if any reverse move failed: it is the only remaining copy.
        let rollbackFailed = false
        for (const s of [...movedSessions].reverse()) {
          const target = path.join(sessionsRoot(), s.originalRel)
          try { if (await dirExists(path.join(itemDir, 'sessions', s.id))) await movePath(path.join(itemDir, 'sessions', s.id), target) } catch { rollbackFailed = true }
        }
        for (const id of movedSnaps) {
          try { if (await dirExists(path.join(itemDir, 'snapshots', id))) await movePath(path.join(itemDir, 'snapshots', id), path.join(snapshotsRoot(), id)) } catch { rollbackFailed = true }
        }
        for (const id of movedCaches) {
          try { const src = path.join(itemDir, 'cache', id + '.json'); if (existsSync(src)) await movePath(src, path.join(projCacheDir(), id + '.json')) } catch { rollbackFailed = true }
        }
        // Re-attach every touched session (a failure can happen after detach
        // but before the session was pushed to movedSessions).
        for (const wsId of wsIds) {
          try {
            const ent = (await attachWorkspaces()).find(w => w.id === wsId)
            if (!ent) continue
            for (const id of touchedIds) { try { await ent.attachSession?.(id) } catch { /* best effort */ } }
          } catch { /* ignore */ }
        }
        // Restore the archive state captured before the operation. Previously
        // this only read prev.archived from a meta file that is written at the
        // very end, so every rollback silently lost the archived flag.
        for (const id of touchedIds) {
          if (archivedBefore.has(id)) { try { await registry()?.archiveSession?.(id, { stopActivity: false }) } catch { /* best effort */ } }
        }
        if (!rollbackFailed) { try { await fsp.rm(itemDir, { recursive: true, force: true }) } catch { /* ignore */ } }
        else e.message = `${e.message || e}（回滚未完整完成，残留副本保留在 ${itemDir}）`
        throw e
      }
    }
    return items
  }

  async function writeTrashMeta(itemDir, meta) {
    const file = path.join(itemDir, 'meta.json')
    const tmp = file + '.' + randomBytes(4).toString('hex') + '.tmp'
    await fsp.writeFile(tmp, JSON.stringify(meta, null, 2), 'utf8')
    await fsp.rename(tmp, file)
  }
  async function restoreTrash(trashIds) {
    return withMutationLock(() => restoreTrashLocked(trashIds))
  }
  async function restoreTrashLocked(trashIds) {
    const metas = await readTrashItems()
    const byId = new Map(metas.map(m => [m.id, m]))
    const restored = []
    const warnings = []
    let partial = false
    const seen = new Set()
    for (const tid of trashIds) {
      if (seen.has(tid)) continue
      seen.add(tid)
      const m = byId.get(tid)
      if (!m) { warnings.push('回收站条目不存在：' + tid); continue }
      const itemDir = path.join(trashRoot(), tid)
      if (!under(trashRoot(), itemDir)) { warnings.push('非法的回收站条目路径：' + tid); partial = true; continue }
      // Remaining un-restored sessions. The meta file is rewritten atomically
      // after every successful session move, so a partial restore/failure/crash
      // never loses track of the copies that are still inside the trash item.
      let remaining = Array.isArray(m.sessions) ? [...m.sessions] : []
      let itemIncomplete = false
      let auxLeftover = false
      let stopEntry = false
      for (const s of [...remaining]) {
        if (stopEntry) break
        if (!s || typeof s.id !== 'string' || !SESSION_ID_RE.test(s.id) || s.id.includes('..')) {
          warnings.push('回收站条目包含非法会话记录，已保留原目录'); itemIncomplete = true; continue
        }
        const src = path.join(itemDir, 'sessions', s.id)
        if (!(await dirExists(src))) {
          warnings.push('会话副本缺失，已保留在回收站：' + (s.title || s.id)); itemIncomplete = true; continue
        }
        const target = typeof s.originalRel === 'string' ? path.join(sessionsRoot(), s.originalRel) : ''
        if (!target || !under(sessionsRoot(), target)) {
          warnings.push('恢复目标不在 DSH 会话根目录内，已跳过：' + (s.title || s.id)); itemIncomplete = true; continue
        }
        try {
          if (existsSync(target)) {
            warnings.push('目标位置已存在同名会话目录，已跳过：' + (s.title || s.id)); itemIncomplete = true; continue
          }
          // Restore must not put an old single-frame log back where the host
          // still cannot list it. Repair it while it is still owned by trash.
          try {
            const logFn = ARTIFACT_NAMES.find(fn => existsSync(path.join(src, fn)))
            if (logFn && logFn.endsWith('.zstd')) {
              const repair = await healLegacyZstdFile(path.join(src, logFn), s.id)
              if (repair === 'unrepairable' || repair === 'error') {
                warnings.push(`会话「${s.title || s.id}」的日志格式异常，未能自动修复，恢复后可能不会出现在会话列表中`)
              }
            }
          } catch { warnings.push(`会话「${s.title || s.id}」的日志格式检查失败，已按原样恢复`) }
          await movePath(src, target)
        } catch (e) {
          warnings.push('恢复失败：' + (e?.message || e)); itemIncomplete = true; continue
        }
        // The session file is now back in DSH. Record that immediately so the
        // trash never advertises a session whose only copy already moved out.
        restored.push(s.id)
        // snapshot restore (never overwrite, never discard a conflicted copy)
        const snapSrc = path.join(itemDir, 'snapshots', s.id)
        if (await dirExists(snapSrc)) {
          const snapDst = path.join(snapshotsRoot(), s.id)
          try {
            if (existsSync(snapDst)) {
              auxLeftover = true; itemIncomplete = true
              warnings.push(`会话「${s.title || s.id}」已恢复，但快照目标已存在；回收站中的快照副本已保留，请确认后手动处理`)
            } else await movePath(snapSrc, snapDst)
          } catch (e) {
            auxLeftover = true; itemIncomplete = true
            warnings.push(`会话「${s.title || s.id}」已恢复，但快照恢复失败；快照副本仍保留在回收站：${e?.message || e}`)
          }
        }
        // projection cache restore (derived data; keeps title until host rebuilds it)
        try {
          const cacheSrc = path.join(itemDir, 'cache', s.id + '.json')
          const cacheDst = path.join(projCacheDir(), s.id + '.json')
          if (existsSync(cacheSrc) && !existsSync(cacheDst)) await movePath(cacheSrc, cacheDst)
        } catch { /* derived cache is best effort */ }
        // membership
        try {
          const r = registry()
          let attached = false
          for (const wsId of m.workspaceIds || []) {
            const ent = (await attachWorkspaces()).find(w => w.id === wsId)
            if (ent) { try { await ent.attachSession(s.id); attached = true } catch (e) { warnings.push('恢复归属失败：' + (e?.message || e)) } }
          }
          if (!attached) {
            // fall back to any workspace with matching cwd
            let cwd
            try { const log = await readLog(s.id); cwd = log.header?.cwd } catch { /* ignore */ }
            if (cwd) {
              for (const ent of await attachWorkspaces()) {
                const wp = ent.path || ent.record?.path
                if (wp && path.resolve(wp).toLowerCase() === path.resolve(cwd).toLowerCase()) { try { await ent.attachSession(s.id); attached = true; break } catch { /* ignore */ } }
              }
            }
          }
          if (m.archived) { try { await r?.archiveSession?.(s.id, { stopActivity: false }) } catch (e) { warnings.push('恢复归档状态失败：' + (e?.message || e)) } }
          if (!attached) warnings.push(`会话「${s.title || s.id}」已恢复到磁盘，但原工作区已不存在，需在界面中重新归属`)
        } catch (e) { warnings.push('恢复归属失败：' + (e?.message || e)) }
        const next = remaining.filter(x => x !== s)
        try {
          await writeTrashMeta(itemDir, { ...m, sessions: next })
          m.sessions = next
          remaining = next
        } catch (e) {
          // Keep the on-disk copy of meta intact; the already-restored session
          // is accounted for in `restored`, and nothing else is moved for this
          // entry. A retry will skip that session's missing trash copy.
          warnings.push(`回收站索引更新失败，已停止恢复该条目其余会话：${e?.message || e}`)
          itemIncomplete = true
          stopEntry = true
        }
      }
      if (itemIncomplete) partial = true
      // Even when meta.sessions is empty, auxiliary files (e.g. a snapshot
      // that conflicted with an existing destination) may still be the only
      // copies. Never remove a non-empty item just because it was retried.
      let leftovers = false
      if (remaining.length === 0) {
        for (const sub of ['sessions', 'snapshots', 'cache']) {
          try { if ((await fsp.readdir(path.join(itemDir, sub))).length) leftovers = true } catch (e) { if (e?.code !== 'ENOENT') leftovers = true }
        }
        if (leftovers) {
          partial = true
          if (!auxLeftover) warnings.push(`回收站条目「${m.title || tid}」仍有未恢复的辅助文件，已保留在回收站`)
        }
      }
      if (!stopEntry && remaining.length === 0 && !auxLeftover && !leftovers) {
        try { await fsp.rm(itemDir, { recursive: true, force: true }) } catch (e) {
          warnings.push(`回收站空条目清理失败：${e?.message || e}`)
          partial = true
        }
      }
    }
    return { restored: restored.length, warnings, partial }
  }

  async function referencedAttachmentIds(excludeTrashId) {
    const refs = new Set()
    let complete = true
    const re = /sha256:[0-9a-f]{64}/g
    // Existing trash items. Unlike readTrashItems(), unreadable/incomplete
    // metadata is NOT skipped silently: it makes the whole scan inconclusive.
    let trashDirs = []
    try { trashDirs = await fsp.readdir(trashRoot(), { withFileTypes: true }) } catch (e) { if (e?.code !== 'ENOENT') complete = false }
    for (const d of trashDirs) {
      if (!d.isDirectory() || d.name === excludeTrashId) continue
      try {
        const m = JSON.parse(await fsp.readFile(path.join(trashRoot(), d.name, 'meta.json'), 'utf8'))
        if (!Array.isArray(m.attachments)) complete = false
        else for (const a of m.attachments) { if (typeof a === 'string') refs.add(a); else complete = false }
      } catch { complete = false }
    }
    // On-disk session logs. Any error other than "not there" means some
    // references may be unknown, so purge must keep candidate attachments.
    async function scanDir(projDir) {
      let entries = []
      try { entries = await fsp.readdir(projDir, { withFileTypes: true }) } catch (e) { if (e?.code !== 'ENOENT') complete = false; return }
      for (const ent of entries) {
        if (!ent.isDirectory()) continue
        const sdir = path.join(projDir, ent.name)
        for (const fn of ARTIFACT_NAMES) {
          const fp = path.join(sdir, fn)
          let st
          try { st = await fsp.stat(fp) } catch (e) { if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') continue; complete = false; continue }
          if (!st.isFile()) { complete = false; continue }
          try {
            let buf = await fsp.readFile(fp)
            if (fn.endsWith('.zstd')) buf = decompressZstdFrames(buf)
            const text = buf.toString('utf8')
            re.lastIndex = 0
            let mm; while ((mm = re.exec(text))) refs.add(mm[0])
          } catch { complete = false }
          break
        }
      }
    }
    let projects = []
    try { projects = await fsp.readdir(sessionsRoot(), { withFileTypes: true }) } catch (e) { if (e?.code !== 'ENOENT') complete = false }
    for (const p of projects) {
      if (p.isDirectory()) await scanDir(path.join(sessionsRoot(), p.name))
    }
    return { refs, complete }
  }

  async function purgeTrash(trashIds) {
    return withMutationLock(() => purgeTrashLocked(trashIds))
  }
  async function purgeTrashLocked(trashIds) {
    const metas = await readTrashItems()
    const targets = trashIds === undefined || trashIds === null ? metas : metas.filter(m => trashIds.includes(m.id))
    let purged = 0, warnings = []
    const attToCheck = new Set()
    for (const m of targets) {
      const target = typeof m.id === 'string' ? path.join(trashRoot(), m.id) : ''
      if (!target || !under(trashRoot(), target)) { warnings.push('跳过非法的回收站条目路径：' + String(m.id)); continue }
      try { await fsp.rm(target, { recursive: true, force: true }); purged++ } catch (e) { warnings.push('清理条目失败：' + (e?.message || e)) }
      for (const a of Array.isArray(m.attachments) ? m.attachments : []) attToCheck.add(a)
    }
    // attachments: delete only when no session / other trash item references them
    let removedAttachments = 0
    if (attToCheck.size) {
      let refs = new Set()
      let scanComplete = true
      try {
        const scan = await referencedAttachmentIds(undefined)
        refs = scan.refs
        scanComplete = scan.complete === true
      } catch (e) {
        scanComplete = false
        warnings.push('附件引用扫描失败：' + (e?.message || e))
      }
      if (!scanComplete) {
        warnings.push('附件引用扫描不完整，已保留所有候选附件（它们可能仍被其他会话或回收站条目引用）')
      } else {
        for (const a of attToCheck) {
          if (typeof a !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(a)) { warnings.push('跳过非法的附件引用记录'); continue }
          if (refs.has(a)) continue
          const hash = a.slice('sha256:'.length)
          const fp = path.join(attachmentsRoot(), hash.slice(0, 2), hash)
          try { await fsp.rm(fp, { force: true }); removedAttachments++ } catch (e) { warnings.push('删除附件失败：' + (e?.message || e)) }
        }
      }
    }
    return { purged, removedAttachments, warnings }
  }

  async function purgeExpired() {
    const metas = await readTrashItems()
    const now = Date.now()
    const expired = metas.filter(m => typeof m.expiresAt === 'number' && m.expiresAt <= now).map(m => m.id)
    if (expired.length) {
      const r = await purgeTrash(expired)
      ctx.logger?.info?.(`session-toolkit: 自动清理回收站 ${r.purged} 项`)
    }
    // 清理上次导出遗留的临时目录
    try {
      const tmp = exportTempDir()
      let names = []
      try { names = await fsp.readdir(tmp) } catch { /* none */ }
      for (const n of names) {
        const fp = path.join(tmp, n)
        try { const st = await fsp.stat(fp); if (now - st.mtimeMs > DAY) await fsp.rm(fp, { recursive: true, force: true }) } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }

  // ---------------- move workspace ----------------
  async function moveSession(sessionId, targetWorkspaceId) {
    return withMutationLock(() => moveSessionLocked(sessionId, targetWorkspaceId))
  }
  async function moveSessionLocked(sessionId, targetWorkspaceId) {
    assertId(sessionId); assertWsId(targetWorkspaceId)
    const r = registry()
    const p = persistence()
    if (!p || typeof p.locate !== 'function') throw new Error('当前持久化后端无法定位会话工件，暂不支持移动')
    const target = (await attachWorkspaces()).find(e => e.id === targetWorkspaceId)
    if (!target) throw Object.assign(new Error('目标工作区不存在'), { status: 404, code: 'workspace-not-found' })
    const targetPath = target.path || target.record?.path
    if (await isActive(sessionId)) throw Object.assign(new Error('该会话正在运行，请先停止后再移动。'), { status: 409, code: 'session-active' })
    const headers = await listAllHeaders()
    const header0 = headers.find(h => h.id === sessionId)
    if (!header0) throw Object.assign(new Error('未找到会话'), { status: 404 })
    if (header0.origin === 'subagent' || header0.origin === 'side') throw Object.assign(new Error('子代理/侧边会话不支持跨工作区移动'), { status: 400 })
    const art0 = await sessionArtifact(sessionId)
    if (!under(sessionsRoot(), art0.dir)) throw new Error('会话目录不在 DSH 会话根目录内，已拒绝操作')
    let currentCanonical
    try { currentCanonical = await fsp.realpath(header0.cwd ?? '') } catch { /* ignore */ }
    let targetCanonical
    try { targetCanonical = await fsp.realpath(targetPath) } catch { targetCanonical = targetPath }
    if (header0.cwd && (path.resolve(header0.cwd).toLowerCase() === path.resolve(targetPath).toLowerCase() || currentCanonical === targetCanonical)) {
      // already located there: just repair membership if needed
      const mine = (await attachWorkspaces()).filter(e => storedMemberIds(e).includes(sessionId)).map(e => e.id)
      if (mine.includes(target.id) && mine.length === 1) return { ok: true, moved: false, message: '会话已在该工作区中' }
      for (const ent of await attachWorkspaces()) if (ent.id !== target.id && storedMemberIds(ent).includes(sessionId)) await ent.detachSession(sessionId)
      await target.attachSession(sessionId)
      return { ok: true, moved: false, message: '已修正会话的工作区归属' }
    }
    // Open but idle session: gracefully cancel/await, dispose loop, flush and
    // close writers and detach from both host stores before touching disk.
    // Any failure here aborts the operation with the session still intact.
    if (sessionsSvc()?.get?.(sessionId) !== undefined || getAgent(sessionId)) await teardownLive(sessionId)
    // Host backends serialize writers via acquireLease on every platform
    // (Windows uses a named semaphore, POSIX a session.lock file).
    if (typeof p.acquireLease !== 'function') {
      throw Object.assign(new Error('当前持久化后端不支持会话租约，无法安全移动'), { status: 503, code: 'lease-unsupported' })
    }
    let lease
    try { lease = await p.acquireLease(sessionId, undefined, art0.dir) } catch (e) {
      throw Object.assign(new Error('会话当前正被占用，无法移动：' + (e?.message || e)), { status: 409, code: 'session-busy' })
    }
    if (!lease || typeof lease.release !== 'function') {
      try { await lease?.release?.() } catch { /* ignore */ }
      throw Object.assign(new Error('持久化后端返回了无效的会话租约，无法安全移动'), { status: 503, code: 'lease-unsupported' })
    }
    const oldPath = art0.path
    const oldDir = art0.dir
    const lockPath = path.join(oldDir, 'session.lock')
    let moved = false
    let hiddenOld = null
    let newPath = null
    try {
      // Re-check after acquiring the lease: a client may have resumed the
      // session while teardown/lease acquisition was awaiting.
      if (await isActive(sessionId)) throw Object.assign(new Error('该会话正在运行，请先停止后再移动。'), { status: 409, code: 'session-active' })
      const liveNow = sessionsSvc()?.get?.(sessionId) !== undefined || getAgent(sessionId) !== undefined
      if (liveNow) {
        // A writer already owns the lease we just acquired, so the host cannot
        // have admitted a new writer between teardown and this check. Seeing
        // one means an in-flight lifecycle transition; refuse rather than
        // leave a half-lived loop pointed at the old directory.
        throw Object.assign(new Error('会话在移动期间被重新打开，已取消移动，请关闭后重试。'), { status: 409, code: 'session-live-raced' })
      }
      // sibling files must not exist
      let siblings = []
      siblings = (await fsp.readdir(oldDir)).filter(n => n !== path.basename(oldPath) && !(n === 'session.lock' && existsSync(lockPath)))
      if (siblings.length) throw new Error('源会话目录含额外文件，已停止移动：' + siblings.join('、'))
      const raw = await fsp.readFile(oldPath)
      let buf = raw
      if (oldPath.endsWith('.zstd')) { try { buf = decompressZstdFrames(raw) } catch (e) { throw new Error('会话日志解压失败：' + (e?.message || e)) } }
      const text = buf.toString('utf8')
      const nlAt = text.indexOf('\n')
      if (nlAt === -1) throw new Error('会话文件缺少头行，数据可能受损')
      const headerLine = text.slice(0, nlAt)
      let oldHeader; try { oldHeader = JSON.parse(headerLine) } catch { throw new Error('会话文件头行无法解析') }
      if (oldHeader.id !== sessionId) throw new Error('会话文件头 id 与请求不符，拒绝移动')
      const oldVersion = oldHeader.version
      const newHeader = { ...oldHeader, cwd: targetPath }
      const located = p.locate(newHeader)
      if (!located || typeof located.path !== 'string') throw new Error('持久化后端无法定位目标位置的会话文件')
      if (!under(sessionsRoot(), path.dirname(located.path))) throw new Error('目标会话目录不在 DSH 会话根目录内')
      if (process.platform === 'win32' && targetCanonical && located.path && !path.resolve(located.path).toLowerCase().includes(path.basename(targetCanonical).toLowerCase())) { /* informational */ }
      newPath = path.join(path.dirname(located.path), path.basename(oldPath))
      let targetDir = path.dirname(newPath)
      await fsp.mkdir(targetDir, { recursive: true })
      // do not overwrite
      if (existsSync(newPath)) throw new Error('目标位置已存在会话文件，拒绝覆盖')
      if (oldPath === newPath) throw new Error('会话源路径与目标路径相同，但 cwd 不一致，已拒绝覆盖')

      let rest = text.slice(nlAt + 1)
      // rehome body: only if a working-directory/change event exists
      const terminated = rest.endsWith('\n')
      const body = terminated ? rest.slice(0, -1) : rest
      if (body !== '') {
        const lines = body.split('\n')
        let lastChange; let unsafe = false
        for (let i = 0; i < lines.length; i++) {
          let ev; try { ev = JSON.parse(lines[i]) } catch { unsafe = true; continue }
          if (!ev || typeof ev !== 'object') { unsafe = true; continue }
          if (ev.seq !== undefined && ev.seq !== i) unsafe = true
          if (ev.type === 'working-directory/change') lastChange = ev.data?.cwd
        }
        if (lastChange !== undefined && lastChange !== targetPath) {
          if (unsafe) throw Object.assign(new Error('会话日志包含压缩行或已改动的工作目录历史，无法安全同步，已取消移动'), { status: 409, code: 'working-directory-sync-unsafe' })
          const appended = JSON.stringify({ type: 'working-directory/change', seq: lines.length, time: Date.now(), data: { cwd: targetPath } })
          rest = `${body}\n${appended}\n`
        }
      }
      let outBuf
      if (oldPath.endsWith('.zstd')) {
        // DSH's JSONL format requires the FIRST zstd frame to contain only the
        // header line; event batches are separate following frame(s). Keeping
        // header+events in one frame hides events from the host's prefix
        // decoder (assertZstdHeaderFrame). Use independent frames here.
        const headerFrame = zstdCompressSync(Buffer.from(JSON.stringify(newHeader) + '\n', 'utf8'))
        outBuf = rest.length
          ? Buffer.concat([headerFrame, zstdCompressSync(Buffer.from(rest, 'utf8'))])
          : headerFrame
      } else {
        outBuf = Buffer.from(JSON.stringify(newHeader) + '\n' + rest, 'utf8')
      }
      // write temp then swap
      const tempNew = path.join(targetDir, '.' + path.basename(oldPath) + '.' + randomBytes(4).toString('hex') + '.tmp')
      try { await fsp.writeFile(tempNew, outBuf) } catch (e) {
        await fsp.rm(tempNew, { force: true }).catch(() => {})
        throw new Error('写入目标会话临时文件失败：' + (e?.message || e))
      }
      hiddenOld = oldPath + '.' + randomBytes(4).toString('hex') + '.tmp'
      try { await fsp.rename(oldPath, hiddenOld) } catch (e) { await fsp.rm(tempNew, { force: true }); throw new Error('移动失败（无法隐藏旧会话文件）：' + (e?.message || e)) }
      try { await fsp.rename(tempNew, newPath) } catch (e) {
        let restored = false
        try { await fsp.rename(hiddenOld, oldPath); hiddenOld = null; restored = true } catch { /* reported below */ }
        await fsp.rm(tempNew, { force: true }).catch(() => {})
        if (!restored) throw new Error('移动发布失败，且原始会话未能自动恢复；原始文件保留在 ' + hiddenOld + '：' + (e?.message || e))
        throw new Error('移动发布失败，原始会话已恢复：' + (e?.message || e))
      }
      moved = true
      // update in-memory caches of workspace registry
      let invalidPrev; let hadInvalidPrev = false
      try { hadInvalidPrev = !!r.invalidSessionPaths?.has?.(sessionId); invalidPrev = r.invalidSessionPaths?.get?.(sessionId) } catch { /* ignore */ }
      try { r.headers?.set?.(sessionId, newHeader) } catch { /* ignore */ }
      try { r.sessionPaths?.set?.(sessionId, targetPath) } catch { /* ignore */ }
      try { r.invalidSessionPaths?.delete?.(sessionId) } catch { /* ignore */ }
      try { p.coordinator?.preparations?.invalidate?.(sessionId) } catch { /* ignore */ }
      // move membership
      const detachedFrom = []
      let originalMemberIds = []
      let membershipTouched = false
      try {
        originalMemberIds = (await attachWorkspaces()).filter(e => storedMemberIds(e).includes(sessionId)).map(e => e.id)
        const doMembership = async () => {
          for (const entity of await attachWorkspaces()) {
            if (entity.id !== target.id && storedMemberIds(entity).includes(sessionId)) { membershipTouched = true; await entity.detachSession(sessionId); detachedFrom.push(entity.id) }
          }
          membershipTouched = true
          await target.attachSession(sessionId)
        }
        if (typeof r.enqueueOperation === 'function') await r.enqueueOperation(doMembership)
        else await doMembership()
      } catch (e) {
        // Roll back the file first WITHOUT overwriting the hidden original:
        // move the new copy aside, restore the original, then discard the new.
        // (The old code renamed newPath over hiddenOld, destroying the only
        // original copy if restoring it failed.)
        let filesRolledBack = false
        let newCopyPath = newPath
        let fileRollbackError = ''
        const rollbackTmp = newPath + '.' + randomBytes(4).toString('hex') + '.rollback.tmp'
        try {
          try { await fsp.rename(newPath, rollbackTmp) } catch (re) { throw new Error('无法撤回新位置的会话文件 ' + newPath + '：' + (re?.message || re)) }
          newCopyPath = rollbackTmp
          try { await fsp.rename(hiddenOld, oldPath); hiddenOld = null } catch (re) {
            try { await fsp.rename(rollbackTmp, newPath); newCopyPath = newPath } catch { /* original still at hiddenOld */ }
            throw new Error('无法把原始会话恢复到原路径，原始文件保留在 ' + hiddenOld + '：' + (re?.message || re))
          }
          filesRolledBack = true
          moved = false
          try { await fsp.rm(rollbackTmp, { force: true }) } catch { /* extra temp copy */ }
        } catch (re) { fileRollbackError = re?.message || String(re) }
        if (filesRolledBack) {
          try { r.headers?.set?.(sessionId, oldHeader) } catch { /* ignore */ }
          try { r.sessionPaths?.set?.(sessionId, oldHeader.cwd) } catch { /* ignore */ }
          try {
            if (hadInvalidPrev) r.invalidSessionPaths?.set?.(sessionId, invalidPrev)
            else r.invalidSessionPaths?.delete?.(sessionId)
          } catch { /* ignore */ }
        }
        let membershipRollbackError = ''
        if (membershipTouched) {
          try {
            const rollbackMembership = async () => {
              try { await target.detachSession(sessionId) } catch { /* may never have been added */ }
              for (const wid of originalMemberIds) {
                try {
                  const ent = (await attachWorkspaces()).find(w => w.id === wid)
                  if (ent) await ent.attachSession(sessionId)
                } catch (re) {
                  membershipRollbackError += `工作区 ${wid} 归属恢复失败：${re?.message || re}；`
                }
              }
            }
            if (typeof r.enqueueOperation === 'function') await r.enqueueOperation(rollbackMembership); else await rollbackMembership()
          } catch (re) { membershipRollbackError += re?.message || String(re) }
        }
        if (filesRolledBack) {
          if (!membershipRollbackError) throw new Error('变更工作区归属失败，会话已回滚：' + (e?.message || e))
          throw new Error('变更工作区归属失败，会话文件已回滚，但部分工作区归属未能恢复，请在界面中检查归属：' + (e?.message || e) + '；' + membershipRollbackError)
        }
        throw new Error('变更工作区归属失败，且会话文件未能自动回滚：' + (e?.message || e) + '；' + (fileRollbackError || '未知文件错误') + '；原始文件位置：' + (hiddenOld || oldPath) + '；新写入副本位置：' + newCopyPath)
      }
      // cleanup old
      try { await fsp.rm(hiddenOld, { force: true }) } catch { /* ignore */ }
      hiddenOld = null
      try {
        const restInOld = (await fsp.readdir(oldDir))
        if (!restInOld.length) await fsp.rmdir(oldDir)
      } catch { /* ignore */ }
      // Rebase the cached projection checkpoint onto the moved header instead
      // of dropping it: the cold session list reads titles from this cache,
      // and deleting it leaves the moved session "未命名" until the log is
      // read again. Only identity.cwd and the workingDirectory row derive
      // from the header cwd; every other row stays valid for the same log.
      try {
        const cache = getSvc('sessionProjectionCache')
        const table = typeof cache?.requireTable === 'function' ? cache.requireTable() : cache?.table
        const rec = table && typeof table.get === 'function' ? table.get(sessionId) : undefined
        if (rec && rec.identity && rec.rows) {
          const rows = { ...rec.rows }
          const wd = rows.workingDirectory
          if (wd && typeof wd === 'object') rows.workingDirectory = { ...wd, val: targetPath }
          const updated = { ...rec, identity: { ...rec.identity, cwd: targetPath }, rows }
          if (typeof table.put === 'function') await table.put(sessionId, updated)
          else if (typeof table.update === 'function') await table.update(sessionId, () => updated)
        }
      } catch (e) { ctx.logger?.warn?.('session-toolkit: projcache rebase: ' + (e?.message || e)) }
      return { ok: true, moved: true, message: `已移动到工作区「${target.title || target.path}」` }
    } finally {
      try { await lease?.release?.() } catch { /* ignore */ }
    }
  }

  // ---------------- export ----------------
  function getText(content, type) {
    if (!Array.isArray(content)) return ''
    return content.filter(p => p && p.type === type && typeof p.text === 'string').map(p => p.text).join('\n')
  }
  function extractItems(events) {
    const items = []
    for (const ev of events) {
      const seq = typeof ev?.seq === 'number' ? ev.seq : 0
      const t = ev?.type
      if (t === 'user/message') {
        // Real logs store user message fields directly on data (content/role/id);
        // older fixtures and some adapters wrap them under data.message. Accept both.
        const content = ev.data?.message?.content || ev.data?.content || []
        const text = getText(content, 'text')
        const images = content.filter(p => p && p.type === 'image' && p.attachment).map(p => ({ attachmentId: p.attachment.attachmentId, mediaType: p.attachment.mediaType, name: p.attachment.name || '' }))
        if (text.trim() || images.length) items.push({ key: 'u:' + seq, role: 'user', seq, text, images })
      } else if (t === 'assistant/message') {
        const m = ev.data?.message
        const content = m?.content || []
        const text = getText(content, 'text')
        const reasoning = getText(content, 'reasoning')
        if (text.trim() || reasoning.trim()) items.push({ key: 'a:' + seq, role: 'assistant', seq, text, reasoning })
      } else if (t === 'tool/call') {
        const d = ev.data || {}
        let args = d.arguments
        if (typeof args !== 'string') { try { args = JSON.stringify(args ?? {}, null, 2) } catch { args = String(args) } }
        items.push({ key: 'tc:' + seq, role: 'toolcall', seq, name: d.name || 'tool', text: args })
      } else if (t === 'tool/result') {
        const d = ev.data || {}
        const text = getText(d.message?.content, 'text')
        items.push({ key: 'tr:' + seq, role: 'toolresult', seq, name: d.message?.name || '', text: text || (d.message?.isError || d.isError ? '（工具执行失败，无文本输出）' : '（无文本输出）'), isError: !!(d.message?.isError || d.isError) })
      }
    }
    return items
  }
  async function imageDataUrl(att) {
    try {
      const hash = String(att.attachmentId || '').replace(/^sha256:/, '')
      if (!/^[0-9a-f]{64}$/.test(hash)) return null
      const fp = path.join(attachmentsRoot(), hash.slice(0, 2), hash)
      const buf = await fsp.readFile(fp)
      let mediaType = String(att.mediaType || 'image/png').trim().toLowerCase()
      if (mediaType === 'image/jpg') mediaType = 'image/jpeg'
      if (!SAFE_IMAGE_MIME.has(mediaType)) mediaType = 'image/png'
      return `data:${mediaType};base64,${buf.toString('base64')}`
    } catch { return null }
  }
  async function buildDoc(sessionId, body) {
    const log = await readLog(sessionId)
    const all = extractItems(log.events)
    const title = (await titleOf(sessionId)) || '未命名会话'
    const keys = Array.isArray(body.keys) ? new Set(body.keys.map(String)) : null
    const includeReasoning = body.includeReasoning === true
    const includeTools = body.includeTools === true
    const out = []
    for (const it of all) {
      if (it.role === 'user' || it.role === 'assistant') {
        if (keys && !keys.has(it.key)) continue
        if (it.role === 'assistant' && !it.text.trim() && !(includeReasoning && it.reasoning.trim())) continue
        if (it.role === 'user' && !it.text.trim() && !(it.images && it.images.length)) continue
        const copy = { ...it }
        if (!includeReasoning) delete copy.reasoning
        if (copy.images) {
          copy.images = await Promise.all(copy.images.map(async im => ({ ...im, dataUrl: await imageDataUrl(im) })))
        }
        out.push(copy)
      } else if (includeTools) {
        out.push({ ...it })
      }
    }
    return { title, meta: { id: sessionId, title, cwd: log.header?.cwd ?? '', createdAt: log.header?.createdAt ?? null, version: log.header?.version ?? null }, items: out, generatedAt: Date.now() }
  }
  function stamp(d = new Date()) {
    const p = (n) => String(n).padStart(2, '0')
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`
  }
  function safeName(s) { return String(s || '会话').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 60) || '会话' }

  function mdEscape(s) { return String(s).replace(/\r\n/g, '\n') }
  async function renderMarkdown(doc) {
    const lines = []
    lines.push(`# ${doc.title}`, '')
    lines.push(`> 会话 ID：\`${doc.meta.id}\`  `)
    if (doc.meta.cwd) lines.push(`> 工作目录：\`${doc.meta.cwd}\`  `)
    lines.push(`> 导出时间：${new Date(doc.generatedAt).toLocaleString('zh-CN')}`, '')
    for (const it of doc.items) {
      if (it.role === 'user') {
        lines.push('---', '', '## 👤 用户', '')
        if (it.text.trim()) lines.push(mdEscape(it.text), '')
        for (const im of it.images || []) { lines.push(im.dataUrl ? `![${im.name || '图片'}](${im.dataUrl})` : `*[图片 ${im.name || ''}（附件缺失）]*`, '') }
      } else if (it.role === 'assistant') {
        lines.push('---', '', '## 🤖 助手', '')
        if (it.reasoning && it.reasoning.trim()) lines.push('<details>', '<summary>思考过程</summary>', '', mdEscape(it.reasoning), '', '</details>', '')
        if (it.text.trim()) lines.push(mdEscape(it.text), '')
      } else if (it.role === 'toolcall') {
        lines.push('<details>', `<summary>🔧 工具调用：${it.name}</summary>`, '', '```json', it.text, '```', '', '</details>', '')
      } else if (it.role === 'toolresult') {
        lines.push('<details>', `<summary>📎 工具结果${it.isError ? '（失败）' : ''}</summary>`, '', '```text', it.text, '```', '', '</details>', '')
      }
    }
    return lines.join('\n')
  }
  function esc(s) { return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;') }
  async function renderHtml(doc, opts = {}) {
    const parts = []
    parts.push('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>' + esc(doc.title) + '</title><style>')
    parts.push('body{margin:0;background:#f6f7f9;color:#1f2328;font:15px/1.7 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif}')
    parts.push('.wrap{max-width:880px;margin:0 auto;padding:32px 24px 64px}')
    parts.push('h1{font-size:24px;margin:0 0 8px}.meta{color:#6b7280;font-size:12px;margin-bottom:28px;word-break:break-all}')
    parts.push('.msg{border-radius:12px;padding:14px 18px;margin:14px 0;background:#fff;border:1px solid #e5e7eb;box-shadow:0 1px 2px rgba(0,0,0,.04)}')
    parts.push('.user{background:#eef4ff;border-color:#d6e4ff}.role{font-weight:700;margin-bottom:6px;font-size:13px;color:#374151}')
    parts.push('.text{white-space:pre-wrap;word-break:break-word}pre{white-space:pre-wrap;word-break:break-word;background:#0f172a;color:#e2e8f0;padding:12px;border-radius:8px;font:12px/1.55 Consolas,monospace;overflow-wrap:anywhere}')
    parts.push('details{margin:6px 0}summary{cursor:pointer;color:#4b5563;font-size:12px;font-weight:600}img{max-width:100%;border-radius:8px;display:block;margin:8px 0}.badge{display:inline-block;font-size:11px;background:#e5e7eb;border-radius:999px;padding:1px 8px;margin-left:6px;color:#4b5563;font-weight:500}')
    parts.push('</style></head><body><div class="wrap"><h1>' + esc(doc.title) + '</h1><div class="meta">会话 ID：' + esc(doc.meta.id) + (doc.meta.cwd ? ' · 工作目录：' + esc(doc.meta.cwd) : '') + ' · 导出时间：' + esc(new Date(doc.generatedAt).toLocaleString('zh-CN')) + '</div>')
    for (const it of doc.items) {
      if (it.role === 'user') {
        parts.push('<div class="msg user"><div class="role">👤 用户</div>')
        if (it.text.trim()) parts.push('<div class="text">' + esc(it.text) + '</div>')
        for (const im of it.images || []) parts.push(im.dataUrl ? `<img src="${esc(im.dataUrl)}" alt="${esc(im.name || '图片')}">` : `<div class="meta">[图片 ${esc(im.name || '')}（附件缺失）]</div>`)
        parts.push('</div>')
      } else if (it.role === 'assistant') {
        parts.push('<div class="msg"><div class="role">🤖 助手</div>')
        if (it.reasoning && it.reasoning.trim()) parts.push('<details><summary>思考过程</summary><div class="text">' + esc(it.reasoning) + '</div></details>')
        if (it.text.trim()) parts.push('<div class="text">' + esc(it.text) + '</div>')
        parts.push('</div>')
      } else if (it.role === 'toolcall') {
        parts.push('<div class="msg"><div class="role">🔧 工具调用<span class="badge">' + esc(it.name) + '</span></div><details open><summary>参数</summary><pre>' + esc(it.text) + '</pre></details></div>')
      } else if (it.role === 'toolresult') {
        parts.push('<div class="msg"><div class="role">📎 工具结果' + (it.isError ? '<span class="badge">失败</span>' : '') + '</div><pre>' + esc(it.text) + '</pre></div>')
      }
    }
    parts.push('</div></body></html>')
    return parts.join('\n')
  }
  async function renderTxt(doc) {
    const out = []
    out.push(doc.title, '='.repeat(Math.max(8, doc.title.length * 2)), '')
    out.push('会话 ID：' + doc.meta.id)
    if (doc.meta.cwd) out.push('工作目录：' + doc.meta.cwd)
    out.push('导出时间：' + new Date(doc.generatedAt).toLocaleString('zh-CN'))
    for (const it of doc.items) {
      if (it.role === 'user') {
        out.push('', '────────────────────', '【用户】', '', it.text)
        for (const im of it.images || []) out.push(`[图片：${im.name || im.attachmentId}]`)
      } else if (it.role === 'assistant') {
        out.push('', '────────────────────', '【助手】', '')
        if (it.reasoning && it.reasoning.trim()) out.push('[思考过程]', it.reasoning, '')
        out.push(it.text)
      } else if (it.role === 'toolcall') {
        out.push('', `[工具调用：${it.name}]`, it.text)
      } else if (it.role === 'toolresult') {
        out.push('', `[工具结果${it.isError ? '（失败）' : ''}]`, it.text)
      }
    }
    return out.join('\n')
  }
  async function renderJson(doc) {
    const items = doc.items.map(it => {
      if (it.images) return { ...it, images: it.images.map(im => ({ attachmentId: im.attachmentId, mediaType: im.mediaType, name: im.name, embeddedIn: 'attachments' })) }
      return it
    })
    return JSON.stringify({ schema: 'dsh-session-export/1', exportedAt: new Date(doc.generatedAt).toISOString(), session: doc.meta, messages: items }, null, 2)
  }

  // ---- minimal DOCX (stored zip) ----
  const CRC_TABLE = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1); t[n] = c >>> 0 } return t })()
  function crc32(buf) { let c = 0xFFFFFFFF; for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0 }
  function zipStore(entries) {
    const chunks = []; const central = []; let offset = 0
    for (const { name, data } of entries) {
      const nameBuf = Buffer.from(name, 'utf8'); const crc = crc32(data); const size = data.length
      const lh = Buffer.alloc(30)
      lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(0, 8)
      lh.writeUInt16LE(0, 10); lh.writeUInt16LE(0x21, 12); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(size, 18); lh.writeUInt32LE(size, 22); lh.writeUInt16LE(nameBuf.length, 26); lh.writeUInt16LE(0, 28)
      chunks.push(lh, nameBuf, data)
      const ch = Buffer.alloc(46)
      ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(0, 10); ch.writeUInt16LE(0, 12); ch.writeUInt16LE(0x21, 14)
      ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(size, 20); ch.writeUInt32LE(size, 24); ch.writeUInt16LE(nameBuf.length, 28); ch.writeUInt16LE(0, 30); ch.writeUInt16LE(0, 32); ch.writeUInt16LE(0, 34); ch.writeUInt16LE(0, 36); ch.writeUInt32LE(0, 38); ch.writeUInt32LE(offset, 42)
      central.push(ch, nameBuf)
      offset += lh.length + nameBuf.length + size
    }
    const cdStart = offset; let cdSize = 0; for (const c of central) cdSize += c.length
    const eocd = Buffer.alloc(22); eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(0, 4); eocd.writeUInt16LE(0, 6); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10); eocd.writeUInt32LE(cdSize, 12); eocd.writeUInt32LE(cdStart, 16); eocd.writeUInt16LE(0, 20)
    return Buffer.concat([...chunks, ...central, eocd])
  }
  function xmlEsc(s) {
    // Drop characters illegal in XML 1.0 (control chars, lone surrogates,
    // U+FFFE/U+FFFF); otherwise Word refuses to open a valid-looking docx.
    let clean = ''
    for (const ch of String(s ?? '')) {
      const cp = ch.codePointAt(0)
      if (cp === 0x9 || cp === 0xA || cp === 0xD || (cp >= 0x20 && cp <= 0xD7FF) || (cp >= 0xE000 && cp <= 0xFFFD) || (cp >= 0x10000 && cp <= 0x10FFFF)) clean += ch
    }
    return clean.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  }
  function docxPara(text, opts = {}) {
    const lines = String(text ?? '').split('\n')
    const out = []
    for (const line of lines) {
      const runs = []
      // preserve leading spaces with xml:space
      if (opts.bold) runs.push(`<w:rPr><w:b/></w:rPr>`)
      runs.push(`<w:t xml:space="preserve">${xmlEsc(line || ' ')}</w:t>`)
      out.push(`<w:p><w:pPr><w:spacing w:after="80"/></w:pPr><w:r>${runs.join('')}</w:r></w:p>`)
    }
    return out.join('')
  }
  async function renderDocx(doc) {
    const body = []
    body.push(docxPara(doc.title, { bold: true }))
    body.push(docxPara(`会话 ID：${doc.meta.id}${doc.meta.cwd ? '　工作目录：' + doc.meta.cwd : ''}\n导出时间：${new Date(doc.generatedAt).toLocaleString('zh-CN')}`))
    for (const it of doc.items) {
      if (it.role === 'user') {
        body.push(docxPara('【用户】', { bold: true })); body.push(docxPara(it.text || ''))
        for (const im of it.images || []) body.push(docxPara(`[图片：${im.name || im.attachmentId}]`))
      } else if (it.role === 'assistant') {
        body.push(docxPara('【助手】', { bold: true }))
        if (it.reasoning && it.reasoning.trim()) body.push(docxPara('【思考过程】', { bold: true }), docxPara(it.reasoning))
        body.push(docxPara(it.text || ''))
      } else if (it.role === 'toolcall') {
        body.push(docxPara(`【工具调用：${it.name}】`, { bold: true }), docxPara(it.text))
      } else if (it.role === 'toolresult') {
        body.push(docxPara(`【工具结果${it.isError ? '（失败）' : ''}】`, { bold: true }), docxPara(it.text))
      }
    }
    const documentXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' + body.join('') +
      '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134"/></w:sectPr></w:body></w:document>'
    const contentTypes = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'
    const rels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'
    return zipStore([
      { name: '[Content_Types].xml', data: Buffer.from(contentTypes, 'utf8') },
      { name: '_rels/.rels', data: Buffer.from(rels, 'utf8') },
      { name: 'word/document.xml', data: Buffer.from(documentXml, 'utf8') },
    ])
  }

  // ---- headless browser for PDF / PNG ----
  function findBrowser() {
    const cands = []
    if (process.env.DSH_EXPORT_BROWSER) cands.push(process.env.DSH_EXPORT_BROWSER)
    const pf = process.env.ProgramFiles || 'C:\\Program Files'
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
    const local = process.env.LOCALAPPDATA || ''
    cands.push(
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      local ? path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
      '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    )
    for (const c of cands) { if (c && existsSync(c)) return c }
    return null
  }
  async function browserRender(html, kind) {
    const exe = findBrowser()
    if (!exe) throw new Error('未检测到可用的 Edge / Chrome，无法生成该格式；请改用 Markdown / HTML / TXT / JSON / Word 导出')
    const work = path.join(exportTempDir(), randomUUID())
    await fsp.mkdir(work, { recursive: true })
    const htmlPath = path.join(work, 'page.html')
    const outPath = path.join(work, kind === 'pdf' ? 'out.pdf' : 'out.png')
    let htmlToWrite = html
    let height = 0
    if (kind === 'png') {
      const textLen = html.replace(/<style[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, ' ').replace(/&[a-z]+;/g, ' ').length
      height = Math.min(16000, Math.max(900, Math.ceil(260 + textLen * 0.36)))
      htmlToWrite = html.replace('<body>', `<body style="width:900px;margin:0">`).replace('</style>', 'body{zoom:1}.wrap{max-width:860px!important;padding:24px 28px 40px!important}</style>')
    }
    await fsp.writeFile(htmlPath, htmlToWrite, 'utf8')
    const args = ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--allow-file-access-from-files', '--user-data-dir=' + path.join(work, 'profile')]
    if (kind === 'pdf') args.push('--no-pdf-header-footer', '--print-to-pdf=' + outPath)
    else args.push('--force-device-scale-factor=1', '--window-size=900,' + height, '--screenshot=' + outPath)
    args.push(pathToFileURL(htmlPath).href)
    let stderr = ''
    try {
      const r = await execFileP(exe, args, { timeout: 120000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 })
      stderr = r.stderr || ''
    } catch (e) { stderr = String(e?.stderr || e?.message || e) }
    let buf = null
    try { buf = await fsp.readFile(outPath) } catch { /* not created */ }
    try { await fsp.rm(work, { recursive: true, force: true }) } catch { /* ignore */ }
    if (!buf || buf.length === 0) throw new Error('浏览器渲染失败：' + stderr.slice(0, 400))
    return buf
  }

  async function exportSession(body) {
    const sessionId = assertId(body.sessionId)
    const format = String(body.format || 'markdown').toLowerCase()
    const doc = await buildDoc(sessionId, body)
    if (!doc.items.length) throw new Error('所选范围内没有可导出的内容')
    const base = safeName(doc.title) + '-' + stamp()
    let buf, ext, mime
    if (format === 'markdown' || format === 'md') { buf = Buffer.from(await renderMarkdown(doc), 'utf8'); ext = 'md'; mime = 'text/markdown' }
    else if (format === 'html') { buf = Buffer.from(await renderHtml(doc), 'utf8'); ext = 'html'; mime = 'text/html' }
    else if (format === 'txt') { buf = Buffer.from(await renderTxt(doc), 'utf8'); ext = 'txt'; mime = 'text/plain' }
    else if (format === 'json') { buf = Buffer.from(await renderJson(doc), 'utf8'); ext = 'json'; mime = 'application/json' }
    else if (format === 'docx') { buf = await renderDocx(doc); ext = 'docx'; mime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }
    else if (format === 'pdf') { buf = await browserRender(await renderHtml(doc), 'pdf'); ext = 'pdf'; mime = 'application/pdf' }
    else if (format === 'png') {
      const html = await renderHtml(doc)
      buf = await browserRender(html, 'png'); ext = 'png'; mime = 'image/png'
    } else throw Object.assign(new Error('不支持的导出格式：' + format), { status: 400 })
    return { filename: base + '.' + ext, mime, base64: buf.toString('base64'), size: buf.length }
  }

  // shared state/session list for UI
  async function stateSnapshot() {
    const settings = await readSettings()
    const metas = await readTrashItems()
    const now = Date.now()
    const workspaces = (await attachWorkspaces()).map(w => ({ id: w.id, title: w.title || w.path || w.id, path: w.path || w.record?.path || '' }))
    return {
      settings,
      trash: metas.map(m => summarizeTrash(m, now)),
      workspaces,
      browser: !!findBrowser(),
      dataDir: dataDir(),
      limits: { maxRetentionDays: 365 },
    }
  }
  async function sessionList() {
    const headers = await listAllHeaders()
    const cache = await cacheMap()
    const archived = archivedSet()
    const wsList = await attachWorkspaces()
    const wsOf = new Map()
    for (const ent of wsList) for (const id of memberIds(ent)) wsOf.set(id, ent)
    const live = new Set()
    try { for (const s of (sessionsSvc()?.list?.() ?? [])) { if (s?.id) live.add(s.id) } } catch { /* ignore */ }
    const hmap = new Map(headers.map(h => [h.id, h]))
    const out = []
    const push = (h, ws) => {
      if (!h) return
      if (h.origin === 'subagent' || h.origin === 'side') return
      const c = cache.get(h.id)
      out.push({
        id: h.id,
        title: (c?.title && c.title.trim()) || '未命名会话',
        workspaceId: ws?.id ?? null,
        workspaceTitle: ws ? (ws.title || ws.path || ws.id) : '未归属工作区',
        createdAt: h.createdAt ?? null,
        updatedAt: c?.lastPromptAt ?? h.createdAt ?? null,
        archived: archived.has(h.id),
        live: live.has(h.id) || !!getAgent(h.id),
        origin: h.origin ?? null,
        parentSession: h.parentSession ?? null,
        cwd: h.cwd ?? null,
      })
    }
    const listed = new Set()
    for (const ent of wsList) {
      const ids = memberIds(ent)
      for (const id of ids) { const h = hmap.get(id); if (h && !listed.has(id)) { listed.add(id); push(h, ent) } }
    }
    const rest = headers.filter(h => !listed.has(h.id) && !archived.has(h.id)).sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
    for (const h of rest) push(h, wsOf.get(h.id))
    const archRest = headers.filter(h => !listed.has(h.id) && archived.has(h.id)).sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
    for (const h of archRest) push(h, wsOf.get(h.id))
    return out
  }
  async function inspectSession(sessionId) {
    assertId(sessionId)
    const headers = await listAllHeaders()
    const h = headers.find(x => x.id === sessionId)
    if (!h) throw Object.assign(new Error('未找到会话'), { status: 404 })
    const g = await groupFor([sessionId])
    const ids = g[0].ids
    const arch = archivedSet()
    const ws = (await attachWorkspaces()).find(e => memberIds(e).includes(sessionId))
    const snapshots = []
    for (const id of ids) if (await dirExists(path.join(snapshotsRoot(), id))) snapshots.push(id)
    return {
      session: { id: sessionId, title: (await titleOf(sessionId)) || '未命名会话', live: !!sessionsSvc()?.get?.(sessionId), active: await isActive(sessionId), archived: arch.has(sessionId), workspaceId: ws?.id ?? null, workspaceTitle: ws ? (ws.title || ws.path) : null },
      group: { sessionIds: ids, subagentCount: Math.max(0, ids.length - 1), snapshotCount: snapshots.length, hasSnapshots: snapshots.length > 0 },
      retentionDays: (await readSettings()).retentionDays,
    }
  }
  async function exportPreview(sessionId) {
    assertId(sessionId)
    const log = await readLog(sessionId)
    const items = extractItems(log.events)
    const title = (await titleOf(sessionId)) || '未命名会话'
    const list = items.filter(it => it.role === 'user' || it.role === 'assistant').map(it => ({
      key: it.key, role: it.role, seq: it.seq,
      snippet: (it.text || '').replace(/\s+/g, ' ').trim().slice(0, 90) || (it.role === 'assistant' ? '（仅思考过程）' : '（仅图片）'),
      chars: (it.text || '').length,
      hasText: !!(it.text && it.text.trim()),
      hasReasoning: !!(it.reasoning && it.reasoning.trim()),
      images: (it.images || []).length,
    }))
    return { title, id: sessionId, items: list, counts: { messages: list.length, toolCalls: items.filter(i => i.role === 'toolcall').length, toolResults: items.filter(i => i.role === 'toolresult').length } }
  }

  // ---------------- HTTP ----------------
  async function readBody(req) {
    const chunks = []; let size = 0
    for await (const chunk of req) {
      const b = Buffer.from(chunk); size += b.length
      if (size > MAX_BODY) throw Object.assign(new Error('请求体超过 64 KiB'), { status: 413 })
      chunks.push(b)
    }
    return Buffer.concat(chunks).toString('utf8')
  }
  function send(res, code, obj) {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify(obj))
  }
  function authenticate(req, hostPeer) {
    try {
      let admission
      if (hostPeer && hostPeer.length) admission = { peer: hostPeer[0] }
      else {
        const conn = getSvc('connection')
        if (!conn || typeof conn.admit !== 'function') return { ok: false, status: 503, code: 'auth-unavailable', error: 'DSH 认证服务不可用，已拒绝请求' }
        admission = conn.admit(req)
      }
      if (!admission || typeof admission !== 'object') return { ok: false, status: 401, code: 'unauthorized', error: '未授权：需要有效的 DSH 会话凭证' }
      if ('rejection' in admission) { const status = typeof admission.rejection === 'number' ? admission.rejection : 401; return { ok: false, status, code: status === 403 ? 'forbidden' : 'unauthorized', error: status === 403 ? '禁止访问：请求未通过 DSH 信任检查' : '未授权：需要有效的 DSH 会话凭证' } }
      const peer = admission.peer
      if (!peer || typeof peer !== 'object') return { ok: false, status: 401, code: 'unauthorized', error: '未授权：缺少有效 Peer 凭证' }
      if (peer.principal?.kind !== 'owner') return { ok: false, status: 403, code: 'forbidden', error: '禁止访问：拾语属于特权操作，需要 owner 权限' }
      return { ok: true, peer }
    } catch (e) { return { ok: false, status: 403, code: 'auth-error', error: '认证检查失败：' + (e?.message || e) } }
  }

  ctx.effect(() => {
    const ws = webServer()
    if (!ws || typeof ws.register !== 'function') { ctx.logger?.warn?.('session-toolkit: webServer unavailable'); return }
    return ws.register({
      kind: 'prefix', path: API_PREFIX, auth: 'required',
      handler: async (req, res, ...hostPeer) => {
        const auth = authenticate(req, hostPeer)
        if (!auth.ok) return send(res, auth.status, { ok: false, code: auth.code, error: auth.error })
        try {
          const url = new URL(req.url ?? '/', 'http://localhost')
          const route = url.pathname.startsWith(API_PREFIX) ? (url.pathname.slice(API_PREFIX.length) || '/') : '/'
          let body = {}
          if (req.method === 'POST') {
            const raw = await readBody(req)
            if (raw.trim() !== '') { try { body = JSON.parse(raw) } catch { return send(res, 400, { ok: false, error: '请求体不是合法 JSON' }) } }
          }
          if (body === null || typeof body !== 'object' || Array.isArray(body)) return send(res, 400, { ok: false, error: '请求体必须是 JSON 对象' })
          let result
          switch (route) {
            case '/state': result = await stateSnapshot(); break
            case '/sessions': result = { sessions: await sessionList() }; break
            case '/inspect': result = await inspectSession(body.sessionId); break
            case '/trash': {
              if (!Array.isArray(body.sessionIds) || !body.sessionIds.length) return send(res, 400, { ok: false, error: 'sessionIds 必填' })
              for (const id of body.sessionIds) assertId(id)
              result = { items: await moveToTrash(body.sessionIds) }
              break
            }
            case '/restore': {
              if (!Array.isArray(body.trashIds) || !body.trashIds.length) return send(res, 400, { ok: false, error: 'trashIds 必填' })
              result = await restoreTrash(body.trashIds.map(String))
              break
            }
            case '/purge': {
              const ids = body.all === true ? undefined : (Array.isArray(body.trashIds) ? body.trashIds.map(String) : [])
              if (body.all !== true && !ids.length) return send(res, 400, { ok: false, error: 'trashIds 必填' })
              result = await purgeTrash(ids)
              break
            }
            case '/settings': {
              const base = await readSettings()
              const next = normalizeSettings(body || {}, base)
              result = { settings: await writeSettings(next) }
              if (next.retentionDays === 0) { /* 不再自动清理，已有条目的过期时间保持不变 */ }
              break
            }
            case '/move': {
              if (typeof body.sessionId !== 'string' || typeof body.targetWorkspaceId !== 'string') return send(res, 400, { ok: false, error: 'sessionId 与 targetWorkspaceId 必填' })
              result = await moveSession(body.sessionId, body.targetWorkspaceId)
              break
            }
            case '/export/preview': result = await exportPreview(body.sessionId); break
            case '/export': result = await exportSession(body); break
            case '/open-data-dir': result = { dataDir: dataDir() }; break
            default: return send(res, 404, { ok: false, error: '未知接口：' + route })
          }
          return send(res, 200, { ok: true, result })
        } catch (e) {
          const status = typeof e?.status === 'number' ? e.status : 500
          try { ctx.logger?.warn?.('session-toolkit: ' + (e?.stack || e?.message || e)) } catch { /* ignore */ }
          return send(res, status, { ok: false, error: e?.message || String(e), code: e?.code || undefined })
        }
      },
    })
  })

  // 启动后自动清理过期回收站 + 每小时巡检
  ctx.effect(() => {
    let stopped = false
    const run = () => { if (!stopped) purgeExpired().catch(e => { try { ctx.logger?.warn?.('session-toolkit: purge failed: ' + (e?.message || e)) } catch { /* ignore */ } }) }
    const t = setTimeout(run, 3000)
    const iv = setInterval(run, 60 * 60 * 1000)
    // Old plugin versions left some moved logs in a frame layout the host
    // silently skips; heal them right after startup so they reappear without
    // waiting for the user to open a cabinet dialog.
    const heal = () => { if (!stopped) listAllHeaders().catch(e => { try { ctx.logger?.warn?.('session-toolkit: legacy log repair scan failed: ' + (e?.message || e)) } catch { /* ignore */ } }) }
    const healTimer = setTimeout(heal, 2000)
    return () => { stopped = true; clearTimeout(t); clearTimeout(healTimer); clearInterval(iv) }
  })
}

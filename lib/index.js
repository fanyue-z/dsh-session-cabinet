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
      const n = Number(input.retentionDays)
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
    return (snaps || []).map(s => s?.header ?? s).filter(h => h && typeof h.id === 'string')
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
    for (const n of names) {
      if (!n.endsWith('.json')) continue
      const id = n.slice(0, -5)
      try {
        const j = JSON.parse(await fsp.readFile(path.join(projCacheDir(), n), 'utf8'))
        const rows = j?.record?.rows
        map.set(id, { title: typeof rows?.title?.val === 'string' ? rows.title.val : '', lastPromptAt: rows?.sessionListMetadata?.val?.lastPromptAt ?? null })
      } catch { /* skip bad cache */ }
    }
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
      try { raw = zstdDecompressSync(raw) } catch (e) { throw new Error('会话日志解压失败：' + (e?.message || e)) }
    }
    const text = raw.toString('utf8')
    const lines = text.split('\n').filter(s => s.trim() !== '')
    if (!lines.length) throw new Error('会话日志为空')
    let header, events = []
    try { header = JSON.parse(lines[0]) } catch { throw new Error('会话日志头无法解析') }
    for (let i = 1; i < lines.length; i++) { try { events.push(JSON.parse(lines[i])) } catch { /* skip packed/bad rows */ } }
    return { header, events, path: art.path, dir: art.dir }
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
      } catch { /* ignore */ }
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
  async function closeWriters(p, id, writers) {
    for (const w of new Set(writers)) {
      if (typeof w.close === 'function') { try { await withTimeout(w.close(), 5000, '关闭写入') } catch (e) { ctx.logger?.warn?.('session-toolkit: ' + (e?.message || e)) } }
    }
    try {
      const retirement = p?.coordinator?.retirements?.get?.(id)
      if (retirement) await withTimeout(retirement, 5000, '等待持久化收尾')
    } catch { /* ignore */ }
  }
  async function teardownLive(id) {
    const s = sessionsSvc()?.get?.(id)
    const a = getAgent(id)
    const writers = [...sessionWriters(persistence(), id)]
    if (s) {
      try { if (typeof sessionsSvc()?.flush === 'function') await withTimeout(Promise.resolve(sessionsSvc().flush(s)), 5000, '刷新会话 ').catch(() => {}) } catch { /* ignore */ }
      writers.push(...sessionWriters(persistence(), id))
    }
    if (a) {
      try {
        const store = agentsSvc()?.store
        const entry = store?.get?.(id)
        if (entry?.agent === a && typeof agentsSvc()?.detachEntered === 'function') { try { await agentsSvc().detachEntered(entry) } catch { store?.delete?.(id) } }
        else if (!entry || entry === a || entry.agent === a) store?.delete?.(id)
      } catch (e) { ctx.logger?.warn?.('session-toolkit: evict agent: ' + (e?.message || e)) }
    }
    if (s) {
      try {
        const entry = sessionsSvc()?.store?.get?.(id)
        if (entry && typeof entry.detach === 'function') await withTimeout(Promise.resolve(entry.detach()), 5000, '分离会话')
      } catch (e) { ctx.logger?.warn?.('session-toolkit: detach: ' + (e?.message || e)) }
    }
    await closeWriters(persistence(), id, writers)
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
      const wasArchived = arch.has(g.rootId)
      for (const entity of await attachWorkspaces()) {
        if (g.ids.some(id => memberIds(entity).includes(id))) wsIds.push(entity.id)
      }
      const attachments = await collectAttachmentIds(g.ids)
      const movedSessions = []
      const movedSnaps = []
      const movedCaches = []
      try {
        for (const id of g.ids) {
          const art = await sessionArtifact(id)
          if (!under(sessionsRoot(), art.dir)) throw new Error('会话目录不在 DSH 会话根目录内，已拒绝操作')
          // live teardown (may be open but idle)
          const live = sessionsSvc()?.get?.(id)
          if (live) await teardownLive(id)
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
        // best-effort rollback of what was already moved for this group
        const metaFile = path.join(itemDir, 'meta.json')
        let prev = null
        try { prev = JSON.parse(await fsp.readFile(metaFile, 'utf8')) } catch { /* none */ }
        for (const s of [...movedSessions].reverse()) {
          const target = path.join(sessionsRoot(), s.originalRel)
          try { if (await dirExists(path.join(itemDir, 'sessions', s.id))) await movePath(path.join(itemDir, 'sessions', s.id), target) } catch { /* ignore */ }
        }
        for (const id of movedSnaps) {
          try { if (await dirExists(path.join(itemDir, 'snapshots', id))) await movePath(path.join(itemDir, 'snapshots', id), path.join(snapshotsRoot(), id)) } catch { /* ignore */ }
        }
        for (const id of movedCaches) {
          try { const src = path.join(itemDir, 'cache', id + '.json'); if (existsSync(src)) await movePath(src, path.join(projCacheDir(), id + '.json')) } catch { /* ignore */ }
        }
        // re-attach moved sessions to their original workspaces
        for (const wsId of wsIds) {
          try {
            const ent = (await attachWorkspaces()).find(w => w.id === wsId)
            if (!ent) continue
            for (const s of movedSessions) { try { await ent.attachSession?.(s.id) } catch { /* ignore */ } }
          } catch { /* ignore */ }
        }
        try { if (prev?.archived) { for (const s of prev.sessions || []) { try { await registry()?.archiveSession?.(s.id) } catch { /* ignore */ } } } } catch { /* ignore */ }
        try { await fsp.rm(itemDir, { recursive: true, force: true }) } catch { /* ignore */ }
        throw e
      }
    }
    return items
  }

  async function restoreTrash(trashIds) {
    const metas = await readTrashItems()
    const byId = new Map(metas.map(m => [m.id, m]))
    const restored = []
    const warnings = []
    for (const tid of trashIds) {
      const m = byId.get(tid)
      if (!m) { warnings.push('回收站条目不存在：' + tid); continue }
      const itemDir = path.join(trashRoot(), tid)
      for (const s of m.sessions || []) {
        const src = path.join(itemDir, 'sessions', s.id)
        if (!(await dirExists(src))) { warnings.push('会话文件缺失：' + (s.title || s.id)); continue }
        const target = path.join(sessionsRoot(), s.originalRel)
        try {
          if (await dirExists(target)) { warnings.push('目标位置已存在同名会话目录，已跳过：' + (s.title || s.id)); continue }
          await movePath(src, target)
        } catch (e) { warnings.push('恢复失败：' + (e?.message || e)); continue }
        // snapshot restore
        const snapSrc = path.join(itemDir, 'snapshots', s.id)
        if (await dirExists(snapSrc)) { try { await movePath(snapSrc, path.join(snapshotsRoot(), s.id)) } catch { /* ignore */ } }
        // projection cache restore (keeps title until host rebuilds it)
        try {
          const cacheSrc = path.join(itemDir, 'cache', s.id + '.json')
          const cacheDst = path.join(projCacheDir(), s.id + '.json')
          if (existsSync(cacheSrc) && !existsSync(cacheDst)) await movePath(cacheSrc, cacheDst)
        } catch { /* ignore */ }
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
        restored.push(s.id)
      }
      try { await fsp.rm(itemDir, { recursive: true, force: true }) } catch { /* ignore */ }
    }
    return { restored: restored.length, warnings }
  }

  async function referencedAttachmentIds(excludeTrashId) {
    const refs = new Set()
    const re = /sha256:[0-9a-f]{64}/g
    // existing trash items
    for (const m of await readTrashItems()) {
      if (m.id === excludeTrashId) continue
      for (const a of m.attachments || []) refs.add(a)
    }
    // on-disk session logs
    async function scanDir(projDir) {
      let entries = []
      try { entries = await fsp.readdir(projDir, { withFileTypes: true }) } catch { return }
      for (const ent of entries) {
        if (!ent.isDirectory()) continue
        const sdir = path.join(projDir, ent.name)
        for (const fn of ARTIFACT_NAMES) {
          const fp = path.join(sdir, fn)
          if (!existsSync(fp)) continue
          try {
            let buf = await fsp.readFile(fp)
            if (fn.endsWith('.zstd')) buf = zstdDecompressSync(buf)
            const text = buf.toString('utf8')
            let mm; while ((mm = re.exec(text))) refs.add(mm[0])
          } catch { /* ignore */ }
          break
        }
      }
    }
    let projects = []
    try { projects = await fsp.readdir(sessionsRoot(), { withFileTypes: true }) } catch { /* none */ }
    for (const p of projects) {
      if (p.isDirectory()) await scanDir(path.join(sessionsRoot(), p.name))
    }
    return refs
  }

  async function purgeTrash(trashIds) {
    const metas = await readTrashItems()
    const targets = trashIds === undefined || trashIds === null ? metas : metas.filter(m => trashIds.includes(m.id))
    let purged = 0, warnings = []
    const attToCheck = new Set()
    for (const m of targets) {
      try { await fsp.rm(path.join(trashRoot(), m.id), { recursive: true, force: true }); purged++ } catch (e) { warnings.push('清理条目失败：' + (e?.message || e)) }
      for (const a of m.attachments || []) attToCheck.add(a)
    }
    // attachments: delete only when no session / other trash item references them
    let removedAttachments = 0
    if (attToCheck.size) {
      const refs = await referencedAttachmentIds(undefined)
      for (const a of attToCheck) {
        if (refs.has(a)) continue
        const hash = a.slice('sha256:'.length)
        const fp = path.join(attachmentsRoot(), hash.slice(0, 2), hash)
        try { await fsp.rm(fp, { force: true }); removedAttachments++ } catch { /* ignore */ }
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
    assertId(sessionId); assertWsId(targetWorkspaceId)
    const r = registry()
    const p = persistence()
    if (!p || typeof p.locate !== 'function') throw new Error('当前持久化后端无法定位会话工件，暂不支持移动')
    const target = (await attachWorkspaces()).find(e => e.id === targetWorkspaceId)
    if (!target) throw Object.assign(new Error('目标工作区不存在'), { status: 404, code: 'workspace-not-found' })
    const targetPath = target.path || target.record?.path
    if (sessionsSvc()?.get?.(sessionId) !== undefined) throw Object.assign(new Error('该会话当前处于打开状态。请先切换到其他会话（或新建会话）后再移动，移动完成后可重新打开。'), { status: 409, code: 'session-live' })
    const headers = await listAllHeaders()
    const header0 = headers.find(h => h.id === sessionId)
    if (!header0) throw Object.assign(new Error('未找到会话'), { status: 404 })
    if (header0.origin === 'subagent' || header0.origin === 'side') throw Object.assign(new Error('子代理/侧边会话不支持跨工作区移动'), { status: 400 })
    if (header0.parentSession) throw Object.assign(new Error('派生会话不支持跨工作区移动'), { status: 400 })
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
    // acquire lease if the platform uses lock files
    const lockPath = path.join(art0.dir, 'session.lock')
    let lease
    try {
      const hasLock = existsSync(lockPath)
      if ((hasLock || process.platform !== 'win32') && typeof p.acquireLease === 'function') {
        lease = await p.acquireLease(sessionId, undefined, art0.dir)
      }
    } catch (e) { throw new Error('会话当前正被占用，无法移动：' + (e?.message || e)) }

    const oldPath = art0.path
    const oldDir = art0.dir
    let moved = false
    let hiddenOld = null
    let newPath = null
    try {
      // sibling files must not exist
      let siblings = []
      try { siblings = (await fsp.readdir(oldDir)).filter(n => n !== path.basename(oldPath) && !(n === 'session.lock' && existsSync(lockPath))) } catch { /* ignore */ }
      if (siblings.length) throw new Error('源会话目录含额外文件，已停止移动：' + siblings.join('、'))
      const raw = await fsp.readFile(oldPath)
      let buf = raw
      if (oldPath.endsWith('.zstd')) { try { buf = zstdDecompressSync(raw) } catch (e) { throw new Error('会话日志解压失败：' + (e?.message || e)) } }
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
        // Write one zstd frame: Node 22's zstdDecompressSync only decodes the
        // first frame of a concatenated stream, which would hide the events.
        outBuf = zstdCompressSync(Buffer.from(JSON.stringify(newHeader) + '\n' + rest, 'utf8'))
      } else {
        outBuf = Buffer.from(JSON.stringify(newHeader) + '\n' + rest, 'utf8')
      }
      // write temp then swap
      const tempNew = path.join(targetDir, '.' + path.basename(oldPath) + '.' + randomBytes(4).toString('hex') + '.tmp')
      await fsp.writeFile(tempNew, outBuf)
      hiddenOld = oldPath + '.' + randomBytes(4).toString('hex') + '.tmp'
      try { await fsp.rename(oldPath, hiddenOld) } catch (e) { await fsp.rm(tempNew, { force: true }); throw new Error('移动失败（无法隐藏旧会话文件）：' + (e?.message || e)) }
      try { await fsp.rename(tempNew, newPath) } catch (e) {
        try { await fsp.rename(hiddenOld, oldPath); hiddenOld = null } catch { /* worse */ }
        await fsp.rm(tempNew, { force: true }).catch(() => {})
        throw new Error('移动发布失败，原始会话已恢复：' + (e?.message || e))
      }
      hiddenOld = hiddenOld
      moved = true
      // update in-memory caches of workspace registry
      try { r.headers?.set?.(sessionId, newHeader) } catch { /* ignore */ }
      try { r.sessionPaths?.set?.(sessionId, targetPath) } catch { /* ignore */ }
      try { r.invalidSessionPaths?.delete?.(sessionId) } catch { /* ignore */ }
      try { p.coordinator?.preparations?.invalidate?.(sessionId) } catch { /* ignore */ }
      // move membership
      const detachedFrom = []
      try {
        const doMembership = async () => {
          for (const entity of await attachWorkspaces()) {
            if (entity.id !== target.id && storedMemberIds(entity).includes(sessionId)) { await entity.detachSession(sessionId); detachedFrom.push(entity.id) }
          }
          await target.attachSession(sessionId)
        }
        if (typeof r.enqueueOperation === 'function') await r.enqueueOperation(doMembership)
        else await doMembership()
      } catch (e) {
        // rollback files + membership
        try {
          await fsp.rename(newPath, hiddenOld)
          await fsp.rename(hiddenOld, oldPath)
          hiddenOld = null; moved = false
        } catch { /* report below */ }
        try { r.headers?.set?.(sessionId, oldHeader) } catch { /* ignore */ }
        try { r.sessionPaths?.set?.(sessionId, oldHeader.cwd) } catch { /* ignore */ }
        try {
          if (detachedFrom.length) {
            const rollbackMembership = async () => {
              try { await target.detachSession(sessionId) } catch { /* ignore */ }
              for (const wid of detachedFrom) { const ent = (await attachWorkspaces()).find(w => w.id === wid); if (ent) { try { await ent.attachSession(sessionId) } catch { /* ignore */ } } }
            }
            if (typeof r.enqueueOperation === 'function') await r.enqueueOperation(rollbackMembership); else await rollbackMembership()
          }
        } catch { /* ignore */ }
        throw new Error('变更工作区归属失败，会话已回滚：' + (e?.message || e))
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
      return `data:${att.mediaType || 'image/png'};base64,${buf.toString('base64')}`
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
        for (const im of it.images || []) parts.push(im.dataUrl ? `<img src="${im.dataUrl}" alt="${esc(im.name || '图片')}">` : `<div class="meta">[图片 ${esc(im.name || '')}（附件缺失）]</div>`)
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
  function xmlEsc(s) { return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;') }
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
    return () => { stopped = true; clearTimeout(t); clearInterval(iv) }
  })
}

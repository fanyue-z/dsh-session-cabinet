/* dsh-session-cabinet — browser half. Ctrl-less plain JS, React via module loader. */
window.__ModuleLoader__.load({
  id: 'dsh-session-cabinet',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useRef, useCallback, useMemo } = React
    const API = '/session-toolkit/api'

    // ------------------------------------------------------------------ bus
    const bus = {
      listeners: new Set(),
      on(fn) { bus.listeners.add(fn); return () => bus.listeners.delete(fn) },
      emit(ev) { for (const fn of Array.from(bus.listeners)) { try { fn(ev) } catch (e) { console.error('[session-toolkit]', e) } } },
    }
    function openView(view) { bus.emit({ type: 'open', view }) }
    function pushToast(o) { bus.emit(Object.assign({ type: 'toast' }, o)) }

    // Host only broadcasts a removal event when a session is trashed; a restore
    // has no matching "added" event, so ask the DSH session list to refresh.
    let refreshList = null
    async function refreshSessionList() {
      if (!refreshList) return
      try { await refreshList() } catch (e) { console.error('[session-toolkit] refresh session list failed', e) }
    }

    // ------------------------------------------------------------------ api
    async function api(path, body) {
      let res
      try {
        res = await fetch(API + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) })
      } catch (e) { throw new Error('无法连接 DSH 主进程：' + (e && e.message ? e.message : e)) }
      let data = null
      try { data = await res.json() } catch (e) { /* non-json */ }
      if (!res.ok || !data || data.ok !== true) throw new Error((data && data.error) || ('请求失败（HTTP ' + res.status + '）'))
      return data.result
    }
    function errText(e) { return e && e.message ? e.message : String(e) }
    function fmtTime(ts) {
      if (!ts) return ''
      const d = new Date(ts); const p = (n) => String(n).padStart(2, '0')
      return (d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes())
    }
    function fmtSize(n) { if (n == null) return ''; if (n < 1024) return n + ' B'; if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB'; return (n / 1024 / 1024).toFixed(1) + ' MB' }
    function downloadBase64(filename, mime, b64) {
      const bin = atob(b64); const len = bin.length; const bytes = new Uint8Array(len)
      for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i)
      const blob = new Blob([bytes], { type: mime || 'application/octet-stream' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a'); a.href = url; a.download = filename; a.style.display = 'none'
      document.body.appendChild(a); a.click(); setTimeout(() => { try { a.remove() } catch (e) { /* ignore */ } }, 0)
      setTimeout(() => { try { URL.revokeObjectURL(url) } catch (e) { /* ignore */ } }, 60000)
    }

    // ------------------------------------------------------------------ icons
    function Ico(path) {
      return h('svg', { viewBox: '0 0 16 16', width: 14, height: 14, fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, style: { display: 'block', flex: 'none' } }, h('path', { d: path }))
    }
    const ICO = {
      trash: 'M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5M6.8 7v3.5M9.2 7v3.5',
      folder: 'M2 4.5h4l1.3 1.5H14v6.5H2z',
      export: 'M8 2.5v7.5M5 7.5l3 3 3-3M2.5 13h11',
      batch: 'M3.2 4h1.3M3.2 8h1.3M3.2 12h1.3M7 4h6M7 8h6M7 12h6',
      refresh: 'M13 8a5 5 0 1 1-1.5-3.5M13 2.5v2.7h-2.7',
      ext: 'M9 2.5h4.5V7M13 3 7.5 8.5M12 9.5v3.2H3.3V4h3.2',
    }

    // ------------------------------------------------------------------ css
    const CSS = `
.dst-layer{position:fixed;inset:0;z-index:1000;pointer-events:none}
.dst-backdrop{position:fixed;inset:0;z-index:1000;pointer-events:auto;display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box;background:var(--dsw-alias-bg-mask-1,rgba(15,23,42,.42));font:13.5px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif}
.dst-panel{position:relative;display:flex;flex-direction:column;width:min(640px,100%);max-height:min(86vh,900px);border-radius:14px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.3));background:var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-primary,#111);box-shadow:0 24px 70px rgba(0,0,0,.32);overflow:hidden}
.dst-head{display:flex;align-items:flex-start;justify-content:space-between;gap:14px;padding:18px 20px 10px}
.dst-title{font-size:16px;font-weight:650;line-height:1.35}
.dst-sub{color:var(--dsw-alias-label-tertiary,#6b7280);font-size:12px;margin-top:3px;word-break:break-word}
.dst-x{appearance:none;border:none;background:transparent;color:var(--dsw-alias-label-tertiary,#6b7280);font-size:16px;line-height:1;padding:5px 7px;border-radius:7px;cursor:pointer;flex:none}
.dst-x:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14));color:var(--dsw-alias-label-primary,inherit)}
.dst-body{padding:6px 20px 16px;overflow:auto;flex:1 1 auto;min-height:0}
.dst-foot{padding:12px 20px 16px;border-top:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.2));display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-wrap:wrap}
.dst-foot-note{margin-right:auto;color:var(--dsw-alias-label-tertiary,#6b7280);font-size:12px}
.dst-btn{appearance:none;display:inline-flex;align-items:center;gap:6px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.32));background:var(--dsw-alias-bg-layer-1,transparent);color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:13px;line-height:1.4;padding:6px 12px;border-radius:8px;cursor:pointer;white-space:nowrap;box-sizing:border-box}
.dst-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14))}
.dst-btn:disabled{opacity:.45;cursor:not-allowed}
.dst-btn-primary{background:var(--dsw-alias-button-primary-fill,#4f7cff);border-color:transparent;color:var(--dsw-alias-label-primary-foreground,#fff)}
.dst-btn-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover,#3f6ae8)}
.dst-btn-danger{background:var(--dsw-alias-state-error-primary,#dc2626);border-color:transparent;color:#fff}
.dst-btn-danger:hover:not(:disabled){filter:brightness(1.06);background:var(--dsw-alias-state-error-primary,#dc2626)}
.dst-btn-ghost{border-color:transparent;background:transparent}
.dst-btn-sm{padding:3px 9px;font-size:12px;border-radius:7px}
.dst-toasts{position:fixed;right:20px;bottom:20px;z-index:1100;display:flex;flex-direction:column;gap:8px;max-width:440px;pointer-events:none}
.dst-toast{pointer-events:auto;display:flex;align-items:flex-start;gap:10px;padding:11px 12px 11px 14px;border-radius:11px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.32));background:var(--dsw-alias-bg-layer-3,#1f2937);color:var(--dsw-alias-label-primary,#fff);box-shadow:0 12px 34px rgba(0,0,0,.28);font-size:13px;line-height:1.5}
.dst-toast-err{border-color:var(--dsw-alias-state-error-primary,#dc2626)}
.dst-toast-msg{min-width:0;word-break:break-word;flex:1 1 auto}
.dst-toast-detail{color:var(--dsw-alias-label-tertiary,#9ca3af);font-size:11.5px;margin-top:2px}
.dst-toast-side{display:flex;align-items:center;gap:6px;flex:none}
.dst-menu-item{appearance:none;display:flex;align-items:center;gap:8px;width:100%;box-sizing:border-box;border:none;border-radius:6px;background:transparent;color:inherit;font:inherit;font-size:13px;line-height:1.35;text-align:left;padding:7px 10px;cursor:pointer;white-space:nowrap}
.dst-menu-item:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14))}
.dst-menu-ico{display:inline-flex;opacity:.78}
.dst-menu-danger .dst-menu-ico{color:var(--dsw-alias-state-error-primary,#dc2626)}
.dst-rowbtn{flex:none;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;margin:-4px;padding:0;border:none;border-radius:var(--dsw-radius-xs,6px);background:transparent;cursor:pointer;color:var(--dsw-alias-label-tertiary,#8b8f98)}
.dst-rowbtn:hover{color:var(--dsw-alias-state-error-primary,#dc2626);background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14))}
.dst-rowbtn:focus-visible{outline-offset:-2px}
.dst-rowbtn:disabled{opacity:.45;cursor:default}
.dst-row{display:flex;gap:10px;align-items:flex-start;padding:10px 12px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.22));border-radius:10px;margin-bottom:8px;background:var(--dsw-alias-bg-layer-1,transparent)}
.dst-row-main{flex:1 1 auto;min-width:0}
.dst-row-title{font-weight:600;font-size:13.5px;word-break:break-word}
.dst-row-meta{font-size:12px;color:var(--dsw-alias-label-tertiary,#6b7280);margin-top:2px;word-break:break-word}
.dst-row-actions{display:flex;gap:6px;flex:none;flex-wrap:wrap;justify-content:flex-end}
.dst-badge{display:inline-block;font-size:11px;line-height:1.5;padding:0 6px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.3));color:var(--dsw-alias-label-secondary,#4b5563);margin-left:6px;vertical-align:1px;font-weight:500;white-space:nowrap}
.dst-badge-warn{color:var(--dsw-alias-state-warn-primary,#b45309);border-color:currentColor}
.dst-badge-err{color:var(--dsw-alias-state-error-primary,#dc2626);border-color:currentColor}
.dst-badge-ok{color:var(--dsw-alias-state-success-primary,#15803d);border-color:currentColor}
.dst-check{width:15px;height:15px;margin:3px 0 0;accent-color:var(--dsw-alias-brand-primary,#4f7cff);flex:none;cursor:pointer}
.dst-input,.dst-num,.dst-select{font:inherit;font-size:13px;color:var(--dsw-alias-label-primary,inherit);background:var(--dsw-alias-bg-layer-1,transparent);border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.32));border-radius:8px;padding:6px 9px;box-sizing:border-box;outline:none}
.dst-input:focus,.dst-num:focus,.dst-select:focus{border-color:var(--dsw-alias-brand-primary,#4f7cff)}
.dst-num{width:64px}
.dst-err{color:var(--dsw-alias-state-error-primary,#dc2626);font-size:12.5px;white-space:pre-wrap;word-break:break-word}
.dst-ok{color:var(--dsw-alias-state-success-primary,#15803d);font-size:12.5px;white-space:pre-wrap;word-break:break-word}
.dst-muted{color:var(--dsw-alias-label-tertiary,#6b7280);font-size:12px}
.dst-empty{padding:26px 12px;text-align:center;color:var(--dsw-alias-label-tertiary,#6b7280);border:1px dashed var(--dsw-alias-border-l2,rgba(127,127,127,.3));border-radius:10px;font-size:12.5px}
.dst-section{margin:0 0 6px;font-size:12px;font-weight:650;color:var(--dsw-alias-label-secondary,#4b5563);letter-spacing:.02em}
.dst-format-grid{display:flex;flex-wrap:wrap;gap:7px}
.dst-format{display:flex;align-items:center;gap:6px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.32));border-radius:9px;padding:6px 10px;cursor:pointer;font-size:12.5px;background:var(--dsw-alias-bg-layer-1,transparent)}
.dst-format.dst-selected{border-color:var(--dsw-alias-brand-primary,#4f7cff);box-shadow:0 0 0 1px var(--dsw-alias-brand-primary,#4f7cff) inset}
.dst-format.dst-disabled{opacity:.45;cursor:not-allowed}
.dst-radio{width:13px;height:13px;margin:0;accent-color:var(--dsw-alias-brand-primary,#4f7cff)}
.dst-opts{display:flex;flex-direction:column;gap:6px;margin:4px 0 2px}
.dst-opt{display:flex;align-items:center;gap:7px;font-size:12.5px;cursor:pointer}
.dst-opt input{width:14px;height:14px;margin:0;accent-color:var(--dsw-alias-brand-primary,#4f7cff)}
.dst-line{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dst-list{max-height:250px;overflow:auto;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.22));border-radius:10px;padding:4px}
.dst-msg{display:flex;gap:8px;align-items:flex-start;padding:6px 8px;border-radius:7px}
.dst-msg:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.1))}
.dst-role{flex:none;font-size:10.5px;line-height:1.6;padding:0 6px;border-radius:5px;margin-top:2px;font-weight:600}
.dst-role-user{background:rgba(79,124,255,.16);color:#4f7cff}
.dst-role-assistant{background:rgba(122,92,255,.16);color:#7a5cff}
.dst-snippet{font-size:12.5px;line-height:1.5;word-break:break-word;min-width:0}
.dst-divider{height:1px;background:var(--dsw-alias-border-l1,rgba(127,127,127,.2));margin:14px 0}
.dst-confirm{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:9px 12px;border-radius:9px;border:1px solid var(--dsw-alias-state-error-primary,#dc2626);background:var(--dsw-alias-bg-layer-1,transparent);font-size:12.5px;margin-top:8px}
.dst-confirm-txt{flex:1 1 auto;min-width:160px}
.dst-result-list{display:flex;flex-direction:column;gap:4px;font-size:12.5px}
.dst-result-line{display:flex;gap:6px;align-items:flex-start;word-break:break-word}
.dst-dot-ok{color:var(--dsw-alias-state-success-primary,#15803d);flex:none}
.dst-dot-err{color:var(--dsw-alias-state-error-primary,#dc2626);flex:none}
.dst-settings{padding:2px 0 12px}
.dst-settings h2{font-size:15px;font-weight:650;margin:0 0 2px}
.dst-settings h3{font-size:13px;font-weight:650;margin:0 0 6px}
.dst-settings p{margin:0 0 8px}
.dst-card{border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.22));border-radius:11px;padding:12px 14px;margin-bottom:12px;background:var(--dsw-alias-bg-layer-1,transparent)}
.dst-summary{font-size:12px;color:var(--dsw-alias-label-tertiary,#6b7280)}
.dst-close-row{display:flex;justify-content:flex-end}
.dst-spin{display:inline-block;width:12px;height:12px;border:2px solid currentColor;border-top-color:transparent;border-radius:50%;animation:dst-rot .8s linear infinite;vertical-align:-2px;margin-right:6px}
@keyframes dst-rot{to{transform:rotate(360deg)}}
`

    // ------------------------------------------------------------------ modal
    function Modal(props) {
      const { title, subtitle, onClose, children, footer, width } = props
      useEffect(() => {
        const onKey = (e) => { if (e.key === 'Escape') { try { e.stopPropagation() } catch (err) { /* ignore */ } onClose && onClose() } }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [onClose])
      const onBackdrop = (e) => { if (e.target === e.currentTarget) onClose && onClose() }
      return h('div', { className: 'dst-backdrop', onMouseDown: onBackdrop },
        h('div', { className: 'dst-panel', role: 'dialog', 'aria-modal': 'true', style: width ? { width: 'min(' + width + 'px, 100%)' } : null, onMouseDown: (e) => e.stopPropagation() },
          h('div', { className: 'dst-head' },
            h('div', { style: { minWidth: 0 } }, h('div', { className: 'dst-title' }, title), subtitle ? h('div', { className: 'dst-sub' }, subtitle) : null),
            h('button', { type: 'button', className: 'dst-x', onClick: onClose, 'aria-label': '关闭', title: '关闭' }, '✕')
          ),
          h('div', { className: 'dst-body' }, children),
          footer ? h('div', { className: 'dst-foot' }, footer) : null
        )
      )
    }

    // ------------------------------------------------------------------ single-session trash (menu + row hover button)
    async function trashOne(sessionId, displayTitle) {
      try {
        const insp = await api('/inspect', { sessionId })
        const res = await api('/trash', { sessionIds: [sessionId] })
        const item = res.items && res.items[0]
        const extra = insp.group.subagentCount > 0 ? '（含 ' + insp.group.subagentCount + ' 个子代理会话）' : ''
        const ttl = item && item.expiresAt ? item.remainingDays + ' 天后自动清理' : '不会自动清理'
        pushToast({
          message: '「' + (insp.session.title || displayTitle || '会话') + '」已移入回收站' + extra,
          detail: ttl + ' · 可在“拾语”设置页中恢复',
          actionLabel: '撤销',
          onAction: async () => {
            try {
              const r = await api('/restore', { trashIds: [item.id] })
              await refreshSessionList()
              pushToast({ message: '已恢复' + (r.warnings && r.warnings.length ? '（' + r.warnings.join('；') + '）' : ''), tone: r.warnings && r.warnings.length ? 'warn' : 'ok' })
            } catch (e) { pushToast({ message: '恢复失败：' + errText(e), tone: 'error' }) }
          },
        })
      } catch (e) { pushToast({ message: '无法移入回收站：' + errText(e), tone: 'error' }) }
    }

    // Hover strip button at the end of a sidebar session row (after the built-in
    // archive + pin icons). The right-click menu entry stays as it is.
    function RowDeleteButton(props) {
      const sessionId = props.sessionId
      const displayTitle = props.displayTitle || ''
      const [busy, setBusy] = useState(false)
      const onClick = async (e) => {
        try { e.preventDefault(); e.stopPropagation() } catch (err) { /* ignore */ }
        if (busy) return
        setBusy(true)
        try { await trashOne(sessionId, displayTitle) } finally { setBusy(false) }
      }
      return h('button', {
        type: 'button', className: 'dst-rowbtn', 'aria-label': '移入回收站', title: '移入回收站',
        'data-session-id': sessionId, disabled: busy, onClick,
      }, Ico(ICO.trash))
    }

    // ------------------------------------------------------------------ session context menu
    function SessionMenuItem(props) {
      const sessionId = props.sessionId
      const displayTitle = props.displayTitle || ''
      let setOpen = null
      if (typeof props.useMenuOpenState === 'function') {
        try {
          const st = props.useMenuOpenState()
          if (Array.isArray(st) && typeof st[1] === 'function') setOpen = st[1]
        } catch (e) { /* ignore */ }
      }
      const closeMenu = useCallback(() => {
        if (setOpen) { try { setOpen(false) } catch (e) { /* ignore */ } }
        try { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) } catch (e) { /* ignore */ }
      }, [setOpen])
      const act = (fn) => (e) => { try { e.preventDefault(); e.stopPropagation() } catch (err) { /* ignore */ } closeMenu(); setTimeout(fn, 0) }

      const onTrash = act(() => { trashOne(sessionId, displayTitle) })
      const onMove = act(() => openView({ kind: 'move', ids: [sessionId], title: displayTitle }))
      const onExport = act(() => openView({ kind: 'export', sessionId, title: displayTitle }))
      const onBatch = act(() => openView({ kind: 'batch' }))

      const item = (label, icon, fn, danger) => h('button', { key: label, type: 'button', role: 'menuitem', className: 'dst-menu-item', onClick: fn }, h('span', { className: 'dst-menu-ico', style: danger ? { color: 'var(--dsw-alias-state-error-primary,#dc2626)' } : null }, Ico(icon)), label)
      return h(React.Fragment, null,
        item('移入回收站', ICO.trash, onTrash, true),
        item('移动到工作区…', ICO.folder, onMove),
        item('导出…', ICO.export, onExport),
        item('批量管理…', ICO.batch, onBatch)
      )
    }

    // ------------------------------------------------------------------ export
    const FORMATS = [
      { id: 'markdown', label: 'Markdown', ext: '.md', hint: '纯文本，图片内嵌' },
      { id: 'html', label: 'HTML', ext: '.html', hint: '单文件网页，图片内嵌' },
      { id: 'pdf', label: 'PDF', ext: '.pdf', hint: '适合打印分享，图片内嵌', browser: true },
      { id: 'docx', label: 'Word', ext: '.docx', hint: '可继续编辑，图片以文件名标记' },
      { id: 'txt', label: 'TXT', ext: '.txt', hint: '最简纯文本，图片以文件名标记' },
      { id: 'json', label: 'JSON', ext: '.json', hint: '结构化消息，图片仅记录引用' },
      { id: 'png', label: '长图 PNG', ext: '.png', hint: '整段对话一张长图，图片内嵌', browser: true },
    ]

    function ExportDialog(props) {
      const { view, onClose } = props
      const [preview, setPreview] = useState(null)
      const [env, setEnv] = useState(null)
      const [err, setErr] = useState('')
      const [sel, setSel] = useState(null)
      const [format, setFormat] = useState('markdown')
      const [incReason, setIncReason] = useState(false)
      const [incTools, setIncTools] = useState(false)
      const [busy, setBusy] = useState(false)
      const [result, setResult] = useState(null)
      const [showPrev, setShowPrev] = useState(false)
      const alive = useRef(true)
      useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
      useEffect(() => {
        let dead = false
        Promise.all([api('/export/preview', { sessionId: view.sessionId }), api('/state').catch(() => null)]).then(([pv, st]) => {
          if (dead) return
          setPreview(pv); setEnv(st)
          setSel(new Set(pv.items.map((i) => i.key)))
          if (st && st.settings && st.settings.scope) { /* noop */ }
        }).catch((e) => { if (!dead) setErr(errText(e)) })
        return () => { dead = true }
      }, [view.sessionId])

      const items = preview ? preview.items : []
      const selected = sel || new Set()
      const reasonCount = items.filter((i) => i.hasReasoning).length
      const canReason = reasonCount > 0
      const tools = preview ? preview.counts : { toolCalls: 0, toolResults: 0 }
      const hasTools = tools.toolCalls + tools.toolResults > 0

      const toggle = (key) => { if (!sel) return; const n = new Set(sel); if (n.has(key)) n.delete(key); else n.add(key); setSel(n) }
      const selectAll = () => setSel(new Set(items.map((i) => i.key)))
      const selectNone = () => setSel(new Set())
      const pickFormat = (f) => { if (f.browser && env && !env.browser) return; setFormat(f.id) }

      const doExport = async () => {
        if (!preview || busy) return
        if (selected.size === 0) { pushToast({ message: '请至少选择一条消息', tone: 'warn' }); return }
        setBusy(true); setErr('')
        try {
          const keys = items.filter((i) => selected.has(i.key)).map((i) => i.key)
          const out = await api('/export', { sessionId: view.sessionId, format, keys, includeReasoning: canReason && incReason, includeTools: hasTools && incTools })
          downloadBase64(out.filename, out.mime, out.base64)
          setResult(out)
          pushToast({ message: '已导出：' + out.filename, detail: fmtSize(out.size) + ' · 由浏览器保存到下载目录', tone: 'ok' })
        } catch (e) { setErr(errText(e)); pushToast({ message: '导出失败：' + errText(e), tone: 'error' }) }
        finally { if (alive.current) setBusy(false) }
      }

      const selCount = selected.size
      const fav = FORMATS.find((f) => f.id === format) || FORMATS[0]
      const footer = h(React.Fragment, null,
        h('div', { className: 'dst-foot-note' }, preview ? '已选 ' + selCount + ' / ' + items.length + ' 条消息' : ''),
        h('button', { type: 'button', className: 'dst-btn', onClick: onClose }, '关闭'),
        h('button', { type: 'button', className: 'dst-btn dst-btn-primary', disabled: busy || !preview || selCount === 0, onClick: doExport },
          busy ? h(React.Fragment, null, h('span', { className: 'dst-spin' }), '正在导出…') : '导出为 ' + fav.label)
      )

      return h(Modal, { title: '导出会话', subtitle: preview ? preview.title : (view.title || ''), onClose, footer, width: 680 },
        !preview && !err ? h('div', { className: 'dst-muted', style: { padding: '18px 0' } }, h('span', { className: 'dst-spin' }), '正在读取会话记录…') : null,
        err ? h('div', { className: 'dst-err', style: { padding: '8px 0' } }, err) : null,
        preview ? h(React.Fragment, null,
          preview.items.length === 0 ? h('div', { className: 'dst-empty' }, '这个会话里没有可导出的对话消息（可能只有工具调用或系统消息）。') : h(React.Fragment, null,
            h('div', { className: 'dst-section' }, '选择要导出的消息'.toUpperCase ? '选择要导出的消息' : '选择要导出的消息'),
            h('div', { className: 'dst-line', style: { marginBottom: 6 } },
              h('button', { type: 'button', className: 'dst-btn dst-btn-sm', onClick: selectAll }, '全选'),
              h('button', { type: 'button', className: 'dst-btn dst-btn-sm', onClick: selectNone }, '取消全选'),
              h('button', { type: 'button', className: 'dst-btn dst-btn-sm dst-btn-ghost', onClick: () => setShowPrev((v) => !v) }, showPrev ? '收起预览' : '预览所选')
            ),
            h('div', { className: 'dst-list' },
              items.map((it) => h('label', { key: it.key, className: 'dst-msg', style: { cursor: 'pointer' } },
                h('input', { type: 'checkbox', className: 'dst-check', checked: selected.has(it.key), onChange: () => toggle(it.key) }),
                h('span', { className: 'dst-role ' + (it.role === 'user' ? 'dst-role-user' : 'dst-role-assistant') }, it.role === 'user' ? '用户' : '助手'),
                h('span', { className: 'dst-snippet' }, it.snippet || '（空）',
                  it.images > 0 ? h('span', { className: 'dst-badge' }, '图片 ×' + it.images) : null,
                  it.hasReasoning ? h('span', { className: 'dst-badge' }, '含思考') : null
                )
              ))
            ),
            showPrev ? h('div', { style: { marginTop: 8 } },
              h('div', { className: 'dst-section' }, '预览（节选）'),
              h('div', { className: 'dst-list', style: { padding: '6px 10px' } },
                items.filter((i) => selected.has(i.key)).map((i) => h('div', { key: i.key, style: { fontSize: 12.5, padding: '3px 0', wordBreak: 'break-word' } },
                  h('span', { className: 'dst-role ' + (i.role === 'user' ? 'dst-role-user' : 'dst-role-assistant'), style: { marginRight: 6 } }, i.role === 'user' ? '用户' : '助手'),
                  i.snippet
                ))
              )
            ) : null,
            h('div', { className: 'dst-divider' }),
            h('div', { className: 'dst-section' }, '附加内容'),
            h('div', { className: 'dst-opts' },
              h('label', { className: 'dst-opt', style: canReason ? null : { opacity: .5, cursor: 'not-allowed' } },
                h('input', { type: 'checkbox', checked: canReason && incReason, disabled: !canReason, onChange: (e) => setIncReason(e.target.checked) }),
                '包含思考过程（' + reasonCount + ' 条消息含可导出的思考）'
              ),
              h('label', { className: 'dst-opt', style: hasTools ? null : { opacity: .5, cursor: 'not-allowed' } },
                h('input', { type: 'checkbox', checked: hasTools && incTools, disabled: !hasTools, onChange: (e) => setIncTools(e.target.checked) }),
                '包含工具调用与结果（' + tools.toolCalls + ' 次调用 / ' + tools.toolResults + ' 条结果）'
              )
            ),
            h('div', { className: 'dst-divider' }),
            h('div', { className: 'dst-section' }, '导出格式'),
            h('div', { className: 'dst-format-grid' },
              FORMATS.map((f) => {
                const disabled = !!f.browser && !!env && !env.browser
                const isSel = format === f.id
                return h('label', { key: f.id, className: 'dst-format' + (isSel ? ' dst-selected' : '') + (disabled ? ' dst-disabled' : ''), title: f.hint + (disabled ? '（未检测到 Edge / Chrome）' : '') },
                  h('input', { type: 'radio', name: 'dst-format', className: 'dst-radio', checked: isSel, disabled, onChange: () => pickFormat(f) }),
                  f.label
                )
              })
            ),
            h('div', { className: 'dst-muted', style: { marginTop: 6 } },
              fav.hint + ' · 文件由浏览器保存到下载目录；其他附件只列文件名。',
              env && !env.browser ? ' 未检测到 Edge / Chrome：PDF 与长图 PNG 暂不可用。' : ''
            ),
            result ? h('div', { className: 'dst-card', style: { marginTop: 10, marginBottom: 0 } },
              h('div', { className: 'dst-ok' }, '✓ 已生成 ' + result.filename + '（' + fmtSize(result.size) + '）'),
              h('div', { className: 'dst-muted', style: { marginTop: 3 } }, '若浏览器没有自动开始下载，可 ',
                h('button', { type: 'button', className: 'dst-btn dst-btn-sm', style: { marginLeft: 4 }, onClick: () => downloadBase64(result.filename, result.mime, result.base64) }, '重新保存'),
                '，或换一种格式再导出。')
            ) : null
          )
        ) : null
      )
    }

    // ------------------------------------------------------------------ move
    function MoveDialog(props) {
      const { view, onClose } = props
      const ids = view.ids || []
      const [env, setEnv] = useState(null)
      const [sessions, setSessions] = useState(null)
      const [err, setErr] = useState('')
      const [target, setTarget] = useState('')
      const [busy, setBusy] = useState(false)
      const [lines, setLines] = useState(null)
      useEffect(() => {
        let dead = false
        Promise.all([api('/state'), api('/sessions')]).then(([st, ss]) => {
          if (dead) return
          setEnv(st); setSessions(ss.sessions || [])
        }).catch((e) => { if (!dead) setErr(errText(e)) })
        return () => { dead = true }
      }, [])
      const list = sessions || []
      const chosen = list.filter((s) => ids.indexOf(s.id) >= 0)
      const currentWorkspaceId = chosen.length ? chosen[0].workspaceId : null
      useEffect(() => {
        if (!env || !sessions || target) return
        const workspaces = env.workspaces || []
        if (chosen.length === 1) {
          const other = workspaces.find((w) => w.id !== chosen[0].workspaceId) || workspaces[0]
          if (other) setTarget(other.id)
        } else if (workspaces.length) setTarget(workspaces[0].id)
      }, [env, sessions])
      const doMove = async () => {
        if (!target || busy) return
        setBusy(true); setErr('')
        const out = []
        for (const s of chosen) {
          try {
            const r = await api('/move', { sessionId: s.id, targetWorkspaceId: target })
            out.push({ ok: true, text: s.title + '：' + (r.message || '已移动') })
          } catch (e) { out.push({ ok: false, text: s.title + '：' + errText(e) }) }
          setLines(out.slice())
        }
        setBusy(false)
      }
      const targetWs = env ? (env.workspaces || []).find((w) => w.id === target) : null
      const doneAll = lines && lines.every((l) => l.ok)
      const footer = lines ? h(React.Fragment, null,
        h('div', { className: 'dst-foot-note' }, '成功 ' + lines.filter((l) => l.ok).length + ' 个，失败 ' + lines.filter((l) => !l.ok).length + ' 个'),
        h('button', { type: 'button', className: 'dst-btn dst-btn-primary', onClick: onClose }, '完成')
      ) : h(React.Fragment, null,
        h('button', { type: 'button', className: 'dst-btn', onClick: onClose, disabled: busy }, '取消'),
        h('button', { type: 'button', className: 'dst-btn dst-btn-primary', onClick: doMove, disabled: busy || !target || !sessions }, busy ? '正在移动…' : '确认移动')
      )
      return h(Modal, { title: ids.length === 1 ? '移动到其他工作区' : '批量移动会话', subtitle: ids.length === 1 ? (view.title || '') : '已选 ' + ids.length + ' 个会话', onClose: busy ? () => {} : onClose, footer, width: 600 },
        !env || !sessions ? (!err ? h('div', { className: 'dst-muted', style: { padding: '16px 0' } }, h('span', { className: 'dst-spin' }), '正在加载…') : null) : null,
        err ? h('div', { className: 'dst-err' }, err) : null,
        env && sessions && !lines ? h(React.Fragment, null,
          chosen.length === 0 ? h('div', { className: 'dst-empty' }, '没有找到可移动的会话。') : null,
          ids.length === 1 && chosen[0] ? h('div', { className: 'dst-card' },
            h('div', { className: 'dst-row-title' }, chosen[0].title),
            h('div', { className: 'dst-row-meta' }, '当前工作区：' + chosen[0].workspaceTitle),
            chosen[0].live ? h('div', { className: 'dst-muted', style: { marginTop: 4, color: 'var(--dsw-alias-state-warn-primary,#b45309)' } }, '这个会话当前处于打开状态，请先切换到其他会话后再移动。') : null
          ) : null,
          h('div', { className: 'dst-section' }, '目标工作区'),
          (env.workspaces || []).length === 0 ? h('div', { className: 'dst-empty' }, '还没有工作区。') : h('div', null,
            env.workspaces.map((w) => h('label', { key: w.id, className: 'dst-row', style: { cursor: 'pointer', alignItems: 'flex-start' } },
              h('input', { type: 'radio', name: 'dst-move-target', className: 'dst-check', checked: target === w.id, onChange: () => setTarget(w.id), disabled: busy }),
              h('div', { className: 'dst-row-main' },
                h('div', { className: 'dst-row-title' }, w.title,
                  currentWorkspaceId === w.id ? h('span', { className: 'dst-badge' }, '当前') : null
                ),
                h('div', { className: 'dst-row-meta' }, w.path)
              )
            ))
          ),
          ids.length > 1 ? h(React.Fragment, null,
            h('div', { className: 'dst-divider' }),
            h('div', { className: 'dst-section' }, '要移动的会话'),
            h('div', { className: 'dst-list' },
              chosen.map((s) => h('div', { key: s.id, className: 'dst-msg' },
                h('div', { className: 'dst-snippet', style: { flex: 1 } }, s.title,
                  s.workspaceTitle ? h('span', { className: 'dst-muted' }, '  ·  ' + s.workspaceTitle) : null,
                  s.live ? h('span', { className: 'dst-badge dst-badge-warn' }, '已打开') : null
                )
              ))
            )
          ) : null,
          h('div', { className: 'dst-muted', style: { marginTop: 10, lineHeight: 1.6 } },
            '移动只改变会话的归属工作区与工作目录（后续对话在新目录里进行），不会搬动工作区里的项目文件；历史、标题、归档状态都保留。',
            '运行中的会话、带 Git worktree 关联的会话不能移动；处于打开状态的会话需要先切换走。',
            targetWs ? ' 目标：' + targetWs.path : ''
          )
        ) : null,
        lines ? h('div', null,
          h('div', { className: 'dst-section' }, '移动结果'),
          h('div', { className: 'dst-result-list' },
            lines.map((l, i) => h('div', { key: i, className: 'dst-result-line' },
              h('span', { className: l.ok ? 'dst-dot-ok' : 'dst-dot-err' }, l.ok ? '✓' : '✕'), l.text
            ))
          ),
          !doneAll ? h('div', { className: 'dst-muted', style: { marginTop: 8 } }, '失败的会话保持原状。常见原因：会话正在运行/已打开、带 worktree 关联、或目标工作区已删除。请切换到其他会话后再试，或关闭占用该会话的窗口。') : null
        ) : null
      )
    }

    // ------------------------------------------------------------------ batch
    function BatchDialog(props) {
      const { onClose } = props
      const [env, setEnv] = useState(null)
      const [sessions, setSessions] = useState(null)
      const [err, setErr] = useState('')
      const [sel, setSel] = useState(() => new Set())
      const [query, setQuery] = useState('')
      const [busy, setBusy] = useState(false)
      const [plan, setPlan] = useState(null)   // [{id,title,ok,active,reason,subagents}]
      const [lines, setLines] = useState(null)
      const [confirmPurge, setConfirmPurge] = useState(false)
      const load = async () => {
        try {
          const [st, ss] = await Promise.all([api('/state'), api('/sessions')])
          setEnv(st); setSessions(ss.sessions || []); setErr(''); setSel(new Set())
        } catch (e) { setErr(errText(e)) }
      }
      useEffect(() => { load() }, [])
      const list = sessions || []
      const q = query.trim().toLowerCase()
      const shown = q === '' ? list : list.filter((s) => (s.title || '').toLowerCase().indexOf(q) >= 0 || (s.workspaceTitle || '').toLowerCase().indexOf(q) >= 0)
      const toggle = (id) => { const n = new Set(sel); if (n.has(id)) n.delete(id); else n.add(id); setSel(n) }
      const allShownSelected = shown.length > 0 && shown.every((s) => sel.has(s.id))
      const toggleAll = () => { const n = new Set(sel); if (allShownSelected) shown.forEach((s) => n.delete(s.id)); else shown.forEach((s) => n.add(s.id)); setSel(n) }
      const selSessions = list.filter((s) => sel.has(s.id))

      const startTrash = async () => {
        if (busy || sel.size === 0) return
        setBusy(true); setErr('')
        try {
          const results = await Promise.all(selSessions.map(async (s) => {
            try { const insp = await api('/inspect', { sessionId: s.id }); return { id: s.id, title: insp.session.title || s.title, ok: !insp.group.active, active: insp.group.active, subagents: insp.group.subagentCount || 0, snapshotCount: insp.group.snapshotCount || 0 } }
            catch (e) { return { id: s.id, title: s.title, ok: false, reason: errText(e), subagents: 0 } }
          }))
          setPlan(results)
        } catch (e) { setErr(errText(e)) } finally { setBusy(false) }
      }
      const confirmTrash = async () => {
        if (!plan || busy) return
        setBusy(true)
        const out = []
        for (const p of plan) {
          if (!p.ok) { out.push({ ok: false, text: p.title + '：' + (p.active ? '运行中，未删除' : (p.reason || '已跳过')) }); setLines(out.slice()); continue }
          try { await api('/trash', { sessionIds: [p.id] }); out.push({ ok: true, text: p.title + '：已移入回收站' + (p.subagents ? '（含 ' + p.subagents + ' 个子代理会话）' : '') }) }
          catch (e) { out.push({ ok: false, text: p.title + '：' + errText(e) }) }
          setLines(out.slice())
        }
        setBusy(false); setPlan(null); setConfirmPurge(false)
        setSessions((prev) => (prev || []).filter((s) => !out.some((o, i) => o.ok && plan[i] && plan[i].id === s.id)))
        setSel(new Set())
        setLines(out.slice())
      }

      const title = lines ? '批量操作结果' : (plan ? '确认移入回收站' : '批量管理会话')
      const readable = env && env.settings ? env.settings.retentionDays : 10
      let footer
      if (lines) {
        footer = h(React.Fragment, null,
          h('div', { className: 'dst-foot-note' }, '成功 ' + lines.filter((l) => l.ok).length + ' 个，失败 ' + lines.filter((l) => !l.ok).length + ' 个'),
          h('button', { type: 'button', className: 'dst-btn', onClick: () => { setLines(null); openView({ kind: 'trash' }) } }, '打开回收站'),
          h('button', { type: 'button', className: 'dst-btn dst-btn-primary', onClick: onClose }, '完成')
        )
      } else if (plan) {
        const okCount = plan.filter((p) => p.ok).length
        footer = h(React.Fragment, null,
          h('div', { className: 'dst-foot-note' }, '可移入 ' + okCount + ' 个'),
          h('button', { type: 'button', className: 'dst-btn', disabled: busy, onClick: () => { setPlan(null); setConfirmPurge(false) } }, '返回'),
          h('button', { type: 'button', className: 'dst-btn dst-btn-danger', disabled: busy || okCount === 0, onClick: confirmTrash }, busy ? '正在处理…' : '确认移入回收站')
        )
      } else {
        footer = h(React.Fragment, null,
          h('div', { className: 'dst-foot-note' }, '已选 ' + sel.size + ' 个'),
          h('button', { type: 'button', className: 'dst-btn', onClick: onClose, disabled: busy }, '关闭'),
          h('button', { type: 'button', className: 'dst-btn', disabled: busy || sel.size === 0, onClick: () => openView({ kind: 'move', ids: selSessions.map((s) => s.id) }) }, '移动到工作区…'),
          h('button', { type: 'button', className: 'dst-btn dst-btn-danger', disabled: busy || sel.size === 0, onClick: startTrash }, busy && !plan ? '正在检查…' : '移入回收站…')
        )
      }

      return h(Modal, { title, subtitle: lines ? '' : (plan ? '确认后会话会进入回收站，可恢复，' + readable + ' 天后自动清理' : '勾选会话后可批量删除或移动；已归档会话也可以删除'), onClose: busy ? () => {} : (plan ? () => { setPlan(null) } : onClose), footer, width: 720 },
        err ? h('div', { className: 'dst-err' }, err) : null,
        lines ? h('div', null,
          h('div', { className: 'dst-result-list' },
            lines.map((l, i) => h('div', { key: i, className: 'dst-result-line' }, h('span', { className: l.ok ? 'dst-dot-ok' : 'dst-dot-err' }, l.ok ? '✓' : '✕'), l.text))
          ),
          h('div', { className: 'dst-muted', style: { marginTop: 10 } }, '已删除的会话进入回收站，可在“设置 → 插件 → 拾语”或上方“打开回收站”中恢复或彻底删除。失败的会话没有被改动。')
        ) : plan ? h('div', null,
          h('div', { className: 'dst-section' }, '将要处理 ' + plan.length + ' 个会话'),
          plan.map((p) => h('div', { key: p.id, className: 'dst-row' },
            h('div', { className: 'dst-row-main' },
              h('div', { className: 'dst-row-title' }, p.title,
                p.active ? h('span', { className: 'dst-badge dst-badge-err' }, '运行中 · 跳过') : (p.ok ? h('span', { className: 'dst-badge dst-badge-ok' }, '可删除') : h('span', { className: 'dst-badge dst-badge-err' }, '无法删除'))
              ),
              h('div', { className: 'dst-row-meta' },
                p.subagents > 0 ? '连带 ' + p.subagents + ' 个子代理会话' : '无子代理会话',
                p.snapshotCount > 0 ? ' · ' + p.snapshotCount + ' 个回退快照目录' + (env && env.settings && env.settings.deleteSnapshots ? '会一并移入回收站' : '会保留在磁盘上') : '',
                p.reason ? ' · ' + p.reason : ''
              )
            )
          )),
          h('div', { className: 'dst-muted', style: { marginTop: 6 } }, '运行中的会话不会被删除，也不会自动停止，请先停止后再操作。'),
          confirmPurge ? h('div', { className: 'dst-confirm' },
            h('div', { className: 'dst-confirm-txt' }, '确定把可删除的 ' + plan.filter((p) => p.ok).length + ' 个会话移入回收站吗？' + (readable > 0 ? '' : '当前设置为不自动清理，需要手动彻底删除。')),
            h('button', { type: 'button', className: 'dst-btn dst-btn-sm', disabled: busy, onClick: () => setConfirmPurge(false) }, '再想想'),
            h('button', { type: 'button', className: 'dst-btn dst-btn-danger dst-btn-sm', disabled: busy, onClick: confirmTrash }, busy ? '正在处理…' : '确认移入回收站')
          ) : null
        ) : h(React.Fragment, null,
          h('div', { className: 'dst-line', style: { marginBottom: 8 } },
            h('input', { className: 'dst-input', style: { flex: '1 1 220px' }, placeholder: '按标题或工作区筛选…', value: query, onChange: (e) => setQuery(e.target.value) }),
            h('button', { type: 'button', className: 'dst-btn dst-btn-sm', onClick: toggleAll, disabled: shown.length === 0 }, allShownSelected ? '取消全选' : '全选' + (q ? '筛选结果' : '')),
            h('button', { type: 'button', className: 'dst-btn dst-btn-sm dst-btn-ghost', onClick: () => setSel(new Set()), disabled: sel.size === 0 }, '清空选择'),
            h('button', { type: 'button', className: 'dst-btn dst-btn-sm dst-btn-ghost', onClick: () => load(), title: '刷新会话列表' }, '刷新')
          ),
          !sessions ? (!err ? h('div', { className: 'dst-muted', style: { padding: '16px 0' } }, h('span', { className: 'dst-spin' }), '正在加载会话…') : null) : h(React.Fragment, null,
            shown.length === 0 ? h('div', { className: 'dst-empty' }, list.length === 0 ? '没有找到任何会话。' : '没有匹配筛选条件的会话。') : h('div', { className: 'dst-list', style: { maxHeight: '46vh', padding: 4 } },
              shown.map((s) => h('label', { key: s.id, className: 'dst-msg', style: { cursor: 'pointer' } },
                h('input', { type: 'checkbox', className: 'dst-check', checked: sel.has(s.id), onChange: () => toggle(s.id) }),
                h('div', { className: 'dst-row-main' },
                  h('div', { className: 'dst-row-title' }, s.title,
                    s.archived ? h('span', { className: 'dst-badge' }, '已归档') : null,
                    s.live ? h('span', { className: 'dst-badge dst-badge-warn' }, '已打开') : null
                  ),
                  h('div', { className: 'dst-row-meta' }, (s.workspaceTitle || '未归属工作区') + (s.updatedAt ? ' · ' + fmtTime(s.updatedAt) : ''))
                )
              ))
            ),
            h('div', { className: 'dst-muted', style: { marginTop: 8 } }, '列表只显示主会话；删除主会话时会连带它的子代理/侧边会话。用顶部搜索框筛选。')
          )
        )
      )
    }

    // ------------------------------------------------------------------ trash panel (settings + overlay)
    function TrashPanel(props) {
      const { embedded } = props || {}
      const [env, setEnv] = useState(null)
      const [err, setErr] = useState('')
      const [busy, setBusy] = useState(false)
      const [msg, setMsg] = useState(null)
      const [days, setDays] = useState('10')
      const [dirty, setDirty] = useState(false)
      const [confirm, setConfirm] = useState(null)  // {ids:[...]} | {all:true}
      const load = async () => {
        try {
          const st = await api('/state')
          setEnv(st); setErr('')
          if (!dirty) setDays(String(st.settings.retentionDays))
        } catch (e) { setErr(errText(e)) }
      }
      useEffect(() => { let dead = false; api('/state').then((st) => { if (dead) return; setEnv(st); setDays(String(st.settings.retentionDays)) }).catch((e) => { if (!dead) setErr(errText(e)) }); return () => { dead = true } }, [])
      const flash = (kind, text) => { setMsg({ kind, text }); setTimeout(() => { setMsg((m) => (m && m.text === text ? null : m)) }, 6000) }
      const saveDays = async () => {
        const n = Number(days)
        if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0 || n > 365) { flash('err', '保留天数需为 0–365 的整数（0 = 永不自动清理）'); return }
        setBusy(true)
        try { const r = await api('/settings', { retentionDays: n }); setEnv((p) => p ? Object.assign({}, p, { settings: r.settings }) : p); setDays(String(r.settings.retentionDays)); setDirty(false); flash('ok', n === 0 ? '已保存：不自动清理（已移入回收站的条目需要手动彻底删除）' : '已保存：到期后最多 ' + n + ' 天内自动清理') }
        catch (e) { flash('err', '保存失败：' + errText(e)) } finally { setBusy(false) }
      }
      const doRestore = async (ids) => {
        setBusy(true)
        try {
          const r = await api('/restore', { trashIds: ids })
          await load()
          await refreshSessionList()
          flash(r.warnings && r.warnings.length ? 'warn' : 'ok', '已恢复 ' + r.restored + ' 个主会话' + (r.warnings && r.warnings.length ? '（' + r.warnings.join('；') + '）' : ''))
        } catch (e) { flash('err', '恢复失败：' + errText(e)) } finally { setBusy(false) }
      }
      const doPurge = async (target) => {
        setBusy(true)
        try {
          const r = target.all ? await api('/purge', { all: true }) : await api('/purge', { trashIds: target.ids })
          await load(); setConfirm(null)
          flash('ok', '已彻底删除 ' + r.purged + ' 个回收站条目' + (r.removedAttachments ? '，并清理了 ' + r.removedAttachments + ' 个不再被引用的附件' : '') + (r.warnings && r.warnings.length ? '（' + r.warnings.join('；') + '）' : ''))
        } catch (e) { flash('err', '彻底删除失败：' + errText(e)) } finally { setBusy(false) }
      }
      const trash = env ? env.trash || [] : []
      const wsName = (id) => { if (!env) return ''; const w = (env.workspaces || []).find((x) => x.id === id); return w ? w.title : '' }
      return h('div', null,
        err ? h('div', { className: 'dst-err', style: { marginBottom: 8 } }, err) : null,
        msg ? h('div', { className: msg.kind === 'ok' ? 'dst-ok' : 'dst-err', style: { marginBottom: 8 } }, (msg.kind === 'ok' ? '✓ ' : '') + msg.text) : null,
        h('div', { className: 'dst-card' },
          h('h3', null, '自动清理'),
          h('div', { className: 'dst-line' },
            '会话移入回收站后保留',
            h('input', { type: 'number', min: 0, max: 365, className: 'dst-num', value: days, onChange: (e) => { setDays(e.target.value); setDirty(true) } }),
            '天，到期后自动永久删除',
            h('button', { type: 'button', className: 'dst-btn dst-btn-sm' + (dirty ? ' dst-btn-primary' : ''), disabled: busy || !dirty, onClick: saveDays }, '保存')
          ),
          h('div', { className: 'dst-muted', style: { marginTop: 5 } }, '0 = 永不自动清理。到期条目会在下次启动 DSH 时及运行期间每小时检查一次并彻底删除；回收站列表中的“剩余天数”按当前设置展示。')
        ),
        h('div', { className: 'dst-line', style: { marginBottom: 8 } },
          h('h3', { style: { margin: 0, flex: '1 1 auto' } }, '回收站' + (env ? '（' + trash.length + ' 项）' : '')),
          h('button', { type: 'button', className: 'dst-btn dst-btn-sm dst-btn-ghost', onClick: () => load(), disabled: busy, title: '刷新' }, Ico(ICO.refresh), '刷新')
        ),
        !env ? (!err ? h('div', { className: 'dst-muted' }, '正在加载…') : null) : (trash.length === 0 ? h('div', { className: 'dst-empty' }, '回收站是空的。在侧栏会话的右键菜单里选择“移入回收站”，会话会暂存在这里等待恢复。') : h('div', null,
          trash.map((t) => h('div', { key: t.id, className: 'dst-row' },
            h('div', { className: 'dst-row-main' },
              h('div', { className: 'dst-row-title' }, t.title,
                t.archived ? h('span', { className: 'dst-badge' }, '原为已归档') : null,
                t.sessionCount > 1 ? h('span', { className: 'dst-badge' }, '含 ' + (t.sessionCount - 1) + ' 个子代理会话') : null
              ),
              h('div', { className: 'dst-row-meta' },
                '删除于 ' + fmtTime(t.createdAt),
                ' · ' + (t.expiresAt ? '还剩 ' + t.remainingDays + ' 天（' + fmtTime(t.expiresAt) + ' 自动清理）' : '不会自动清理'),
                t.workspaceIds && t.workspaceIds.length ? ' · 原工作区：' + t.workspaceIds.map(wsName).filter(Boolean).join('、') : ''
              )
            ),
            h('div', { className: 'dst-row-actions' },
              h('button', { type: 'button', className: 'dst-btn dst-btn-sm', disabled: busy, onClick: () => doRestore([t.id]) }, '恢复'),
              h('button', { type: 'button', className: 'dst-btn dst-btn-sm', disabled: busy, onClick: () => { setConfirm({ ids: [t.id], title: t.title, n: t.sessionCount }) } }, '彻底删除')
            )
          )),
          h('div', { className: 'dst-line', style: { marginTop: 4 } },
            h('button', { type: 'button', className: 'dst-btn dst-btn-sm dst-btn-ghost', style: { color: 'var(--dsw-alias-state-error-primary,#dc2626)' }, disabled: busy, onClick: () => setConfirm({ all: true, n: trash.length }) }, '清空回收站')
          )
        )),
        confirm ? h('div', { className: 'dst-confirm' },
          h('div', { className: 'dst-confirm-txt' }, confirm.all ? '彻底删除回收站里的全部 ' + confirm.n + ' 项？此操作不可恢复。' : '彻底删除“' + (confirm.title || '') + '”' + (confirm.n > 1 ? '（含 ' + (confirm.n - 1) + ' 个子代理会话）' : '') + '？此操作不可恢复。'),
          h('button', { type: 'button', className: 'dst-btn dst-btn-sm', disabled: busy, onClick: () => setConfirm(null) }, '取消'),
          h('button', { type: 'button', className: 'dst-btn dst-btn-danger dst-btn-sm', disabled: busy, onClick: () => doPurge(confirm) }, busy ? '正在删除…' : '确认彻底删除')
        ) : null,
        embedded ? null : h('div', { className: 'dst-card', style: { marginTop: 12, marginBottom: 0 } },
          h('h3', null, '说明'),
          h('div', { className: 'dst-muted', style: { lineHeight: 1.7 } },
            '恢复会把会话移回原工作区；如果原工作区已被删除，会话文件会恢复到会话库，但需要在界面里重新归属到某个工作区。',
            '彻底删除会移除回收站中的会话文件、复制过来的回退快照，以及不再被任何会话引用的内嵌附件副本（不会动工作区里的原始文件）。',
            '导出、移动与批量管理在侧栏会话的右键菜单中。'
          )
        )
      )
    }

    function TrashDialog(props) {
      const { onClose } = props
      const [rev, setRev] = useState(0)
      return h(Modal, { title: '回收站', subtitle: '恢复会移回原工作区；彻底删除不可恢复', onClose },
        h('div', { key: rev, className: 'dst-settings', style: { padding: '0 0 4px' } }, h(TrashPanel, { embedded: true }))
      )
    }

    // ------------------------------------------------------------------ settings page (plugins.bundle.config)
    function SettingsPage(props) {
      const view = props && props.view
      if (view !== 'page') {
        if (view === 'summary') return h('div', { className: 'dst-summary' }, '回收站、自动清理保留天数与导出说明在插件详情页中。')
        return null
      }
      return h('div', { className: 'dst-settings' },
        h('style', { dangerouslySetInnerHTML: { __html: CSS } }),
        h('h2', null, '拾语'),
        h('p', { className: 'dst-muted', style: { marginTop: -2, letterSpacing: '0.08em' } }, '会话收纳与导出'),
        h('p', { className: 'dst-muted' }, '在左侧栏任意会话上点右键，可使用：移入回收站 / 移动到工作区… / 导出… / 批量管理…。'),
        h('div', { className: 'dst-card' }, h(TrashPanel, null)),
        h('div', { className: 'dst-muted', style: { lineHeight: 1.7 } },
          '所有数据都在本机由 DSH 主进程处理，不会上传到网络。回收站存放在 DSH 数据目录的 session-toolkit/trash 下。',
          '关闭或卸载本插件不会删除回收站里的内容；如需彻底清理请先在回收站中彻底删除。'
        )
      )
    }

    // ------------------------------------------------------------------ overlay host
    function Overlay() {
      const [view, setView] = useState(null)
      const [toasts, setToasts] = useState([])
      const timers = useRef(new Set())
      useEffect(() => {
        const off = bus.on((ev) => {
          if (!ev) return
          if (ev.type === 'open') setView(ev.view)
          else if (ev.type === 'toast') {
            const id = Math.random().toString(36).slice(2) + Date.now().toString(36)
            setToasts((prev) => prev.concat([{ id, message: ev.message, detail: ev.detail, actionLabel: ev.actionLabel, onAction: ev.onAction, tone: ev.tone }]).slice(-3))
            const tm = setTimeout(() => { setToasts((prev) => prev.filter((x) => x.id !== id)); timers.current.delete(tm) }, ev.actionLabel ? 16000 : 8000)
            timers.current.add(tm)
          }
        })
        return () => { off(); timers.current.forEach((t) => clearTimeout(t)); timers.current.clear() }
      }, [])
      const removeToast = (id) => setToasts((prev) => prev.filter((x) => x.id !== id))
      const close = useCallback(() => setView(null), [])

      let modal = null
      if (view) {
        if (view.kind === 'export') modal = h(ExportDialog, { key: 'export:' + view.sessionId, view, onClose: close })
        else if (view.kind === 'move') modal = h(MoveDialog, { key: 'move:' + (view.ids || []).join(','), view, onClose: close })
        else if (view.kind === 'batch') modal = h(BatchDialog, { key: 'batch', onClose: close })
        else if (view.kind === 'trash') modal = h(TrashDialog, { key: 'trash:' + (view.token || ''), onClose: close })
      }

      return h('div', { className: 'dst-layer' },
        h('style', { dangerouslySetInnerHTML: { __html: CSS } }),
        h('div', { className: 'dst-toasts' },
          toasts.map((t) => h('div', { key: t.id, className: 'dst-toast' + (t.tone === 'error' ? ' dst-toast-err' : '') },
            h('div', { className: 'dst-toast-msg' }, t.message, t.detail ? h('div', { className: 'dst-toast-detail' }, t.detail) : null),
            h('div', { className: 'dst-toast-side' },
              t.actionLabel ? h('button', { type: 'button', className: 'dst-btn dst-btn-sm dst-btn-primary', onClick: async () => {
                removeToast(t.id)
                try { if (t.onAction) await t.onAction() } catch (e) { pushToast({ message: '操作失败：' + errText(e), tone: 'error' }) }
              } }, t.actionLabel) : null,
              h('button', { type: 'button', className: 'dst-x', style: { fontSize: 13, padding: '2px 5px' }, 'aria-label': '关闭提示', onClick: () => removeToast(t.id) }, '✕')
            )
          ))
        ),
        modal
      )
    }

    return {
      inject: ['slots', 'sessions'],
      apply(ctx) {
        // ctx.sessions is the DSH client session list service (refresh() reloads
        // the Host-authoritative list). Guard in case an older host lacks it.
        try { refreshList = ctx.sessions && typeof ctx.sessions.refresh === 'function' ? () => ctx.sessions.refresh() : null } catch (e) { refreshList = null }
        ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register({ name: 'sidebar.workspaces.session.menu.item', id: 'dsh-session-cabinet.menu', order: 50 }, SessionMenuItem))
        ctx.slots.inject('sidebar.workspaces.session.row.action', () => ctx.slots.register({ name: 'sidebar.workspaces.session.row.action', id: 'dsh-session-cabinet.row-delete', order: 300 }, RowDeleteButton))
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({ name: 'shell.overlay', id: 'dsh-session-cabinet.overlay', order: 60 }, Overlay))
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({ name: 'plugins.bundle.config', key: 'dsh-session-cabinet' }, SettingsPage))
      },
    }
  },
})

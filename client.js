/*
 * dsh-cloud-sync — browser half.
 *
 * One surface: the bundle's own configuration page in Plugins. It holds the
 * two secrets (GitHub token, encryption passphrase) that cannot live in
 * configuration, the gist coordinates, the automatic-apply switches, and the
 * four actions: upload, download, download-and-apply, retry waiting rows.
 *
 * Secrets are posted once and never rendered back; the page reads only whether
 * they exist.
 */
window.__ModuleLoader__.load({
  id: '@fuyu1993/dsh-cloud-sync',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    const zh = typeof navigator !== 'undefined' && /^zh/i.test(navigator.language ?? '')
    const copy = zh
      ? {
          title: 'DSH 云同步',
          subtitle: '把已安装的插件与配置加密后存到自己的私有 Gist，在另一台机器装好本插件即可还原。',
          stateReady: '已就绪',
          statePartial: '待补全',
          gistMissing: '未设置 Gist',
          credentials: '凭据',
          tokenLabel: 'GitHub Token',
          tokenHint: 'fine-grained token，只需勾选 Gists 读写权限',
          passphraseLabel: '加密口令',
          passphraseHint: '至少 8 个字符；两台机器必须一致，否则无法解密',
          stored: '已保存',
          missing: '未保存',
          saveCredentials: '保存凭据',
          clearCredentials: '清除凭据',
          sync: '同步设置',
          gistLabel: 'Gist ID',
          gistHint: '第一次上传会自动创建私有 Gist 并回填此栏；换机时填入同一个 ID',
          fileLabel: '文件名',
          autoApply: '启动时自动应用云快照',
          autoInstall: '自动安装缺少的插件',
          applyConfigs: '自动写回插件配置',
          saveSettings: '保存设置',
          actions: '操作',
          push: '上传到云端',
          pull: '比对云端',
          pullApply: '下载并应用',
          retryPending: '重试等待项',
          working: '处理中…',
          lastPush: '上次上传',
          lastPull: '上次下载',
          pending: '等待应用的配置',
          paused: '自动应用已暂停',
          resume: '恢复自动应用',
          never: '从未',
          none: '无',
          local: '本机',
          error: '出错',
          done: '完成',
          restart: '本次安装了插件，重启 DSH 后生效',
          savedNote: '凭据已保存到本机凭据库',
          clearedNote: '本机凭据已清除',
          nothingToSave: '请先填写 token 或口令',
          settingsNote: '设置已保存',
          pushNote: '已上传',
          pullNote: '已读取云端快照',
          pullApplyNote: '已应用云端快照',
          noPendingNote: '没有可应用的等待项',
          appliedNote: '已应用等待项',
          resumedNote: '自动应用已恢复',
          planTitle: '云端与本机差异',
        }
      : {
          title: 'DSH cloud sync',
          subtitle: 'Encrypt installed plugins and their configuration into your own private Gist, and restore them on another machine by installing this plugin there.',
          stateReady: 'Ready',
          statePartial: 'Incomplete',
          gistMissing: 'no gist yet',
          credentials: 'Credentials',
          tokenLabel: 'GitHub token',
          tokenHint: 'Fine-grained token with gists read and write',
          passphraseLabel: 'Encryption passphrase',
          passphraseHint: 'At least 8 characters, identical on both machines',
          stored: 'stored',
          missing: 'missing',
          saveCredentials: 'Save credentials',
          clearCredentials: 'Clear',
          sync: 'Sync settings',
          gistLabel: 'Gist id',
          gistHint: 'The first upload creates a private gist and fills this in; use the same id on the other machine',
          fileLabel: 'File name',
          autoApply: 'Apply the cloud snapshot at start-up',
          autoInstall: 'Install missing bundles automatically',
          applyConfigs: 'Write configuration back automatically',
          saveSettings: 'Save settings',
          actions: 'Actions',
          push: 'Upload',
          pull: 'Compare',
          pullApply: 'Download and apply',
          retryPending: 'Retry waiting rows',
          working: 'Working…',
          lastPush: 'Last upload',
          lastPull: 'Last download',
          pending: 'Waiting configuration',
          paused: 'Automatic apply is paused',
          resume: 'Resume',
          never: 'never',
          none: 'none',
          local: 'This machine',
          error: 'Error',
          done: 'Done',
          restart: 'Bundles were installed; restart DSH to load them',
          savedNote: 'Credentials saved to this machine',
          clearedNote: 'Credentials cleared from this machine',
          nothingToSave: 'Enter a token or a passphrase first',
          settingsNote: 'Settings saved',
          pushNote: 'Uploaded',
          pullNote: 'Cloud snapshot read',
          pullApplyNote: 'Cloud snapshot applied',
          noPendingNote: 'No waiting row to apply',
          appliedNote: 'Applied waiting rows',
          resumedNote: 'Automatic apply resumed',
          planTitle: 'Cloud vs this machine',
        }

    const css = `
      .dsh-csync { display: flex; flex-direction: column; gap: 14px; font-size: 13px; color: var(--dsw-alias-label-primary); }
      .dsh-csync-head { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
      .dsh-csync-title { font-size: 15px; font-weight: 600; }
      .dsh-csync-sub { color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 1.5; }
      .dsh-csync-chip { display: inline-flex; align-items: center; gap: 6px; padding: 2px 8px; border-radius: 999px;
        border: 1px solid var(--dsw-alias-border-l1); color: var(--dsw-alias-label-secondary); font-size: 11px; }
      .dsh-csync-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--dsw-alias-state-idle-primary); }
      .dsh-csync-dot.ok { background: var(--dsw-alias-state-success-primary); }
      .dsh-csync-dot.warn { background: var(--dsw-alias-state-warn-primary); }
      .dsh-csync-card { border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; background: var(--dsw-alias-bg-layer-1);
        padding: 12px 14px; display: flex; flex-direction: column; gap: 10px; }
      .dsh-csync-card > h4 { margin: 0; font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-secondary);
        text-transform: uppercase; letter-spacing: .04em; }
      .dsh-csync-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
      .dsh-csync-field { display: flex; flex-direction: column; gap: 4px; flex: 1 1 220px; min-width: 160px; }
      .dsh-csync-fields { display: flex; gap: 12px; flex-wrap: wrap; }
      .dsh-csync-label { font-size: 12px; font-weight: 500; }
      .dsh-csync-hint { font-size: 11px; color: var(--dsw-alias-label-secondary); line-height: 1.4; }
      .dsh-csync-input { width: 100%; box-sizing: border-box; padding: 6px 8px; font: inherit; color: inherit;
        background: var(--dsw-alias-bg-base); border: 1px solid var(--dsw-alias-border-l1); border-radius: 6px; }
      .dsh-csync-input:focus { outline: none; border-color: var(--dsw-alias-brand-primary); }
      .dsh-csync-switch { display: flex; align-items: center; gap: 8px; cursor: pointer; user-select: none; }
      .dsh-csync-switch input { width: 14px; height: 14px; accent-color: var(--dsw-alias-brand-primary); }
      .dsh-csync-actions { display: flex; gap: 8px; flex-wrap: wrap; }
      .dsh-csync-btn { padding: 5px 12px; font: inherit; border-radius: 6px; cursor: pointer;
        border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
      .dsh-csync-btn:hover:not(:disabled) { border-color: var(--dsw-alias-brand-primary); }
      .dsh-csync-btn.primary { background: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); color: #fff; }
      .dsh-csync-btn:disabled { opacity: .5; cursor: default; }
      .dsh-csync-meta { display: flex; gap: 16px; flex-wrap: wrap; font-size: 11px; color: var(--dsw-alias-label-secondary); }
      .dsh-csync-note { font-size: 12px; line-height: 1.5; white-space: pre-wrap; word-break: break-word; }
      .dsh-csync-note.error { color: var(--dsw-alias-state-error-primary); }
      .dsh-csync-note.ok { color: var(--dsw-alias-state-success-primary); }
      .dsh-csync-pre { margin: 0; padding: 8px; border-radius: 6px; background: var(--dsw-alias-bg-base);
        border: 1px solid var(--dsw-alias-border-l1); font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
        font-size: 11px; line-height: 1.5; white-space: pre-wrap; word-break: break-word; max-height: 220px; overflow: auto; }
    `

    function formatTime(value, never) {
      if (typeof value !== 'string' || value.length === 0) return never
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return value
      return date.toLocaleString()
    }

    function useBusy() {
      const [busy, setBusy] = useState(false)
      const run = useCallback(async fn => {
        setBusy(true)
        try {
          return await fn()
        } finally {
          setBusy(false)
        }
      }, [])
      return [busy, run]
    }

    function Panel() {
      const [status, setStatus] = useState(undefined)
      const [token, setToken] = useState('')
      const [passphrase, setPassphrase] = useState('')
      const [gistId, setGistId] = useState('')
      const [fileName, setFileName] = useState('dsh-cloud-sync.json')
      const [autoApply, setAutoApply] = useState(true)
      const [autoInstall, setAutoInstall] = useState(true)
      const [applyConfigs, setApplyConfigs] = useState(true)
      const [note, setNote] = useState(undefined)
      const [error, setError] = useState(undefined)
      const [diff, setDiff] = useState(undefined)
      const [busy, run] = useBusy()
      const touched = useRef(false)

      const applyStatus = useCallback(next => {
        if (next === undefined || next === null) return
        setStatus(next)
        if (touched.current) return
        setGistId(next.config?.gistId ?? '')
        setFileName(next.config?.fileName ?? 'dsh-cloud-sync.json')
        setAutoApply(next.config?.autoApply !== false)
        setAutoInstall(next.config?.autoInstall !== false)
        setApplyConfigs(next.config?.applyConfigs !== false)
      }, [])

      const load = useCallback(async () => {
        try {
          const response = await fetch('/api/cloud-sync/state', { cache: 'no-store', credentials: 'same-origin' })
          const body = await response.json().catch(() => ({}))
          if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`)
          applyStatus(body)
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause))
        }
      }, [applyStatus])

      useEffect(() => {
        void load()
      }, [load])

      const call = useCallback(async (path, options = {}) => {
        setError(undefined)
        const response = await fetch(path, {
          method: options.method ?? 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
        })
        const body = await response.json().catch(() => ({}))
        if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`)
        if (body.status !== undefined) applyStatus(body.status)
        return body
      }, [applyStatus])

      const runAction = useCallback(async (label, action) => {
        setNote(undefined)
        setDiff(undefined)
        try {
          const result = await run(action)
          setNote({ kind: 'ok', text: typeof label === 'function' ? label(result) : label })
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause))
        }
      }, [run])

      const saveCredentials = () => runAction(
        copy.savedNote,
        async () => {
          if (token.trim().length === 0 && passphrase.trim().length === 0) throw new Error(copy.nothingToSave)
          const body = {}
          if (token.trim().length > 0) body.token = token.trim()
          if (passphrase.trim().length > 0) body.passphrase = passphrase
          await call('/api/cloud-sync/credentials', { body })
          setToken('')
          setPassphrase('')
        },
      )

      const clearCredentials = () => runAction(
        copy.clearedNote,
        async () => {
          await call('/api/cloud-sync/credentials/clear', { body: {} })
          setToken('')
          setPassphrase('')
        },
      )

      const saveSettings = () => runAction(
        copy.settingsNote,
        async () => {
          touched.current = false
          await call('/api/cloud-sync/config', {
            body: { gistId: gistId.trim(), fileName: fileName.trim(), autoApply, autoInstall, applyConfigs },
          })
        },
      )

      const push = () => runAction(
        result => `${copy.pushNote}: ${result.result.bytes} B · ${result.result.gistId}`,
        async () => call('/api/cloud-sync/push', { body: {} }),
      )

      const pull = () => runAction(
        async result => {
          setDiff(result.result.summary)
          return `${copy.pullNote}: ${result.result.summary}`
        },
        async () => call('/api/cloud-sync/pull', { body: { apply: false } }),
      )

      const pullApply = () => runAction(
        async result => {
          setDiff(result.result.summary)
          const report = result.result.report ?? {}
          const parts = [`${copy.pullApplyNote}: ${result.result.summary}`]
          if ((report.errors?.length ?? 0) > 0) parts.push(`${copy.error}: ${report.errors.map(item => `${item.step} ${item.name}`).join(', ')}`)
          if ((report.pending?.length ?? 0) > 0) parts.push(`${copy.pending}: ${report.pending.length}`)
          if (report.restartRequired === true) parts.push(copy.restart)
          return parts.join('\n')
        },
        async () => call('/api/cloud-sync/pull', { body: { apply: true } }),
      )

      const retryPending = () => runAction(
        result => (result.result.applied.length === 0
          ? copy.noPendingNote
          : `${copy.appliedNote}: ${result.result.applied.join(', ')}`),
        async () => call('/api/cloud-sync/pending', { body: {} }),
      )

      const resume = () => runAction(
        copy.resumedNote,
        async () => call('/api/cloud-sync/resume', { body: {} }),
      )

      const ready = status?.ready === true
      const credentials = status?.credentials ?? {}
      const pendingCount = status?.state?.pending?.length ?? 0
      const chip = useMemo(() => {
        if (status === undefined) return { className: '', text: copy.working }
        if (ready) return { className: 'ok', text: copy.stateReady }
        return { className: 'warn', text: copy.statePartial }
      }, [ready, status])

      return h('div', { className: 'dsh-csync' }, [
        h('style', { key: 'style' }, css),
        h('div', { className: 'dsh-csync-head', key: 'head' }, [
          h('div', { className: 'dsh-csync-title', key: 'title' }, copy.title),
          h('span', { className: 'dsh-csync-chip', key: 'chip' }, [
            h('span', { className: `dsh-csync-dot ${chip.className}`, key: 'dot' }),
            h('span', { key: 'text' }, chip.text),
          ]),
          status?.config?.gistId
            ? h('span', { className: 'dsh-csync-chip', key: 'gist' }, `gist ${String(status.config.gistId).slice(0, 8)}…`)
            : h('span', { className: 'dsh-csync-chip', key: 'gist' }, copy.gistMissing),
        ]),
        h('div', { className: 'dsh-csync-sub', key: 'sub' }, copy.subtitle),

        h('div', { className: 'dsh-csync-card', key: 'credentials' }, [
          h('h4', { key: 'h' }, copy.credentials),
          h('div', { className: 'dsh-csync-fields', key: 'fields' }, [
            h('label', { className: 'dsh-csync-field', key: 'token' }, [
              h('span', { className: 'dsh-csync-label', key: 'l' }, `${copy.tokenLabel} — ${credentials.token ? copy.stored : copy.missing}`),
              h('input', {
                key: 'i',
                className: 'dsh-csync-input',
                type: 'password',
                autoComplete: 'off',
                spellCheck: false,
                placeholder: 'ghp_… / github_pat_…',
                value: token,
                onChange: event => { touched.current = true; setToken(event.target.value) },
              }),
              h('span', { className: 'dsh-csync-hint', key: 'hint' }, copy.tokenHint),
            ]),
            h('label', { className: 'dsh-csync-field', key: 'passphrase' }, [
              h('span', { className: 'dsh-csync-label', key: 'l' }, `${copy.passphraseLabel} — ${credentials.passphrase ? copy.stored : copy.missing}`),
              h('input', {
                key: 'i',
                className: 'dsh-csync-input',
                type: 'password',
                autoComplete: 'new-password',
                spellCheck: false,
                placeholder: copy.passphraseHint,
                value: passphrase,
                onChange: event => { touched.current = true; setPassphrase(event.target.value) },
              }),
              h('span', { className: 'dsh-csync-hint', key: 'hint' }, copy.passphraseHint),
            ]),
          ]),
          h('div', { className: 'dsh-csync-actions', key: 'actions' }, [
            h('button', { key: 'save', className: 'dsh-csync-btn primary', disabled: busy, onClick: saveCredentials }, copy.saveCredentials),
            h('button', { key: 'clear', className: 'dsh-csync-btn', disabled: busy, onClick: clearCredentials }, copy.clearCredentials),
          ]),
        ]),

        h('div', { className: 'dsh-csync-card', key: 'settings' }, [
          h('h4', { key: 'h' }, copy.sync),
          h('div', { className: 'dsh-csync-fields', key: 'fields' }, [
            h('label', { className: 'dsh-csync-field', key: 'gist' }, [
              h('span', { className: 'dsh-csync-label', key: 'l' }, copy.gistLabel),
              h('input', {
                key: 'i',
                className: 'dsh-csync-input',
                type: 'text',
                spellCheck: false,
                placeholder: copy.gistHint,
                value: gistId,
                onChange: event => { touched.current = true; setGistId(event.target.value) },
              }),
              h('span', { className: 'dsh-csync-hint', key: 'hint' }, copy.gistHint),
            ]),
            h('label', { className: 'dsh-csync-field', key: 'file' }, [
              h('span', { className: 'dsh-csync-label', key: 'l' }, copy.fileLabel),
              h('input', {
                key: 'i',
                className: 'dsh-csync-input',
                type: 'text',
                spellCheck: false,
                value: fileName,
                onChange: event => { touched.current = true; setFileName(event.target.value) },
              }),
            ]),
          ]),
          h('label', { className: 'dsh-csync-switch', key: 'autoApply' }, [
            h('input', { key: 'i', type: 'checkbox', checked: autoApply, onChange: event => { touched.current = true; setAutoApply(event.target.checked) } }),
            h('span', { key: 't' }, copy.autoApply),
          ]),
          h('label', { className: 'dsh-csync-switch', key: 'autoInstall' }, [
            h('input', { key: 'i', type: 'checkbox', checked: autoInstall, onChange: event => { touched.current = true; setAutoInstall(event.target.checked) } }),
            h('span', { key: 't' }, copy.autoInstall),
          ]),
          h('label', { className: 'dsh-csync-switch', key: 'applyConfigs' }, [
            h('input', { key: 'i', type: 'checkbox', checked: applyConfigs, onChange: event => { touched.current = true; setApplyConfigs(event.target.checked) } }),
            h('span', { key: 't' }, copy.applyConfigs),
          ]),
          h('div', { className: 'dsh-csync-actions', key: 'actions' }, [
            h('button', { key: 'save', className: 'dsh-csync-btn', disabled: busy, onClick: saveSettings }, copy.saveSettings),
          ]),
        ]),

        h('div', { className: 'dsh-csync-card', key: 'actions' }, [
          h('h4', { key: 'h' }, copy.actions),
          h('div', { className: 'dsh-csync-actions', key: 'buttons' }, [
            h('button', { key: 'push', className: 'dsh-csync-btn primary', disabled: busy || !ready, onClick: push }, copy.push),
            h('button', { key: 'pull', className: 'dsh-csync-btn', disabled: busy || !ready, onClick: pull }, copy.pull),
            h('button', { key: 'apply', className: 'dsh-csync-btn', disabled: busy || !ready, onClick: pullApply }, copy.pullApply),
            h('button', { key: 'pending', className: 'dsh-csync-btn', disabled: busy || pendingCount === 0, onClick: retryPending }, `${copy.retryPending}${pendingCount === 0 ? '' : ` (${pendingCount})`}`),
          ]),
          busy ? h('div', { className: 'dsh-csync-note', key: 'busy' }, copy.working) : null,
          error === undefined ? null : h('div', { className: 'dsh-csync-note error', key: 'error' }, `${copy.error}: ${error}`),
          note === undefined ? null : h('div', { className: `dsh-csync-note ${note.kind}`, key: 'note' }, note.text),
          diff === undefined ? null : h('pre', { className: 'dsh-csync-pre', key: 'diff' }, diff),
        ]),

        status?.state?.autoPaused === true
          ? h('div', { className: 'dsh-csync-card', key: 'paused' }, [
              h('h4', { key: 'h' }, copy.paused),
              status.state.lastError === undefined ? null : h('div', { className: 'dsh-csync-note error', key: 'err' }, status.state.lastError),
              h('div', { className: 'dsh-csync-actions', key: 'actions' }, [
                h('button', { key: 'resume', className: 'dsh-csync-btn', disabled: busy, onClick: resume }, copy.resume),
              ]),
            ])
          : null,

        h('div', { className: 'dsh-csync-meta', key: 'meta' }, [
          h('span', { key: 'push' }, `${copy.lastPush}: ${formatTime(status?.state?.lastPushAt, copy.never)}`),
          h('span', { key: 'pull' }, `${copy.lastPull}: ${formatTime(status?.state?.lastPullAt, copy.never)}`),
          h('span', { key: 'pending' }, `${copy.pending}: ${pendingCount === 0 ? copy.none : pendingCount}`),
          status?.local === undefined
            ? null
            : h('span', { key: 'local' }, `${copy.local}: ${status.local.bundles} bundle(s) · ${status.local.configs} config row(s)`),
        ]),
      ])
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: '@fuyu1993/dsh-cloud-sync',
        }, () => h(Panel, null)))
      },
    }
  },
})

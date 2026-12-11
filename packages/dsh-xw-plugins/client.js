/**
 * dsh-plugin-drawers — Client half.
 *
 * ONE seat: the conversation view tab `plugins` (`conversation.view`, order 40,
 * label 「插件」). It lists ONLY targeted plugins — the ones that change what the
 * agent can do — and each row's switch hides that plugin's tools from THIS
 * session's agent only. once/global plugins never appear here.
 *
 * The page is a copy of the official Plugins page, not a custom surface: the
 * page shell, header, group head, 48px icon tile, title/tag line, clamped
 * description, 36px switch and 32px secondary button are the same metrics
 * `dsh-client-ui-plugin-manager` uses (max-width 960px, padding
 * `0 clamp(24px,4vw,48px) 48px`, 32px page gap, 8px group gap, 2px card gap,
 * `-8px` card side bleed). Colours are theme tokens only and every control
 * inherits the host font.
 *
 * The Client cannot import Harness Client packages (they change without
 * notice), so the chrome is written here with inline styles.
 */

window.__ModuleLoader__.load({
  id: 'dsh-plugin-drawers',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect } = React

    /** Message from anything thrown by fetch / JSON parsing. */
    function messageOf(error) {
      return error instanceof Error ? error.message : String(error)
    }

    const API = 'api/plugin-drawers'

    /**
     * THEME TOKENS — every colour and radius in this file is one of these
     * variables. A hard-coded colour would not follow the user's light/dark
     * theme, and a made-up custom property invalidates the whole declaration.
     */
    const C = {
      base: 'var(--dsw-alias-bg-base)',
      layer3: 'var(--dsw-alias-bg-layer-3)',
      border3: 'var(--dsw-alias-border-l3)',
      border4: 'var(--dsw-alias-border-l4)',
      brand: 'var(--dsw-alias-brand-primary)',
      label1: 'var(--dsw-alias-label-primary)',
      label2: 'var(--dsw-alias-label-secondary)',
      label3: 'var(--dsw-alias-label-tertiary)',
      caption: 'var(--dsw-alias-label-caption)',
      error: 'var(--dsw-alias-state-error-primary)',
      hover: 'var(--dsw-alias-interactive-bg-hover)',
    }
    const R = {
      sm: 'var(--dsw-radius-sm)',
      md: 'var(--dsw-radius-md)',
      lg: 'var(--dsw-radius-lg)',
      xl: 'var(--dsw-radius-xl)',
    }

    // ------------------------------------------------------------------ store

    /** Minimal observable store; the Slot injection hook contract needs `getSnapshot` + `subscribe`. */
    function createStore(initial) {
      let value = initial
      const listeners = new Set()
      return {
        getSnapshot() {
          return value
        },
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        set(next) {
          value = next
          for (const listener of [...listeners]) {
            try {
              listener()
            } catch (error) {
              console.warn('[dsh-plugin-drawers] listener failed:', error)
            }
          }
        },
      }
    }

    /** POST one action to the Host route; a non-OK envelope becomes an Error. */
    async function post(body) {
      const response = await fetch(API, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      let payload = null
      try {
        payload = await response.json()
      } catch {
        // The status line below remains the diagnostic.
      }
      if (!response.ok || payload?.ok !== true) {
        throw new Error(
          payload?.error?.message
          ?? payload?.change?.message
          ?? payload?.message
          ?? `插件宿主返回 HTTP ${response.status}`,
        )
      }
      return payload
    }

    /**
     * The one data surface: the conversation tab's store and loader.
     *
     * `sessionId` is the current session; `data` is the Host payload built for
     * that session (`rows` + `session` slice). A forced load re-reads the
     * inventory and re-applies the stored per-session switches.
     */
    function createPanel() {
      const store = createStore({
        status: 'idle',
        data: null,
        error: null,
        refreshing: false,
        busy: null,
        notice: null,
        sessionId: null,
        strictConfirm: false,
      })
      let inflight = null
      let token = 0

      function update(patch) {
        store.set({ ...store.getSnapshot(), ...patch })
      }

      function load(loadOptions) {
        const force = loadOptions?.force === true
        const sessionId = loadOptions?.sessionId ?? store.getSnapshot().sessionId ?? undefined
        if (!force && inflight !== null && inflight.key === (sessionId ?? null)) return inflight.promise
        const myToken = ++token
        update({
          refreshing: true,
          error: null,
          status: store.getSnapshot().data === null ? 'loading' : 'ready',
          sessionId: sessionId ?? null,
        })
        const promise = post({ action: 'list', sessionId })
          .then((payload) => {
            if (myToken !== token) return payload
            update({
              status: 'ready',
              data: payload,
              error: null,
              refreshing: false,
              sessionId: payload?.session?.id ?? sessionId ?? null,
            })
            return payload
          })
          .catch((error) => {
            if (myToken !== token) return undefined
            update({ status: 'error', error: messageOf(error), refreshing: false })
            return undefined
          })
        inflight = { key: sessionId ?? null, promise }
        promise.finally(() => {
          if (inflight !== null && inflight.promise === promise) inflight = null
        })
        return promise
      }

      /** Run one mutation with a busy key, a quiet notice, and a refresh afterwards. */
      function withBusy(key, task, noticeOf) {
        update({ busy: key, notice: null })
        return task()
          .then((result) => {
            update({ notice: typeof noticeOf === 'function' ? noticeOf(result) : noticeOf })
          })
          .catch((error) => {
            update({ notice: `操作失败：${messageOf(error)}` })
          })
          .finally(() => {
            update({ busy: null })
            void load({ force: true })
          })
      }

      return { store, load, withBusy, update }
    }

    const sessionPanel = createPanel()

    /** Per-session switch: persists the choice and applies it to that session. */
    function toggleSession(plugin, enabled) {
      const sessionId = sessionPanel.store.getSnapshot().sessionId
      if (typeof sessionId !== 'string' || sessionId === '') {
        sessionPanel.update({ notice: '还没有当前会话，无法保存按会话开关' })
        return Promise.resolve()
      }
      return sessionPanel.withBusy(
        `session:${plugin}`,
        () => post({ action: 'session-toggle', sessionId, plugin, enabled }),
        (result) => {
          const change = result?.change ?? {}
          const hidden = Array.isArray(change.hiddenTools) ? change.hiddenTools.length : 0
          if (change.status === 'applied') {
            return enabled
              ? `已在本会话重新开放「${plugin}」${hidden === 0 ? '' : `，仍有 ${hidden} 个工具隐藏`}`
              : `已在本会话关闭「${plugin}」：${hidden} 个工具对当前会话不可见${change.verified === true ? '（已核对）' : '（待核对）'}`
          }
          if (change.status === 'failed') return `已保存，但运行期应用失败：${change.message ?? '未知原因'}`
          if (change.status === 'stored') {
            return enabled
              ? `已保存：本会话重新打开时恢复「${plugin}」`
              : `已保存：本会话没有活跃 agent，下次打开时隐藏「${plugin}」的工具`
          }
          return enabled ? '已保存：本会话开放' : '已保存：本会话关闭'
        },
      )
    }

    // ------------------------------------------------------------------ atoms

    /**
     * The official 36×20 switch: `role="switch"` + `aria-checked`, brand when
     * on, layer-3 track when off, 14px knob, `font: inherit` for the host font.
     */
    function Switch(props) {
      const checked = props.checked === true
      const disabled = props.disabled === true
      return h(
        'button',
        {
          type: 'button',
          role: 'switch',
          'aria-checked': checked,
          'aria-label': props.label ?? '开关',
          disabled,
          title: props.title,
          onClick: () => props.onChange(!checked),
          style: {
            alignItems: 'center',
            background: checked ? C.brand : C.layer3,
            border: `1px solid ${checked ? C.brand : C.border4}`,
            borderRadius: '999px',
            boxSizing: 'border-box',
            cursor: disabled ? 'default' : 'pointer',
            display: 'flex',
            flex: '0 0 auto',
            font: 'inherit',
            height: '20px',
            justifyContent: checked ? 'flex-end' : 'flex-start',
            opacity: disabled ? 0.5 : 1,
            padding: '2px',
            transition: 'background .12s, border-color .12s',
            width: '36px',
          },
        },
        h('span', {
          style: {
            background: checked ? C.base : C.label2,
            borderRadius: '999px',
            display: 'block',
            height: '14px',
            width: '14px',
          },
        }),
      )
    }

    /**
     * The official secondary button (32px tall, 0.5px `border-l3`, transparent)
     * with its hover background applied through the event so the page keeps
     * inline styles only.
     */
    function SecondaryButton(props) {
      const disabled = props.disabled === true
      return h(
        'button',
        {
          type: 'button',
          disabled,
          title: props.title,
          onClick: disabled ? undefined : props.onClick,
          onMouseEnter: (event) => {
            if (!disabled) event.currentTarget.style.background = C.hover
          },
          onMouseLeave: (event) => {
            event.currentTarget.style.background = 'transparent'
          },
          style: {
            background: 'transparent',
            border: `0.5px solid ${C.border3}`,
            borderRadius: R.md,
            color: C.label1,
            cursor: disabled ? 'default' : 'pointer',
            flex: '0 0 auto',
            font: 'inherit',
            fontSize: '13px',
            height: '32px',
            lineHeight: '20px',
            opacity: disabled ? 0.5 : 1,
            padding: '0 12px',
            transition: 'background .12s',
            whiteSpace: 'nowrap',
          },
        },
        props.children,
      )
    }

    /** One quiet state tag on the title line. */
    function Tag(props) {
      return h(
        'span',
        {
          style: {
            border: `0.5px solid ${C.border3}`,
            borderRadius: R.sm,
            color: props.brand === true ? C.brand : C.label2,
            flex: '0 0 auto',
            fontSize: '10.5px',
            lineHeight: '16px',
            padding: '0 6px',
            whiteSpace: 'nowrap',
          },
        },
        props.children,
      )
    }

    /** The 36px placeholder artwork: four rounded tiles (no text, currentColor). */
    function PluginGlyph() {
      return h(
        'svg',
        {
          width: 36,
          height: 36,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.5,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
          focusable: 'false',
        },
        h('rect', { x: 3.5, y: 3.5, width: 7, height: 7, rx: 1.8 }),
        h('rect', { x: 13.5, y: 3.5, width: 7, height: 7, rx: 1.8 }),
        h('rect', { x: 3.5, y: 13.5, width: 7, height: 7, rx: 1.8 }),
        h('rect', { x: 13.5, y: 13.5, width: 7, height: 7, rx: 1.8 }),
      )
    }

    /** Quiet 12px line used for loading, errors, notices and hints. */
    function Notice(props) {
      if (props.children === undefined || props.children === null || props.children === '') return null
      return h(
        'p',
        {
          role: props.tone === 'error' ? 'alert' : undefined,
          style: {
            color: props.tone === 'error' ? C.error : C.label3,
            fontSize: '12px',
            lineHeight: '18px',
            margin: 0,
          },
        },
        props.children,
      )
    }

    // ------------------------------------------------------------------- rows

    /** The only rows this page shows: ones that change what the agent can do. */
    function isTargeted(row) {
      return row !== null && typeof row === 'object' && row.kind === 'targeted'
    }

    /** Title falls back to the package name; description to a quiet tool count. */
    function rowTitle(row) {
      const title = typeof row.title === 'string' ? row.title.trim() : ''
      return title === '' ? String(row.name) : title
    }

    function rowDescription(row) {
      const description = typeof row.description === 'string' ? row.description.trim() : ''
      if (description !== '') return description
      const count = Array.isArray(row.tools?.names) ? row.tools.names.length : 0
      if (count === 0) return '这个插件不给 agent 增加工具。'
      return `给本会话的 agent 增加 ${count} 个工具。`
    }

    /** Switchable rows first, then by Chinese title. */
    function compareRows(left, right) {
      const leftMapped = left.tools?.mapped === true ? 0 : 1
      const rightMapped = right.tools?.mapped === true ? 0 : 1
      if (leftMapped !== rightMapped) return leftMapped - rightMapped
      return rowTitle(left).localeCompare(rowTitle(right), 'zh-Hans-CN')
    }

    /** One card, exactly the official Plugins-page row shape. */
    function PluginCard(props) {
      const row = props.row
      const title = rowTitle(row)
      const description = rowDescription(row)
      const mapped = row.tools?.mapped === true
      const globallyOn = row.enabled === true
      const checked = row.sessionEnabled !== false
      const busy = props.busy === true

      const tags = []
      if (!globallyOn) {
        tags.push(h(Tag, { key: 'disabled' }, '已全局停用'))
      } else if (!mapped) {
        tags.push(h(Tag, { key: 'unmapped' }, '暂不支持按会话关闭'))
      } else if (!checked) {
        tags.push(h(Tag, { key: 'off', brand: true }, '本会话已关'))
      }

      let reason
      if (busy) reason = '正在保存…'
      else if (props.sessionId === null) reason = '还没有选中会话，无法保存按会话开关'
      else if (!globallyOn) reason = '该插件已被全局停用：请先在官方插件页打开它'
      else if (!mapped) reason = '这个插件注册的工具还没能和运行期工具对上号，会话开关暂时不能关掉它们'
      else if (checked) reason = '关闭后本会话的 agent 看不到这个插件的工具'
      else reason = '重新打开后本会话的 agent 可以使用这个插件的工具'

      return h(
        'li',
        { 'data-plugin': row.name, style: { borderRadius: R.xl, margin: '0 -8px' } },
        h(
          'div',
          { style: { alignItems: 'center', display: 'flex', gap: '14px', padding: '8px' } },
          h(
            'span',
            {
              style: {
                alignItems: 'center',
                border: `0.5px solid ${C.border3}`,
                borderRadius: R.lg,
                color: C.label2,
                display: 'inline-flex',
                flex: 'none',
                height: '48px',
                justifyContent: 'center',
                width: '48px',
              },
            },
            typeof row.icon === 'string' && row.icon !== ''
              ? h('img', { src: row.icon, width: 36, height: 36, alt: '', style: { objectFit: 'contain' } })
              : h(PluginGlyph),
          ),
          h(
            'div',
            { style: { display: 'flex', flex: '1 1 auto', flexDirection: 'column', gap: '4px', minWidth: 0 } },
            h(
              'div',
              { style: { alignItems: 'center', display: 'flex', flexWrap: 'wrap', gap: '8px', minWidth: 0 } },
              h(
                'span',
                {
                  style: {
                    color: C.label1,
                    fontSize: '14px',
                    fontWeight: 500,
                    lineHeight: '20px',
                    maxWidth: '100%',
                    minWidth: 0,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  },
                },
                title,
              ),
              tags,
            ),
            h(
              'p',
              {
                style: {
                  color: C.label3,
                  display: '-webkit-box',
                  fontSize: '13px',
                  lineHeight: '18px',
                  margin: 0,
                  overflow: 'hidden',
                  WebkitBoxOrient: 'vertical',
                  WebkitLineClamp: 1,
                },
              },
              description,
            ),
          ),
          h(
            'div',
            { style: { alignItems: 'center', display: 'inline-flex', flex: 'none', gap: '8px' } },
            h(Switch, {
              checked,
              disabled: props.sessionId === null || !globallyOn || !mapped || busy,
              label: `${checked ? '在本会话中关闭' : '在本会话中启用'} ${title}`,
              title: reason,
              onChange: (next) => props.onToggle(next),
            }),
          ),
        ),
      )
    }

    // ------------------------------------------------------- session summary

    /** The user-facing name of the agent preset that runs one session. */
    const AGENT_PRESET_LABELS = {
      standard: '标准',
      ptc: '工具编程',
      minimal: '极简',
      cordis: '创造',
    }

    /** `session.agentPreset` as this page shows it; an unknown id is printed as-is. */
    function agentPresetLabel(preset) {
      if (typeof preset !== 'string' || preset === '') return null
      return AGENT_PRESET_LABELS[preset] ?? preset
    }

    /**
     * The one-line session state shown in the header toolbar: what the Host
     * actually applied, and how many switched-off plugins could not be applied.
     */
    function sessionSummary(session) {
      if (session === undefined || session === null) return ''
      if (session.status === 'failed') {
        return `开关已保存，但运行期应用失败${session.error === undefined ? '' : `：${session.error}`}`
      }
      const disabled = Array.isArray(session.disabled) ? session.disabled : []
      if (session.status === 'stored' && disabled.length > 0) {
        return '开关已保存：本会话当前没有活跃 agent，打开会话后生效'
      }
      const hidden = Array.isArray(session.hiddenTools) ? session.hiddenTools.length : 0
      const unmapped = Array.isArray(session.unmapped) ? session.unmapped.length : 0
      const parts = []
      if (hidden > 0) {
        parts.push(`本会话已隐藏 ${hidden} 个工具${session.verified === true ? '（已核对）' : '（待核对）'}`)
      }
      if (unmapped > 0) parts.push(`有 ${unmapped} 个关闭的插件暂时没能应用`)
      return parts.join(' · ')
    }

    // ------------------------------------------------- prompt-source guard

    /** Plugin-level prompt-source switch (global; enabling records approval). */
    function togglePrompt(plugin, enabled) {
      return sessionPanel.withBusy(
        `prompt:${plugin}`,
        () => post({ action: 'prompt-toggle', plugin, enabled }),
        (result) => result?.change?.message ?? (enabled ? '已开启，并记为已批准' : '已关闭'),
      )
    }

    /** Two-step confirm for the explicit strict mode; no silent bulk change. */
    function beginPromptStrict() {
      sessionPanel.update({ strictConfirm: true, notice: null })
    }

    function cancelPromptStrict() {
      sessionPanel.update({ strictConfirm: false })
    }

    function applyPromptStrict() {
      return sessionPanel.withBusy(
        'prompt:strict',
        () => post({ action: 'prompt-apply-all', confirm: true }),
        (result) => {
          sessionPanel.update({ strictConfirm: false })
          const results = Array.isArray(result?.change?.results) ? result.change.results : []
          const failed = results.filter((item) => item.ok !== true)
          if (failed.length === 0) return `已按严格模式关闭 ${results.length} 个提示词来源`
          return `已关闭 ${results.length - failed.length} 个，${failed.length} 个未成功：${failed.slice(0, 3).map((item) => `${item.title ?? item.name}（${item.message}）`).join('；')}`
        },
      )
    }

    /** The status tag one prompt source shows. */
    const PROMPT_STATUS = {
      grandfathered: '历史保留',
      approved: '已批准',
      'approved-pending': '已批准（待重启生效）',
      'auto-disabled': '已默认关',
      'strict-disabled': '已按严格模式关',
      'manual-disabled': '已手动关闭',
      'pending-restart': '等待重启后关闭',
      'already-disabled': '安装时已是关闭',
      blocked: '无法通过接口关闭',
      failed: '关闭失败',
      overridden: '开关被覆盖',
      present: '未处理',
    }

    /** Rows in the order a user needs them: problems first, then live policy. */
    const PROMPT_ORDER = {
      blocked: 0,
      failed: 1,
      overridden: 2,
      'pending-restart': 3,
      'auto-disabled': 4,
      'strict-disabled': 5,
      'manual-disabled': 6,
      'already-disabled': 7,
      'approved-pending': 8,
      approved: 9,
      grandfathered: 10,
      present: 11,
    }

    /** One prompt-source card: title, contribution evidence, status, global switch. */
    function PromptSourceCard(props) {
      const source = props.source
      const status = typeof source.status === 'string' ? source.status : 'present'
      const statusLabel = PROMPT_STATUS[status] ?? status
      const busy = props.busy === true
      const prompt = source.prompt ?? {}
      const count = typeof prompt.count === 'number' ? prompt.count : 0
      const sections = Array.isArray(prompt.sections) ? prompt.sections : []
      const contexts = Array.isArray(prompt.contexts) ? prompt.contexts : []
      const names = [
        sections.length === 0 ? '' : `section：${sections.join('、')}`,
        contexts.length === 0 ? '' : `context：${contexts.join('、')}`,
      ].filter((text) => text !== '').join(' · ')
      const description = `改写系统提示 ${count} 处${names === '' ? '（未提取到 section/context 名称）' : ` · ${names}`}`
      const blocked = source.canControl !== true
      const diagnostic = source.record?.message
        ?? (source.readOnlyReason === undefined ? undefined : `只读原因：${source.readOnlyReason}`)
      const reason = blocked
        ? (source.selfProtected === true ? '这是本插件自身或它所在的组合包，不能在这里关闭' : '当前无法通过官方接口开关这个插件')
        : (props.busy ? '正在保存…' : (props.enabled ? '关闭后，下一次请求起这个插件不再贡献提示词，也不再提供工具/UI' : '开启后，下一次请求起重新贡献提示词/工具；会记为已批准'))

      return h(
        'li',
        { 'data-prompt-source': source.name, style: { borderRadius: R.xl, margin: '0 -8px' } },
        h(
          'div',
          { style: { alignItems: 'center', display: 'flex', gap: '14px', padding: '8px' } },
          h(
            'span',
            {
              style: {
                alignItems: 'center',
                border: `0.5px solid ${C.border3}`,
                borderRadius: R.lg,
                color: C.label2,
                display: 'inline-flex',
                flex: 'none',
                height: '48px',
                justifyContent: 'center',
                width: '48px',
              },
            },
            h(PluginGlyph),
          ),
          h(
            'div',
            { style: { display: 'flex', flex: '1 1 auto', flexDirection: 'column', gap: '4px', minWidth: 0 } },
            h(
              'div',
              { style: { alignItems: 'center', display: 'flex', flexWrap: 'wrap', gap: '8px', minWidth: 0 } },
              h('span', {
                style: {
                  color: C.label1,
                  fontSize: '14px',
                  fontWeight: 500,
                  lineHeight: '20px',
                  maxWidth: '100%',
                  minWidth: 0,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                },
                title: String(source.title ?? source.name),
              }, String(source.title ?? source.name)),
              h(Tag, { brand: status === 'approved' || status === 'grandfathered' }, statusLabel),
              source.official === true ? h(Tag, null, '官方') : null,
              prompt.verification === 'runtime' ? h(Tag, null, '文本已核对') : null,
            ),
            h('p', {
              style: {
                color: C.label3,
                display: '-webkit-box',
                fontSize: '13px',
                lineHeight: '18px',
                margin: 0,
                overflow: 'hidden',
                WebkitBoxOrient: 'vertical',
                WebkitLineClamp: 1,
              },
              title: `${source.name} · ${description}`,
            }, description),
            diagnostic === undefined
              ? null
              : h(Notice, { tone: status === 'blocked' || status === 'failed' ? 'error' : null }, diagnostic),
          ),
          h(Switch, {
            checked: source.enabled === true,
            disabled: busy || blocked,
            label: `${source.enabled === true ? '关闭' : '开启'} ${source.title ?? source.name}（插件级）`,
            title: reason,
            onChange: (next) => props.onToggle(next),
          }),
        ),
      )
    }

    /** One possible source: shown as a hint, never given a switch. */
    function PromptPossibleCard(props) {
      const source = props.source
      const prompt = source.prompt ?? {}
      const count = typeof prompt.count === 'number' ? prompt.count : 0
      return h(
        'li',
        { 'data-prompt-possible': source.name, style: { borderRadius: R.xl, margin: '0 -8px' } },
        h(
          'div',
          { style: { alignItems: 'center', display: 'flex', gap: '14px', padding: '8px' } },
          h(PluginGlyph),
          h(
            'div',
            { style: { display: 'flex', flex: '1 1 auto', flexDirection: 'column', gap: '4px', minWidth: 0 } },
            h(
              'div',
              { style: { alignItems: 'center', display: 'flex', flexWrap: 'wrap', gap: '8px' } },
              h('span', { style: { color: C.label1, fontSize: '14px', fontWeight: 500, lineHeight: '20px' } },
                String(source.title ?? source.name)),
              h(Tag, null, '可能来源'),
              source.official === true ? h(Tag, null, '官方') : null,
            ),
            h('p', { style: { color: C.label3, fontSize: '12px', lineHeight: '18px', margin: 0 } },
              `${count} 处提示词注册，但未证实非空文本；${String(source.reason ?? '不列入默认关清单')}`),
          ),
        ),
      )
    }

    /** The global prompt-source section inside the same official page. */
    function PromptSourcesSection(props) {
      const payload = props.payload
      const state = props.state
      const policy = payload?.policy ?? null
      const sources = Array.isArray(payload?.sources) ? payload.sources.slice() : []
      const possible = Array.isArray(payload?.possible) ? payload.possible.slice() : []
      if (policy === null) {
        return h(
          'section',
          { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
          h('h2', { style: { color: C.label1, fontSize: '14px', fontWeight: 500, lineHeight: '22px', margin: 0 } }, '提示词来源'),
          h(Notice, null, '正在初始化提示词来源清单…'),
        )
      }
      sources.sort((left, right) => {
        const leftRank = PROMPT_ORDER[left.status] ?? 99
        const rightRank = PROMPT_ORDER[right.status] ?? 99
        if (leftRank !== rightRank) return leftRank - rightRank
        return String(left.title ?? left.name).localeCompare(String(right.title ?? right.name), 'zh-Hans-CN')
      })
      const busy = state.busy === 'prompt:strict'
      const strictSources = policy.enabled ?? 0
      return h(
        'section',
        { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
        h(
          'div',
          { style: { alignItems: 'baseline', display: 'flex', flexWrap: 'wrap', gap: '8px' } },
          h('h2', { style: { color: C.label1, fontSize: '14px', fontWeight: 500, lineHeight: '22px', margin: 0 } }, '提示词来源'),
          h('span', { style: { color: C.caption, fontSize: '14px', fontVariantNumeric: 'tabular-nums' } }, String(policy.total ?? 0)),
          h('span', { style: { color: C.label3, fontSize: '12px', lineHeight: '18px' } },
            `已启用 ${String(policy.enabled ?? 0)} · 历史保留 ${String(policy.grandfathered ?? 0)} · 已默认关 ${String(policy.autoDisabled ?? 0)}`
            + ` · 已批准 ${String(policy.approved ?? 0)} · 待重启 ${String(policy.pendingRestart ?? 0)} · 无法处理 ${String(policy.blocked ?? 0)}`
            + ` · 可能来源 ${String(policy.possible ?? 0)}`
            + (Number(policy.selfProtected ?? 0) > 0
              ? ` · 自身/所在组合包 ${String(policy.selfProtected)} 个（不在此控制）`
              : '')),
        ),
        h('p', { style: { color: C.label2, fontSize: '12px', lineHeight: '18px', margin: 0 } },
          '只把运行时文本非空的提示词贡献算作来源；注册了但文本为空的插件不算（例如默认空配置的上下文插件）。默认关：首次运行时已存在的会保留，之后新检测到的自动关闭；你在本页或官方插件页开启即视为批准，本插件不再自动关它。'),
        (policy.textProbe?.available === false)
          ? h(Notice, { tone: 'error' }, '运行时提示词装配暂不可用：动态文本只能列为「可能来源」，不会自动关；源码里静态非空文本的插件仍会列为来源。')
          : null,
        policy.firstRun === true
          ? h(Notice, null, `首次初始化：已把当前 ${String(policy.grandfathered ?? 0)} 个提示词来源记为历史保留，本次没有自动关闭任何插件。`)
          : null,
        (policy.error ?? policy.lastError) === undefined
          ? null
          : h(Notice, { tone: 'error' }, String(policy.error ?? policy.lastError)),
        policy.managerAvailable === false
          ? h(Notice, { tone: 'error' }, '当前 Host 没有 pluginManager：只能查看清单，无法开关。')
          : null,
        h(
          'div',
          { style: { alignItems: 'center', display: 'flex', flexWrap: 'wrap', gap: '12px' } },
          state.strictConfirm === true
            ? h(
              'div',
              { style: { alignItems: 'center', display: 'flex', flexWrap: 'wrap', gap: '8px' } },
              h('span', { style: { color: C.label2, fontSize: '12px', lineHeight: '18px' } },
                `确认把当前启用的 ${String(strictSources)} 个提示词来源全部关闭（含历史保留）？`),
              h(SecondaryButton, { onClick: props.onStrictConfirm, disabled: busy, title: '确认严格模式' },
                busy ? '关闭中…' : '确认关闭'),
              h(SecondaryButton, { onClick: props.onStrictCancel, disabled: busy, title: '取消' }, '取消'),
            )
            : h(SecondaryButton, {
              onClick: props.onStrictBegin,
              disabled: busy || strictSources === 0 || policy.managerAvailable === false,
              title: '把现有提示词来源也按默认关处理（需要二次确认）',
            }, '把现有提示词来源也按默认关处理'),
        ),
        sources.length === 0 && possible.length === 0
          ? h(Notice, null, '没有检测到有非空文本贡献的系统提示词插件。')
          : h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
            sources.length === 0
              ? h(Notice, null, '没有已证实非空文本的提示词来源；下面列出的只是可能来源。')
              : h(
                'ul',
                { style: { display: 'flex', flexDirection: 'column', gap: '2px', listStyle: 'none', margin: 0, padding: 0 } },
                sources.map((source) => h(PromptSourceCard, {
                  key: source.name,
                  source,
                  enabled: source.enabled === true,
                  busy: state.busy === `prompt:${source.name}` || state.busy === 'prompt:strict',
                  onToggle: (next) => props.onToggle(source.name, next),
                })),
              ),
            possible.length === 0
              ? null
              : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
                h('h3', { style: { color: C.label2, fontSize: '12px', fontWeight: 500, lineHeight: '18px', margin: 0 } },
                  `可能来源（${possible.length} 个，未证实非空文本，不自动关）`),
                h(
                  'ul',
                  { style: { display: 'flex', flexDirection: 'column', gap: '2px', listStyle: 'none', margin: 0, padding: 0 } },
                  possible.map((source) => h(PromptPossibleCard, { key: source.name, source })),
                ),
              ),
          ),
        h('p', { style: { color: C.label3, fontSize: '12px', lineHeight: '18px', margin: '4px 0 0' } },
          '关掉会同时停掉该插件的工具/UI；会话历史不受影响，下一次请求起提示词/工具消失，可能有一次缓存未命中。'),
      )
    }

    // ------------------------------------------------- conversation view tab

    /**
     * The `plugins` conversation tab: the official Plugins-page page shell and
     * card rows, targeted plugins only, per-session switches.
     */
    function SessionPluginsTab(props) {
      const state = props.usePlugins((value) => value)
      const actions = props.actions
      const sessionId = typeof props.sessionId === 'string' && props.sessionId !== '' ? props.sessionId : null

      useEffect(() => {
        if (sessionId === null) return undefined
        sessionPanel.update({ sessionId, notice: null })
        void sessionPanel.load({ sessionId })
        // Poll so the default-off policy's own changes (new plugins switched
        // off, official-page enable approved) appear without a manual refresh.
        const timer = typeof setInterval === 'function'
          ? setInterval(() => { void sessionPanel.load({ sessionId }) }, 20_000)
          : undefined
        return () => {
          if (timer !== undefined) clearInterval(timer)
        }
      }, [sessionId])

      const data = state.data
      const session = data?.session
      const fresh = sessionId !== null && session?.id === sessionId
      const presetLabel = fresh ? agentPresetLabel(session?.agentPreset) : null
      const rows = (fresh && Array.isArray(data?.rows) ? data.rows : [])
        .filter(isTargeted)
        .slice()
        .sort(compareRows)
      const refreshing = state.refreshing === true
      const loading = sessionId !== null && rows.length === 0 && !fresh && state.status !== 'error'
      const empty = sessionId !== null && fresh && data !== null && rows.length === 0 && state.status !== 'error'

      function refresh() {
        if (typeof actions?.refresh === 'function') {
          actions.refresh()
          return
        }
        void sessionPanel.load({ force: true, sessionId: sessionId ?? undefined })
      }

      const statusText = (() => {
        if (sessionId === null) return '未选中会话'
        const summary = sessionSummary(fresh ? session : undefined)
        if (summary !== '') return summary
        if (state.status === 'error') return '读取失败'
        if (loading || state.data === null) return ''
        return `本会话可开关 ${rows.length} 个插件`
      })()

      let content
      if (sessionId === null) {
        content = h(Notice, null, '还没有选中会话。')
      } else if (loading) {
        content = h(Notice, null, '正在读取插件清单…')
      } else if (empty) {
        content = h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
          h('p', { style: { color: C.label1, fontSize: '13px', lineHeight: '20px', margin: 0 } },
            '这个会话里没有可开关的插件。'),
          h('p', { style: { color: C.label3, fontSize: '12px', lineHeight: '18px', margin: 0 } },
            '这里只列会改变 agent 能力的插件：只影响界面的全域插件、启动时跑一次的一次性插件都不会出现。'),
        )
      } else if (rows.length > 0) {
        content = h(
          'ul',
          { style: { display: 'flex', flexDirection: 'column', gap: '2px', listStyle: 'none', margin: 0, padding: 0 } },
          rows.map((row) => h(PluginCard, {
            key: row.name,
            row,
            sessionId,
            busy: state.busy === `session:${row.name}`,
            onToggle: (next) => { if (typeof actions?.toggleSession === 'function') actions.toggleSession(row.name, next) },
          })),
        )
      }

      return h(
        'div',
        {
          style: {
            boxSizing: 'border-box',
            display: 'flex',
            flexDirection: 'column',
            gap: '32px',
            height: '100%',
            margin: '0 auto',
            maxWidth: '960px',
            overflow: 'auto',
            padding: '0 clamp(24px, 4vw, 48px) 48px',
            width: '100%',
          },
        },
        h(
          'header',
          { style: { alignItems: 'flex-start', display: 'flex', gap: '16px', justifyContent: 'space-between', paddingTop: '28px' } },
          h(
            'div',
            { style: { minWidth: 0 } },
            h('h1', { style: { color: C.label1, fontSize: '20px', fontWeight: 500, lineHeight: '28px', margin: 0 } }, '插件'),
            h('p', { style: { color: C.label2, fontSize: '13px', lineHeight: '20px', margin: '4px 0 0' } },
              '只影响当前会话：关掉后，本会话的 agent 看不到这个插件的工具',
              presetLabel === null ? null : h('span', {
                style: { color: C.label3, fontSize: '12px', whiteSpace: 'nowrap' },
              }, ` · 模式：${presetLabel}`)),
          ),
          h(
            'div',
            { style: { alignItems: 'center', display: 'flex', flex: 'none', gap: '16px', justifyContent: 'flex-end' } },
            statusText === '' ? null : h('span', {
              title: statusText,
              style: {
                color: C.label3,
                fontSize: '12px',
                lineHeight: '18px',
                maxWidth: '420px',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              },
            }, statusText),
            h(SecondaryButton, {
              disabled: refreshing,
              onClick: refresh,
              title: '重新读取插件清单',
            }, refreshing ? '刷新中' : '刷新'),
          ),
        ),
        h(
          'section',
          { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
          h(
            'div',
            { style: { alignItems: 'baseline', display: 'flex', gap: '8px' } },
            h('h2', { style: { color: C.label1, fontSize: '14px', fontWeight: 500, lineHeight: '22px', margin: 0 } },
              '本会话可开关的插件'),
            h('span', { style: { color: C.caption, fontSize: '14px', fontVariantNumeric: 'tabular-nums' } },
              String(rows.length)),
          ),
          h(Notice, { tone: 'error' }, state.status === 'error'
            ? `读取失败：${state.error ?? '未知错误'}。请确认 dsh-plugin-drawers 已启用。`
            : null),
          h(Notice, null, state.notice),
          content,
        ),
        h(PromptSourcesSection, {
          payload: data?.promptSources ?? null,
          state,
          actions,
          onToggle: (plugin, next) => { if (typeof actions?.togglePrompt === 'function') actions.togglePrompt(plugin, next) },
          onStrictBegin: () => { if (typeof actions?.beginPromptStrict === 'function') actions.beginPromptStrict() },
          onStrictCancel: () => { if (typeof actions?.cancelPromptStrict === 'function') actions.cancelPromptStrict() },
          onStrictConfirm: () => { if (typeof actions?.applyPromptStrict === 'function') actions.applyPromptStrict() },
        }),
        h('p', { style: { color: C.label3, fontSize: '12px', lineHeight: '18px', margin: '4px 0 0' } },
          '开关按会话保存（插件目录旁的 .state.json，按 sessionId）。'
          + '被隐藏的工具不会出现在本会话的工具列表里，也不能被调用；其他会话不受影响。'),
      )
    }

    // ------------------------------------------------------------------- apply

    return {
      inject: ['slots'],
      apply(ctx) {
        const sessionActions = {
          toggleSession,
          togglePrompt,
          beginPromptStrict,
          cancelPromptStrict,
          applyPromptStrict,
          refresh: () => sessionPanel.load({
            force: true,
            sessionId: sessionPanel.store.getSnapshot().sessionId ?? undefined,
          }),
        }

        /** A registration failure is logged once; it must not take the page down silently. */
        const failures = []
        function guard(label, run) {
          try {
            return run()
          } catch (error) {
            failures.push(`${label}: ${messageOf(error)}`)
            console.warn('[dsh-plugin-drawers] slot registration failed:', error)
            return undefined
          }
        }

        // One seat only: the conversation tab row
        // 对话 (0) / 轨迹 (10) / 上下文 (20) / 编队 (30) / 插件 (40).
        guard('view', () => ctx.slots.inject('conversation.view', () => guard('view-register', () => ctx.slots.register(
          {
            name: 'conversation.view',
            id: 'plugins',
            order: 40,
            label: '插件',
            inject: () => ({ hooks: { plugins: sessionPanel.store }, actions: sessionActions }),
          },
          SessionPluginsTab,
        ))))

        if (failures.length > 0) console.warn('[dsh-plugin-drawers] seats failed:', failures)
      },
    }
  },
})

/**
 * dsh-xw-plugins — Client half.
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
  id: 'dsh-xw-plugins',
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
              console.warn('[dsh-xw-plugins] listener failed:', error)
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
        return undefined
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
            ? `读取失败：${state.error ?? '未知错误'}。请确认 dsh-xw-plugins 已启用。`
            : null),
          h(Notice, null, state.notice),
          content,
        ),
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
            console.warn('[dsh-xw-plugins] slot registration failed:', error)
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

        if (failures.length > 0) console.warn('[dsh-xw-plugins] seats failed:', failures)
      },
    }
  },
})

/**
 * dsh-plugin-doctor — Client half: a red dot with the problem count on the sidebar's
 * Plugins entry.
 *
 * The seat is `sidebar.panellist`, the list slot in which every global panel cell is
 * registered; the Plugins entry is the cell with id `plugins` (registered by
 * ui-plugin-manager as `PluginsPanelIcon`). Same id at a strictly LOWER priority
 * shadows that cell — the sidebar keeps owning the button, its tooltip and its
 * navigation, so what changes is the glyph we draw and nothing else.
 *
 * The count itself is NOT fetched over RPC: the Host computes the report at boot and
 * serializes it into the served page as the `globalThis.__DSH_PLUGIN_DOCTOR__` global
 * (`webserver/index-inject`). Reading one global keeps the Client half free of a
 * Host Remote namespace, a subscription, and a loading state.
 *
 * @module dsh-plugin-doctor/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-plugin-doctor',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Locale namespace owned by this plugin. */
    const NS = 'pluginDoctor'

    /** The page global the Host injects. Kept in sync with `index.js`. */
    const CLIENT_GLOBAL = '__DSH_PLUGIN_DOCTOR__'

    /** Payload revision this half understands. */
    const PAYLOAD_VERSION = 1

    /** The panel cell this entry takes over; the Plugins page uses the same id. */
    const PANEL_ID = 'plugins'

    const ZH = {
      panel: '插件',
      badge: '{count} 个插件需要处理',
      clean: '插件体检：全部正常',
      unknown: '插件体检：未取得结果',
    }

    const EN = {
      panel: 'Plugins',
      badge: '{count} plugin(s) need attention',
      clean: 'Plugin doctor: all clear',
      unknown: 'Plugin doctor: no report',
    }

    /**
     * The `plugin-pinwheel-outline` glyph the shipped Plugins cell draws, copied from the
     * design-platform icon table (16×16 viewBox, stroke width 1 for the regular weight).
     * Copied rather than imported: a Client half must not load a Harness Client package.
     */
    const PINWHEEL_PATHS = [
      'M7.84457 5.06199C11.6605 4.93876 14.7962 6.14848 14.8484 7.76397C14.8875 8.97461 13.1838 10.0696 10.7215 10.5942',
      'M5.12742 8.07731C5.00419 4.26138 6.21391 1.12568 7.8294 1.07351C9.04004 1.03441 10.135 2.73808 10.6596 5.20037',
      'M8.02457 10.6802C4.20865 10.8034 1.07294 9.5937 1.02077 7.97821C0.981678 6.76758 2.68535 5.67262 5.14763 5.14798',
      'M10.7476 7.89535C10.8708 11.7113 9.66109 14.847 8.0456 14.8991C6.83496 14.9382 5.74 13.2346 5.21536 10.7723',
    ]

    /**
     * Read and validate the Host payload.
     * @returns `{ problems, known }`; `known` is false when the page carries no usable
     * report — the Host half is inactive, the scan could not find the profile, or the
     * payload revision is one this half does not understand. The cell then says "no
     * report" rather than claiming the plugins were checked and came back clean.
     */
    function readPayload() {
      let raw
      try {
        raw = globalThis[CLIENT_GLOBAL]
      } catch {
        return { problems: 0, known: false }
      }
      if (raw === null || typeof raw !== 'object' || raw.v !== PAYLOAD_VERSION) return { problems: 0, known: false }
      if (typeof raw.problems !== 'number' || typeof raw.error === 'string') return { problems: 0, known: false }
      const problems = Number(raw.problems)
      if (!Number.isFinite(problems) || problems < 0) return { problems: 0, known: false }
      return { problems: Math.trunc(problems), known: true }
    }

    /**
     * A translator over this plugin's own dictionaries.
     *
     * Registration is best-effort: without the Client locale service the entry still
     * renders, in the profile's preferred language for this deployment (`zh`), instead of
     * failing to register at all.
     * @param ctx - the Client plugin context.
     * @returns `(key) => string`.
     */
    function createTranslator(ctx) {
      let bound
      try {
        ctx.locale.register(NS, 'zh', ZH)
        ctx.locale.register(NS, 'en', EN)
        bound = ctx.locale.bind(NS)
      } catch {
        bound = undefined
      }
      return (key) => {
        if (bound !== undefined) {
          try {
            const value = bound(key)
            if (typeof value === 'string' && value !== '' && value !== key) return value
          } catch {
            // Fall through to the built-in dictionary.
          }
        }
        return ZH[key] ?? key
      }
    }

    /** The shipped Plugins glyph, at the size the sidebar asks for. */
    function pinwheel(size) {
      return h(
        'svg',
        {
          xmlns: 'http://www.w3.org/2000/svg',
          viewBox: '0 0 16 16',
          width: size,
          height: size,
          fill: 'none',
          strokeWidth: 1,
          'aria-hidden': true,
          focusable: false,
          style: { display: 'block' },
        },
        PINWHEEL_PATHS.map((d, index) => h('path', { key: index, d, stroke: 'currentColor' })),
      )
    }

    /** The red count badge, anchored on the glyph corner. */
    function badge(count) {
      return h(
        'span',
        {
          className: 'plugin-doctor-badge',
          style: {
            position: 'absolute',
            top: '-3px',
            right: '-5px',
            minWidth: '14px',
            height: '14px',
            padding: '0 3px',
            borderRadius: '999px',
            // The error token keeps the dot red in both themes; the literal fallback
            // only matters before the theme tokens are installed.
            background: 'var(--dsw-alias-state-error-primary, #e5484d)',
            // A ring in the sidebar's own fill keeps the dot legible where it overlaps
            // the glyph, without knowing which surface the button currently has.
            boxShadow: '0 0 0 2px var(--dsw-specific-sidebar-fill, #151517)',
            color: '#ffffff',
            fontSize: '9px',
            fontWeight: 700,
            lineHeight: '14px',
            textAlign: 'center',
            fontVariantNumeric: 'tabular-nums',
            whiteSpace: 'nowrap',
            pointerEvents: 'none',
            userSelect: 'none',
          },
        },
        count > 99 ? '99+' : String(count),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const translate = createTranslator(ctx)

        /**
         * The panel cell: the shipped glyph, plus the problem count when there is one.
         * Owner props are `{ size, active }` — the sidebar keeps the selection styling.
         */
        function PanelIcon(props) {
          const size = typeof props?.size === 'number' && props.size > 0 ? props.size : 16
          const payload = readPayload()
          const count = payload.problems
          const children = [pinwheel(size)]
          if (count > 0) children.push(badge(count))
          return h(
            'span',
            {
              className: 'plugin-doctor-panel-icon',
              // A hover hint only: the sidebar still owns the button's own tooltip and
              // accessible name, so this adds the count rather than replacing them.
              title: !payload.known
                ? translate('unknown')
                : count > 0
                  ? translate('badge').replace('{count}', String(count))
                  : translate('clean'),
              style: {
                position: 'relative',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                width: size,
                height: size,
                flex: '0 0 auto',
              },
            },
            children,
          )
        }

        try {
          ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
            name: 'sidebar.panellist',
            id: PANEL_ID,
            order: 0,
            // Lower priority wins a shared cell; the shipped registration sits at 0.
            priority: -1,
            label: () => translate('panel'),
          }, PanelIcon))
        } catch (error) {
          // A throw here would blank the whole sidebar entry, so it is reported instead.
          console.warn('plugin-doctor: sidebar entry not registered:', error)
        }
      },
    }
  },
})

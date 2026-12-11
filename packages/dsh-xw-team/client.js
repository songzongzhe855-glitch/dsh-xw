window.__ModuleLoader__.load({
  id: 'dsh-team-ui',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const useState = React.useState;
    const useEffect = React.useEffect;

    /**
     * THEME TOKENS ARE A CLOSED SET.
     *
     * `Theme.listTokens` on the live Client reports exactly fourteen names; anything
     * else is an unknown custom property, which invalidates the WHOLE declaration
     * that uses it. The first version of this file invented `label-tertiary`,
     * `bg-layer-4`, `border-secondary` and `static-neutral-0`, so the `主管` pill
     * became a white blob with white text on it: registered, rendered, unreadable.
     * Every colour below must come from this map.
     */
    const C = {
      brand: 'var(--dsw-alias-brand-primary)',
      base: 'var(--dsw-alias-bg-base)',
      layer1: 'var(--dsw-alias-bg-layer-1)',
      layer2: 'var(--dsw-alias-bg-layer-2)',
      border: 'var(--dsw-alias-border-l1)',
      border2: 'var(--dsw-alias-border-l2)',
      label1: 'var(--dsw-alias-label-primary)',
      label2: 'var(--dsw-alias-label-secondary)',
      error: 'var(--dsw-alias-state-error-primary)',
      success: 'var(--dsw-alias-state-success-primary)',
      warn: 'var(--dsw-alias-state-warn-primary)',
      idle: 'var(--dsw-alias-state-idle-primary)',
    };

    /** Projection reads never throw into shipped UI. */
    function readProjection(props, key) {
      try {
        return props.useProjection(key);
      } catch {
        return undefined;
      }
    }

    /**
     * `agentTeam` wire view, verified against dsh-agent-team 0.2.2-rc.5
     * `teamProjectionSchema`: `{ enabled: boolean, tasks: TeamTaskView[], failure?: string }`.
     *
     * It carries NO member list — that was the original defect here. Members come from
     * the parent-owned `subagentCatalog` projection, which is an array of
     * `{ id, createdAt, mode, name?, label? }`.
     */
    function readTeam(props) {
      const value = readProjection(props, 'agentTeam');
      if (value === null || typeof value !== 'object') return undefined;
      if (typeof value.enabled !== 'boolean') return undefined;
      return value;
    }

    function readMembers(props) {
      const value = readProjection(props, 'subagentCatalog');
      return Array.isArray(value) ? value : [];
    }

    /** True when this Session is somebody's child rather than a root. */
    function readIsSubagent(props) {
      try {
        return props.useSessions((state) => state.byId[props.sessionId]?.origin === 'subagent') === true;
      } catch {
        return false;
      }
    }

    /** Display name of one catalog entry, falling back through the payload versions. */
    function memberName(member) {
      if (typeof member.name === 'string' && member.name.length > 0) return member.name;
      if (typeof member.label === 'string' && member.label.length > 0) return member.label;
      return String(member.id ?? '').slice(0, 8);
    }

    /** `continuable` children are the resumable ones; the rest are one-shot or external. */
    function memberKind(member) {
      if (member.mode === 'continuable') return '可续';
      if (member.mode === 'external') return '外部';
      if (member.mode === 'one-shot') return '一次性';
      return '未知';
    }

    const TASK_GLYPH = { completed: '✓', in_progress: '▶', pending: '·' };
    const TASK_COLOR = { completed: C.success, in_progress: C.warn, pending: C.idle };

    /**
     * Team actions, installed once the Client `remote` service is available.
     *
     * Module-scoped on purpose: the model-menu cell registers unconditionally so a
     * missing remote degrades to a read-only roster instead of an empty menu row.
     */
    let teamActions = null;

    /**
     * Registration failures, surfaced by the header pill.
     *
     * `SlotCore.register` THROWS when a cell would clash — same list id at the same
     * priority is a hard error, not a silent shadow — and a throw inside `apply`
     * rolls back every cell this plugin registered. That is how a single takeover
     * mistake blanked all four seats at once, with nothing in the UI to show for it.
     * So: one guard per registration, and whatever fails is printed in the header.
     */
    const failures = [];

    function guard(label, run) {
      try {
        return run();
      } catch (error) {
        failures.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
        return undefined;
      }
    }

    // ---------------------------------------------------------------- header pill

    const PILL = {
      alignItems: 'center',
      borderRadius: '999px',
      display: 'inline-flex',
      fontSize: '11px',
      fontWeight: 500,
      gap: '4px',
      lineHeight: '16px',
      marginInlineEnd: '6px',
      padding: '1px 7px',
      whiteSpace: 'nowrap',
    };

    /**
     * The room this Session belongs to, read from its title.
     *
     * `create_room` writes `[<room>] [★ ]<member name>` through the session-title
     * service, and the sidebar already shows that prefix — so the hierarchy is
     * visible without any new Host plumbing. Parsing the same string here keeps the
     * header consistent with the sidebar instead of introducing a second source of
     * truth.
     */
    function readRoom(props) {
      let title
      try {
        title = props.useSessions((state) => state.byId[props.sessionId]?.title
          ?? state.byId[props.sessionId]?.displayTitle) ?? undefined;
      } catch {
        return undefined;
      }
      if (typeof title !== 'string') return undefined;
      const match = /^\[([^\]]+)\]\s*(?:★\s*)?/.exec(title);
      if (match === null) return undefined;
      return { room: match[1], star: title.slice(match[0].length - 2).includes('★') || title.includes('★') };
    }

    /**
     * Header pill: this Session's place in its Team, or that it has none yet.
     *
     * It renders for every Session, including a Team-less one, because "nothing
     * appeared" is indistinguishable from "the plugin is broken".
     */
    function TeamBadge(props) {
      // Hooks first: the failure branch below must not change hook order.
      const room = readRoom(props);
      const team = readTeam(props);
      const members = readMembers(props);
      const subagent = readIsSubagent(props);
      if (failures.length > 0) {
        const detail = failures.join(' | ');
        return h('span', {
          title: detail,
          style: {
            background: C.error,
            color: C.base,
            borderRadius: '4px',
            display: 'inline-block',
            fontSize: '10px',
            lineHeight: '14px',
            marginInlineEnd: '6px',
            maxWidth: '420px',
            overflow: 'hidden',
            padding: '1px 6px',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          },
        }, `⚠ 编队注册失败 ${failures.length} 处：${detail.slice(0, 160)}`);
      }
      const role = subagent
        ? 'member'
        : team?.enabled === true
          ? 'lead'
          : room !== undefined ? 'room' : 'idle';
      const style = Object.assign({}, PILL, {
        lead: { background: C.brand, color: C.base },
        member: { background: C.layer2, color: C.label1 },
        room: { background: C.layer2, color: C.label1 },
        idle: { background: 'transparent', border: `1px solid ${C.border}`, color: C.label2 },
      }[role]);
      const label = role === 'lead'
        ? (members.length > 0 ? `主管 · ${members.length} 人` : '主管')
        : role === 'member'
          ? '成员'
          : role === 'room'
            ? `房间 ${room.room}${room.star ? ' ★' : ''}`
            : '未编队';
      const title = role === 'lead'
        ? '本会话是这支队的主管：它分派任务、汇总结果'
        : role === 'member'
          ? '本会话是上级代理派出的成员'
          : role === 'room'
            ? `本会话是房间 ${room.room} 的一级代理：它有自己的文件夹和模型，你可以直接在这里插话`
            : '本会话还没有开启智能体团队；在模型菜单底部打开它';
      return h('span', { title, style }, label);
    }

    // ------------------------------------------------------ sidebar row 16px mark

    /**
     * Leading decoration of one sidebar Session row.
     *
     * The owner passes ONLY `sessionId` — no `useProjection` — so the team state has
     * to come through `useSessions`. It does: the session list carries
     * `byId[id].projectionValues`, a summary of every projection key that is not
     * marked `SessionProjectionSummaryExcluded`, and `agentTeam` is not excluded.
     *
     * The seat is 16px wide and is mounted only while the row's primary state is
     * idle, so this has to read as a glyph, not a badge.
     */
    function SidebarRoleMark(props) {
      const sessionId = props.sessionId;
      let enabled = false;
      let isChild = false;
      let room;
      try {
        // Two stores carry per-session values and neither is guaranteed alone:
        // `byId[id].projectionValues` is the list row's summary, while
        // `projectionsBySession[id].values` is the full value store that keeps push
        // frames for sessions this client has attached to. Read the summary first and
        // fall back to the store — relying on the summary alone drew nothing at all.
        enabled = props.useSessions((state) => {
          const summary = state.byId[sessionId]?.projectionValues?.agentTeam;
          const store = state.projectionsBySession[sessionId]?.values?.agentTeam;
          const team = summary ?? store;
          return team?.enabled === true;
        }) === true;
        isChild = props.useSessions(
          (state) => state.byId[sessionId]?.origin === 'subagent',
        ) === true;
        room = props.useSessions((state) => {
          const title = state.byId[sessionId]?.title;
          return typeof title === 'string' ? title : undefined;
        });
      } catch {
        return null;
      }
      const role = isChild ? 'member' : enabled ? 'lead' : null;
      if (role === null) {
        // Not a team session, but maybe a room member: rooms are grouped by a title
        // prefix, and the CLIENT does not put those sessions under the room workspace
        // even when the Host registry accounts for them (`workspace.sessionIds` says 2,
        // the sidebar renders none). A stable per-room colour keeps the team readable
        // in whatever bucket the sidebar put the row in.
        const match = typeof room === 'string' ? /^\[([^\]]+)\]/.exec(room) : null;
        if (match === null) return null;
        const id = match[1];
        // Sequential room ids (`lab16`, `lab17`, …) would land on adjacent hues with a
        // plain rolling hash, so the hue is spread by a large odd multiplier — the point
        // is telling rooms apart at a glance, not hashing quality.
        let hash = 0;
        for (let index = 0; index < id.length; index += 1) {
          hash = (hash * 31 + id.charCodeAt(index)) % 360;
        }
        const hue = (hash * 137) % 360;
        return h('span', {
          title: `房间 ${id}`,
          style: {
            background: `hsl(${hue}, 62%, 55%)`,
            borderRadius: '2px',
            display: 'inline-block',
            height: '12px',
            width: '3px',
          },
        });
      }
      const isLead = role === 'lead';
      return h(
        'span',
        {
          title: isLead ? '这支队的主管' : '某个上级代理派出的成员',
          style: {
            alignItems: 'center',
            background: isLead ? C.brand : 'transparent',
            border: isLead ? 'none' : `1px solid ${C.border2}`,
            borderRadius: '3px',
            boxSizing: 'border-box',
            color: isLead ? C.base : C.label2,
            display: 'inline-flex',
            fontSize: '9px',
            fontWeight: 600,
            height: '12px',
            justifyContent: 'center',
            lineHeight: '12px',
            width: '12px',
          },
        },
        isLead ? '主' : '员',
      );
    }

    // --------------------------------------------------------- model menu toggle

    const SWITCH = {
      off: { background: C.layer2, border: `1px solid ${C.border}`, justifyContent: 'flex-start' },
      on: { background: C.brand, border: `1px solid ${C.brand}`, justifyContent: 'flex-end' },
    };

    /** A switch drawn from two spans: no primitive imports, so nothing can fail to resolve. */
    function Toggle(props) {
      const track = Object.assign({
        alignItems: 'center',
        borderRadius: '999px',
        boxSizing: 'border-box',
        display: 'flex',
        height: '16px',
        opacity: props.disabled ? 0.5 : 1,
        padding: '2px',
        transition: 'background .12s',
        width: '30px',
      }, props.checked ? SWITCH.on : SWITCH.off);
      return h(
        'span',
        {
          role: 'switch',
          'aria-checked': props.checked,
          'aria-disabled': props.disabled === true,
          style: track,
        },
        h('span', {
          style: {
            background: props.checked ? C.base : C.label2,
            borderRadius: '999px',
            display: 'block',
            height: '10px',
            width: '10px',
          },
        }),
      );
    }

    const ROW = {
      alignItems: 'center',
      background: 'transparent',
      border: 0,
      borderRadius: '6px',
      color: C.label1,
      display: 'flex',
      font: 'inherit',
      fontSize: '13px',
      gap: '8px',
      justifyContent: 'space-between',
      lineHeight: '20px',
      padding: '6px 8px',
      textAlign: 'left',
      width: '100%',
    };

    /**
     * Model-menu entry that replaces the shipped Agent Teams cell.
     *
     * Taking over that cell means carrying the job it did: the enable/disable switch.
     * The shipped toggle is the only UI that writes the `team/mode` selection, so a
     * roster-only takeover would leave the user unable to ever start a Team.
     */
    function TeamMenuOption(props) {
      const team = readTeam(props);
      const members = readMembers(props);
      const tasks = Array.isArray(team?.tasks) ? team.tasks : [];
      const [open, setOpen] = useState(false);
      const [pending, setPending] = useState(false);
      const [failure, setFailure] = useState(null);

      if (team === undefined) {
        return h('div', {
          style: { color: C.label2, fontSize: '12px', lineHeight: '20px', padding: '2px 8px' },
        }, '智能体团队 · 本会话读不到团队投影');
      }

      const activeTasks = tasks.filter((task) => task.status === 'in_progress').length;
      const readyTasks = tasks.filter((task) => task.status === 'pending' && task.ready).length;

      const toggle = () => {
        if (pending || teamActions === null) return;
        setPending(true);
        setFailure(null);
        void teamActions.setEnabled(props.sessionId, team.enabled !== true).then((message) => {
          if (message !== null) setFailure(message);
        }).finally(() => setPending(false));
      };

      return h(
        'div',
        null,
        h(
          'button',
          {
            type: 'button',
            onClick: toggle,
            'aria-pressed': team.enabled === true,
            style: Object.assign({}, ROW, { cursor: pending || teamActions === null ? 'default' : 'pointer' }),
          },
          h(
            'span',
            { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } },
            h('span', null, '启用智能体团队协作'),
            h('span', { style: { color: C.label2, fontSize: '11px' } }, `${members.length} 人`),
          ),
          h(Toggle, { checked: team.enabled === true, disabled: pending || teamActions === null }),
        ),
        failure === null
          ? null
          : h('div', {
            style: { color: C.error, fontSize: '11px', lineHeight: '16px', padding: '2px 8px' },
          }, `保存失败：${failure}`),
        team.enabled === true
          ? h(
            'div',
            { style: { paddingInlineStart: '8px' } },
            h(
              'button',
              {
                type: 'button',
                onClick: () => setOpen((current) => !current),
                style: Object.assign({}, ROW, { color: C.label2, fontSize: '12px', padding: '2px 1px' }),
              },
              h('span', null, `任务 ${tasks.length} · 进行 ${activeTasks} · 可领 ${readyTasks}`),
              h('span', null, open ? '▴' : '▾'),
            ),
            open
              ? h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', paddingBlock: '2px' } },
                ...members.map((member) => h('div', {
                  key: String(member.id),
                  style: { color: C.label2, fontSize: '12px', lineHeight: '18px', padding: '1px 2px' },
                }, `· ${memberName(member)}`)),
                ...tasks.map((task) => h('div', {
                  key: String(task.id),
                  style: {
                    color: task.status === 'completed' ? C.label2 : C.label1,
                    fontSize: '12px',
                    lineHeight: '18px',
                    padding: '1px 2px',
                  },
                }, `${TASK_GLYPH[task.status] ?? '·'} ${String(task.subject ?? task.id)}`
                  + `${task.ownerName === undefined ? '' : ` — ${task.ownerName}`}`)),
              )
              : null,
          )
          : null,
      );
    }

    // ------------------------------------------- 编队 panel footer (replaces board)

    /**
     * Content below the root Session's subagent tree — the official `agent-team` cell
     * renders the task board here; this renders the roster ABOVE it, because the
     * point of the panel is "who is in my charge", not just "which tasks exist".
     *
     * Member liveness comes from the session list (`byId[id].running`), not from the
     * catalog projection, so it costs no extra remote read.
     */
    function TeamPanel(props) {
      const team = readTeam(props);
      const members = readMembers(props);
      const sessionId = props.sessionId;
      let runningIds = '';
      try {
        runningIds = props.useSessions((state) => members
          .filter((member) => state.byId[member.id]?.running === true)
          .map((member) => String(member.id))
          .join(',')) ?? '';
      } catch {
        runningIds = '';
      }
      const running = new Set(runningIds.length === 0 ? [] : runningIds.split(','));
      if (team === undefined || team.enabled !== true) return null;
      const tasks = Array.isArray(team.tasks) ? team.tasks : [];
      const done = tasks.filter((task) => task.status === 'completed').length;
      const ongoing = tasks.filter((task) => task.status === 'in_progress').length;
      const open = tasks.filter((task) => task.status === 'pending').length;

      const sectionTitle = {
        alignItems: 'center',
        color: C.label2,
        display: 'flex',
        fontSize: '11px',
        fontWeight: 600,
        gap: '6px',
        letterSpacing: '0.02em',
        lineHeight: '16px',
        margin: 0,
        padding: '2px 0',
      };

      return h(
        'section',
        {
          style: {
            borderTop: `1px solid ${C.border}`,
            display: 'flex',
            flexDirection: 'column',
            gap: '2px',
            marginTop: '6px',
            paddingTop: '6px',
          },
        },
        h('h3', { style: sectionTitle }, h('span', null, `编队 · ${members.length} 名成员`)),
        ...members.map((member) => h(
          'div',
          {
            key: String(member.id),
            style: {
              alignItems: 'center',
              color: C.label1,
              display: 'flex',
              fontSize: '12px',
              gap: '6px',
              lineHeight: '18px',
            },
          },
          h('span', { style: { color: running.has(String(member.id)) ? C.success : C.idle, fontSize: '10px' } },
            running.has(String(member.id)) ? '●' : '○'),
          h('span', { style: { flex: 1, minWidth: 0 } }, memberName(member)),
          h('span', { style: { color: C.label2, fontSize: '11px' } }, memberKind(member)),
        )),
        tasks.length === 0
          ? h('div', { style: { color: C.label2, fontSize: '11px', lineHeight: '16px' } }, '还没有共享任务')
          : h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: '2px', marginTop: '4px' } },
            h('h3', { style: sectionTitle },
              h('span', null, '任务'),
              h('span', { style: { fontWeight: 400 } }, `完成 ${done} · 进行 ${ongoing} · 待处理 ${open}`)),
            ...tasks.map((task) => h(
              'div',
              {
                key: String(task.id),
                style: {
                  alignItems: 'center',
                  color: C.label1,
                  display: 'flex',
                  fontSize: '12px',
                  gap: '6px',
                  lineHeight: '18px',
                },
              },
              h('span', { style: { color: TASK_COLOR[task.status] ?? C.idle, fontSize: '10px' } },
                TASK_GLYPH[task.status] ?? '·'),
              h('span', {
                style: {
                  flex: 1,
                  minWidth: 0,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                },
                title: String(task.subject ?? task.id),
              }, String(task.subject ?? task.id)),
              task.ownerName === undefined
                ? null
                : h('span', { style: { color: C.label2, fontSize: '11px' } }, String(task.ownerName)),
            )),
          ),
        team.failure === undefined
          ? null
          : h('div', { style: { color: C.error, fontSize: '11px', lineHeight: '16px' } },
            `任务板错误：${String(team.failure)}`),
      );
    }

    // ------------------------------------------------ session header: 模式迁移

    /**
     * Move one conversation into a NEW Session of another agent preset.
     *
     * The kernel locks a Session's preset after its first turn, so switching in
     * place is impossible. The official replacement is session-reference: create
     * the target-preset Session and send one user message containing a
     * `dsh-session:` mention of the source; the Host inserts a bounded snapshot
     * (user/assistant text only) and rewrites the mention to readable text. The
     * source Session is untouched.
     *
     * Cache truth, worth saying in the UI: the new Session's first request is a
     * brand-new prefix, so it cannot hit the old Session's cache; from the second
     * turn on the prefix is stable and KV cache works normally. The snapshot is
     * inserted once, not re-injected every turn.
     */
    const MIGRATE_BUTTON = {
      alignItems: 'center',
      background: 'transparent',
      border: `1px solid ${C.border2}`,
      borderRadius: '6px',
      color: C.label2,
      cursor: 'pointer',
      display: 'inline-flex',
      font: 'inherit',
      fontSize: '12px',
      gap: '4px',
      lineHeight: '18px',
      marginInlineEnd: '6px',
      padding: '1px 8px',
      whiteSpace: 'nowrap',
    };

    const MIGRATE_OVERLAY = {
      alignItems: 'center',
      background: 'rgba(0, 0, 0, 0.32)',
      bottom: 0,
      display: 'flex',
      justifyContent: 'center',
      left: 0,
      position: 'fixed',
      right: 0,
      top: 0,
      zIndex: 2000,
    };

    const MIGRATE_CARD = {
      background: C.layer1,
      border: `1px solid ${C.border}`,
      borderRadius: '12px',
      boxSizing: 'border-box',
      display: 'flex',
      flexDirection: 'column',
      gap: '10px',
      maxHeight: '76vh',
      maxWidth: '460px',
      overflow: 'auto',
      padding: '16px',
      width: 'calc(100vw - 32px)',
    };

    const MIGRATE_OPTION = {
      background: 'transparent',
      border: `1px solid ${C.border}`,
      borderRadius: '8px',
      color: C.label1,
      cursor: 'pointer',
      display: 'flex',
      flexDirection: 'column',
      gap: '2px',
      font: 'inherit',
      padding: '8px 10px',
      textAlign: 'left',
      width: '100%',
    };

    /** `dsh-session:` payload exactly as the Host's `encodeSessionReferenceUri` writes it. */
    function encodeSessionUri(sessionId) {
      const bytes = new TextEncoder().encode(JSON.stringify(String(sessionId)));
      let binary = '';
      for (let index = 0; index < bytes.length; index += 1) binary += String.fromCharCode(bytes[index]);
      return `dsh-session:${btoa(binary).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '')}`;
    }

    /** One client-minted prompt identity; the Host persists it. */
    function promptRequestId() {
      try {
        if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
      } catch {
        // Fall back below: any unique string works as a request id.
      }
      return `team-migrate-${String(Date.now())}-${Math.random().toString(36).slice(2, 10)}`;
    }

    /** Installed by `apply` once the remote/sessions services are available. */
    let migrateActions = null;

    function MigrateButton(props) {
      const sessionId = props.sessionId;
      const [open, setOpen] = useState(false);
      const [presets, setPresets] = useState(null);
      const [loadError, setLoadError] = useState(null);
      const [target, setTarget] = useState('');
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState(null);

      // Hook order stays fixed even when this renderer hands no session store.
      let row;
      try {
        row = props.useSessions((state) => state.byId[sessionId]);
      } catch {
        row = undefined;
      }
      const currentPreset = typeof row?.projectionValues?.agentPreset === 'string'
        ? row.projectionValues.agentPreset
        : undefined;
      const sourceTitle = typeof row?.title === 'string' && row.title !== ''
        ? row.title
        : (typeof row?.displayTitle === 'string' ? row.displayTitle : '当前会话');
      const isChild = row?.origin === 'subagent';
      const blank = row?.blank === true;

      useEffect(() => {
        if (!open || presets !== null) return undefined;
        if (migrateActions === null) {
          setLoadError('模式迁移服务还没有就绪（会话服务或远程接口不可用）');
          setPresets([]);
          return undefined;
        }
        let alive = true;
        migrateActions.listPresets().then((result) => {
          if (!alive) return;
          if (result.ok !== true) {
            setLoadError(result.error);
            setPresets([]);
            return;
          }
          setPresets(result.presets);
          const first = result.presets.find((preset) => preset.broken === undefined && preset.id !== currentPreset);
          if (first !== undefined) setTarget(first.id);
        }).catch((reason) => {
          if (!alive) return;
          setLoadError(reason instanceof Error ? reason.message : String(reason));
          setPresets([]);
        });
        return () => {
          alive = false;
        };
      }, [open, presets, currentPreset]);

      useEffect(() => {
        if (!open) return undefined;
        const onKey = (event) => {
          if (event.key === 'Escape' && !busy) setOpen(false);
        };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
      }, [open, busy]);

      // A child Session and an untouched blank Session have nothing to carry.
      if (isChild || blank) return null;

      const close = () => {
        if (!busy) setOpen(false);
      };
      const options = Array.isArray(presets) ? presets.filter((preset) => preset.id !== currentPreset) : [];
      const currentOption = Array.isArray(presets)
        ? presets.find((preset) => preset.id === currentPreset)
        : undefined;
      const currentName = typeof currentOption?.name === 'string' && currentOption.name !== ''
        ? currentOption.name
        : currentPreset;
      const submit = () => {
        if (busy) return;
        if (migrateActions === null) {
          setError('模式迁移服务还没有就绪');
          return;
        }
        if (target === '') {
          setError('请先选择目标模式');
          return;
        }
        const preset = options.find((item) => item.id === target);
        setBusy(true);
        setError(null);
        let timeZone;
        try {
          timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        } catch {
          timeZone = undefined;
        }
        migrateActions.start({
          sourceSessionId: sessionId,
          targetPreset: target,
          presetName: typeof preset?.name === 'string' && preset.name !== '' ? preset.name : target,
          cwd: typeof row?.cwd === 'string' ? row.cwd : undefined,
          sourceTitle,
          timeZone,
        }).then((result) => {
          if (result.ok !== true) {
            setError(result.error);
            return;
          }
          setOpen(false);
        }).catch((reason) => {
          setError(reason instanceof Error ? reason.message : String(reason));
        }).finally(() => setBusy(false));
      };

      return h(
        'span',
        { style: { alignItems: 'center', display: 'inline-flex' } },
        h('button', {
          type: 'button',
          onClick: () => {
            setError(null);
            setOpen(true);
          },
          title: '换模式：新建一个目标模式的会话，并把当前会话的上下文带过去（原会话不变）',
          style: MIGRATE_BUTTON,
        }, '迁移'),
        open === true
          ? h(
            'div',
            { style: MIGRATE_OVERLAY, onClick: close, role: 'presentation' },
            h(
              'div',
              {
                style: MIGRATE_CARD,
                role: 'dialog',
                'aria-modal': 'true',
                'aria-label': '模式迁移',
                onClick: (event) => event.stopPropagation(),
              },
              h(
                'div',
                { style: { alignItems: 'center', display: 'flex', justifyContent: 'space-between' } },
                h('h2', { style: { color: C.label1, fontSize: '15px', fontWeight: 600, lineHeight: '22px', margin: 0 } }, '模式迁移'),
                h('button', {
                  type: 'button',
                  onClick: close,
                  disabled: busy,
                  title: '关闭',
                  'aria-label': '关闭',
                  style: {
                    background: 'transparent',
                    border: 0,
                    color: C.label2,
                    cursor: busy ? 'default' : 'pointer',
                    font: 'inherit',
                    fontSize: '16px',
                    lineHeight: '20px',
                    padding: '0 4px',
                  },
                }, '×'),
              ),
              h('p', { style: { color: C.label2, fontSize: '12px', lineHeight: '18px', margin: 0 } },
                `当前模式：${currentName ?? '未记录'}。迁移会新建一个目标模式的会话，`
                + '把当前会话的上下文以官方会话引用带入；原会话保持原样。'),
              loadError === null
                ? null
                : h('p', { style: { color: C.error, fontSize: '12px', lineHeight: '18px', margin: 0, whiteSpace: 'pre-wrap' } },
                  String(loadError)),
              presets === null
                ? h('p', { style: { color: C.label2, fontSize: '12px', lineHeight: '18px', margin: 0 } }, '正在读取模式清单…')
                : options.length === 0
                  ? h('p', { style: { color: C.label2, fontSize: '12px', lineHeight: '18px', margin: 0 } }, '没有其他可用的模式。')
                  : h(
                    'div',
                    { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
                    h('span', { style: { color: C.label2, fontSize: '12px', lineHeight: '18px' } }, '目标模式'),
                    ...options.map((preset) => {
                      const selected = preset.id === target;
                      const broken = typeof preset.broken === 'string' && preset.broken !== '';
                      const label = typeof preset.name === 'string' && preset.name !== '' ? preset.name : preset.id;
                      return h('button', {
                        key: preset.id,
                        type: 'button',
                        disabled: busy || broken,
                        onClick: () => {
                          if (broken) return;
                          setTarget(preset.id);
                        },
                        style: Object.assign({}, MIGRATE_OPTION, {
                          border: `1px solid ${selected ? C.brand : C.border}`,
                          cursor: broken || busy ? 'default' : 'pointer',
                          opacity: broken ? 0.55 : 1,
                        }),
                      },
                      h('span', { style: { alignItems: 'center', display: 'flex', gap: '6px' } },
                        h('span', { style: { color: selected ? C.brand : C.label2, fontSize: '10px' } }, selected ? '●' : '○'),
                        h('span', { style: { color: C.label1, fontSize: '13px', fontWeight: 500, lineHeight: '18px' } }, label),
                        h('span', { style: { color: C.label2, fontSize: '11px' } }, preset.id)),
                      typeof preset.description === 'string' && preset.description !== ''
                        ? h('span', { style: { color: C.label2, fontSize: '11px', lineHeight: '16px' } }, preset.description)
                        : null,
                      broken
                        ? h('span', { style: { color: C.error, fontSize: '11px', lineHeight: '16px' } }, `不可用：${preset.broken}`)
                        : null);
                    }),
                  ),
              h('p', { style: { color: C.label2, fontSize: '11px', lineHeight: '16px', margin: 0 } },
                '缓存口径：新会话第一条消息是全新前缀，这一次不会命中旧会话的缓存；快照只插入一次，'
                + '从第二条消息起前缀稳定，缓存正常命中。'),
              error === null
                ? null
                : h('p', { style: { color: C.error, fontSize: '12px', lineHeight: '18px', margin: 0, whiteSpace: 'pre-wrap' } }, error),
              h(
                'div',
                { style: { display: 'flex', gap: '8px', justifyContent: 'flex-end' } },
                h('button', {
                  type: 'button',
                  onClick: close,
                  disabled: busy,
                  style: {
                    background: 'transparent',
                    border: `1px solid ${C.border2}`,
                    borderRadius: '6px',
                    color: C.label1,
                    cursor: busy ? 'default' : 'pointer',
                    font: 'inherit',
                    fontSize: '13px',
                    lineHeight: '20px',
                    padding: '4px 12px',
                  },
                }, '取消'),
                h('button', {
                  type: 'button',
                  onClick: submit,
                  disabled: busy || target === '',
                  style: {
                    background: C.brand,
                    border: `1px solid ${C.brand}`,
                    borderRadius: '6px',
                    color: C.base,
                    cursor: busy || target === '' ? 'default' : 'pointer',
                    font: 'inherit',
                    fontSize: '13px',
                    fontWeight: 500,
                    lineHeight: '20px',
                    opacity: target === '' ? 0.6 : 1,
                    padding: '4px 14px',
                  },
                }, busy ? '迁移中…' : '开始迁移'),
              ),
            ),
          )
          : null,
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        // Header role pill.
        guard('header', () => ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register(
          { name: 'conversation.session.header.utilities', id: 'team-role-badge', order: -10 },
          TeamBadge,
        )));

        // Sidebar row mark. Owner props are `{ sessionId }` only, so the component
        // reads the session list rather than a projection.
        guard('sidebar', () => ctx.slots.inject('sidebar.session.row.leading', () => ctx.slots.register(
          { name: 'sidebar.session.row.leading', id: 'team-role-mark', order: 0 },
          SidebarRoleMark,
        )));

        // 编队 panel footer. The shipped task board already holds id `agent-team` at
        // priority 0, and an equal-priority clash THROWS, so the takeover needs a
        // strictly lower priority: lowest renders, and a different priority shadows
        // instead of clashing.
        guard('footer', () => ctx.slots.inject('conversation.session.header.actions.subagent.footer',
          () => ctx.slots.register(
            { name: 'conversation.session.header.actions.subagent.footer', id: 'agent-team', order: 0, priority: -1 },
            TeamPanel,
          )));

        // `remote.agentTeams` is the only writer of the shared selection.
        guard('remote', () => ctx.inject(['remote', 'remote.agentTeams'], (scope) => {
          teamActions = {
            async setEnabled(sessionId, enabled) {
              try {
                const response = await scope.remote.agentTeams.setEnabled(sessionId, enabled);
                if (response === null || typeof response !== 'object') return null;
                return response.ok === false ? String(response.error?.message ?? '保存失败') : null;
              } catch (error) {
                return error instanceof Error ? error.message : String(error);
              }
            },
          };
        }));

        // Mode migration: client-owned Session create + one mention-bearing prompt.
        guard('migrate', () => ctx.inject(
          ['sessions', 'remote', 'remote.session', 'remote.agentPresets', 'uiWorkspace'],
          (scope) => {
            migrateActions = {
              /** Current preset roster; broken entries are kept so the UI can explain them. */
              async listPresets() {
                try {
                  const result = await scope.remote.agentPresets.list();
                  if (result === null || typeof result !== 'object') {
                    return { ok: false, error: '模式清单没有返回结果' };
                  }
                  if (result.ok === false) {
                    return { ok: false, error: String(result.error?.message ?? '读取模式清单失败') };
                  }
                  const presets = Array.isArray(result.value?.presets) ? result.value.presets : [];
                  return { ok: true, presets };
                } catch (error) {
                  return { ok: false, error: error instanceof Error ? error.message : String(error) };
                }
              },
              /**
               * Create the target-preset Session, send the one mention-bearing
               * prompt, name it, and open it. Throws nothing: a partial outcome
               * names the Session that already exists.
               */
              async start(request) {
                let sessionId;
                try {
                  sessionId = await scope.sessions.create({
                    ...(typeof request.cwd === 'string' && request.cwd !== '' ? { cwd: request.cwd } : {}),
                    agentPreset: request.targetPreset,
                  });
                } catch (error) {
                  return {
                    ok: false,
                    error: `新建会话失败：${error instanceof Error ? error.message : String(error)}`,
                  };
                }
                const text = `@[原会话](${encodeSessionUri(request.sourceSessionId)})\n\n`
                  + '（上面是迁移前的会话快照，请接着它继续。）';
                try {
                  const sent = await scope.remote.session.prompt({
                    requestId: promptRequestId(),
                    sessionId,
                    mode: 'queue',
                    content: [{ type: 'text', text }],
                    ...(typeof request.timeZone === 'string' && request.timeZone !== ''
                      ? { clientTimeZone: request.timeZone }
                      : {}),
                  });
                  if (sent === null || typeof sent !== 'object' || sent.ok === false) {
                    return {
                      ok: false,
                      created: sessionId,
                      error: `新会话已建好（${sessionId}），但首条消息没有发出去：`
                        + String(sent?.error?.message ?? '未知错误'),
                    };
                  }
                } catch (error) {
                  return {
                    ok: false,
                    created: sessionId,
                    error: `新会话已建好（${sessionId}），但首条消息没有发出去：`
                      + (error instanceof Error ? error.message : String(error)),
                  };
                }
                try {
                  const title = `迁移 · ${String(request.sourceTitle ?? '').slice(0, 60)}`;
                  await scope.remote.session.rename({ sessionId, title });
                } catch {
                  // A cosmetic title failure must not undo a successful migration.
                }
                try {
                  scope.uiWorkspace.openSession(sessionId);
                } catch {
                  // The row is in the sidebar either way; navigation is a convenience.
                }
                return { ok: true, sessionId };
              },
            };
          },
        ));

        // Header entry point: beside the title, next to the official preset label.
        guard('migrate-slot', () => ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register(
          { name: 'conversation.session.header.actions', id: 'team-migrate', order: 20 },
          MigrateButton,
        )));

        // Same cell id as the shipped entry, strictly lower priority: this shadows it.
        guard('model-options', () => ctx.slots.inject('conversation.input.model.options', () => ctx.slots.register(
          { name: 'conversation.input.model.options', id: 'agent-team', order: 0, priority: -1 },
          TeamMenuOption,
        )));
      },
    };
  },
});

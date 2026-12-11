# Agent 编队 UI

把「谁是指挥、谁在干活」画到 DSH 的四个位置上，接管模型菜单底部的**智能体团队**入口，并在会话标题栏加一个「迁移」入口换模式。

## 五个位置

| 槽位 | 单元 id | 效果 |
|---|---|---|
| `conversation.session.header.utilities` | `team-role-badge` | 标题栏右侧：`主管 · N 人` / `成员` / `未编队` |
| `sidebar.session.row.leading` | `team-role-mark` | 侧边栏会话行前 16px：`主` / `员` 小方块 |
| `conversation.input.model.options` | `agent-team` | 顶替官方开关：开关 + 人数 + 任务统计 + 花名册 |
| `conversation.session.header.actions.subagent.footer` | `agent-team` | 顶替官方任务板：成员名册 + 任务板 |
| `conversation.session.header.actions` | `team-migrate` | 标题旁「迁移」：新建目标模式的会话并带入当前上下文 |

Host 半部分是空实现：不注册服务、不动任何工具 schema、不参与模型请求。

## 数据从哪来（这段曾经错得很离谱）

`dsh-agent-team@0.2.2-rc.5` 的 `teamProjectionSchema`：

```
agentTeam = { enabled: boolean, tasks: TeamTaskView[], failure?: string }
```

**没有 `members`。** 成员在另一个投影 `subagentCatalog`：

```
subagentCatalog = [{ id, createdAt, mode: 'continuable'|'one-shot'|'external'|'unknown', name?, label? }]
```

第一版按 `{ members: [...] }` 写的，于是徽标永远不渲染、菜单永远掉进兜底文案 ——
而那时编队其实**是开着的**。两处都不报错，只有截图能看出来。

**侧边栏拿不到 `useProjection`**（ownerProps 只有 `{ sessionId }`）。成员判断走
`useSessions`：

```js
state.byId[id].projectionValues.agentTeam        // 列表行的 summary
  ?? state.projectionsBySession[id].values.agentTeam   // 完整值存储（push 帧）
```

`SessionListEntry.projectionValues` 是除 `SessionProjectionSummaryExcluded` 外的**所有**
投影键，所以 `agentTeam` 在内；但只读 summary 时实测什么也画不出来，**必须带上面的兜底**。

角色判定：`origin === 'subagent'` → 成员；否则 `agentTeam.enabled === true` → 主管；否则未编队。

## 顶替官方格子的硬规矩

`SlotCore.register` 对**同 id + 同 priority** 的注册**直接抛异常**（`lib/index.js` 第 1294-1297 行），
不是静默覆盖；而 `apply` 里抛一个异常会把本插件**已经注册的所有单元全部回滚**。

这就是"四个位置一起消失"的原因：footer 那个单元忘了改 priority，撞上官方那条，一抛全没。

两条规矩：

1. **顶替必须降 priority**：`priority: -1`（lowest renders，不同优先级才算 shadowing）。
2. **每个注册各包一层 try/catch**，失败时数量会显示在标题栏（`⚠ 编队注册失败 N 处`），
   而不是安静地什么都不出现。

## 主题变量只有 14 个

`Theme.listTokens` 报告的封闭集合：`bg-base`、`bg-layer-1`、`bg-layer-2`、`bg-overlay`、
`border-l1`、`border-l2`、`brand-primary`、`label-primary`、`label-secondary`、
`state-{error,idle,success,warn}-primary`、`specific-sidebar-fill`。

第一版自造了 `label-tertiary`、`bg-layer-4`、`border-secondary`、`static-neutral-0`。
未知自定义属性让**整条声明失效**，结果是「主管」变成纯白药丸 + 白底白字。

## 模式迁移（0.3.0）

内核在会话首轮之后锁死 agent preset（`agentPresets.select` 抛 `agent-preset/locked`），fork 又会继承源 preset。所以「同一个会话里换模式」做不到，官方路线是**新建目标模式的会话 + 官方会话引用**：

1. 点标题栏「迁移」，选一个目标模式（`remote.agentPresets.list()`，`broken` 的置灰并显示原因）。
2. 客户端 `ctx.sessions.create({ cwd, agentPreset })` 建新会话（cwd 取自源会话）。
3. 发**一条**用户消息：`@[原会话](dsh-session:<base64url id>)` + 一句「接着它继续」。官方 `dsh-session-reference` 的 pre-step 只解析 `source.kind === 'user'` 的直接消息，把 mention 改写成可读 `@原会话`，并插入一条有界的 `runtime-context` 快照；后续轮次不会再解析/重插。
4. 重命名新会话为 `迁移 · 原标题`，并用 `ctx.uiWorkspace.openSession()` 打开它。原会话完全不动。

**缓存口径**（写在弹窗里，不糊弄）：新会话第一条消息是全新前缀，这一次不会命中旧会话的缓存，这是迁移的必然成本；从第二条消息起快照位置固定、只追加，前缀稳定，KV cache 正常命中。不要承诺首轮复用源缓存。

**边界**：子代理会话和不含任何消息的空会话不显示按钮；`rename` / `openSession` 失败不回滚迁移（行已在侧边栏）；新会话建好但首条消息被拒时，错误里会带上新会话 id，不会假装成功。

## 安装与迭代

```
plugin_manager  action: install_bundle  target: D:/DSH插件/dsh-team-ui
```

客户端插件不必重启 Host：改完 `client.js` 在窗口里按 `Ctrl+R` 重新加载渲染进程。
验证用 `dsh-screenshot` 插件的 `screenshot`。

## 已验证（截图为准）

- ✅ 标题栏 `主管 · 1 人`（派一个子代理后从 0 变 1）
- ✅ 模型菜单：`启用智能体团队协作 41 人` + 开关，开关能写 `team/mode`
- ✅ 编队面板 footer：`编队 · 1 名成员` + `○ roster-probe 可续` + `还没有共享任务`
- ✅ 侧边栏 `主` 标记：给一个空闲会话打开编队后，它的行前面出现 `主`（测完已关回）
- ✅ 模式迁移（0.3.0，2026-12-12）：源会话「记住数字42」→ 标题栏「迁移」→ 选 `minimal` →「开始迁移」→ 自动新建并打开「迁移 · 记住数字42」（极简模式），首条消息渲染为「引用会话 · 原会话」快照卡片，模型回答「已接续原会话…」；用量第 1 轮 `36.5K tok · 缓存命中 0%`，第 2 轮后 `73K tok · 缓存命中 50%`。截图 `_shots/team-ui-migrate-modal-2026-12-12.png`、`_shots/team-ui-migrate-result-2026-12-12.png`。

## 已知限制

- **侧边栏标记只在会话行"空闲"时显示**。槽位契约写明：行有更高优先级状态
  （待交互、新消息、正在运行）时，这个 16px 位置让给状态点，本单元不挂载。
  所以正在跑的会话看不到 `主`，这是宿主的规则，不是本插件的 bug。
- 归档行的这个位置恒为空白（同样由宿主决定）。
- 文案内联中文，未接 Client locale 服务。
- `编队 · N 名成员` 的成员数来自 `subagentCatalog`，含一次性子代理；它回答"派出过谁"，
  不回答"谁还活着"（活着由 `byId[id].running` 决定，面板里用 ●/○ 表示）。

## 房间归属在界面上的四处体现

`dsh-agent-org` 建的房间（leader + 一级代理）不是原生概念，所以房间归属由四处一起表达：

| 位置 | 内容 |
|---|---|
| 会话标题 | `[房间] ★ 名字`（`create_room` 用 session-title 服务写的） |
| 标题栏徽标 | `房间 xxx ★`（本插件解析标题前缀渲染） |
| 侧边栏行首 | 一条 3px 色条，**同一房间同一颜色**（色相由房间 id 散列，见下） |
| `list_rooms` | 权威列表：房间、成员、sessionId、路由、leader、live 状态 |

### 为什么侧边栏工作是"一房一行 + 色条"而不是"房间下挂成员"

房间工作区现在**默认不建**（`dsh-agent-org` 的 `groupRooms` 默认 false），下面这条实测结论就是原因：

1. Host 侧记账是**对的**：`workspaceRegistry.list()` 里房间工作区 `sessionIds.length === 2`，
   重启后仍然是 2；成员的 header `cwd` 也确实是房间根。
2. 客户端快照也是**对的**：`useWorkspaces` 探针打出 `ws=31 | lab21:2 lab20·impl:2`；
   `useSessions.byId` 里这些 id 全在（`list=545`）；既不在 `archivedSessionIds` 也不在
   `pinnedSessionIds`。
3. 但侧边栏的**工作区导航行不列出插件创建的会话** —— 展开是空的，点选该工作区也不展开
   它的会话；同样的会话在「未分组」里正常显示。

所以问题不在记账、不在会话列表、不在归档，而在侧边栏「工作区 → 会话」这一层，插件侧没有
接口可以修。`create_room` 里那套 `attachSession` 保留着（Host 记账正确、对其它消费者有意义），
但 UI 上的房间识别靠标题前缀 + 色条。

### 色条为什么用散列色相

房间 id 是连续的（`lab16`、`lab17`…），普通滚动哈希只会让色相相差 1°，肉眼完全分不开。
所以色相取 `(hash * 137) % 360`。`[lab11] 子甲` 和 `[lab11] 子乙` 因此是同一条绿色，
lab10 紫、lab9 橙、lab8 紫…… 同一房间的会话无论被分到哪个桶，颜色一致。

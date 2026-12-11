# 插件体检 (dsh-plugin-doctor)

DSH 官方版本更新很快，插件作者跟不上：插件声明的内核接口变了、它依赖的包不在盘上了，界面却只是"某个功能悄悄不工作了"。
这个 bundle 在**每次 DSH 启动时**把每个已装插件**声明的**要求与**实际安装的**东西对一遍，给出四种结论之一，并把问题数量画在左侧栏「插件」入口上。

## 判定的四态

| status | 含义 | 触发条件 |
|---|---|---|
| `ok` | 声明的要求都满足 | 没有违反项 |
| `needs-update` | peer 版本漂移 | 声明了 `peerDependencies`，但实际装的版本不在范围内 |
| `incompatible` | 内核不认这个 DSH | 声明了 `engines.dsh`，但运行中的 DSH 版本不在范围内 |
| `dependency-missing` | 声明的依赖不在 | 必需的 peer 没装，或插件登记了但磁盘上找不到 |

同一个插件有多个违反项时按严重度取一个：`incompatible` > `dependency-missing` > `needs-update`；
每一项的原因都写进 `detail`（中文，含实际版本号），不会只给结论。

**问题数只统计"实际加载"的插件**：profile 的 `dsh.profile.bundles` + 它 `cordis.patch.yml` 里 `insert` 的行。
只是装在 `dependencies` 里、没有被任何 bundle 拉起的包仍然会列出来（`kind: dependency`），但不计入问题数——
用不到的东西坏了，不该在「插件」入口上报警。

**明确的保守之处**（都是刻意的，见 `index.js` 注释）：

- 没声明 `engines.dsh` / `peerDependencies` 的插件，报 `ok`，不做猜测。
- `peerDependenciesMeta.<name>.optional === true` 的 peer 缺失**不算问题**：这类 peer（例如被打进前端的
  `dsh-client-ui-primitives`、宿主自带的 React）本来就不在磁盘上。
- 运行中的 DSH 版本是预发布版（如 `0.2.2-rc.5`），因此"不带预发布后缀的**包含性**上下界"会覆盖同号预发布：
  `^0.2.0`、`>=0.2.1` 都会接受 `0.2.2-rc.5`；反之**排他性**上界不会：`<0.3.0` 不接受 `0.3.0-rc.1`。
  否则每个插件都会被误判成 `incompatible`。
- 无法当作版本范围解析的声明（`file:`、`link:`、`npm:`、`latest` 等）一律视为满足。
- 被禁用（`disabled: true`）的插件仍然列出，但不计入问题数。
- 找不到 profile（或存在多个 profile 却无法确定当前是哪个）时**不会**拿别的 profile 顶替，
  也不会报"全部正常"：工具会直接报错，页面红点位置显示"未取得结果"。

## DSH 版本从哪来

Host 进程里**没有** `DSH_INSTALL_DIR`（那是 DSH 给 shell 用的），所以按顺序探测安装目录：

1. `process.resourcesPath` → `<resources>/app.asar/dsh`、`<resources>/app/dsh`、`<resources>/app.asar`；
2. `process.execPath` 同级的 `resources/` 目录（Electron 与 CLI 两种进程都能兜底）；
3. `DSH_INSTALL_DIR`（若存在，可以指向安装根，也可以直接指向内核包 `@deepseek-ai/dsh`）。

版本取 `<安装根>/node_modules/@deepseek-ai/dsh/package.json`（内核包），取不到再退到安装根自己的
`package.json`，并把**实际用到的来源**写进报告的 `dshVersionFrom`。

## 依赖怎么解析

按顺序：profile 里显式的 `link:` / `file:` 声明（链接目录本身才是真相）→ 插件自己的 `node_modules` →
profile 的 `node_modules`（pnpm 链接在这里）→ 运行中安装的 `node_modules`（`@deepseek-ai/dsh-base`、
`@deepseek-ai/dsh-web-app`、`@deepseek-ai/cordis` 等内核包都在这）。
所以本地 `link:` 插件、内核包、`dsh-context` 这类 npm 插件都能解析，而不是误报缺失。
插件的 peer 同样先看它自己的 `node_modules`：`link:` 检出的插件自带一份依赖时，用的一定是那一份。

profile 的选择也是显式的：`DSH_PROFILE_DIR` → `DSH_PROFILE` 指定的 profile → 唯一存在的 profile。
两者都没有、又存在多个 profile 时视为无法确定，按上一节"找不到 profile"处理。

## 两个出口，一个结果

- **工具 `plugin_health`**（模型侧）：返回 `dshVersion` / `dshVersionFrom` / `installRoot` / `profileDir` /
  `scannedAt` / `problems` / `entries[]`；`refresh: true` 重新扫描，`onlyProblems: true` 只看有问题的。
  启动时扫描一次并缓存；`plugin-manager/changed`、`app-boot/config-reload` 会自动重扫。
  读不到 profile 时直接报错，不给"0 个问题"的假结论。
- **页面红点**（用户侧）：Host 通过 `webserver/index-inject` 把结果注入成页面全局
  `globalThis.__DSH_PLUGIN_DOCTOR__`（`{ v, dshVersion, problems, scannedAt, error?, entries }`），
  Client 半读到就画红点。不注册 Host Remote、不轮询、不加订阅：一页一次快照。
  没有可用快照（Host 半未激活、扫描失败、payload 版本不认识）时只画图标，悬停提示"未取得结果"，
  **不会**显示"全部正常"。

## 红点占的是哪个槽位

`cordis_inspect_query`（`provider=Slots`, `method=listSubTree`, `root=sidebar.panellist`）查到的实况：
左侧栏「插件」入口就是 `sidebar.panellist` 这个列表槽位里 **id 为 `plugins`** 的格子
（由 `dsh-client-ui-plugin-manager` 注册，组件 `PluginsPanelIcon`）。

因此客户端注册为：

```js
ctx.slots.register({
  name: 'sidebar.panellist',
  id: 'plugins',      // 同一个格子
  order: 0,
  priority: -1,       // 同一 id、更低优先级 = 覆盖该格子（priority 相同会抛错）
  label: () => t('panel'),
}, PanelIcon)
```

侧栏仍然拥有按钮、点击导航和无障碍名，被替换的只是格子里画的图标：原样重绘官方
`plugin-pinwheel-outline` 图标（16×16、线宽 1），有问题的数量 > 0 时在右上角加一个红色数字（>99 显示 `99+`）。
读不到注入数据（Host 半未激活、页面里没有该全局、版本号不认识）时只画图标，不留空位、不报错。

## 验证

```powershell
# 一条命令：node --check 两个半区 + 三个自测（semver / 整轮扫描 / 红点渲染）
pwsh -File test/selfcheck.ps1

# 只有 Windows PowerShell 5.1，或本机执行策略禁止运行脚本时：
powershell -NoProfile -ExecutionPolicy Bypass -File test/selfcheck.ps1
```

脚本自己找 node（优先 `%DSH_HOME%\dsh-runtimes\*\dependencies\node\bin\node.exe`，其次 PATH），
全部通过时打印 `SELF-CHECK PASSED` 并以 0 退出，任一失败以 1 退出。

单独跑：

```powershell
node test/semver-selftest.mjs   # 版本范围解析（含空格比较符、部分版本、预发布上下界）
node test/scan-selftest.mjs     # 造一套假安装 + 假 profile，覆盖四态、link:、可选 peer、禁用、insert 行
node test/client-selftest.mjs   # 用 loader/React 桩渲染侧栏格子，检查红点出现/消失与文案
node test/host-selftest.mjs     # 工具的 JSON Schema 子集、返回值形状、页面 payload、自动重扫
```

真机确认两个出口（`_dev/` 里有两个干跑脚本，用真实 profile + 从 `app.asar` 镜像出的安装清单）：

```powershell
node _dev/real-scan.mjs        # 当前 profile：每个插件的真实判定
node _dev/demo-profile.mjs     # 同一批真实插件 + 3 个一次性夹具：四态与问题数（红点=3）
```

宿主里则：

1. 在会话里调用 `plugin_health`（可加 `{"refresh": true}`），看报告里的 `dshVersion` 与各插件 status。
2. 页面按 Ctrl+R 重载后看左侧栏「插件」图标：有问题时右上角红点带数字，数量 = `problems`
   （= 已加载、启用且非 ok 的插件数）。当前 profile 全部正常时红点为 0（不显示），这是预期结果；
   想看到红点，可临时装一个声明了过期 peer 的插件（`_dev/badge-fixture/` 就是这样一个一次性夹具，
   装完刷新应显示「1」，验证后卸掉）。

## 限制（本期不做）

- **不**拉取新版本代码、**不**自动适配：本插件只"体检"，修复仍由人或后续版本做。
- 红点数量来自**启动时**（以及插件集变化时）的扫描快照；不刷新页面不会因为调用工具而更新。
- profile 的 `cordis.patch.yml` 用行扫描器读取，识别 `insert` 行与 `disabled: true`（
  两种键顺序都可以，行尾 `# 注释` 会被去掉）；`!!js` 表达式、行内 flow 写法等读不懂的写法
  最多是少列一个插件，不会把插件判错。
- 只判定**声明**过的要求；插件没声明 `engines.dsh` / `peerDependencies` 时无法判断它是否真的还能用。

## 文件

| 文件 | 作用 |
|---|---|
| `index.js` | Host 半：扫描、`plugin_health` 工具、页面注入 |
| `client.js` | Client 半：左侧栏「插件」格子的红点 |
| `cordis.patch.yml` | bundle 层：插入 Host 行 `plugin-doctor` |
| `locale/*.json` | 插件标题/描述（插件管理页与设置页读取） |
| `icon.svg` | 插件图标 |
| `test/` | 一条命令跑完的自检 |
| `_dev/` | 开发期侦察脚本与真机干跑（不参与运行，可删） |

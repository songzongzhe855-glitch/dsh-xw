# dsh-xw-screen

**屏幕批处理（screen_batch）**：把「要点哪里、输什么、哪里截图」一次性写成 plan，交给程序连续执行，最后把关键截图一起还给模型。

## 为什么

普通的电脑操作循环是「看一眼 → 想一下 → 点一下 → 再看一眼」，每个动作都要一次模型调用。简单、重复性的界面任务（填表单、连续点若干个相同按钮、翻页截图、等界面加载完再点）因此又慢又贵。

`screen_batch` 把循环倒过来：模型只规划一次，程序执行全部步骤，并把每个 `snapshot` 点的截图作为图片附件随同一个工具结果返回。一次调用完成一串动作。

## 用法（模型侧）

```json
{
  "steps": [
    { "action": "click", "pid": 1234, "windowId": 5678, "x": 320, "y": 210 },
    { "action": "type", "text": "hello" },
    { "action": "hotkey", "keys": ["ctrl", "s"] },
    { "action": "wait", "ms": 800 },
    { "action": "snapshot", "label": "保存后的界面", "pid": 1234, "windowId": 5678 }
  ]
}
```

- 动作：`click` / `double_click` / `right_click` / `type` / `key` / `hotkey` / `scroll` / `wait` / `snapshot` / `focus` / `launch`。
- 坐标：给 `pid` + `windowId` 时是窗口内坐标；都不给时是屏幕坐标。也可以传上一份快照的 `element_token` 代替坐标。
- `snapshot` 不传 `pid`/`windowId` 就是整屏截图；每批最多 4 张，随结果一次性返回。
- 一次最多 40 步；`wait` 最长 15 秒；失败默认停在第一个失败步，`stopOnError: false` 会跑完再汇总。
- 整批执行期间本进程持有桌面租约，其他会话的屏幕批处理会排队，不会互相插队改画面。

## 安装

```bash
dsh plugin add dsh-xw-screen
```

或在 **插件 → 添加插件** 里填 `dsh-xw-screen`。

## 边界

- plan 是一次性脚本：执行过程中不会重新理解画面。需要「看了再决定」的分支，仍应使用普通 Computer-Use 工具分步执行。
- 截图只证明画面，不证明业务成功；关键结果仍需模型自己核对。
- 与 `dsh-xw-plugins` 的桌面仲裁器是两个独立租约：同时安装时，`screen_batch` 自己的批处理锁生效，但批内单步调用不经过 `dsh-xw-plugins` 的 arbiter。希望统一排队时，只安装其中一个。

## 许可

MIT

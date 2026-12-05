# dsh-xw-usage

每个 agent 的 token 与上下文缓存账目，直接来自各 Session 自己的日志。

## 它解决什么

官方 DeepSeek 账户的上下文缓存按内容前缀命中，不按凭据分账；同一个请求的
`prompt_cache_hit_tokens` / `prompt_cache_miss_tokens` 落在发起请求的那个 Session 日志里。
所以「各自有缓存」不可能靠凭据拆出来，但「各自缓存账目分开可查」可以——本插件就是读这些日志、
按 Session 求和，让这件事可核对而不是靠断言。

## 工具

| 工具 | 作用 |
| --- | --- |
| `usage_report` | 按房间或按 session id 列出每个 agent 的请求数、未命中输入、命中输入与命中率 |

参数：`room`（房间 id，取 `dsh-xw-agents` 写的房间索引）或 `sessions`（显式 session id 数组）。

## 安装

推荐随群包一次装齐：

```bash
dsh plugin add dsh-xw-agents
```

只想要账目工具也可以单独安装本包。它不拥有 agent、不拥有 session，可随时重载而不打扰正在运行的工作。

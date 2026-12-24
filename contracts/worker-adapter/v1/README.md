# worker-adapter/1 引擎适配器

[CLI 桥](../../../cli-bridge/host.mjs)在启动时加载适配器。接入前先确定引擎只读取会话、只执行任务，还是两者都支持。参见 [Devin](../../../cli-bridge/adapters/devin/adapter.mjs) 与 [OpenCode](../../../cli-bridge/adapters/opencode/adapter.mjs)。

## 能力类型

| kind | 含义 | 生命周期 | 例子 |
|---|---|---|---|
| `spawn` | 驱动一个可执行 CLI 跑任务 | 托管条目 → spawn 子进程 → 事件回流 | claude / codex / pi / gemini |
| `store` | 只读消费一个本地数据源，不 spawn | 桥进程本体即全部，无子进程 | devin（Devin 桌面会话库） |

`store` 必须满足：零 vendor 可执行依赖（目标 CLI 没装也能跑）、`/engines`
返回**一行只读 scope 行**而非空表——`availability:'AVAILABLE'`（使 scope 可授，
否则无 launchScope 的后端连 `/history` 都被设备授权拦下）配合
`available:false` + `reasonCode:'ENGINE_READ_ONLY'` + 全 false 能力表
（不上任务目标选择器）；对任务提交回 `ENGINE_READ_ONLY`（409）。
旁支提问/接管导入由**调用方选择的某个 spawn 引擎**执行——`store` 自己不答题。

## 安装与加载

```
adapters/<id>/
  adapter.mjs         # ESM 默认导出适配器对象或对象数组
  README.md           # vendor 数据结构说明、版本覆盖范围（可选）
```

放置位置（装载器扫描两处）：

- 内置：`<bridge-dir>/adapters/<id>/`——安装包内为
  `components/cli-bridge/adapters/<id>/`，随桥分发
- 用户/第三方：`<workers-root>/adapters/<id>/`——即托管桥 `--state` 目录的
  同级 `adapters/`（托管安装下为 `<state-root>\agents\adapters\`）

第三方适配器以当前用户权限执行，只安装可信代码。重启桥后检查 `identity.adapterProblems`。适配器导入失败时，桥会继续尝试装载其余目录。

| 字段 | 约定 |
|---|---|
| `manifest` | 使用唯一的 `id`、`displayName` 和 `kind`（`spawn`、`store` 或 `both`）。目录名和 ID 需匹配 `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`。 |
| `manifest.detect` | 可用 `process` 描述进程匹配规则，`binCandidates` 提供额外可执行文件候选。 |
| `supported(ctx)` | 可选的格式检查。`ctx` 提供 `home`、`platform`、`exists` 和只读 `openSqlite`。支持时返回 `true`，不支持时返回原因。 |
| `spawn` | 提供 `bin`、构造参数的 `argv(instruction, sessionId, task, ctx)` 和处理输出的 `onEvent(row, task, addMessage)`。 |
| `store` | 提供 `sessions(options)`、`transcript(id)` 与 `row(id)`，分别读取会话列表、消息与单条会话元数据。 |

数据库存在但格式无法识别时应返回明确的原因。`supported` 检查失败会记入 `identity.adapterProblems`，访问不受支持的会话库时返回 HTTP 409 和 `UNSUPPORTED_VERSION`。

## worker-local/1 路由

| 路由 | spawn | store | 说明 |
|---|---|---|---|
| `GET /local/v1/identity` | ✔ | ✔ | 桥身份 |
| `GET /local/v1/engines` | 1 项 | 1 行只读 scope 行 | `available:false` 使其不出现在任务选择器中；空表会让会话失去授权入口 |
| `GET /local/v1/projects` | ✔ | ✔ | |
| `GET /local/v1/history?engine=` | 本引擎 | 当前只读引擎 | 分页/搜索游标语义不变 |
| `GET /local/v1/history/sessions/{id}?engine=` | ✔ | ✔ | transcript；`SESSION_NOT_FOUND`/`LOCAL_SOURCE_UNAVAILABLE` |
| `POST /local/v1/history/questions` | ✔ | ✔（delegate） | store 收到的 question 含 `engine=` 目标 spawn 引擎 |
| `POST /local/v1/tasks` | ✔ | **`ENGINE_READ_ONLY`** | adoptSessionId+adoptEngine 仍可用（导入目标在 spawn 侧） |

## 宿主职责

- 启动进程前检查会话目录。目录已删除时，`spawnCwd` 依次尝试项目目录和用户主目录。
- 同一引擎的旁支提问和接管续跑优先复用注册时解析出的可执行路径。跨引擎调用才需要另外查找目标引擎。

# Mac 共享 Codex Desktop 会话

仅适用于安装在 /Applications/ChatGPT.app 的 Mac 桌面版。普通启动保持原有路径。共享模式需要桌面版支持 CODEX_APP_SERVER_WS_URL，内置 Codex 支持 Unix WebSocket、thread/queue/list、thread/resume、turn/start 和 thread/compact/start。该桌面配置入口可能随版本变化。

## 启用与回退

使用含本目录的新版 Link 和 Worker。手机会话、主机会话沿用已有授权与请求格式。等待桌面工作结束并正常退出 ChatGPT，再从本目录运行以下命令。源码环境首次运行需要 npm ci，Mac 完整安装包已经包含依赖和 Node。

```sh
npm ci --omit=dev --ignore-scripts --no-audit --no-fund
node launch.mjs
```

在完整 Mac 包的 Contents/Resources 目录可直接执行以下命令。

```sh
./node adapters/codex-desktop/shared/launch.mjs
```

保持启动进程运行。启动器发现已有桌面时拒绝启动。启动器只为新桌面进程设置连接地址，不写全局配置。使用同一个 macOS 用户和默认 Codex 主目录。Worker 和启动器必须能看到相同的会话文件与套接字。

回退时等待任务完成，正常退出共享桌面，再从原应用图标启动。也可以在启动 Worker 时设置 AGENT_LINK_CODEX_SHARED=0 强制使用旧路径。旧路径遇到桌面写锁仍可能拒绝切换模型或压缩。服务异常断开后先核对原会话，未确认的操作不会经另一条连接自动重发。

## 执行边界

- 新建会话仍使用独立进程。续聊时空闲原会话用一次 turn/start 传入显式选择的模型和强度，图片及消息 ID 随原请求传递。执行中只能按已确认相同的设置排队。
- 共享入口按会话协调写请求。压缩前检查队列和状态，恢复订阅后再查一次。必须空闲且队列为空，待审批、待输入、执行中或状态不明均拒绝。只有同一轮次出现 contextCompaction 完成项和成功完成事件，才算成功。
- 共享入口只协调经此入口的写操作。其他直接连接原生服务或直接修改会话存储的工具不受该协调机制约束。
- 桌面通过带随机路径的回环 WebSocket 连接，Worker 走用户私有目录内的 Unix 套接字。不要记录或转发桌面连接地址。客户端不自动代答审批。停止仅定位自己的轮次或排队项。
- 此模式需单独验收登录、审批、桌面插件和电脑操作。不要用隔离实验中的沙箱或 GPU 参数启动日常桌面。

## 回归

在本目录完成依赖安装后运行以下命令。共享测试只在 Mac 上执行，使用临时目录和模拟服务。

```sh
node --test ../../../test/codex-shared.test.mjs ../../../test/compact.test.mjs ../../../test/codex-desktop-receipt.test.mjs
```

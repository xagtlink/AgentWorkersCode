# AgentWorkersCode

把一个已有提交的 Git 项目交给本机的编程 Agent，提交任务、跟踪执行、查看文件差异和测试结果。按下方 Pi 示例操作，只需要终端和一个可用的模型服务。

**本仓负责执行任务。** [AgentDesktopCode](https://github.com/xagtlink/AgentDesktopCode) 提供 Sage Code 桌面工作台、Web 管理台和 Agent Link 设备网关。桌面用户可以[从 Sage Code 开始](https://github.com/xagtlink/AgentDesktopCode#sage-code)，让工作台自动启动 Pi，省去手动管理服务的步骤。

| 选择 | 适合的场景 | 运行方式 |
|---|---|---|
| [Sage Pi](#quickstart) | 从命令行完成第一个任务，或为 Sage Code 提供执行服务 | Node.js 运行内置 Pi SDK，任务使用独立 Git 副本 |
| [Codex 原生宿主](#codex) | 通过 Worker API 使用固定版本的 Codex app-server | Rust 宿主管理独立的 app-server 进程 |
| [CLI 桥](#cli-bridge) | 已经装好并登录第三方 CLI，希望从 Agent Link 操作它 | 在绑定的工作目录中调用已有 CLI，读写范围取决于引擎与授权 |

<details>
<summary>English quick start</summary>

This repository runs coding tasks. The [desktop repository](https://github.com/xagtlink/AgentDesktopCode) is optional. To try the embedded Pi SDK, use Git and Node.js 24.x (24.18 or newer). Follow the [build](#quickstart) and platform-specific launch commands below. Use a separate test repository with at least one commit. Configure `MODEL_BASE_URL` (Chat Completions API base), `MODEL_NAME`, `MODEL_API_KEY` and a separate random `WORKER_LOCAL_TOKEN` of at least 24 characters.

Initialize once, then leave the host running. In a second terminal, use the same control token and set `SAGE_PI_URL` to the printed loopback URL. Use [the task CLI](#first-task) to start, check and review a task by ID. Tasks start from the committed HEAD. Model requests may incur charges. For a restart, reuse the same state and omit initialization.

</details>

<a id="quickstart"></a>
## 快速开始 · 用 Pi 运行一个任务

准备一台 Windows x64 电脑或配备 Apple 芯片的 Mac、Git、**Node.js 24.x（至少 24.18）** 和 npm。Pi 无需全局安装、独立 Pi CLI、Java、Rust 或桌面客户端。

### 1. 安装依赖并编译

```sh
git clone https://github.com/xagtlink/AgentWorkersCode.git
cd AgentWorkersCode
npm --prefix pi ci
npm --prefix pi run build
```

后续命令都从 `AgentWorkersCode` 根目录执行。编译生成 `pi/dist/host/main.js`（宿主）和 `pi/dist/host/task-cli.js`（命令行客户端）。保留 `pi/node_modules/` 供运行时使用。

**还没有模型密钥？** 先运行离线合同测试，确认本机可以创建并查询测试任务。测试使用内置夹具，不调用外部模型。

```sh
node --test contract/local-contract.test.mjs
```

### 2. 准备模型和测试项目

选择一个不含敏感数据、至少有一次提交的本地 Git 仓库。下文用 `demo` 作为项目别名。Pi 从 `HEAD` 建立独立副本，未提交的改动不会带入。把 Worker 状态目录放在项目之外，里面会保存任务账本、会话和工作副本。

| 环境变量 | 用途 |
|---|---|
| `MODEL_BASE_URL` | 支持工具调用的 Chat Completions 兼容 API 基址，通常以 `/v1` 结尾，省略 `/chat/completions` |
| `MODEL_NAME` | 服务提供的模型 ID。仅在未设置时兼容 `MODEL_DEFAULT_MODEL` |
| `MODEL_API_KEY` | 模型服务密钥，仅宿主需要 |
| `WORKER_LOCAL_TOKEN` | 宿主和客户端共用的本机访问令牌。单独生成至少 24 个字符的随机值，保存至自己的凭据管理器 |

通过环境变量提供配置。下列命令适用于首次交互输入，已注入变量时可跳过。OpenCode Go 还要求设置 `LLM_HEADER_x_opencode_session`。不要将密钥写入项目、启动参数或日志。

<details>
<summary>Windows PowerShell 输入配置</summary>

```powershell
$env:MODEL_BASE_URL = Read-Host 'API base URL'
$env:MODEL_NAME = Read-Host 'Model ID'
$env:MODEL_API_KEY = [System.Net.NetworkCredential]::new('', (Read-Host 'API key' -AsSecureString)).Password
$env:WORKER_LOCAL_TOKEN = [System.Net.NetworkCredential]::new('', (Read-Host 'Worker token' -AsSecureString)).Password
```

</details>

<details>
<summary>macOS 输入配置（zsh 或 bash）</summary>

```sh
printf 'API base URL > '
read -r MODEL_BASE_URL
printf 'Model ID > '
read -r MODEL_NAME
printf 'API key > '
read -rs MODEL_API_KEY
printf '\nWorker token > '
read -rs WORKER_LOCAL_TOKEN
printf '\n'
export MODEL_BASE_URL MODEL_NAME MODEL_API_KEY WORKER_LOCAL_TOKEN
```

</details>

### 3. 在终端 A 启动宿主

首次启动会把 `demo` 绑定到指定项目。把示例路径换成你自己的 Git 根目录。保留当前窗口，看到 `LOCAL_TASK_READY` 后记下输出中的 `url`。端口冲突时可改为 `0` 让系统分配空闲端口。

> 启动器默认允许本机网关发现 Pi。运行期间会在用户目录的 `.agent-gateway/workers.d/` 下写入含本机令牌的连接文件，请勿共享。若要禁用网关发现，可直接使用 [Pi 宿主](pi/README.md)，给 `serve` 命令加上 `--discovery standalone`。

**Windows PowerShell**

```powershell
.\Run-NativeWorker.ps1 -Engine pi -State "$HOME\.agent-workers\pi-demo" -Port 18731 `
  -Initialize -Project "C:\src\my-project" -ProjectId demo
```

**macOS**

```sh
./Run-NativeWorker.sh --engine pi --state "$HOME/.agent-workers/pi-demo" --port 18731 \
  --initialize --project "$HOME/src/my-project" --project-id demo
```

macOS 启动器默认使用 `macos-runner-v1`，由 [命令执行器](command-runner/README.md) 处理命令、构建和测试。宿主以当前用户权限运行，请使用可信项目。工作副本不能代替操作系统隔离。

<a id="first-task"></a>
### 4. 在终端 B 提交并查看任务

在另一个终端回到 `AgentWorkersCode` 根目录，设置**同一个** `WORKER_LOCAL_TOKEN` 和宿主打印的回环地址。这个终端无需模型密钥。

**Windows PowerShell**

```powershell
$env:WORKER_LOCAL_TOKEN = [System.Net.NetworkCredential]::new('', (Read-Host 'Worker token' -AsSecureString)).Password
$env:SAGE_PI_URL = 'http://127.0.0.1:18731'
```

**macOS**

```sh
printf 'Worker token > '
read -rs WORKER_LOCAL_TOKEN
printf '\n'
export WORKER_LOCAL_TOKEN
export SAGE_PI_URL='http://127.0.0.1:18731'
```

先验证连接。下面的请求只读取宿主身份，成功时输出 `storeId`，不会调用模型。

```sh
node --input-type=module -e "
const url = new URL('/local/v1/identity', process.env.SAGE_PI_URL)
const local = url.protocol === 'http:' && url.hostname === '127.0.0.1'
if (local === false) throw Error('Expected loopback URL')
const headers = { Authorization: 'Bearer ' + process.env.WORKER_LOCAL_TOKEN }
const response = await fetch(url, { headers, redirect: 'error' })
if (response.ok === false) throw Error('HTTP ' + response.status)
console.log((await response.json()).storeId)
"
```

以下命令会向配置的模型服务发送请求，可能产生费用。先运行一次 `start`，记下返回的 `taskId` 和 `storeId`。

```sh
node pi/dist/host/task-cli.js start --project demo --prompt "阅读 README，说明如何运行测试。不要修改文件。" --json
```

用实际的 `taskId` 替换下面的 `TASK_ID`。可重复运行 `status` 查看进度。任务完成后用 `review` 查看工作副本相对起点的差异和测试记录。只读任务可能没有文件差异。

```sh
node pi/dist/host/task-cli.js status --task TASK_ID
node pi/dist/host/task-cli.js review --task TASK_ID --json
```

`SUCCEEDED` 表示这一轮成功完成。若暂时显示 `UNKNOWN` 或网络中断，先按原任务 ID 查询，避免重复提交。做自动化时给每次新请求指定唯一的 `--request`，重试同一意图时保持原键和正文不变。

### 5. 在桌面继续，或重启宿主

- **在 Sage Code 中打开**。按[桌面指南](https://github.com/xagtlink/AgentDesktopCode#sage-code)编译工作台。在终端 B 保留 `SAGE_PI_URL` 和令牌，进入 `AgentDesktopCode/codeagent-desktop`，执行 `npm run start:pi -- --pi-task=TASK_ID --pi-store=STORE_ID`。两个 ID 均来自上面的 `start` 输出。
- **重启服务**。确认没有正在执行的任务后在终端 A 按 Ctrl+C。在相同的模型和令牌环境下，按平台执行下方命令。复用原状态目录，不再初始化。更换项目绑定或执行配置时使用新目录。

```powershell
.\Run-NativeWorker.ps1 -Engine pi -State "$HOME\.agent-workers\pi-demo" -Port 18731
```

```sh
./Run-NativeWorker.sh --engine pi --state "$HOME/.agent-workers/pi-demo" --port 18731
```

<a id="codex"></a>
## 可选 · Codex 原生宿主

使用 Rust、Cargo 和本机 C 编译工具链构建宿主。还需另行提供与 [codex.lock.json](codex/protocol/codex.lock.json) 匹配的 **Codex 原生可执行文件**。宿主会校验版本、文件摘要和协议，避免传入 npm 启动脚本或不同版本的全局 CLI。模型服务需支持 Responses API。

- **Windows x64**。按 [Codex 构建说明](codex/README.md) 准备 Rust GNU 和 LLVM-MinGW，在仓库根目录执行 `.\codex\scripts\build.ps1 -Profile Release -LlvmMingwHome "C:\tools\llvm-mingw"`。
- **macOS arm64**。执行 `./codex/scripts/build.sh --release`，生成 `codex/target/release/codex-native-worker`。默认命令执行配置还需要 Node 24.x。

沿用前面的宿主环境变量，给 Codex 单独的状态目录和端口。替换示例路径后，按平台选择一条初始化命令。

```powershell
.\Run-NativeWorker.ps1 -Engine codex -State "$HOME\.agent-workers\codex-demo" -Port 18732 `
  -Initialize -Project "C:\src\my-project" -ProjectId demo -CodexExecutable "C:\tools\codex.exe"
```

```sh
./Run-NativeWorker.sh --engine codex --state "$HOME/.agent-workers/codex-demo" --port 18732 \
  --initialize --project "$HOME/src/my-project" --project-id demo --codex-executable /absolute/path/to/codex
```

启动后通过 [Worker API](contracts/worker-host/v1/README.md) 接入。上文的 `task-cli.js` 和 `SAGE_PI_URL` 专用于 Pi。后续启动保留引擎、状态和端口，省略初始化参数。若宿主二进制在其他目录，用 `-CodexHostExecutable` 或 `--codex-host-executable` 指定。

<a id="cli-bridge"></a>
## 可选 · 接入已有 CLI

如果只想从 Agent Link 管理已有 CLI，在电脑上安装并登录目标 CLI，将两个仓库并排检出，按 [Agent Link 打包说明](https://github.com/xagtlink/AgentDesktopCode#agent-link) 构建。Link 会从本仓读取 `cli-bridge/host.mjs` 和适配器，无需编译 Pi 或 Rust 宿主。

自行调试 CLI 桥时，先设置 `WORKER_LOCAL_TOKEN`，再从本仓根目录运行下面的命令。示例要求本机已安装 Claude CLI，桥会在指定目录中启动它。请使用独立测试项目，保留工具审批。

```sh
node cli-bridge/host.mjs serve --engine claude --state "$HOME/.agent-workers/claude-demo" --port 4397 --project "$HOME/src/my-project" --project-id demo
```

Claude CLI 和 Claude Desktop 默认保留审批。明确设置开放任务权限或 `--skip-permissions on` 会改变执行权限。开发新适配器前请阅读 [CLI 桥接契约](contracts/worker-adapter/v1/README.md)。

## 故障排查与开发

| 现象 | 建议 |
|---|---|
| 找不到 `dist/host/main.js` | 在本仓根目录重新执行 `npm --prefix pi ci` 和 `npm --prefix pi run build` |
| 连接失败或 HTTP 401 | 核对 `LOCAL_TASK_READY` 的地址、端口、两个终端的令牌和对应状态目录 |
| `PROJECT_NOT_REGISTERED` 或 `PROJECT_ALIAS_ALREADY_BOUND` | 核对 `--project` 使用的别名和首次初始化时的绑定。保留已有账本 |
| `ENGINE_VERSION_UNQUALIFIED` 或 `ENGINE_BINARY_CHANGED` | 核对 Codex 锁文件中的平台与原生二进制。不要跳过校验 |

[Pi 详细说明](pi/README.md) · [合同测试](contract/README.md) · [备份与恢复](RELEASE.md) · [开发与测试](AGENTS.md) · [安全报告](SECURITY.md)

默认使用 [MIT 许可证](LICENSE)。`codex/` 使用 [Apache-2.0](codex/LICENSE)。第三方组件保留各自的许可与声明。

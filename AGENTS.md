# AgentWorkersCode 工作约定

本仓是 [xagtlink/AgentWorkersCode](https://github.com/xagtlink/AgentWorkersCode) 的公开执行端。先确认任务走内置宿主、外部 CLI 还是桌面适配器。网关、客户端和安装包见 [AgentDesktopCode 工作约定](https://github.com/xagtlink/AgentDesktopCode/blob/main/AGENTS.md)。跨仓改动分别提交，记录两端实际验证的版本。

## 执行路径

- `Run-NativeWorker.sh` 和 `Run-NativeWorker.ps1` 负责初始化和启动。首次初始化使用已提交的 Git 工程和独立状态目录。后续复用原目录，不覆盖绑定，不在真实任务目录做重置测试。
- `pi/src/host/` 是内置 Pi 宿主，标识以 `pi/src/engine-id.ts` 的 `sage-pi` 为准。`pi/src/wire/` 接入企业任务，外部 Pi 默认 `pi`，显式指定的引擎优先。`codex/` 是 Rust 宿主，保留可执行文件、版本和协议快照校验。普通任务不回退到旧 Java 包装器。
- `cli-bridge/host.mjs` 包装已安装的 CLI，`cli-bridge/adapters/` 处理各桌面端差异。`command-runner/` 负责受控命令执行。更改权限时分别验证命令行参数、身份响应、审批事件和实际执行结果。没有显式授权时不得跳过工具审批，审批通道失效也不能自动放权。
- 改 `worker-local/1` 或 `worker-host/1` 时，从身份和预检追到任务创建、观察、停止、恢复和产物读取。保留原 `requestKey` 的幂等查询、存储身份和任务归属。兼容已安装网关与既有任务，不能只修改测试期待值。

## 凭据与数据

- 启动进程继承 `WORKER_LOCAL_TOKEN`、`MODEL_BASE_URL`、`MODEL_NAME`、`MODEL_API_KEY`。`MODEL_DEFAULT_MODEL` 仅兼容旧配置。缺少绑定时报告未配置，不默认连接或回退到官方模型端点，不自动执行本机脚本。
- 令牌、任务目录、账本、模型对话和文件授权都留在仓外。审计只记录必要元数据，不能包含原始命令、正文、输出或密钥。本地宿主以当前用户权限运行，工作区限制不能替代操作系统隔离。

## 按改动范围验证

使用 Node 24.18 以上的 24.x。先用隔离 HOME 和临时 Git 工程跑离线测试。真实模型、供应商 CLI 或现有任务需要单独授权。

- Pi 在 `pi/` 执行 `npm ci` 和 `npm test`。回仓库根执行 `node --test contract/local-contract.test.mjs`，默认跑内置 Pi。Codex 的同套验证需要单独提供二进制和隔离状态，见 [合同说明](contract/README.md)。
- Rust 在 `codex/` 执行 `cargo test --locked`。改动引擎绑定时核对固定版本与 schema，记录真实 app-server 的验证范围。
- 桥接测试先在 `cli-bridge/adapters/terminal/` 与 `cli-bridge/adapters/codex-desktop/shared/` 各执行 `npm ci`。回根执行 `node --test cli-bridge/test/*.test.mjs cli-bridge/turn-status.test.mjs command-runner/test/runner.test.mjs test/*.test.mjs`。改动打包内容时用同一提交联测桌面网关。
- 许可按 [README](README.md) 和各组件声明保留，分发时核对第三方声明。保留依赖锁和已有数据的升级、恢复测试。

## 提交和合入

- 仓库归 `xagtlink`。日常维护使用协作者 `wuzhangf`，维护者提交用 `git -c user.name=wuzf -c user.email=wuzhangf@gmail.com commit`，不改全局配置，不附 AI 署名。外部贡献者使用自己的身份。
- 先核对 Git 根、`origin`、当前改动和工作树。以最新 `origin/main` 为基线，只推本次的 `feature/*`、`fix/*` 或 `hotfix/*`。保留未合并工作，不向历史备份推送，不镜像旧分支。
- `main` 是唯一长期分支。所有账号（包括所有者）都走 PR，等 GitHub Actions 的 Gitleaks `scan` 通过。禁止直推、强推、删除主干。合后核对提交已进入远端主干、没有其他工作树占用，再清理任务分支。
- 提交前检查暂存差异，推送前运行 `gitleaks git . --log-opts=HEAD --config .gitleaks.toml --redact=100`。只为逐条核实的历史误报保留精确指纹。发现真凭据按 [安全报告](SECURITY.md) 处理。
- PR 写清受影响的入口、协议兼容性、实测命令、跳过项和回退方法。公开仓只维护源码与通用构建。合并不会发布官方安装包，禁止加入签名、分发凭据或官方发布任务。

# AgentWorkersCode 工作约定

## AI 开发与交付

- 本仓唯一开发远端为 `origin`（[GitHub · xagtlink/AgentWorkersCode](https://github.com/xagtlink/AgentWorkersCode)）。`main` 是唯一长期开发主干。先核对 Git 根、推送地址、工作树及未提交内容，获取最新 `origin/main`。并行任务用独立工作树，不覆盖他人修改。
- 用户委托开发且未另限范围时，AI 负责实现、测试、提交、合并、推送及清理本次分支。仅咨询、评审或明确只做本地修改时遵守该范围。按任务从最新主干建立 `feature/*`、`fix/*` 或 `hotfix/*` 短期分支。跨仓分别提交并验证生产者和消费者。
- 只暂存本次文件，审查暂存差异，运行相关测试和构建。维护者提交用 `git -c user.name=wuzf -c user.email=wuzhangf@gmail.com commit`，不改全局配置，不附 AI 署名。外部贡献者使用自己的身份。
- 仓库由 `xagtlink` 持有，日常使用 `wuzhangf` 协作者身份。只向 `origin` 推送本次同名任务分支，由 AI 创建面向 `main` 的 PR，等待 Gitleaks `scan` 和所有必需检查通过后按保护规则合入。所有账号均禁止直推、强推或删除主干。历史备份只读，禁止镜像旧引用或合入旧历史。
- 检查失败、冲突或权限不足时先排查，无法安全继续时保留工作并说明阻塞。核对远端主干已包含提交或 PR 合并结果，且无工作树占用后，只清理本次已合入的本地和远端任务分支。保留未合并工作、恢复引用和发布标签。交付时报告提交、测试、未验证项和实际发布状态。
- 代码合入与安装包发布分开。公开仓不放私有源码、运维入口、签名或分发凭据。

本仓是 [xagtlink/AgentWorkersCode](https://github.com/xagtlink/AgentWorkersCode) 的公开执行端。先确认任务走内置宿主、外部 CLI 还是桌面适配器。网关、客户端和安装包见 [AgentDesktopCode 工作约定](https://github.com/xagtlink/AgentDesktopCode/blob/main/AGENTS.md)。跨仓改动分别提交，记录两端实际验证的版本。

## 执行路径

- `Run-NativeWorker.sh` 和 `Run-NativeWorker.ps1` 负责初始化和启动。首次初始化使用已提交的 Git 工程和独立状态目录。后续复用原目录，不覆盖绑定，不在真实任务目录做重置测试。
- `pi/src/host/` 是内置 Pi 宿主，标识以 `pi/src/engine-id.ts` 的 `sage-pi` 为准。`pi/src/wire/` 接入企业任务，外部 Pi 默认 `pi`，显式指定的引擎优先。`codex/` 是 Rust 宿主，保留可执行文件、版本和协议快照校验。普通任务不回退到旧 Java 包装器。
- `cli-bridge/host.mjs` 包装已安装的 CLI，`cli-bridge/adapters/` 处理各桌面端差异。`command-runner/` 负责受控命令执行。更改权限时分别验证命令行参数、身份响应、审批事件和实际执行结果。没有显式授权时不得跳过工具审批，审批通道失效也不能自动放权。
- 改 `worker-local/1` 或 `worker-host/1` 时，从身份和预检追到任务创建、观察、停止、恢复和产物读取。保留原 `requestKey` 的幂等查询、存储身份和任务归属。兼容已安装网关与既有任务，不能只修改测试期待值。

## 凭据与数据

- 启动进程继承 `WORKER_LOCAL_TOKEN`、`MODEL_BASE_URL`、`MODEL_NAME`、`MODEL_API_KEY`。`MODEL_DEFAULT_MODEL` 仅兼容旧配置。缺少绑定时报告未配置，不默认连接或回退到官方模型端点，不自动执行本机脚本。
- 令牌、任务目录、账本、模型对话和文件授权都留在仓外。审计只记录必要元数据，不能包含原始命令、正文、输出或密钥。本地宿主以当前用户权限运行，工作区限制不能替代操作系统隔离。

## 应急测试与正式修复

- 服务器所有者明确授权应急测试后，AI 可在授权范围内直接连接相关 VPS 排障，无需先申请发布或重复确认。仓库访问权本身不授予服务器访问权。
- 核对目标和运行基线，先观察，再按需临时修改测试代码或配置。确保改动可撤销，保护在用数据，保留现有鉴权与审批。测试不切换版本，不改发布记录。正常发布可覆盖临时改动。结束后撤销临时改动并复测，避免覆盖并发变更。
- 正式修复按本仓流程提交、测试并通过 PR 合入，发布另走正常流程。只公开脱敏后的最小复现，主机信息、凭据和现场记录留在仓外。

## 按改动范围验证

使用 Node 24.18 以上的 24.x。先用隔离 HOME 和临时 Git 工程跑离线测试。真实模型、供应商 CLI 或现有任务需要单独授权。

- Pi 在 `pi/` 执行 `npm ci` 和 `npm test`。回仓库根执行 `node --test contract/local-contract.test.mjs`，默认跑内置 Pi。Codex 的同套验证需要单独提供二进制和隔离状态，见 [合同说明](contract/README.md)。
- Rust 在 `codex/` 执行 `cargo test --locked`。改动引擎绑定时核对固定版本与 schema，记录真实 app-server 的验证范围。
- 桥接测试先在 `cli-bridge/adapters/terminal/` 与 `cli-bridge/adapters/codex-desktop/shared/` 各执行 `npm ci`。回根执行 `node --test cli-bridge/test/*.test.mjs cli-bridge/turn-status.test.mjs command-runner/test/runner.test.mjs test/*.test.mjs`。改动打包内容时用同一提交联测桌面网关。
- 许可按 [README](README.md) 和各组件声明保留，分发时核对第三方声明。保留依赖锁和已有数据的升级、恢复测试。

## 公开合入检查

- 设计讨论、原型、分期计划、交接和历史运行结果归独立文档仓。用户指南、示例、公开协议、测试夹具和宿主返回的 `evidenceRef` 文件留在本仓。拆分混合文档前先核对代码、打包和测试引用，公开说明保持可独立使用。

- 提交前检查暂存差异，推送前运行 `gitleaks git . --log-opts=HEAD --config .gitleaks.toml --redact=100`。只为逐条核实的历史误报保留精确指纹。发现真凭据按 [安全报告](SECURITY.md) 处理。
- PR 写清受影响的入口、协议兼容性、实测命令、跳过项和回退方法。公开仓只维护源码与通用构建。合并不会发布官方安装包，禁止加入签名、分发凭据或官方发布任务。

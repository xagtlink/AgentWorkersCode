# AgentWorkersCode — 工作约定

- 提交统一署名 `wuzf`，邮箱 `wuzhangf@gmail.com`（`git -c user.name=wuzf -c user.email=wuzhangf@gmail.com`）；不用中文名、不用 devin 等工具名、不用 `wuzf@主机名` 这类衍生形式，不附 AI attribution trailer；不改全局 git config。

## 分支和合入

- `main` 是唯一长期主干。日常用 `wuzhangf` 从最新 `origin/main` 建立短期 `feature/*`、`fix/*` 或 `hotfix/*` 分支。
- 所有账号（含仓库所有者）通过 PR 合入。必须通过 Gitleaks 的 `scan` 检查，不得直推、强推或删除 `main`。合入后核对远端主干和工作区再清理任务分支。
- 只推当前任务分支。旧备份分支不得合回或镜像推送。运行数据和凭据不得入库，历史例外须逐条复核并使用精确指纹。

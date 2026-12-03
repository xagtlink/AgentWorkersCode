# Sage Pi 的 AIO 浏览器

Pi Host 使用本机 Docker Linux 引擎。先在 Host 安装 Docker 并拉取 AIO Sandbox 1.11.0 的固定镜像。日常打开浏览器时复用该镜像。

```sh
docker pull ghcr.io/agent-infra/sandbox@sha256:6328d7fd2f0ff0b4c147c3d05b3df1ce331f4a482eb6e550ecd64ed1fcf906e7
```

在 Sage Code 的「浏览器」中选择「AIO Sandbox · 本机 Docker」，选择任务内含 `index.html` 的静态网页目录，例如 `dist`。目录支持 256 个静态文件、单文件 8 MiB、合计 16 MiB。Pi 将该版本复制到独立容器，目录摘要随操作回执保存。预览服务和镜像自带的 Chromium 共享容器的回环网络。选择「本机浏览器」时则输入运行中的本机开发服务地址。

容器分配 2 CPU、3 GiB 内存、512 个进程和 512 MiB 共享内存。浏览器以镜像配置的非 root 用户运行。容器网络为 `none`，宿主目录挂载和发布端口均为空。Host 通过 Docker exec 的标准输入输出连接 CDP，通过 Pi 现有授权连接传送画面和输入。接手与交回保留同一标签页。关闭桌面后，在共享有效期内可从同一 Host 重开查看；结束共享、任务取消或 30 分钟到期回收容器。Host 重启会按本地账本、store 和 surface 标签对账并回收旧实例。

此档运行离线网页快照。普通 Pi 工具仍按任务已有的执行策略运行。动态后端、联网依赖和独立云主机需要单独的执行环境。

`chromium-seccomp.json` 来自 Microsoft Playwright v1.64.0，沿用其 Apache-2.0 许可，SHA-256 为 `cc3e61cabda6bbc1e53e54d27ba4d55a9d3be829b6dd1a596f4a7b31b1cc7849`。该配置允许 Chromium 建立自身的命名空间。[上游文件](https://github.com/microsoft/playwright/blob/v1.64.0/utils/docker/seccomp_profile.json) · [Playwright Docker 文档](https://playwright.dev/docs/docker) · [AIO Sandbox](https://github.com/agent-infra/sandbox)

# 发布流程说明（维护者）

本仓库跟随上游 `zai-org/ZCode` 的 `main` 构建 ZCode 命令行版，通过 GitHub Release 分发。

## 当前发布策略

- **只发 GitHub Release 预览版（Pre-release）**：`pre` 通道，版本形如 `<上游版本>-pre.<N>`。
- **不发布正式版**：`release.config.json` 中 `release.allowStable=false`，`plan.mjs` 会拒绝 `stable` 通道。
- **不发布 npm 包**：发布配置中已移除 npm 发布通道，流水线中不存在 npm 发布步骤，不读取 `NPM_TOKEN`。
- 两个模式的快捷切换仍集中在 `release.config.json`（`release.defaultChannel` / `release.allowStable`）与 `workflow_dispatch` 的 `channel` 输入；在 `allowStable=false` 期间选择 `stable` 会直接失败。

## 通道

- `pre`（默认，定时任务、push main 与手动触发默认使用）：版本 `<上游版本>-pre.<N>`，tag `v<上游版本>-pre.<N>`，GitHub Release 勾选 prerelease 且不设为 latest。
- `stable`：仅保留切换入口；当前配置下禁止执行。

## 构建流程

1. **拉取上游源码**：`fetch-source.mjs` 下载指定 commit 的源码并保存源码快照。
2. **应用源码补丁**：`apply-patches.mjs` 顺序应用 `patches/upstream/*.patch`（补丁不命中/冲突立即失败）。
3. **构建 Windows runtime host**：在 Windows runner 上为 `win32-x64` / `win32-arm64` 构建 `zcode-runtime-host.exe`，作为构建产物传给打包 job。
4. **官方构建**：上游 `pnpm install --frozen-lockfile` → `build:sea:prepare` → `build:zcode`。
5. **组装 npm 兼容压缩包**：补齐 `@napi-rs/keyring`（包根 + agent）六平台绑定，放入 `tools/runtime-host/win32-{x64,arm64}/`，生成 `package/` 顶层结构的 `.tgz`（不经 `npm pack`）。
6. **静态验收**：结构、依赖闭包、根/agent keyring、runtime host PE、`package.json.files`、路径安全、sha256。
7. **隐私审计**：`verify-privacy.mjs` 扫描仓库与发布元数据，禁止本地绝对路径、凭据、个人邮箱等。

## 源码补丁

当前补丁位于 `patches/upstream/`：

| 补丁 | 内容 |
| --- | --- |
| `0001-keyring-runtime-deps.patch` | 将 `@napi-rs/keyring` 纳入上游运行时依赖收集 |
| `0002-windows-runtime-support.patch` | Windows runtime-host 打包与解析、启动器传入实现路径、Windows 控制台 UTF-8 代码页切换 |
| `0003-standalone-web-host-identity.patch` | standalone Web 的 host 身份统一（项目目录/创建/工作区身份）与“不在项目中工作”支持 |
| `0004-windows-cmake-generator.patch` | Windows runner 上自动选择 Visual Studio 17/18 CMake 生成器 |

## 验收门禁（任何一步失败即停止，不创建/不更新 Release）

每个平台（`ubuntu-24.04`、`ubuntu-24.04-arm`、`macos-15`、`macos-15-intel`、`windows-2025`、`windows-11-arm`）均执行：

1. **静态验收**（`verify-static.mjs`）。
2. **运行时验收**（`verify-runtime.mjs`，解压后的包）：
   - `--version` / `--help` / `doctor`；
   - 从 `server/` 和 `agent/` 两个入口加载 `@napi-rs/keyring`；
   - 隔离环境启动 `zcode --web`（临时 HOME/数据目录 + 0600 凭据文件，不使用 `ZCODE_CREDENTIAL_SECRET` 环境变量）；
   - **协议级真实会话**（`protocol-checks.mjs`）：WebSocket RPC 读取目录、创建项目、创建会话并发送首条消息，使用本地 mock provider（假 API Key、仅 127.0.0.1），断言 mock 收到请求且会话行出现回复；
   - **UI 关键流程**（`ui-checks.mjs`，Playwright + 系统 Chrome/Edge）：创建项目 → 选择文件夹 → 信任 → 发送消息，断言无 host/目录错误与页面脚本错误；
   - Windows 额外在 CP936 控制台下运行 TUI，断言输出长度正常、无乱码/替换字符。
3. **npm 安装形态验收**（`verify-npm-install.mjs`）：本地 `npm install` `.tgz` 后重跑完整运行时验收。
4. **install.sh 验收**（`verify-install.mjs`）：`ubuntu-24.04` 与 `macos-15` 上执行安装脚本并验证。
5. **发布与下载回验**（`publish-release.mjs`）：创建/更新预览 Release，上传资产，从 GitHub 真实下载 `.tgz` 校验 sha256 并重跑运行时验收。
6. 失败时自动创建 issue 阻断发布；流水线结束后自动删除 `release-bundle` 与 runtime-host 临时 artifact。

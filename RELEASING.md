# 发布流程说明（维护者）

本仓库跟随上游 `zai-org/ZCode` 的 `main` 构建 ZCode 命令行版，通过 GitHub Release 分发。

## 当前发布策略

- **自动流水线只发 GitHub Release 预览版（Pre-release）**：`pre` 通道，版本形如 `<上游版本>-pre.<N>`。
- **自动流水线禁止正式版**：`release.config.json` 中 `release.allowStable=false`，`plan.mjs` 会拒绝 `stable` 通道。
- **自动流水线禁止 npm 发布**：流水线中不存在 `npm publish` 步骤，也不读取 `NPM_TOKEN`。
- 正式版只能由人工触发的 `release-stable.yml` 从已验收的 pre Release 晋升；该工作流会重新构建、重新跑完整验收，不会把 pre 资产改名转存。
- `release.config.json` 的 `previewOnly/allowStable` 保持安全默认值；`release-stable.yml` 不修改配置，只通过工作流内显式人工开关构建正式版。
- npm registry 发布不会自动执行；稳定版 GitHub Release 验证通过后，只能通过独立的 `publish-npm.yml` 人工触发，并使用受保护的 npm-publish Environment。
- CLI Web 与官方桌面版的功能差异见 [docs/cli-web-vs-desktop.md](docs/cli-web-vs-desktop.md)。这些是上游产品分层，不是本仓库补丁要补齐的目标。

## 通道

- `pre`（自动使用）：版本 `<上游版本>-pre.<N>`，tag `v<上游版本>-pre.<N>`，GitHub Release 勾选 prerelease、不设为 latest。
- 自动预发布成功后，`release.yml` 会在 `自动预览版已生成` Issue 中追加通知和人工检查清单；它不触发正式版。
- `stable`（只允许人工）：`release-stable.yml` 的 `workflow_dispatch`，要求输入来源 `pre_tag` 和确认词 `PROMOTE_TO_STABLE`。
- 正式版 workflow 会校验：
  - pre Release 必须是 prerelease；
  - 上游 commit 来自 pre Release 的机器可读元数据，并通过上游源码复验该 commit 对应的版本；
  - 当前源码补丁集的文件名和 sha256 必须与 pre Release 的 `latest.json` 完全一致；
  - pre 的 `latest.json` 资产、tarball/source sha256 与 Release 实际资产 digest 必须一致；
  - 目标正式 tag/Release 不存在；
  - 然后从同一上游 commit + 同一补丁集重新构建并跑全部平台验收。

## 构建流程

1. **拉取上游源码**：`fetch-source.mjs` 下载指定 commit 的源码并保存源码快照。
2. **应用源码补丁**：`apply-patches.mjs` 顺序应用 `patches/upstream/*.patch`（补丁不命中/冲突立即失败）。
3. **构建 Windows runtime host**：在 Windows runner 上为 `win32-x64` / `win32-arm64` 构建 `zcode-runtime-host.exe`，作为构建产物传给打包 job。
4. **官方构建**：上游 `pnpm install --frozen-lockfile` → `build:sea:prepare` → `build:zcode`。
5. **组装 npm 兼容压缩包**：补齐 `@napi-rs/keyring`（包根 + agent）六平台绑定，放入 `tools/runtime-host/win32-{x64,arm64}/`，生成 `package/` 顶层结构的 `.tgz`（不经 `npm pack`）。
6. **静态验收**：结构、依赖闭包、根/agent keyring、runtime host PE、`package.json.files`、路径安全、sha256。
7. **隐私审计**：`verify-privacy.mjs` 扫描仓库与发布元数据，禁止本地绝对路径、凭据、个人邮箱等。

## 正式版晋升（人工）

正式版不在任何 `schedule` / `push` 自动链路中。流程：

1. 从 `自动预览版已生成` Issue 或 Release 列表确认候选 pre tag。
2. 完成本机检查：
   - TUI 与 `zcode --web` 实际运行；
   - Windows / Linux / macOS 关键路径；
   - `docs/cli-web-vs-desktop.md` 中的能力差异是否仍成立；
   - Release 资产和 sha256。
3. 在 GitHub Actions 手动运行 `release-stable.yml`：
   - `pre_tag`：例如 `v4.2.0-pre.0`；
   - `confirmation`：必须精确输入 `PROMOTE_TO_STABLE`。
4. `stable-plan.mjs` 只读校验预发布元数据和补丁集；之后从同一上游 commit + 同一补丁集重新构建，并重新执行六平台运行验收与 Linux/macOS 安装验收。
5. `publish-stable` job 使用 `stable-release` Environment；建议在仓库设置中为该 Environment 配置 required reviewers，让真正的 GitHub Release 写入前再经过一次人工批准。
6. 正式 Release 的 `prerelease=false` 且作为 latest；`publish-release.mjs` 禁止覆盖已存在的正式 Release。

> 正式版构建如果发现补丁集与 pre 记录不一致，会直接失败。正确做法是重新生成并完整验收新的 pre 候选，而不是修改正式版补丁集后强行晋升。

## npm 发布（人工，最后一步）

npm registry 发布不在 `release.yml` / `release-stable.yml` 内，也不会在正式 Release 发布时自动触发。它由独立的 `publish-npm.yml` 人工触发。

### 一次性配置

在 GitHub 仓库设置中创建 `npm-publish` Environment：

- 配置 required reviewers，让真正执行 npm 发布前必须人工批准；
- 在 Environment Secrets 中配置 `NPM_TOKEN`；
- token 使用只具备目标包发布权限的 npm granular token，不要把 token 写进仓库或普通 repository secret；
- 确认 `zcode-npm` 包名已由对应 npm 账号或组织持有。

### 每次发布

正式 GitHub Release（`prerelease=false`）完成后：

1. 在 Actions 手动运行 `publish-npm.yml`；
2. 输入 `stable_tag`，例如 `v4.2.0`；
3. 输入确认词 `PUBLISH_TO_NPM`；
4. 在 `npm-publish` Environment 的 required reviewers 中批准；
5. 工作流会：
   - 从正式 GitHub Release 下载 tarball、`latest.json` 和 `sha256.txt`；
   - 校验 Release 是正式版、资产 digest、`sha256.txt`、包结构和版本；
   - 在 Linux 上重新运行下载包；
   - 先执行 `npm publish --dry-run`；
   - 再使用 Environment Secret `NPM_TOKEN` 执行 `npm publish --tag latest`。

整个过程不需要在本地执行 npm login 或 npm publish。

禁止把 `<上游版本>-pre.<N>` 直接作为 npm 正式版本发布。若 npm 发布后发现问题，优先使用 `npm deprecate` 说明问题并发布修复版本，不要依赖覆盖已发布版本。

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
6. 自动预发布成功后，在一个滚动 Issue `自动预览版已生成` 中追加版本、上游提交、运行记录和人工检查清单；该通知不触发正式版。
7. 失败时自动向失败汇总 Issue 追加记录；发布成功时清理 `release-bundle` 与 runtime-host 临时 artifact。失败时保留 `release-bundle` 供取证，由 GitHub artifact 保留期自动过期。

`release-stable.yml` 会执行同一组构建、静态验收、六平台运行验收和安装验收；唯一的区别是它从已经确认的 pre 来源重新构建，并在发布 job 上使用 `stable-release` Environment。

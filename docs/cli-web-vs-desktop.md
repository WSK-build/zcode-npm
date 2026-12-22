# CLI / `zcode --web` 与官方桌面版能力差异

本文说明本仓库构建的**命令行版（TUI / `zcode --web`）**与**官方桌面版 ZCode** 在功能上的差异，重点解释为什么 CLI Web 的设置页没有远程设备、数据同步、Worktrees、分享管理等功能。

> 本文是行为说明，不是功能承诺。上游源码变化后需要重新核对这些结论。
>
> 当前文档基于上游 `zai-org/ZCode` v4.2.0 源码检查；本仓库构建流程见 [RELEASING.md](../RELEASING.md)。

## 一句话结论

不是 CLI 构建时把桌面功能代码删掉了。大部分 UI、契约和部分服务仍在同一套上游源码里，只是官方通过 `isDesktop`、桌面 Host 专属服务、独立 Web 应用等方式做了产品分层：

- **共享 UI 存在，但 CLI Web 被桌面端条件隐藏**；
- **部分控制面只实现在 Electron Main / 桌面 Host，CLI Server 没有**；
- **个别功能被拆到独立 Web 应用，不属于本地 CLI Web**。

因此不能把 CLI Web 当成“少了几个按钮的桌面版”，它是**独立 Server 的浏览器入口**，不是完整的桌面控制中心。

## 两种运行形态

| 形态 | 入口 | 连接方式 |
| --- | --- | --- |
| 桌面版 | `packages/desktop/src/renderer/src/main.tsx` 的 Renderer | Electron Main / MessagePort Host，带 `isDesktop` |
| CLI Web | `packages/web/src/main.tsx` | `connectViaWebSocket()` 连接独立 `zcode --web` Server |

CLI Web 启动 `Root` 时没有传 `isDesktop`，并显式设置了：

- `preferDirectoryBrowser`
- `supportsEmbeddedBrowser={false}`
- `allowRemoteWorkspace={false}`
- 没有 `webRemoteControlWorkspaceSwitcher`

所以共享 UI 里所有以 `isDesktop` 为条件的入口，在 CLI Web 中都会关闭。

## 设置页为什么少了几项

设置页的区块定义仍是完整的共享配置：

`packages/ui/src/settings/settingsPageConfig.ts`

但有一组明确的桌面限定项：

```ts
const DESKTOP_ONLY_SETTINGS_SECTIONS = new Set<SettingsSectionId>([
  "remoteDevices",
  "dataSync",
  "shares",
  "worktrees",
]);
```

`isSettingsSectionAvailable(section, isDesktop)` 会在 Web 端返回 `false`。设置页导航还会再次调用这个判断；具体页面也有额外保护：

- `dataSync`：只有桌面端渲染 `DataSyncSection`
- `remoteDevices`：要求 `sharedSettings && isDesktop && sourceManagement`
- `worktrees`：要求 `activeSection === "worktrees" && isDesktop`
- `shares`：导航项被桌面限定过滤掉

所以这四项在 CLI Web 中看不到，首先是**上游官方的运行时产品分层**，不是本仓库打包时裁掉的。

## 各项功能的具体原因

| 功能 | 共享 UI | 后端/控制面 | CLI Web 结论 |
| --- | --- | --- | --- |
| 移动端远程控制 | 有 | Relay、配对、令牌和状态管理器在 Electron Main | 桌面控制端专属 |
| 远程设备管理 | 有 | `SourceServerManagementService` 只在桌面 Host 创建/注册 | CLI Server 不提供设备管理控制面 |
| 数据同步 | 有 | `DeviceSyncStateService`、扩展门面等只在桌面 Host 注册 | 桌面专属后端 |
| Worktrees 设置 | 有 | 共享 Server 库实际注册了 worktree 服务，但 CLI Web 客户端没有接入可选服务 | 最接近“只差接线”，但官方 UI 仍桌面限定 |
| 分享管理 | 有 | 共享服务有分享能力；管理页另有独立 Web 应用 | 本地 CLI 设置页不提供，属于独立产品面 |

### 移动端远程控制

手机端 Web UI 和共享组件在源码里存在，例如：

- `packages/ui/src/WebRemoteControlMobileShell.tsx`
- `packages/ui/src/web-remote-control/*`
- `packages/ui/src/WorkspaceWebRemoteControlTrigger.tsx`
- `packages/web/src/main.tsx` 的手机远控路由入口

但真正启动/停止远控、生成二维码、维护 Relay 会话和手机状态的 manager 在 Electron Main：

- `packages/desktop/src/main/webRemoteControlManager.ts`
- `packages/desktop/src/main/web-remote-relay/*`
- `packages/desktop/src/main/index.ts` 中创建 `webRemoteControlManager`

CLI Web 的 `createWebPlatform()` 明确拒绝启动远控：

```ts
startWebRemoteControl: () =>
  Promise.reject(new Error("Web remote control can only be started from desktop")),
getWebRemoteControlStatus: () =>
  Promise.resolve({ status: "idle" }),
```

位置：`packages/web/src/platform/index.ts`

UI 侧也有双重条件：

- 侧栏入口只在 `isDesktop` 时渲染
- 远控状态轮询只在 `webRemoteControlFeatureEnabled && isDesktop` 时启用

因此 CLI Web 没有“手机远控”入口，不是单一按钮开关问题。

### 远程设备管理

`SourceServerManagementPanel` 等设置组件在共享 UI 中存在，但 `SourceServerManagementService` 只在桌面 Host 中创建和注册：

- `packages/desktop/src/host/index.ts`：创建 `createSourceServerManagementService()`
- 同一文件：`services.register(ISourceServerManagementService, ...)`
- 桌面 Renderer 连接时显式请求 `sourceServerManagementService: true`

独立 CLI Server 的 `packages/services/src/node.ts` 没有注册这个服务。`connectViaWebSocket()` 也没有请求可选 capability；`RemoteServiceAccess` 只有在显式传入对应布尔项时才创建代理。

另外，CLI Web 的 `connectRemote` 当前直接返回“不支持”。

结论：**CLI Server 可以作为被连接的远程节点，但不是远程设备管理控制端。**

### 数据同步

官方文档明确规定数据同步页只在桌面端显示：

- `docs/remote/data-sync.md`

代码上：

- `IDeviceSyncStateService` 在桌面 Host 注册
- 数据同步还依赖扩展门面、Source 管理快照和 source-settings attachment
- 桌面 Renderer 显式请求 `deviceSyncStateService: true` 与 `extensionsService: true`
- CLI Web 没有这些桌面 Host 服务和 attachment 能力

结论：**数据同步是桌面 Host 专属工作流，不是 CLI Web 的隐藏页面。**

### Worktrees

Worktrees 是差异里最特殊的一项：

- 设置页 `WorktreesSettingsSection` 存在
- 共享 Server 的 `packages/services/src/node.ts` 实际注册了：
  - `IManagedWorktreeService`
  - `IManagedWorktreeInventoryService`
- 桌面 Renderer 显式请求 `managedWorktreeService: true` 与 `managedWorktreeInventoryService: true`
- CLI Web 的 `connectViaWebSocket()` 没有接入这些可选服务
- 设置页配置和渲染仍然把 `worktrees` 限定为桌面端
- 官方文档也写明设置页 Worktrees 只在桌面显示：`docs/git/worktree.md`

结论：**后端能力在共享库里基本存在，CLI Web 主要缺客户端接线和 UI 开放；这是最接近可补齐的一项，但当前官方并未开放。**

### 分享管理

分享服务本身存在：

- `IConversationShareService` 在共享服务集合中注册
- 独立 Server 也能提供分享相关 RPC

但设置页的分享管理是桌面限定，官方文档明确说明桌面端设置页与 Web 分享管理是两个入口：

- `docs/conversation-share-v1.md`：设置页分享管理只在桌面端显示
- Web 分享管理另有独立应用：`packages/web-share/src/main.tsx`

因此本地 `zcode --web` 的设置页不显示分享管理，不代表分享能力完全不存在；官方把管理页面拆到了桌面设置和独立 Web 分享站两个产品面。

## 哪些差异来自本仓库补丁

本仓库的 `patches/upstream/` 只处理运行和构建问题，例如：

- keyring 原生依赖收集；
- Windows runtime host 打包与 UTF-8 控制台；
- standalone Web 的 host identity、项目创建与“不在项目中工作”；
- Windows CMake 生成器选择。

这些补丁**不会也不应该**把桌面专属的远程控制、数据同步、远程设备管理或桌面窗口能力加进 CLI Web。

## 维护方式

本文引用的路径均来自上游 `zai-org/ZCode` 源码，不随本仓库 vendor；复核时应以上游对应 commit 为准。上游升级后至少复核以下内容：

1. `packages/web/src/main.tsx` 是否仍以非桌面方式启动 `Root`；
2. `packages/ui/src/settings/settingsPageConfig.ts` 的桌面限定列表是否变化；
3. `packages/client/src/websocket.ts` 是否开始暴露新的可选服务；
4. 桌面 Main/Host 是否新增了 CLI 也具备的同等控制面；
5. `packages/web-share` 是否被并入或替换；
6. 本仓库补丁是否改变了上述行为。

如果上述结论发生变化，应同时更新本文和 [RELEASING.md](../RELEASING.md)。

## English summary

The CLI package is built from the same upstream source tree as the desktop app, but `zcode --web` is a browser client for a standalone Source Server, not the Electron desktop Renderer.

Most desktop-only settings are present in the shared UI but are intentionally hidden in Web mode through `isDesktop` and a desktop-only settings list. Some features also require control-plane services that exist only in Electron Main or the desktop Host:

- **Mobile remote control:** UI exists; relay/pairing/state manager is desktop Main only.
- **Remote devices:** the Source Server management service is registered by the desktop Host only.
- **Data sync:** the device sync state and extension services are desktop Host capabilities.
- **Worktrees:** the shared server registers worktree services, but the CLI WebSocket client does not opt in and the settings UI is desktop-only.
- **Share management:** the desktop settings page is intentionally desktop-only; Web share management is a separate web application.

These are product/architecture boundaries in the upstream source, not missing files caused by this repository's build.

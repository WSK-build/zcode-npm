# zcode-npm

[English](README.en.md) | 简体中文

ZCode 命令行版的第三方非官方构建，与智谱 / Z.ai 无关。

上游 ZCode（<https://github.com/zai-org/ZCode>）只开源源码，不发布命令行版的安装包。本仓库跟随上游 main 自动构建命令行版，通过 GitHub Release 分发预览版。

## 包含内容

- 终端界面（TUI）
- Agent CLI
- 浏览器工作台（`zcode --web`）

不包含桌面客户端。

## 安装

从 GitHub Release 获取预览版：

```bash
curl -fsSL https://github.com/WSK-build/zcode-npm/releases/download/<tag>/install.sh | sh
zcode            # 终端界面
zcode --web      # 浏览器工作台
```

也可以从 Release 下载完整包 `zcode-npm-<版本>.tgz` 后本地安装：

```bash
npm i -g ./zcode-npm-<版本>.tgz
```

## 运行要求

- Node.js 24.14.0
- 登录凭据存放在系统钥匙串（macOS Keychain、Windows Credential Manager、Linux Secret Service）
- 没有钥匙串的环境（容器、headless 服务器）需设置 `ZCODE_CREDENTIAL_SECRET` 或 `ZCODE_CREDENTIAL_SECRET_FILE`
- 不支持 musl / Alpine

## 发布说明

- **自动流水线只构建和发布 GitHub Release 预览版**（`<上游版本>-pre.<N>`）。
- 正式版和 npm registry 发布不会由定时任务自动执行；正式版只能从人工确认并重新构建/验收的预览版晋升，npm 发布只能通过独立的 `publish-npm.yml` 人工触发。
- 自动流水线不会产生正式版或 npm registry 包；日常安装请使用 Release 预览版资产。
- Windows 包内已包含 `zcode-runtime-host.exe`（x64 与 arm64）并自动处理中文控制台 UTF-8 代码页。
- Web 端支持“不在项目中工作”与创建项目；构建时会应用 `patches/upstream/` 下的源码补丁，详见 [RELEASING.md](RELEASING.md)。

## 文档

- [CLI / `zcode --web` 与官方桌面版能力差异](docs/cli-web-vs-desktop.md)
- [维护者发布流程](RELEASING.md)

## 许可证

上游 ZCode 采用 Apache License 2.0，版权归其权利人所有。本包按该许可再分发，包内保留上游 `LICENSE` 与 `NOTICE.md`。"ZCode"、"Z.ai" 等名称仅作指称性使用。

本仓库的构建脚本同样按 Apache License 2.0 提供，见 [LICENSE](LICENSE) 与 [NOTICE.md](NOTICE.md)。

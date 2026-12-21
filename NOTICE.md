# NOTICE

[English](NOTICE.en.md) | 简体中文

## 上游声明

本项目构建并再分发的 ZCode 命令行版源自上游仓库 <https://github.com/zai-org/ZCode>，采用 Apache License 2.0。

按 Apache License 2.0 第 4 条的要求：

- npm 包内保留上游 `LICENSE` 原文；
- npm 包内保留上游 `NOTICE.md` 原文；
- npm 包内保留上游 `agent/THIRD-PARTY-NOTICES.md` 原文。

上游 `NOTICE.md` 对功能边界、权限、网络行为与风险有详细说明，适用于本项目分发的产物。使用前请阅读包内的 `NOTICE.md`。

## 本项目的改动

- 在构建产物中补入 `@napi-rs/keyring` 的六个平台原生绑定（`keyring-darwin-arm64`、`keyring-darwin-x64`、`keyring-linux-arm64-gnu`、`keyring-linux-x64-gnu`、`keyring-win32-arm64-msvc`、`keyring-win32-x64-msvc`），并同时放置到包根与 `agent/` 依赖目录。上游 node-bundle 发行包缺少这些文件，脱离源码仓库后无法加载系统钥匙串。
- 在构建前对上游源码应用 `patches/upstream/` 中的源码补丁：将 keyring 纳入运行时依赖收集、补齐 Windows runtime-host 的打包/解析与 UTF-8 控制台代码页切换、统一 standalone Web 的 host 身份并支持“不在项目中工作”。补丁清单随发布元数据公开。
- 在打包阶段重新组装运行时压缩包并放入 Windows runtime-host 二进制（`tools/runtime-host/win32-x64` 与 `win32-arm64`）。
- 不包含桌面客户端。

## 商标

Apache License 2.0 第 6 条不授予商标许可。"ZCode"、"Z.ai" 等名称与标识归其权利人所有。本项目与智谱 / Z.ai 无任何关联，未获其授权或背书，仅作指称性使用。

## 本仓库脚本

本仓库中的构建与发布脚本按 Apache License 2.0 提供，详见 [LICENSE](LICENSE)，版权归 zcode-npm contributors 所有。脚本按 "AS IS" 原样提供，不附带任何担保。

# NOTICE

English | [简体中文](NOTICE.md)

## Upstream notice

The ZCode command-line edition built and redistributed by this project originates from <https://github.com/zai-org/ZCode> and is licensed under Apache License 2.0.

Pursuant to section 4 of Apache License 2.0:

- the npm package keeps the upstream `LICENSE` verbatim;
- the npm package keeps the upstream `NOTICE.md` verbatim;
- the npm package keeps the upstream `agent/THIRD-PARTY-NOTICES.md` verbatim.

The upstream `NOTICE.md` describes feature boundaries, permissions, network behaviour and risks in detail, and applies to the artifacts distributed by this project. Read the `NOTICE.md` inside the package before use.

## Modifications by this project

- Adds the six platform native bindings of `@napi-rs/keyring` to the build output (`keyring-darwin-arm64`, `keyring-darwin-x64`, `keyring-linux-arm64-gnu`, `keyring-linux-x64-gnu`, `keyring-win32-arm64-msvc`, `keyring-win32-x64-msvc`), placed under both the package root and `agent/` dependency directories. The upstream node-bundle distribution omits them, so the OS keyring cannot be loaded outside the source repository.
- Applies source patches from `patches/upstream/` to the upstream source before building: adding keyring to runtime dependency collection, packaging/resolving the Windows runtime-host helper and switching Windows consoles to UTF-8, and aligning standalone Web host identity with support for working outside a project. The patch list is published with release metadata.
- Reassembles the runtime archive during packaging and includes Windows runtime-host binaries (`tools/runtime-host/win32-x64` and `win32-arm64`).
- No desktop client is included.

## Trademarks

Apache License 2.0 §6 grants no trademark license. Names and marks such as "ZCode" and "Z.ai" belong to their right holders. This project is not affiliated with, authorized by, or endorsed by Z.ai, and uses the names only for identification.

## Scripts in this repository

The build and release scripts in this repository are provided under Apache License 2.0; see [LICENSE](LICENSE). Copyright belongs to the zcode-npm contributors. The scripts are provided "AS IS", without warranty of any kind.

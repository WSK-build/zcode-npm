# zcode-npm

English | [简体中文](README.md)

Unofficial third-party build of the ZCode command-line edition. Not affiliated with Z.ai.

Upstream ZCode (<https://github.com/zai-org/ZCode>) is open-sourced as source code only and does not publish an installer for its command-line edition. This repository follows upstream main, builds the command-line edition automatically, and distributes pre-release builds through GitHub Releases.

## What's included

- Terminal UI (TUI)
- Agent CLI
- Browser workbench (`zcode --web`)

No desktop client.

## Install

From GitHub Releases (pre-release):

```bash
curl -fsSL https://github.com/WSK-build/zcode-npm/releases/download/<tag>/install.sh | sh
zcode            # terminal UI
zcode --web      # browser workbench
```

Alternatively, download `zcode-npm-<version>.tgz` from a Release and install it locally:

```bash
npm i -g ./zcode-npm-<version>.tgz
```

## Requirements

- Node.js 24.14.0
- Login credentials are stored in the OS keyring (macOS Keychain, Windows Credential Manager, Linux Secret Service)
- On machines without a keyring (containers, headless servers), set `ZCODE_CREDENTIAL_SECRET` or `ZCODE_CREDENTIAL_SECRET_FILE`
- musl / Alpine is not supported

## Release policy

- Automated runs only build and publish **GitHub Release pre-releases** (`<upstream version>-pre.<N>`).
- Stable releases and npm registry publishing are never automatic. A stable release must be rebuilt and verified from a human-approved pre-release with the same upstream commit and source-patch set; npm publishing is only available through the separate manually triggered `publish-npm.yml` workflow.
- Automated workflows never produce stable releases or npm registry packages; install from a pre-release Release asset for normal use.
- Windows packages include `zcode-runtime-host.exe` (x64 and arm64) and automatically switch Chinese consoles to UTF-8.
- The Web UI supports both working outside a project and creating projects; source patches under `patches/upstream/` are applied during builds. See [RELEASING.md](RELEASING.md).

## Documentation

- [CLI / `zcode --web` vs. the official desktop app](docs/cli-web-vs-desktop.md) (Chinese with English summary)
- [Maintainer release process](RELEASING.md)

## License

Upstream ZCode is licensed under Apache License 2.0; copyright belongs to its right holders. This build redistributes under that license and keeps the upstream `LICENSE` and `NOTICE.md`. Names such as "ZCode" and "Z.ai" are used only for identification.

The build scripts in this repository are provided under Apache License 2.0 as well; see [LICENSE](LICENSE) and [NOTICE.en.md](NOTICE.en.md).

#!/usr/bin/env node
// 生成中英双语的 Release 正文，写入 dist/release-notes.md。
// 文案中的版本、提交、资产大小与校验值均来自构建产物，不手工维护。
// 正文末尾带机器可读元数据注释，供 plan.mjs 在下一次发布时解析。
//
// 用法：node scripts/release-notes.mjs --out dist

import { readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { loadConfig, parseArgs, readJson, repoRoot } from "./lib/common.mjs";

const config = await loadConfig();
const options = parseArgs(process.argv.slice(2), { out: "dist" });
const out = resolve(repoRoot, options.out);
const latest = await readJson(join(out, "latest.json"));

const { version, tag, channel, prerelease, upstreamVersion, upstreamCommit, upstreamRepository, releaseBaseUrl } = latest;
const shortCommit = upstreamCommit.slice(0, 8);
const commitUrl = `${upstreamRepository}/commit/${upstreamCommit}`;
const sourceAsset = latest.sourceTarball;
const tarballAsset = latest.tarball;
const stable = channel === "stable" && prerelease === false;
const pre = channel === "pre" && prerelease === true;
if (!stable && !pre) {
  throw new Error("Release 文案生成仅支持 pre（prerelease=true）或 stable（prerelease=false）");
}
const preSuffix = String(config.release?.preSuffix || "pre").trim() || "pre";
const promotedFromPreTag = latest.promotedFromPreTag || process.env.STABLE_PRE_TAG;
if (stable) {
  if (!/^\d+\.\d+\.\d+$/.test(version) || upstreamVersion !== version) {
    throw new Error(`正式版版本必须等于上游稳定版本：version=${version}，upstream=${upstreamVersion}`);
  }
  if (
    typeof promotedFromPreTag !== "string" ||
    !new RegExp(`^v\\d+\\.\\d+\\.\\d+-${preSuffix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.\\d+$`).test(
      promotedFromPreTag,
    )
  ) {
    throw new Error(`正式版缺少合法的来源预览版 tag（promotedFromPreTag）：${String(promotedFromPreTag)}`);
  }
} else if (promotedFromPreTag) {
  throw new Error("预览版不能带 promotedFromPreTag");
}
const appliedPatches = Array.isArray(latest.appliedPatches)
  ? latest.appliedPatches.map((item) => item.name).filter(Boolean)
  : [];

const sizeOf = async (name) => `${((await stat(join(out, name))).size / 1048576).toFixed(1)} MB`;
const checksums = Object.fromEntries(
  (await readFile(join(out, "sha256.txt"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => {
      const [sha, name] = line.split(/\s+/);
      return [name, sha];
    }),
);

const tarballSize = await sizeOf(tarballAsset);
const sourceSize = await sizeOf(sourceAsset);
const channelTextZh = stable ? "正式版（Stable）" : "预发布候选版（Pre-release）";
const channelTextEn = stable ? "Stable release" : "Pre-release candidate";
const provenanceZh = stable
  ? `本正式版由已验证的预览候选 \`${promotedFromPreTag}\` 使用相同上游提交与相同源码补丁集重新构建并完成全部验收，不是对预览资产的直接改名或转存。`
  : "";
const provenanceEn = stable
  ? `This stable release was rebuilt and fully verified from the same upstream commit and source-patch set as the validated pre-release candidate \`${promotedFromPreTag}\`; it is not a renamed or re-uploaded pre-release asset.`
  : "";
const npmZh = stable
  ? "本版本发布到 GitHub Release。npm registry 发布需维护者人工确认后单独执行，自动化流水线不会执行 `npm publish`。"
  : "本版本仅发布到 GitHub Release（预览版），不发布 npm 包。请使用上方 Release 资产安装。";
const npmEn = stable
  ? "This version is distributed through GitHub Releases. Publishing to the npm registry requires a separate maintainer-confirmed manual step; no automated workflow runs `npm publish`."
  : "This release is distributed via GitHub Releases (pre-release) only; no npm package is published. Install from the Release assets above.";
const patchesZh = appliedPatches.length
  ? `\n### 构建时应用的源码补丁\n\n${appliedPatches.map((name) => `- \`${name}\``).join("\n")}\n`
  : "";
const patchesEn = appliedPatches.length
  ? `\n### Source patches applied during build\n\n${appliedPatches.map((name) => `- \`${name}\``).join("\n")}\n`
  : "";

const meta = JSON.stringify({
  upstreamCommit,
  upstreamVersion,
  version,
  channel,
  ...(stable ? { promotedFromPreTag } : {}),
});

const body = `## 中文

ZCode v${upstreamVersion} 命令行版的第三方非官方构建，与智谱 / Z.ai 无关。本次发布为 **${channelTextZh}**，包版本 \`${version}\`。

${provenanceZh}

| 项目 | 内容 |
| --- | --- |
| 上游版本 | v${upstreamVersion} |
| 上游提交 | [\`${shortCommit}\`](${commitUrl}) |
| 发布通道 | \`${channel}\` |
| 发布标签 | \`${tag}\` |
${patchesZh}
### 资产

| 文件 | 说明 | 大小 | sha256 |
| --- | --- | --- | --- |
| \`${tarballAsset}\` | 命令行版完整包（npm 兼容格式） | ${tarballSize} | \`${checksums[tarballAsset]}\` |
| \`${sourceAsset}\` | 上游源码快照 | ${sourceSize} | \`${checksums[sourceAsset]}\` |
| \`sha256.txt\` | 资产校验值 | — | — |
| \`install.sh\` | 脚本安装器 | — | — |
| \`latest.json\` | 版本索引 | — | — |

### 安装

方式一：Release 安装脚本（Linux / macOS）

\`\`\`bash
curl -fsSL ${releaseBaseUrl}/install.sh | sh
\`\`\`

方式二：下载完整包后本地安装

\`\`\`bash
curl -fL -O ${releaseBaseUrl}/${tarballAsset}
npm i -g ./${tarballAsset}
\`\`\`

${npmZh}

需要 Node.js ${config.nodeVersion}。没有系统钥匙串的环境（容器、headless 服务器）需设置 \`ZCODE_CREDENTIAL_SECRET\` 或 \`ZCODE_CREDENTIAL_SECRET_FILE\`。不支持 musl / Alpine。

上游 ZCode 采用 Apache License 2.0，包内保留其 \`LICENSE\` 与 \`NOTICE.md\`。

---

## English

Unofficial third-party build of the ZCode v${upstreamVersion} command-line edition. Not affiliated with Z.ai. This release is a **${channelTextEn}** with package version \`${version}\`.

${provenanceEn}

| Item | Value |
| --- | --- |
| Upstream version | v${upstreamVersion} |
| Upstream commit | [\`${shortCommit}\`](${commitUrl}) |
| Release channel | \`${channel}\` |
| Release tag | \`${tag}\` |
${patchesEn}
### Assets

| File | Description | Size | sha256 |
| --- | --- | --- | --- |
| \`${tarballAsset}\` | Complete command-line package (npm-compatible layout) | ${tarballSize} | \`${checksums[tarballAsset]}\` |
| \`${sourceAsset}\` | Upstream source snapshot | ${sourceSize} | \`${checksums[sourceAsset]}\` |
| \`sha256.txt\` | Asset checksums | — | — |
| \`install.sh\` | Shell installer | — | — |
| \`latest.json\` | Version index | — | — |

### Install

Option 1: Release installer script (Linux / macOS)

\`\`\`bash
curl -fsSL ${releaseBaseUrl}/install.sh | sh
\`\`\`

Option 2: Download the archive and install it locally

\`\`\`bash
curl -fL -O ${releaseBaseUrl}/${tarballAsset}
npm i -g ./${tarballAsset}
\`\`\`

${npmEn}

Requires Node.js ${config.nodeVersion}. On machines without an OS keyring (containers, headless servers), set \`ZCODE_CREDENTIAL_SECRET\` or \`ZCODE_CREDENTIAL_SECRET_FILE\`. musl / Alpine is not supported.

Upstream ZCode is licensed under Apache License 2.0; the package keeps its \`LICENSE\` and \`NOTICE.md\`.

<!-- zcode-release-meta: ${meta} -->
`;

await writeFile(join(out, "release-notes.md"), body);
console.log(`[notes] ${join(out, "release-notes.md")}（${tag} @ ${shortCommit}，${channel}）`);

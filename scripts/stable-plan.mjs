#!/usr/bin/env node
// 正式版晋升计划：把一个已经通过验收的 pre Release 作为来源，确认它记录的上游 commit
// 与源码补丁集和当前仓库完全一致，然后输出正式版构建所需的版本和提交。
//
// 本脚本只读 GitHub Release，不构建、不发布，不修改任何 Release。
// 正式版发布仍由人工触发的 release-stable 工作流执行。

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import {
  appendGitHubOutput,
  appendStepSummary,
  loadConfig,
  parseArgs,
  parseReleaseMeta,
  repoRoot,
  repositorySlug,
  requireArgs,
} from "./lib/common.mjs";
import { formatPatchManifest, patchManifestsEqual, readPatchManifest } from "./lib/patch-manifest.mjs";

const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const config = await loadConfig();
const options = parseArgs(process.argv.slice(2), { out: ".build/stable-plan.json" });
requireArgs(options, ["pre-tag"]);
const token = process.env.GITHUB_TOKEN;
if (!token) throw new Error("缺少 GITHUB_TOKEN（需读取 GitHub Release 元数据）");
const repository = repositorySlug(config);
const apiBase = (process.env.GITHUB_API_URL || "https://api.github.com").replace(/\/$/, "");
const preTag = String(options["pre-tag"]).trim();
const preSuffix = String(config.release?.preSuffix || "pre").trim() || "pre";
const preTagPattern = new RegExp(`^v(\\d+\\.\\d+\\.\\d+)-${escapeRegExp(preSuffix)}\\.(\\d+)$`);
const match = preTagPattern.exec(preTag);
if (!match) {
  throw new Error(`pre tag 应为 v<上游版本>-${preSuffix}.<N>，实际为 ${JSON.stringify(preTag)}`);
}
const stableVersion = match[1];
const stableTag = `v${stableVersion}`;
if (!VERSION_PATTERN.test(stableVersion)) throw new Error(`正式版本号非法：${stableVersion}`);

const authHeaders = {
  authorization: `Bearer ${token}`,
  accept: "application/vnd.github+json",
  "x-github-api-version": "2022-11-28",
};

async function api(path, { accept } = {}) {
  const response = await fetch(`${apiBase}${path}`, {
    headers: {
      ...authHeaders,
      ...(accept ? { accept } : {}),
    },
  });
  if (response.status === 404) return undefined;
  if (!response.ok) {
    throw new Error(`GET ${path} 失败：HTTP ${response.status} ${(await response.text()).slice(0, 500)}`);
  }
  return response;
}

async function fetchUpstreamVersionAtCommit(commit) {
  const repoPath = config.upstream.repository
    .replace(/^https:\/\/github\.com\//u, "")
    .replace(/\/$/u, "")
    .replace(/\.git$/u, "");
  if (!/^[^/]+\/[^/]+$/u.test(repoPath)) throw new Error(`无法解析上游仓库：${config.upstream.repository}`);
  const response = await fetch(
    `${apiBase}/repos/${repoPath}/contents/package.json?ref=${encodeURIComponent(commit)}`,
    { headers: authHeaders },
  );
  if (!response.ok) {
    throw new Error(`读取上游 package.json 失败：HTTP ${response.status}`);
  }
  const payload = await response.json();
  if (payload.encoding !== "base64" || typeof payload.content !== "string") {
    throw new Error("上游 package.json 响应缺少 base64 内容");
  }
  const parsed = JSON.parse(Buffer.from(payload.content.replace(/\s+/gu, ""), "base64").toString("utf8"));
  if (typeof parsed.version !== "string" || !parsed.version) {
    throw new Error("上游 package.json 缺少 version");
  }
  return parsed.version;
}

const releaseResponse = await api(`/repos/${repository}/releases/tags/${encodeURIComponent(preTag)}`);
if (!releaseResponse) throw new Error(`找不到预览 Release：${preTag}`);
const release = await releaseResponse.json();
if (release.draft) throw new Error(`预览 Release ${preTag} 仍是 draft`);
if (release.prerelease !== true) throw new Error(`Release ${preTag} 不是 prerelease，拒绝作为正式版来源`);
const meta = parseReleaseMeta(release.body);
if (!meta?.upstreamCommit || !/^[0-9a-f]{40}$/.test(meta.upstreamCommit)) {
  throw new Error(`预览 Release 缺少合法的 upstreamCommit 元数据：${preTag}`);
}
if (meta.channel !== "pre") throw new Error(`预览 Release 元数据 channel=${JSON.stringify(meta.channel)}，期望 pre`);
if (meta.upstreamVersion !== stableVersion) {
  throw new Error(`预览 Release 上游版本 ${meta.upstreamVersion} 与 tag 的正式版本 ${stableVersion} 不一致`);
}
const preVersion = `${stableVersion}-${preSuffix}.${match[2]}`;
if (meta.version !== preVersion) {
  throw new Error(`预览 Release 元数据 version=${JSON.stringify(meta.version)}，期望 ${preVersion}`);
}
const actualUpstreamVersion = await fetchUpstreamVersionAtCommit(meta.upstreamCommit);
if (actualUpstreamVersion !== stableVersion) {
  throw new Error(
    `上游 commit ${meta.upstreamCommit.slice(0, 8)} 的实际版本是 ${actualUpstreamVersion}，不是 ${stableVersion}`,
  );
}

const latestAsset = (release.assets ?? []).find((asset) => asset.name === "latest.json");
if (!latestAsset) throw new Error(`预览 Release ${preTag} 缺少 latest.json 资产`);
const latestResponse = await fetch(`${apiBase}/repos/${repository}/releases/assets/${latestAsset.id}`, {
  headers: { ...authHeaders, accept: "application/octet-stream" },
  redirect: "follow",
});
if (!latestResponse.ok) {
  throw new Error(`下载预览 Release latest.json 失败：HTTP ${latestResponse.status}`);
}
let latest;
try {
  latest = JSON.parse(await latestResponse.text());
} catch (error) {
  throw new Error(`预览 Release latest.json 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
}
if (latest.name !== config.packageName) {
  throw new Error(`latest.json 包名 ${JSON.stringify(latest.name)}，期望 ${config.packageName}`);
}
if (
  latest.version !== preVersion ||
  latest.tag !== preTag ||
  latest.channel !== "pre" ||
  latest.prerelease !== true
) {
  throw new Error("latest.json 的版本/tag/通道与预览 Release 不一致");
}
if (latest.upstreamCommit !== meta.upstreamCommit || latest.upstreamVersion !== meta.upstreamVersion) {
  throw new Error("latest.json 与 Release 正文中的上游提交/版本不一致");
}
if (latest.tarball !== `${config.packageName}-${preVersion}.tgz`) {
  throw new Error(`latest.json 的 tarball 名称异常：${String(latest.tarball)}`);
}
if (latest.sourceTarball !== `zcode-src-${stableVersion}.tar.gz`) {
  throw new Error(`latest.json 的 sourceTarball 名称异常：${String(latest.sourceTarball)}`);
}
const releaseAssets = new Map((release.assets ?? []).map((asset) => [asset.name, asset]));
for (const requiredAsset of [
  latest.tarball,
  latest.sourceTarball,
  "latest.json",
  "sha256.txt",
  "install.sh",
]) {
  if (typeof requiredAsset !== "string" || !releaseAssets.has(requiredAsset)) {
    throw new Error(`预览 Release ${preTag} 缺少完整资产：${String(requiredAsset)}`);
  }
}
function assertAssetDigest(assetName, expectedSha256, label) {
  if (typeof expectedSha256 !== "string" || !/^[0-9a-f]{64}$/.test(expectedSha256)) {
    throw new Error(`latest.json 缺少合法的 ${label} sha256`);
  }
  const digest = releaseAssets.get(assetName)?.digest;
  if (digest !== `sha256:${expectedSha256}`) {
    throw new Error(
      `预览资产 ${assetName} 的 digest 与 latest.json 不一致：${String(digest)} ≠ sha256:${expectedSha256}`,
    );
  }
}
assertAssetDigest(latest.tarball, latest.sha256, "tarball");
assertAssetDigest(latest.sourceTarball, latest.sourceSha256, "sourceTarball");

const patchesDir = resolve(repoRoot, options.patches || "patches/upstream");
const currentPatches = await readPatchManifest(patchesDir);
const recordedPatches = Array.isArray(latest.appliedPatches) ? latest.appliedPatches : [];
if (!patchManifestsEqual(recordedPatches, currentPatches)) {
  throw new Error(
    [
      "当前源码补丁集与预览版记录不一致，拒绝晋升正式版。",
      `预览版：${formatPatchManifest(recordedPatches) || "（无记录）"}`,
      `当前仓库：${formatPatchManifest(currentPatches)}`,
      "请先按真实补丁集重新生成并完整验收预览版，再从该预览版晋升。",
    ].join("\n"),
  );
}

const stableReleaseResponse = await api(`/repos/${repository}/releases/tags/${encodeURIComponent(stableTag)}`);
if (stableReleaseResponse) throw new Error(`正式 Release ${stableTag} 已存在，拒绝覆盖`);
const stableRefResponse = await api(`/repos/${repository}/git/ref/tags/${encodeURIComponent(stableTag)}`);
if (stableRefResponse) throw new Error(`正式 tag ${stableTag} 已存在（可能已被其他 Release 使用），拒绝继续`);
const preRefResponse = await api(`/repos/${repository}/git/ref/tags/${encodeURIComponent(preTag)}`);
if (!preRefResponse) throw new Error(`找不到预览 tag：${preTag}`);

const plan = {
  preTag,
  preVersion,
  stableVersion,
  stableTag,
  upstreamVersion: stableVersion,
  upstreamCommit: meta.upstreamCommit,
  appliedPatches: currentPatches,
  generatedAt: new Date().toISOString(),
};
const out = resolve(repoRoot, options.out);
await mkdir(dirname(out), { recursive: true });
await writeFile(out, `${JSON.stringify(plan, null, 2)}\n`);

await appendGitHubOutput({
  should_release: "true",
  pre_tag: preTag,
  stable_version: stableVersion,
  stable_tag: stableTag,
  upstream_version: stableVersion,
  upstream_commit: meta.upstreamCommit,
});

const shortCommit = meta.upstreamCommit.slice(0, 8);
await appendStepSummary(
  [
    "## 正式版晋升检查 / Stable promotion check",
    "",
    "| 项目 / Item | 值 / Value |",
    "| --- | --- |",
    `| 来源预览版 / Source pre-release | \`${preTag}\` |`,
    `| 正式版 / Stable | \`${stableTag}\` |`,
    `| 上游提交 / Upstream commit | \`${shortCommit}\` |`,
    `| 补丁集 / Patch set | ${currentPatches.length} 个，与预览版完全一致 |`,
    "",
    "本 job 只做校验；正式构建、六平台验收和发布由后续人工工作流执行。",
  ].join("\n"),
);

console.log(`[stable-plan] 来源预览版：${preTag}`);
console.log(`[stable-plan] 目标正式版：${stableTag} @ 上游 ${shortCommit}`);
console.log(`[stable-plan] 补丁集一致：${currentPatches.map((item) => item.name).join(", ")}`);
console.log(`[stable-plan] 计划文件：${out}`);

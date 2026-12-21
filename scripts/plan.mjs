#!/usr/bin/env node
// 解析一次发布计划：选择预发布/正式通道，计算版本号与 tag，并决定是否跳过构建。
//
// 版本规则：
//   pre    : <上游版本>-pre.<N>，N 从 0 开始，同上游版本每重建一次递增
//   stable : <上游版本>，必须存在对应的 pre 候选中，并沿用候选记录的同一上游 commit
//
// 用法：node scripts/plan.mjs --channel pre|stable [--version X.Y.Z] [--force true|false]

import {
  appendGitHubOutput,
  appendStepSummary,
  fetchUpstreamVersion,
  isTrue,
  listReleases,
  loadConfig,
  parseArgs,
  parseReleaseMeta,
  repositorySlug,
  resolveUpstreamHead,
} from "./lib/common.mjs";

const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function validateVersion(value, label) {
  if (typeof value !== "string" || !VERSION_PATTERN.test(value)) {
    throw new Error(`${label} 版本号格式非法：${JSON.stringify(value)}`);
  }
  return value;
}

const config = await loadConfig();
const preSuffix = String(config.release?.preSuffix || "pre").trim() || "pre";
const options = parseArgs(process.argv.slice(2));
const channel = String(options.channel || config.release.defaultChannel).toLowerCase();
if (!["pre", "stable"].includes(channel)) throw new Error(`未知通道：${channel}`);
if (channel === "stable" && config.release?.allowStable !== true) {
  throw new Error("stable 通道已禁用：当前仓库仅发布 GitHub Release 预览版（release.allowStable=false）");
}
if (channel === "pre" && config.release?.previewOnly === true && !String(config.release.defaultChannel).startsWith("pre")) {
  throw new Error("previewOnly 必须配合 defaultChannel=pre");
}
if (options.version === true) throw new Error("--version 需要一个版本号");
const targetVersion = typeof options.version === "string" ? options.version.trim() : "";
const force = isTrue(options.force);

const repository = repositorySlug(config);
const token = process.env.GITHUB_TOKEN;
const upstreamCommit = await resolveUpstreamHead(config);
if (!/^[0-9a-f]{40}$/.test(upstreamCommit)) throw new Error(`上游 commit 非法：${upstreamCommit}`);
const upstreamMainVersion = validateVersion(
  process.env.PLAN_UPSTREAM_VERSION || (await fetchUpstreamVersion(config.upstream.repository, upstreamCommit)),
  "上游",
);

let releases;
if (process.env.PLAN_RELEASES_FILE) {
  const { readFile } = await import("node:fs/promises");
  releases = JSON.parse(await readFile(process.env.PLAN_RELEASES_FILE, "utf8"));
} else {
  releases = await listReleases({ repository, token });
}

function preReleasesFor(version) {
  const pattern = new RegExp(`^v${escapeRegExp(version)}-${escapeRegExp(preSuffix)}\\.(\\d+)$`);
  return releases
    .map((release) => {
      const match = release.tag_name.match(pattern);
      return match ? { number: Number(match[1]), release } : undefined;
    })
    .filter(Boolean)
    .sort((left, right) => right.number - left.number);
}

function preMeta(release) {
  return parseReleaseMeta(release.body) ?? {};
}

let result;

if (channel === "pre") {
  if (targetVersion) validateVersion(targetVersion, "目标");
  if (targetVersion && targetVersion !== upstreamMainVersion) {
    throw new Error(`pre 通道按上游 main 当前版本构建；指定版本 ${targetVersion} ≠ 上游版本 ${upstreamMainVersion}`);
  }
  const baseVersion = upstreamMainVersion;
  const stableRelease = releases.find((release) => release.tag_name === `v${baseVersion}`);
  if (stableRelease && !force) {
    result = {
      shouldBuild: false,
      reason: `正式版 v${baseVersion} 已存在，不再自动生成预发布候选`,
      baseVersion,
      upstreamVersion: baseVersion,
    };
  } else {
    const candidates = preReleasesFor(baseVersion);
    const latest = candidates[0];
    const latestCommit = latest ? preMeta(latest.release).upstreamCommit : undefined;
    if (latest && latestCommit === upstreamCommit && !force) {
      result = {
        shouldBuild: false,
        reason: `上游 v${baseVersion} 的 commit ${upstreamCommit.slice(0, 8)} 已有预发布候选 v${latest.release.tag_name.slice(1)}`,
        baseVersion,
        upstreamVersion: baseVersion,
      };
    } else {
      const nextNumber = latest ? latest.number + 1 : 0;
      result = {
        shouldBuild: true,
        baseVersion,
        upstreamVersion: baseVersion,
        upstreamCommit,
        version: `${baseVersion}-${preSuffix}.${nextNumber}`,
      };
    }
  }
} else {
  const baseVersion = validateVersion(targetVersion || upstreamMainVersion, "目标");
  const existingStable = releases.find(
    (release) => release.tag_name === `v${baseVersion}` && release.prerelease === false,
  );
  if (existingStable && !force) {
    result = {
      shouldBuild: false,
      reason: `正式版 v${baseVersion} 已存在（需要覆盖请传 force=true）`,
      baseVersion,
      upstreamVersion: baseVersion,
    };
  } else {
    const candidates = preReleasesFor(baseVersion);
    if (candidates.length === 0) {
      throw new Error(`找不到 v${baseVersion}-pre.N 预发布候选版，请先构建并验证预发布候选版`);
    }
    const latest = candidates[0];
    const meta = preMeta(latest.release);
    if (!meta.upstreamCommit) {
      throw new Error(`候选版 ${latest.release.tag_name} 缺少 upstreamCommit 元数据，无法安全转正`);
    }
    const actualVersion =
      process.env.PLAN_UPSTREAM_VERSION || (await fetchUpstreamVersion(config.upstream.repository, meta.upstreamCommit));
    if (actualVersion !== baseVersion) {
      throw new Error(`候选版记录的 commit ${meta.upstreamCommit} 对应上游版本 ${actualVersion}，与目标 ${baseVersion} 不一致`);
    }
    result = {
      shouldBuild: true,
      baseVersion,
      upstreamVersion: baseVersion,
      upstreamCommit: meta.upstreamCommit,
      version: baseVersion,
      sourceCandidate: latest.release.tag_name,
    };
  }
}

if (result.shouldBuild) {
  result.channel = channel;
  result.tag = `v${result.version}`;
  result.prerelease = channel === "pre";
} else {
  result.channel = channel;
  result.version = "";
  result.tag = "";
  result.prerelease = channel === "pre";
  result.upstreamCommit = upstreamCommit;
}

const outputs = {
  should_build: result.shouldBuild,
  skip_reason: result.reason ?? "",
  channel: result.channel,
  version: result.version,
  tag: result.tag,
  prerelease: result.prerelease,
  upstream_version: result.upstreamVersion,
  upstream_commit: result.upstreamCommit ?? "",
};

console.log(`[plan] 通道：${outputs.channel}`);
console.log(`[plan] 上游：v${outputs.upstream_version} @ ${outputs.upstream_commit || "（跳过）"}`);
console.log(`[plan] 目标：${outputs.version ? `${outputs.version}（${outputs.tag}）` : "不构建"}`);
console.log(`[plan] 预发布：${outputs.prerelease}`);
if (outputs.skip_reason) console.log(`[plan] 跳过：${outputs.skip_reason}`);

await appendGitHubOutput(outputs);
await appendStepSummary(
  [
    "## 发布计划 / Release plan",
    "",
    "| 项目 / Item | 值 / Value |",
    "| --- | --- |",
    `| 通道 / Channel | \`${outputs.channel}\` |`,
    `| 上游版本 / Upstream version | \`${outputs.upstream_version || "-"}\` |`,
    `| 上游提交 / Upstream commit | \`${outputs.upstream_commit || "-"}\` |`,
    `| 构建 / Build | ${outputs.should_build ? `\`${outputs.version}\` → \`${outputs.tag}\`` : `跳过：${outputs.skip_reason}`} |`,
    `| 预发布 / Prerelease | \`${outputs.prerelease}\` |`,
  ].join("\n"),
);

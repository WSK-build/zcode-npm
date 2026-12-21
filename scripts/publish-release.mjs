#!/usr/bin/env node
// 仅发布 GitHub Release 预览版（不发布 npm 包），
// 并在发布后立刻通过 GitHub API 真实下载资产、校验 sha256、解压并运行完整验收。
//
// 用法：node scripts/publish-release.mjs --bundle dist --version <构建版本> --tag vX.Y.Z[-pre.N]
//         --channel pre|stable --upstream-version <上游版本>

import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { loadConfig, parseArgs, requireArgs } from "./lib/common.mjs";
import { extractPackage, runRuntimeSuite } from "./lib/runtime-checks.mjs";

const config = await loadConfig();
const options = parseArgs(process.argv.slice(2));
requireArgs(options, ["bundle", "version", "tag", "channel", "upstream-version"]);
if (options.channel !== "pre") {
  throw new Error("仅允许发布预览版（channel=pre）；正式版发布已禁用");
}

const repository = process.env.GITHUB_REPOSITORY || config.repository;
const token = process.env.GITHUB_TOKEN;
if (!token) throw new Error("缺少 GITHUB_TOKEN");
const apiBase = (process.env.GITHUB_API_URL || "https://api.github.com").replace(/\/$/, "");
const uploadBase = (process.env.GITHUB_UPLOAD_URL || "https://uploads.github.com").replace(/\/$/, "");

const bundle = resolve(options.bundle);
const tag = options.tag;
const version = options.version;
const upstreamVersion = options["upstream-version"];
const prerelease = true;
const tgzName = `${config.packageName}-${version}.tgz`;
const assetNames = [tgzName, `zcode-src-${upstreamVersion}.tar.gz`, "sha256.txt", "install.sh", "latest.json"];

const authHeaders = {
  authorization: `Bearer ${token}`,
  accept: "application/vnd.github+json",
  "x-github-api-version": "2022-11-28",
};

async function api(path, { method = "GET", json, body, headers = {} } = {}) {
  const response = await fetch(`${apiBase}${path}`, {
    method,
    headers: {
      ...authHeaders,
      ...(json !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    ...(json !== undefined ? { body: JSON.stringify(json) } : body !== undefined ? { body } : {}),
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`${method} ${path} 失败：HTTP ${response.status} ${text.slice(0, 500)}`);
  }
  if (response.status === 204) return undefined;
  return response.json();
}

function contentType(name) {
  if (name.endsWith(".json")) return "application/json";
  if (name.endsWith(".txt")) return "text/plain; charset=utf-8";
  if (name.endsWith(".sh")) return "text/x-shellscript; charset=utf-8";
  return "application/gzip";
}

for (const name of assetNames) await stat(join(bundle, name));
const body = await readFile(join(bundle, "release-notes.md"), "utf8");

// 1) 创建或更新 Release
let release;
const existingResponse = await fetch(`${apiBase}/repos/${repository}/releases/tags/${encodeURIComponent(tag)}`, {
  headers: authHeaders,
});
if (existingResponse.status === 200) {
  release = await existingResponse.json();
  console.log(`[publish] 更新已有 Release ${tag}（id=${release.id}）`);
  release = await api(`/repos/${repository}/releases/${release.id}`, {
    method: "PATCH",
    json: {
      name: tag,
      body,
      prerelease,
      make_latest: "false",
    },
  });
} else if (existingResponse.status === 404) {
  console.log(`[publish] 创建 Release ${tag}`);
  release = await api(`/repos/${repository}/releases`, {
    method: "POST",
    json: {
      tag_name: tag,
      target_commitish: process.env.GITHUB_SHA || undefined,
      name: tag,
      body,
      draft: false,
      prerelease,
      make_latest: "false",
    },
  });
} else {
  throw new Error(`查询 Release ${tag} 失败：HTTP ${existingResponse.status} ${await existingResponse.text()}`);
}

// 2) 强制重建时先删除同名旧资产，再上传新资产
for (const asset of release.assets ?? []) {
  if (assetNames.includes(asset.name)) {
    console.log(`[publish] 删除旧资产 ${asset.name}（id=${asset.id}）`);
    await api(`/repos/${repository}/releases/assets/${asset.id}`, { method: "DELETE" });
  }
}

for (const name of assetNames) {
  const data = await readFile(join(bundle, name));
  const url = `${uploadBase}/repos/${repository}/releases/${release.id}/assets?name=${encodeURIComponent(name)}`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      ...authHeaders,
      "content-type": contentType(name),
      "content-length": String(data.length),
    },
    body: data,
  });
  if (!response.ok) {
    throw new Error(`上传资产 ${name} 失败：HTTP ${response.status} ${await response.text()}`);
  }
  console.log(`[publish] 已上传 ${name}（${(data.length / 1048576).toFixed(1)} MB）`);
}

// 3) 校验发布后的元数据与资产清单
const finalRelease = await api(`/repos/${repository}/releases/tags/${encodeURIComponent(tag)}`);
if (finalRelease.tag_name !== tag) throw new Error(`Release tag 异常：${finalRelease.tag_name}`);
if (finalRelease.prerelease !== prerelease) throw new Error(`Release prerelease=${finalRelease.prerelease}，期望 ${prerelease}`);
const assetMap = new Map((finalRelease.assets ?? []).map((asset) => [asset.name, asset]));
for (const name of assetNames) {
  const asset = assetMap.get(name);
  if (!asset) throw new Error(`发布后缺少资产：${name}`);
  const size = (await stat(join(bundle, name))).size;
  if (Number(asset.size) !== size) throw new Error(`资产大小不一致：${name}（${asset.size} ≠ ${size}）`);
}
console.log(`[publish] Release ${tag} 元数据校验通过（prerelease=${prerelease}，资产 ${assetNames.length} 个）`);

// 4) 真实从 Release 下载资产并运行验证
const expectedSha = Object.fromEntries(
  (await readFile(join(bundle, "sha256.txt"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => {
      const [sha, name] = line.split(/\s+/);
      return [name, sha];
    }),
);

const tgzAsset = assetMap.get(tgzName);
const downloadResponse = await fetch(
  `${apiBase}/repos/${repository}/releases/assets/${tgzAsset.id}`,
  {
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/octet-stream",
    },
    redirect: "follow",
  },
);
if (!downloadResponse.ok) {
  throw new Error(`下载 Release 资产 ${tgzName} 失败：HTTP ${downloadResponse.status}`);
}
const downloaded = Buffer.from(await downloadResponse.arrayBuffer());
const actualSha = createHash("sha256").update(downloaded).digest("hex");
if (actualSha !== expectedSha[tgzName]) {
  throw new Error(`下载资产 sha256 不一致：${actualSha} ≠ ${expectedSha[tgzName]}`);
}

const work = await mkdtemp(join(tmpdir(), "zcode-download-"));
try {
  const downloadedTgz = join(work, tgzName);
  await writeFile(downloadedTgz, downloaded);
  const root = await extractPackage(downloadedTgz, join(work, "extracted"));
  const suite = await runRuntimeSuite(root, { version, upstreamVersion });
  console.log(`[publish] 已从 Release 真实下载 ${tgzName}（${(downloaded.length / 1048576).toFixed(1)} MB，sha256 一致）`);
  console.log(`[publish] 下载包运行通过：${suite.printedVersion}，${suite.keyring}，Web http://127.0.0.1:${suite.web.port}/`);
} finally {
  await rm(work, { recursive: true, force: true });
}

console.log(`[publish] 完成：${tag}`);

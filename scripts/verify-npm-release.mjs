#!/usr/bin/env node
// 校验一个正式 GitHub Release 是否可以作为 npm 发布来源：
//   - Release 必须是正式版（非 draft、非 prerelease）
//   - latest.json 必须是 stable 通道，且与 tag/version 一致
//   - Release 资产名称、sha256.txt 与资产 digest 必须一致
//   - 已下载的 tarball 必须与 latest.json 的 sha256 一致
// 本脚本只读，不执行 npm publish。

import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { loadConfig, parseArgs, readJson, requireArgs, sha256File } from "./lib/common.mjs";

function fail(message) {
  throw new Error(`[npm-release] ${message}`);
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseSha256File(text) {
  const entries = new Map();
  for (const line of text.trim().split(/\r?\n/u)) {
    const match = /^([0-9a-f]{64})\s+\*?(.+)$/u.exec(line.trim());
    if (!match) fail(`sha256.txt 行格式非法：${line}`);
    entries.set(match[2], match[1]);
  }
  return entries;
}

const config = await loadConfig();
const options = parseArgs(process.argv.slice(2));
requireArgs(options, ["release-json", "bundle", "tag"]);
const tag = String(options.tag).trim();
const stableTagPattern = /^v\d+\.\d+\.\d+$/u;
if (!stableTagPattern.test(tag)) fail(`stable tag 格式非法：${tag}`);

const bundle = resolve(options.bundle);
const release = await readJson(resolve(options["release-json"]));
const latest = await readJson(join(bundle, "latest.json"));
const shaText = await readFile(join(bundle, "sha256.txt"), "utf8");
const shaEntries = parseSha256File(shaText);

if (release.tag_name !== tag) fail(`Release tag=${release.tag_name}，期望 ${tag}`);
if (release.draft === true) fail(`Release ${tag} 仍是 draft`);
if (release.prerelease !== false) fail(`Release ${tag} 不是正式版（prerelease=${release.prerelease}）`);

const version = String(latest.version ?? "");
if (!/^\d+\.\d+\.\d+$/u.test(version)) fail(`latest.json version 不是正式版：${version}`);
if (tag !== `v${version}`) fail(`tag 与 latest.json version 不一致：${tag} / ${version}`);
if (latest.name !== config.packageName) fail(`包名不一致：${latest.name}`);
if (latest.channel !== "stable") fail(`通道不是 stable：${latest.channel}`);
if (latest.prerelease !== false) fail(`latest.json prerelease 不是 false`);
if (latest.tag !== tag) fail(`latest.json tag=${latest.tag}，期望 ${tag}`);
if (latest.upstreamVersion !== version) fail(`正式版上游版本不一致：${latest.upstreamVersion}`);
if (!/^[0-9a-f]{40}$/u.test(latest.upstreamCommit ?? "")) fail("latest.json 缺少合法 upstreamCommit");

const preSuffix = String(config.release?.preSuffix || "pre").trim() || "pre";
const preTagPattern = new RegExp(
  `^v\\d+\\.\\d+\\.\\d+-${escapeRegExp(preSuffix)}\\.\\d+$`,
  "u",
);
if (typeof latest.promotedFromPreTag !== "string" || !preTagPattern.test(latest.promotedFromPreTag)) {
  fail(`latest.json 缺少合法 promotedFromPreTag：${String(latest.promotedFromPreTag)}`);
}

const expectedTarball = `${config.packageName}-${version}.tgz`;
const expectedSource = `zcode-src-${version}.tar.gz`;
if (latest.tarball !== expectedTarball) fail(`tarball 名称异常：${String(latest.tarball)}`);
if (latest.sourceTarball !== expectedSource) fail(`sourceTarball 名称异常：${String(latest.sourceTarball)}`);
if (!/^[0-9a-f]{64}$/u.test(latest.sha256 ?? "")) fail("latest.json 缺少合法 tarball sha256");
if (!/^[0-9a-f]{64}$/u.test(latest.sourceSha256 ?? "")) fail("latest.json 缺少合法 source sha256");

const assets = new Map((release.assets ?? []).map((asset) => [asset.name, asset]));
for (const name of [expectedTarball, expectedSource, "latest.json", "sha256.txt", "install.sh"]) {
  const asset = assets.get(name);
  if (!asset) fail(`正式 Release 缺少资产：${name}`);
  if (typeof asset.digest !== "string" || !asset.digest.startsWith("sha256:")) {
    fail(`正式 Release 资产缺少 sha256 digest：${name}`);
  }
}
const assetDigest = (name) => assets.get(name).digest.slice("sha256:".length);
if (assetDigest(expectedTarball) !== latest.sha256) fail("tarball digest 与 latest.json sha256 不一致");
if (assetDigest(expectedSource) !== latest.sourceSha256) fail("source digest 与 latest.json sourceSha256 不一致");

const tarballPath = join(bundle, expectedTarball);
const tarballSha = await sha256File(tarballPath);
if (tarballSha !== latest.sha256) fail("下载的 tarball sha256 与 latest.json 不一致");
if (shaEntries.get(expectedTarball) !== latest.sha256) fail("sha256.txt 中 tarball sha256 不一致");
const latestSha = await sha256File(join(bundle, "latest.json"));
if (shaEntries.get("latest.json") !== latestSha) fail("sha256.txt 中 latest.json sha256 不一致");
for (const [name, expected] of shaEntries) {
  const asset = assets.get(name);
  if (!asset) fail(`sha256.txt 引用了 Release 中不存在的资产：${name}`);
  if (assetDigest(name) !== expected) fail(`sha256.txt 与 Release digest 不一致：${name}`);
}

console.log(`[npm-release] 通过：${config.packageName}@${version}，来源 pre ${latest.promotedFromPreTag}`);
console.log(`[npm-release] tarball：${expectedTarball}（${latest.sha256}）`);

#!/usr/bin/env node
// 按 plan 给出的 commit 下载上游源码，并保存源码快照。
//
// 产物：
//   .build/src/zcode/                       上游源码（工作副本，供构建使用）
//   .build/zcode-src-<上游版本>.tar.gz      上游源码快照（codeload 归档原样改名，用作 Release 资产）
//   .build/upstream.json                    上游仓库、commit、上游版本、构建版本、通道
//
// 用法：node scripts/fetch-source.mjs --commit <sha> --version <上游版本> --build-version <构建版本> --channel pre|stable

import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { loadConfig, parseArgs, repoRoot, requireArgs, sha256File, tarExecutable } from "./lib/common.mjs";

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, stdio: "inherit" });
  if (result.error) throw new Error(`无法执行 ${command}：${result.error.message}`);
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} 失败`);
}

const config = await loadConfig();
const options = parseArgs(process.argv.slice(2), { out: ".build" });
requireArgs(options, ["commit", "version"]);
const buildVersion = options["build-version"] || options.version;
const channel = options.channel || "pre";
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
if (!/^[0-9a-f]{40}$/.test(options.commit)) throw new Error("--commit 必须是 40 位 sha");
if (options.version === true || buildVersion === true) throw new Error("--version / --build-version 需要版本号");
if (!VERSION_PATTERN.test(options.version)) throw new Error(`--version 格式非法：${options.version}`);
if (!VERSION_PATTERN.test(buildVersion)) throw new Error(`--build-version 格式非法：${buildVersion}`);
if (!["pre", "stable"].includes(channel)) throw new Error(`--channel 非法：${channel}`);
if (channel === "stable" && buildVersion !== options.version) {
  throw new Error(`正式版构建版本必须等于上游版本：build-version=${buildVersion}，version=${options.version}`);
}
if (channel === "pre" && !buildVersion.startsWith(`${options.version}-`)) {
  throw new Error(`预览版构建版本必须以 ${options.version}- 开头：${buildVersion}`);
}
// 正式版只允许人工触发的 release-stable 工作流显式打开该开关；定时/自动流水线永不设置。
const manualStableRelease = process.env.ZCODE_ALLOW_STABLE_MANUAL === "true";
if (config.release?.previewOnly === true && channel !== "pre" && !manualStableRelease) {
  throw new Error("当前配置仅允许 pre 预览通道；正式版需人工触发 release-stable 工作流");
}
if (channel === "stable" && !manualStableRelease) {
  throw new Error("stable 通道只能通过人工触发的 release-stable 工作流构建");
}

const out = resolve(repoRoot, options.out);
const sourceRoot = join(out, "src", "zcode");
const snapshot = join(out, `zcode-src-${options.version}.tar.gz`);

await rm(sourceRoot, { recursive: true, force: true });
await mkdir(sourceRoot, { recursive: true });

const work = await mkdtemp(join(tmpdir(), "zcode-src-"));
try {
  const archive = join(work, "source.tar.gz");
  run(
    "curl",
    [
      "-fsSL",
      `${config.upstream.repository.replace("https://github.com/", "https://codeload.github.com/")}/tar.gz/${options.commit}`,
      "-o",
      archive,
    ],
    work,
  );

  // 源码快照直接沿用上游归档内容，不做任何改写。
  await mkdir(out, { recursive: true });
  await copyFile(archive, snapshot);
  run(tarExecutable(), ["-xzf", archive, "-C", sourceRoot, "--strip-components=1"], work);
} finally {
  await rm(work, { recursive: true, force: true });
}

const upstreamPackage = JSON.parse(await readFile(join(sourceRoot, "package.json"), "utf8"));
if (upstreamPackage.version !== options.version) {
  throw new Error(`版本不一致：plan=${options.version}，源码 package.json=${upstreamPackage.version}`);
}
await stat(join(sourceRoot, "pnpm-lock.yaml"));
const archiveSha256 = await sha256File(snapshot);

await writeFile(
  join(out, "upstream.json"),
  `${JSON.stringify(
    {
      repository: config.upstream.repository,
      commit: options.commit,
      version: options.version,
      buildVersion,
      channel,
      archiveSha256,
    },
    null,
    2,
  )}\n`,
);

console.log(`[source] 源码：${sourceRoot}`);
console.log(`[source] 快照：${snapshot}（${(await stat(snapshot)).size} 字节）`);
console.log(`[source] 构建版本：${buildVersion}（${channel}）`);

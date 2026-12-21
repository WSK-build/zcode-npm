#!/usr/bin/env node
// 补齐 @napi-rs/keyring 的六个平台原生绑定，并重新组装为运行时压缩包。
//
// 上游构建有两处缺口：
//   1. server 运行时把 @napi-rs/keyring 当外部依赖，但 build:zcode 的运行时依赖清单未包含它；
//   2. 平台原生包不在官方 CLI tarball 内，脱离源码仓库后加载会报 "Cannot find native binding"。
// 因此需要同时补到包根 node_modules（server 解析入口）和 agent/node_modules（兼容旧布局）。
//
// 用法：node scripts/patch-keyring.mjs --tarball <in.tar.gz> --out <out.tar.gz> --upstream <源码根目录>

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { parseArgs, requireArgs, tarExecutable } from "./lib/common.mjs";

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, stdio: "inherit" });
  if (result.error) throw new Error(`无法执行 ${command}：${result.error.message}`);
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} 失败`);
}

async function sha256File(file) {
  const hash = createHash("sha256");
  hash.update(await readFile(file));
  return hash.digest("hex");
}

const EXPECTED_PLATFORM_PACKAGES = [
  "keyring-darwin-arm64",
  "keyring-darwin-x64",
  "keyring-linux-arm64-gnu",
  "keyring-linux-x64-gnu",
  "keyring-win32-arm64-msvc",
  "keyring-win32-x64-msvc",
];

const options = parseArgs(process.argv.slice(2));
requireArgs(options, ["tarball", "out", "upstream"]);

const work = await mkdtemp(join(tmpdir(), "zcode-keyring-"));
try {
  run(tarExecutable(), ["-xzf", resolve(options.tarball), "-C", work]);
  const extracted = await readdir(work, { withFileTypes: true });
  const directories = extracted.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  if (directories.length !== 1 || directories[0] !== "zcode") {
    throw new Error(`运行包顶层目录异常，期望唯一目录 zcode，实际：${directories.join(", ") || "无"}`);
  }
  const packageRoot = join(work, "zcode");
  const sourceScope = join(resolve(options.upstream), "node_modules", "@napi-rs");
  const available = await readdir(sourceScope);
  const missing = EXPECTED_PLATFORM_PACKAGES.filter((name) => !available.includes(name));
  if (missing.length > 0) {
    throw new Error(`上游 node_modules 缺少 keyring 平台包：${missing.join(", ")}`);
  }

  const destinationScopes = [
    join(packageRoot, "node_modules", "@napi-rs"),
    join(packageRoot, "agent", "node_modules", "@napi-rs"),
  ];

  for (const destinationScope of destinationScopes) {
    await mkdir(destinationScope, { recursive: true });
    // 始终从源码依赖重新拷贝 JS 入口与平台包，避免残留半套文件。
    await cp(join(sourceScope, "keyring"), join(destinationScope, "keyring"), {
      recursive: true,
      dereference: true,
    });
    for (const name of EXPECTED_PLATFORM_PACKAGES) {
      const target = join(destinationScope, name);
      await rm(target, { recursive: true, force: true });
      await cp(join(sourceScope, name), target, {
        recursive: true,
        dereference: true,
      });
      const entries = await readdir(target);
      const nativeFiles = entries.filter((entry) => entry.endsWith(".node"));
      if (nativeFiles.length !== 1) {
        throw new Error(`${name} 应当包含且只包含一个 .node 原生绑定，实际：${nativeFiles.length}`);
      }
      const size = (await stat(join(target, nativeFiles[0]))).size;
      if (size < 4096) throw new Error(`${name}/${nativeFiles[0]} 大小异常（${size} 字节）`);
      const platformPackage = JSON.parse(await readFile(join(target, "package.json"), "utf8"));
      if (platformPackage.name !== `@napi-rs/${name}`) {
        throw new Error(`${name} 的 package.json 名称异常：${platformPackage.name}`);
      }
    }
  }

  const out = resolve(options.out);
  await mkdir(dirname(out), { recursive: true });
  run(tarExecutable(), ["-czf", out, "-C", work, "zcode"]);
  const sha256 = await sha256File(out);
  console.log(`[keyring] 已补入 ${EXPECTED_PLATFORM_PACKAGES.length} 个平台绑定（root + agent）`);
  console.log(`[keyring] 输出：${out}（${((await stat(out)).size / 1048576).toFixed(1)} MB）`);
  console.log(`[keyring] sha256：${sha256}`);
} finally {
  await rm(work, { recursive: true, force: true });
}

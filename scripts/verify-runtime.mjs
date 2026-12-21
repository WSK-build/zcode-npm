#!/usr/bin/env node
// 在目标平台 runner 上对 Release 压缩包做真实运行验收：
//   - 解压到仓库外的临时目录
//   - zcode --version / --help / doctor
//   - 加载当前平台的 @napi-rs/keyring 原生绑定
//   - 真正启动 zcode --web，轮询 HTTP 200 与 /api/server-info
//
// 用法：node scripts/verify-runtime.mjs --tgz <tgz> --version <构建版本> --upstream-version <上游版本> [--platform linux-x64-gnu]

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { parseArgs, requireArgs } from "./lib/common.mjs";
import {
  checkPlatformBindingFiles,
  extractPackage,
  platformPackageFor,
  runRuntimeSuite,
} from "./lib/runtime-checks.mjs";

const options = parseArgs(process.argv.slice(2));
requireArgs(options, ["tgz", "version"]);

const actualPlatform = platformPackageFor();
if (options.platform && options.platform !== actualPlatform) {
  throw new Error(`runner 平台不匹配：期望 ${options.platform}，实际 ${process.platform}/${process.arch} → ${actualPlatform}`);
}

const tgz = resolve(options.tgz);
const work = await mkdtemp(join(tmpdir(), "zcode-runtime-"));

try {
  const root = await extractPackage(tgz, work);
  const binding = await checkPlatformBindingFiles(root, actualPlatform);
  console.log(`[runtime] 平台：${process.platform}/${process.arch} → ${actualPlatform}`);
  console.log(`[runtime] 原生绑定：${binding}`);
  const result = await runRuntimeSuite(root, {
    version: options.version,
    upstreamVersion: options["upstream-version"],
  });
  console.log(`[runtime] --version 输出：${result.printedVersion}`);
  console.log(`[runtime] ${result.keyring}`);
  console.log(`[runtime] Web 启动成功：http://127.0.0.1:${result.web.port}/（${result.web.htmlLength} 字节，server-info ${result.web.serverInfoVersion}）`);
  console.log(`[runtime] 协议会话通过：mock 请求 ${result.protocol.mockRequestCount} 次，回复渲染=${result.protocol.replySeen}`);
  if (result.ui) console.log(`[runtime] UI 项目创建/对话通过：${result.ui.projectName}`);
  console.log(`[runtime] Windows TUI 检查：${result.tui?.skipped ? "跳过（非 Windows）" : `通过（${result.tui.outputLength} 字符）`}`);
  console.log(`[runtime] 通过：${actualPlatform}`);
} finally {
  await rm(work, { recursive: true, force: true });
}

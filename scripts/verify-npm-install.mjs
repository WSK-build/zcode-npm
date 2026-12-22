#!/usr/bin/env node
// 验证 npm 兼容压缩包可以按 npm 包方式安装（本地 tgz，不访问 npm registry），
// 再从安装后的目录重跑完整运行时验收（CLI、keyring、Web）。
//
// 用法：node scripts/verify-npm-install.mjs --tgz <tgz> --version <构建版本> --upstream-version <上游版本>

import { spawnSync } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { loadConfig, parseArgs, requireArgs } from "./lib/common.mjs";
import { checkPlatformBindingFiles, platformPackageFor, runRuntimeSuite } from "./lib/runtime-checks.mjs";

const config = await loadConfig();
const options = parseArgs(process.argv.slice(2));
requireArgs(options, ["tgz", "version"]);

const actualPlatform = platformPackageFor();
if (options.platform && options.platform !== actualPlatform) {
  throw new Error(`runner 平台不匹配：期望 ${options.platform}，实际 ${process.platform}/${process.arch} → ${actualPlatform}`);
}

const tgz = resolve(options.tgz);
const work = await mkdtemp(join(tmpdir(), "zcode-npm-install-"));
const prefix = join(work, "prefix");

try {
  const args = [
    "install",
    "--prefix",
    prefix,
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    "--no-update-notifier",
    "--prefer-offline",
    tgz,
  ];
  console.log(`[npm-install] npm ${args.join(" ")}`);
  const envAllowKeys = [
    "PATH",
    "Path",
    "PATHEXT",
    "SYSTEMROOT",
    "SystemRoot",
    "SYSTEMDRIVE",
    "WINDIR",
    "COMSPEC",
    "ComSpec",
    "PROCESSOR_ARCHITECTURE",
    "TEMP",
    "TMP",
    "TMPDIR",
    "LANG",
    "LC_ALL",
  ];
  const isolatedEnv = {};
  for (const key of envAllowKeys) {
    if (process.env[key] !== undefined) isolatedEnv[key] = process.env[key];
  }
  Object.assign(isolatedEnv, {
    HOME: work,
    USERPROFILE: work,
    APPDATA: join(work, "appdata"),
    LOCALAPPDATA: join(work, "localappdata"),
    npm_config_userconfig: join(work, "npmrc-empty"),
    npm_config_cache: join(work, "npm-cache"),
    npm_config_registry: "https://registry.npmjs.org/",
    npm_config_audit: "false",
    npm_config_fund: "false",
    npm_config_update_notifier: "false",
  });
  // Windows arm64 runner 解包 400MB 级 node_modules 可能超过 5 分钟；超时会留下 npm 子进程，
  // 进而导致清理临时目录 EBUSY。给 Windows 更长时间，并在超时后显式结束进程树。
  const installTimeoutMs =
    Number(process.env.ZCODE_VERIFY_NPM_INSTALL_TIMEOUT_MS) ||
    (process.platform === "win32" ? 900000 : 300000);
  const result = spawnSync("npm", args, {
    encoding: "utf8",
    cwd: work,
    timeout: installTimeoutMs,
    shell: process.platform === "win32",
    env: isolatedEnv,
  });
  if (result.error) {
    if (process.platform === "win32" && result.pid) {
      spawnSync("taskkill", ["/PID", String(result.pid), "/T", "/F"], {
        stdio: "ignore",
        timeout: 15000,
        windowsHide: true,
      });
    }
    throw new Error(`npm install 启动失败（timeout=${installTimeoutMs}ms）：${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`npm install 失败（退出码 ${result.status}）\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  }

  const installedRoot = join(prefix, "node_modules", config.packageName);
  await stat(join(installedRoot, "package.json"));
  await stat(join(installedRoot, "node_modules", "yauzl", "package.json"));
  await checkPlatformBindingFiles(installedRoot, actualPlatform);
  console.log(`[npm-install] 已安装到 ${installedRoot}`);

  const suite = await runRuntimeSuite(installedRoot, {
    version: options.version,
    upstreamVersion: options["upstream-version"],
  });
  console.log(`[npm-install] --version：${suite.printedVersion}`);
  console.log(`[npm-install] ${suite.keyring}`);
  console.log(`[npm-install] Web：http://127.0.0.1:${suite.web.port}/ (${suite.web.htmlLength} 字节)`);
  console.log(`[npm-install] 协议会话通过：mock 请求 ${suite.protocol.mockRequestCount} 次，回复=${suite.protocol.replySeen}`);
  if (suite.ui) console.log(`[npm-install] UI 项目创建/对话通过：${suite.ui.projectName}`);
  console.log(`[npm-install] 通过：npm 安装后的包可运行 CLI / keyring / Web / 会话（${actualPlatform}）`);
} finally {
  try {
    await rm(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 1000 });
  } catch (error) {
    // 清理失败不能掩盖真正的安装/运行失败；Windows 上残留的 npm 进程可能短暂占用目录。
    console.warn(
      `[npm-install] 临时目录清理失败（保留 ${work}）：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

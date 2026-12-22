#!/usr/bin/env node
// 对最终 Release/npm 兼容压缩包做结构与依赖静态验收。
//
// 这一关专门防止历史上出现过的问题：npm pack 规则裁掉根 node_modules 后，
// 包能解压、部分命令能跑，但 server/entry-http.js 缺少 yauzl 等根依赖。
//
// 用法：node scripts/verify-static.mjs --tgz <tgz> --version <构建版本> --upstream-version <上游版本> [--channel pre|stable]

import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { loadConfig, parseArgs, readJson, requireArgs, tarExecutable } from "./lib/common.mjs";
import { extractPackage } from "./lib/runtime-checks.mjs";

const REQUIRED_ROOT_MODULES = [
  "@hono/node-server",
  "@hono/node-ws",
  "@napi-rs/keyring",
  "ssh2",
  "node-pty",
  "undici",
  "axios",
  "form-data",
  "combined-stream",
  "follow-redirects",
  "proxy-from-env",
  "ws",
  "hono",
  "yaml",
  "yazl",
  "yauzl",
  "node-forge",
];

const PLATFORM_PACKAGES = [
  { name: "keyring-darwin-arm64", os: "darwin" },
  { name: "keyring-darwin-x64", os: "darwin" },
  { name: "keyring-linux-arm64-gnu", os: "linux" },
  { name: "keyring-linux-x64-gnu", os: "linux" },
  { name: "keyring-win32-arm64-msvc", os: "windows" },
  { name: "keyring-win32-x64-msvc", os: "windows" },
];

function assert(condition, message, errors) {
  if (condition) {
    console.log(`[static] OK  ${message}`);
  } else {
    console.error(`[static] FAIL ${message}`);
    errors.push(message);
  }
}

async function assertNativeBinary(file, osName, label, errors) {
  const data = await readFile(file);
  const hex = data.subarray(0, 4).toString("hex");
  let ok = data.length >= 4096;
  if (osName === "linux") ok = ok && hex === "7f454c46";
  else if (osName === "windows") ok = ok && data[0] === 0x4d && data[1] === 0x5a;
  else if (osName === "darwin") {
    ok = ok && ["cffaedfe", "feedfacf", "cafebabe", "bebafeca", "cafebabf", "bfbafeca"].includes(hex);
  }
  assert(ok, `${label} 是有效原生二进制（${data.length} 字节，魔数 ${hex}）`, errors);
}

async function assertPeForArch(file, arch, label, errors) {
  const data = await readFile(file).catch(() => undefined);
  if (!data || data.length < 4096 || data[0] !== 0x4d || data[1] !== 0x5a) {
    assert(false, `${label} 是有效 Windows PE 文件`, errors);
    return;
  }
  const peOffset = data.readUInt32LE(60);
  const signatureOk =
    peOffset + 6 <= data.length && data.toString("ascii", peOffset, peOffset + 4) === "PE\0\0";
  const machine = signatureOk ? data.readUInt16LE(peOffset + 4) : 0;
  const expected = arch === "arm64" ? 0xaa64 : 0x8664;
  assert(
    signatureOk && machine === expected,
    `${label} 是有效 ${arch} PE（${data.length} 字节，machine=0x${machine.toString(16)}）`,
    errors,
  );
}

const config = await loadConfig();
const options = parseArgs(process.argv.slice(2));
requireArgs(options, ["tgz", "version", "upstream-version"]);
const tgz = resolve(options.tgz);

const errors = [];
const work = await mkdtemp(join(tmpdir(), "zcode-static-"));

try {
  // 压缩包路径安全与顶层结构
  const listing = spawnSync(tarExecutable(), ["-tzf", tgz], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  assert(listing.status === 0, "tgz 可被 tar 列出", errors);
  const entries = (listing.stdout || "").split(/\r?\n/).filter(Boolean);
  assert(entries.length > 5000, `tgz 条目数量充足（${entries.length}）`, errors);
  assert(
    entries.every((entry) => !entry.startsWith("/") && !entry.split("/").includes("..")),
    "tgz 不含绝对路径或 .. 路径",
    errors,
  );
  assert(
    entries.filter((entry) => entry.startsWith("package/")).length === entries.length,
    "tgz 所有条目都在 package/ 顶层目录下（npm 兼容格式）",
    errors,
  );

  const root = await extractPackage(tgz, work);

  const pkg = await readJson(join(root, "package.json"));
  assert(pkg.name === config.packageName, `package.json name=${config.packageName}`, errors);
  assert(pkg.version === options.version, `package.json version=${options.version}`, errors);
  assert(pkg.type === "module", "package.json type=module", errors);
  assert(pkg.license === "Apache-2.0", "package.json license=Apache-2.0", errors);
  assert(pkg.bin?.zcode === "bin/zcode.mjs", "package.json bin.zcode 指向 bin/zcode.mjs", errors);
  assert(
    pkg.zcodeUpstream?.version === options["upstream-version"],
    `package.json zcodeUpstream.version=${options["upstream-version"]}`,
    errors,
  );
  assert(/^[0-9a-f]{40}$/.test(pkg.zcodeUpstream?.commit ?? ""), "package.json 记录上游 40 位 commit", errors);
  if (options.channel) {
    assert(pkg.zcodeRelease?.channel === options.channel, `package.json zcodeRelease.channel=${options.channel}`, errors);
  }
  const manualStableBuild =
    options.channel === "stable" && process.env.ZCODE_ALLOW_STABLE_MANUAL === "true";
  if (manualStableBuild) {
    assert(pkg.zcodeRelease?.channel === "stable", "人工正式版构建的包通道必须是 stable", errors);
    assert(/^\d+\.\d+\.\d+$/.test(pkg.version ?? ""), "人工正式版构建的版本号必须是 X.Y.Z", errors);
  } else if (config.release?.previewOnly === true) {
    const preSuffix = String(config.release?.preSuffix || "pre").trim() || "pre";
    assert(pkg.zcodeRelease?.channel === "pre", "previewOnly 模式下包通道必须是 pre", errors);
    assert(
      new RegExp(`-${preSuffix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.\\d+$`).test(pkg.version ?? ""),
      `previewOnly 模式下版本号必须是 -${preSuffix}.N`,
      errors,
    );
  }

  const requiredFiles = [
    "bin/zcode.mjs",
    "agent/zcode.cjs",
    "agent/provider/zcode-builtin.json",
    "agent/THIRD-PARTY-NOTICES.md",
    "agent/node_modules/playwright-core/package.json",
    "server/entry-http.js",
    "web/index.html",
    "node_modules/yauzl/package.json",
    "node_modules/@napi-rs/keyring/index.js",
    "agent/node_modules/@napi-rs/keyring/index.js",
    "tools/runtime-host/win32-x64/zcode-runtime-host.exe",
    "tools/runtime-host/win32-arm64/zcode-runtime-host.exe",
    "README.md",
    "README.en.md",
    "LICENSE",
    "NOTICE.md",
  ];
  for (const relative of requiredFiles) {
    const info = await stat(join(root, relative)).catch(() => undefined);
    assert(info?.isFile() && info.size > 100, `关键文件存在且非空：${relative}`, errors);
  }

  const rootModulesDir = join(root, "node_modules");
  const topModules = await readdir(rootModulesDir);
  assert(topModules.length >= 25, `根 node_modules 顶层目录数量 ${topModules.length} ≥ 25`, errors);
  for (const moduleName of REQUIRED_ROOT_MODULES) {
    const info = await stat(join(rootModulesDir, ...moduleName.split("/"), "package.json")).catch(() => undefined);
    assert(info?.isFile(), `根依赖存在：${moduleName}`, errors);
  }

  assert(pkg.files?.includes("tools"), "package.json files 包含 tools", errors);

  const keyringScopes = [
    { label: "root", dir: join(root, "node_modules", "@napi-rs") },
    { label: "agent", dir: join(root, "agent", "node_modules", "@napi-rs") },
  ];
  for (const { label, dir } of keyringScopes) {
    const scopeEntries = await readdir(dir);
    for (const { name, os } of PLATFORM_PACKAGES) {
      assert(scopeEntries.includes(name), `${label} keyring 平台包存在：${name}`, errors);
      const packageDir = join(dir, name);
      const nativeFiles = (await readdir(packageDir).catch(() => [])).filter((entry) => entry.endsWith(".node"));
      assert(nativeFiles.length === 1, `${label}/${name} 恰好有一个 .node 文件`, errors);
      if (nativeFiles.length === 1) {
        await assertNativeBinary(
          join(packageDir, nativeFiles[0]),
          os,
          `${label}/${name}/${nativeFiles[0]}`,
          errors,
        );
      }
    }
  }

  await assertPeForArch(
    join(root, "tools", "runtime-host", "win32-x64", "zcode-runtime-host.exe"),
    "x64",
    "runtime-host win32-x64",
    errors,
  );
  await assertPeForArch(
    join(root, "tools", "runtime-host", "win32-arm64", "zcode-runtime-host.exe"),
    "arm64",
    "runtime-host win32-arm64",
    errors,
  );

  const brokenSymlinks = [];
  for (const entry of entries) {
    const target = join(work, entry);
    const info = await stat(target).catch(() => undefined);
    if (!info) brokenSymlinks.push(entry);
  }
  assert(brokenSymlinks.length === 0, `解压后无失效条目${brokenSymlinks.length ? `：${brokenSymlinks.slice(0, 5).join(", ")}` : ""}`, errors);

  if (errors.length > 0) {
    throw new Error(`静态验收失败，共 ${errors.length} 项：\n- ${errors.join("\n- ")}`);
  }
  console.log(`[static] 通过：${pkg.name}@${pkg.version} 结构、依赖闭包与六个平台 keyring 绑定均正常`);
} finally {
  await rm(work, { recursive: true, force: true });
}

#!/usr/bin/env node
// 构建/校验 Windows runtime host（win32-x64 与 win32-arm64）。
// 上游 build:zcode 不会自动产出该 helper；不随包携带会导致 Windows 上 `zcode --web` 启动 agent 失败。
// 需要 CMake 与交叉编译工具链（Ubuntu: g++-mingw-w64-x86-64；arm64 需 clang mingw 或 Windows runner）。
//
// 用法：node scripts/build-runtime-host.mjs --source .build/src/zcode [--archs x64,arm64]

import { existsSync } from "node:fs";
import { cp, mkdir, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";

import { parseArgs, repoRoot, run } from "./lib/common.mjs";

const options = parseArgs(process.argv.slice(2), {
  source: ".build/src/zcode",
  archs: "x64,arm64",
  "input-dir": "",
});
const sourceRoot = resolve(repoRoot, options.source ?? ".build/src/zcode");
const inputDir = options["input-dir"] ? resolve(repoRoot, options["input-dir"]) : null;

function detectWindowsCmakeGenerator() {
  if (process.env.ZCODE_WINDOWS_CMAKE_GENERATOR) return process.env.ZCODE_WINDOWS_CMAKE_GENERATOR;
  const roots = [
    process.env.ProgramFiles,
    process.env["ProgramFiles(x86)"],
    "C:/Program Files",
    "C:/Program Files (x86)",
  ].filter(Boolean);
  for (const programFiles of roots) {
    const vsRoot = join(programFiles, "Microsoft Visual Studio");
    if (existsSync(join(vsRoot, "18"))) return "Visual Studio 18 2026";
    if (existsSync(join(vsRoot, "2022"))) return "Visual Studio 17 2022";
  }
  return undefined;
}
const windowsCmakeGenerator = process.platform === "win32" ? detectWindowsCmakeGenerator() : undefined;
if (windowsCmakeGenerator) console.log(`[runtime-host] CMake generator: ${windowsCmakeGenerator}`);
const archs = String(options.archs)
  .split(",")
  .map((item) => item.trim())
  .filter(Boolean);
if (archs.length === 0) throw new Error("--archs 不能为空");
const supported = new Set(["x64", "arm64"]);
for (const arch of archs) {
  if (!supported.has(arch)) throw new Error(`不支持的 Windows runtime-host 架构：${arch}`);
}

function assertPe(file, arch, bytes) {
  if (bytes.length < 4096) throw new Error(`runtime-host 文件过小：${file}`);
  if (bytes[0] !== 0x4d || bytes[1] !== 0x5a) throw new Error(`runtime-host 不是 PE 文件：${file}`);
  const peOffset = bytes.readUInt32LE(60);
  if (bytes.toString("ascii", peOffset, peOffset + 4) !== "PE\0\0") {
    throw new Error(`runtime-host PE 头无效：${file}`);
  }
  const machine = bytes.readUInt16LE(peOffset + 4);
  const expected = arch === "arm64" ? 0xaa64 : 0x8664;
  if (machine !== expected) {
    throw new Error(`runtime-host 架构不匹配：期望 ${arch}，实际 machine=0x${machine.toString(16)}`);
  }
}

const buildScript = join(sourceRoot, "scripts", "build-windows-runtime-host.mjs");
await stat(buildScript);

for (const arch of archs) {
  const outputDir = join(sourceRoot, "packages", "desktop", "bundled-tools", `win32-${arch}`, "runtime-host");
  const target = join(outputDir, "zcode-runtime-host.exe");
  if (inputDir) {
    const source = join(inputDir, `win32-${arch}`, "zcode-runtime-host.exe");
    console.log(`[runtime-host] stage win32-${arch}: ${source} → ${target}`);
    await mkdir(outputDir, { recursive: true });
    await cp(source, target);
  } else {
    console.log(`[runtime-host] build win32-${arch} → ${outputDir}`);
    run(process.execPath, [buildScript, `--arch=${arch}`, `--output-dir=${outputDir}`], {
      cwd: sourceRoot,
      env: {
        ...process.env,
        ...(windowsCmakeGenerator ? { ZCODE_WINDOWS_CMAKE_GENERATOR: windowsCmakeGenerator } : {}),
        ...(arch === "arm64" && process.env.ZCODE_WINDOWS_ARM64_CXX
          ? { ZCODE_WINDOWS_CXX: process.env.ZCODE_WINDOWS_ARM64_CXX }
          : {}),
      },
    });
  }
  const bytes = await readFile(target);
  assertPe(target, arch, bytes);
  console.log(`[runtime-host] OK win32-${arch}（${bytes.length} 字节）`);
}

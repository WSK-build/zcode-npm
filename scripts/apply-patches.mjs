#!/usr/bin/env node
// 在上游源码树上顺序应用本仓库维护的源码级补丁。
// 补丁失败（上下文不匹配/已应用/路径异常）必须立即中止构建，避免静默产出坏包。
//
// 用法：node scripts/apply-patches.mjs --source .build/src/zcode [--patches patches/upstream] [--manifest .build/patches.json]

import { readdir, writeFile, mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import { parseArgs, repoRoot, requireArgs, run, sha256File } from "./lib/common.mjs";

const options = parseArgs(process.argv.slice(2), {
  source: ".build/src/zcode",
  patches: "patches/upstream",
  manifest: ".build/patches.json",
});
requireArgs(options, ["source"]);

const sourceRoot = resolve(repoRoot, options.source);
const patchesDir = resolve(repoRoot, options.patches);
const manifestPath = resolve(repoRoot, options.manifest);

const entries = (await readdir(patchesDir, { withFileTypes: true }))
  .filter((entry) => entry.isFile() && entry.name.endsWith(".patch"))
  .map((entry) => entry.name)
  .sort();
if (entries.length === 0) throw new Error(`补丁目录为空或不存在：${patchesDir}`);

// 源码解压在仓库的 .build/ 下（被 .gitignore 忽略）；普通 git apply 会静默跳过被忽略路径。
// 设置 GIT_CEILING_DIRECTORIES 阻止向上发现宿主仓库，让 git apply 按纯文件树应用并严格校验。
const applyEnv = { ...process.env, GIT_CEILING_DIRECTORIES: dirname(sourceRoot) };

const applied = [];
for (const name of entries) {
  const patchPath = join(patchesDir, name);
  console.log(`[patches] check ${name}`);
  run("git", ["apply", "--check", "--ignore-whitespace", "--whitespace=nowarn", patchPath], { cwd: sourceRoot, env: applyEnv });
  console.log(`[patches] apply ${name}`);
  run("git", ["apply", "--ignore-whitespace", "--whitespace=nowarn", patchPath], { cwd: sourceRoot, env: applyEnv });
  // 反向校验：确保补丁真实写入文件，而不是被静默跳过。
  run("git", ["apply", "--reverse", "--check", "--ignore-whitespace", "--whitespace=nowarn", patchPath], {
    cwd: sourceRoot,
    env: applyEnv,
  });
  applied.push({ name, sha256: await sha256File(patchPath) });
}

await mkdir(dirname(manifestPath), { recursive: true });
await writeFile(
  manifestPath,
  `${JSON.stringify({ appliedAt: new Date().toISOString(), patches: applied }, null, 2)}\n`,
);

console.log(`[patches] 已应用 ${applied.length} 个源码补丁：${applied.map((item) => item.name).join(", ")}`);
console.log(`[patches] 清单：${manifestPath}`);

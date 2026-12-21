#!/usr/bin/env node
// 隐私审计：扫描仓库（或指定路径）中的本地绝对路径、密钥/凭据、个人邮箱等。
// 构建/发布前必须通过；发现任何命中即失败。
//
// 用法：node scripts/verify-privacy.mjs [--root .] [--path dist/release-notes.md ...]

import { resolve } from "node:path";

import { parseArgs, repoRoot } from "./lib/common.mjs";
import { formatFindings, scanPaths } from "./lib/privacy-audit.mjs";

const options = parseArgs(process.argv.slice(2));
const root = options.root ? resolve(repoRoot, options.root) : repoRoot;
const extraPaths = [];
if (options.paths) {
  for (const item of String(options.paths).split(",")) {
    if (item.trim()) extraPaths.push(resolve(repoRoot, item.trim()));
  }
}
const targets = [root, ...extraPaths];
const findings = await scanPaths(targets, { root });
if (findings.length > 0) {
  console.error(formatFindings(findings));
  throw new Error(`隐私审计失败：发现 ${findings.length} 处敏感/本地信息`);
}
console.log(formatFindings(findings));

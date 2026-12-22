#!/usr/bin/env node
// 一次构建的完整流程：
//   上游源码 → 官方构建（pnpm install / build:sea:prepare / build:zcode）
//   → 补 keyring 平台绑定 → 组装目录 → 生成 npm 兼容 tgz + Release 资产
//
// 说明：
//   - 最终 npm 兼容压缩包直接由 tar 归档生成（顶层目录必须是 package/），
//     不再调用 `npm pack`：npm pack 会按 packlist 规则裁掉未被声明为 bundled 的
//     node_modules，曾导致发布包缺少根依赖（如 yauzl），`zcode --web` 直接崩溃。
//   - 构建阶段只产出并做静态校验，不做任何发布；运行验证由后续多平台验收任务完成。
//
// 用法：node scripts/build.mjs --source .build/src/zcode --out dist

import { spawnSync } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

import { formatMb, isTrue, loadConfig, parseArgs, readJson, repoRoot, sha256File, tarExecutable } from "./lib/common.mjs";

function run(command, args, options = {}) {
  console.log(`\n$ ${command} ${args.join(" ")}`);
  const result = spawnSync(command, args, {
    stdio: "inherit",
    ...(process.platform === "win32" && command === "pnpm" ? { shell: true } : {}),
    ...options,
  });
  if (result.error) throw new Error(`无法执行 ${command}：${result.error.message}`);
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} 失败（退出码 ${result.status}）`);
}

const config = await loadConfig();
const options = parseArgs(process.argv.slice(2), { source: ".build/src/zcode", out: "dist" });
const sourceRoot = resolve(repoRoot, options.source);
const out = resolve(repoRoot, options.out);
const upstream = await readJson(resolve(repoRoot, ".build/upstream.json"));
const skipUpstreamBuild = isTrue(options["skip-upstream-build"]);

const { version: upstreamVersion, buildVersion: version, channel, commit } = upstream;
if (!version) throw new Error(".build/upstream.json 缺少 buildVersion");
const promotedFromPreTag = channel === "stable" ? process.env.STABLE_PRE_TAG?.trim() : undefined;
if (channel === "stable" && !promotedFromPreTag) {
  throw new Error("正式版构建缺少 STABLE_PRE_TAG，无法记录来源预览版");
}
if (channel !== "stable" && process.env.STABLE_PRE_TAG) {
  throw new Error("STABLE_PRE_TAG 只能用于 stable 构建");
}

// 0) 应用本仓库维护的源码级补丁（keyring 闭包、Windows runtime host、UTF-8 控制台、Web host 身份）
run("node", [
  resolve(repoRoot, "scripts/apply-patches.mjs"),
  "--source",
  sourceRoot,
  "--patches",
  resolve(repoRoot, "patches/upstream"),
  "--manifest",
  resolve(repoRoot, ".build/patches.json"),
]);
const patchesManifest = await readJson(resolve(repoRoot, ".build/patches.json"));

const repository = process.env.GITHUB_REPOSITORY || config.repository;
const packageName = config.packageName;
const tag = `v${version}`;
const releaseBaseUrl = (process.env.RELEASE_BASE_URL || `https://github.com/${repository}/releases/download/${tag}`).replace(
  /\/$/,
  "",
);
const repositoryUrl = `git+https://github.com/${repository}.git`;

await mkdir(out, { recursive: true });

// 1) 官方构建
// CI 上 pnpm 链接阶段偶发 ERR_PNPM_ENOENT（临时目录 rename 失败），重试可自愈。
function installDependencies(cwd) {
  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const result = spawnSync("pnpm", ["install", "--frozen-lockfile"], {
      cwd,
      stdio: "inherit",
      ...(process.platform === "win32" ? { shell: true } : {}),
    });
    if (result.status === 0) return;
    if (attempt === maxAttempts) {
      throw new Error(`pnpm install --frozen-lockfile 失败（已重试 ${maxAttempts} 次）`);
    }
    console.warn(`[install] 第 ${attempt} 次安装异常退出，10 秒后重试（${attempt}/${maxAttempts}）`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000);
  }
}

// 1.5) 构建/暂存 Windows runtime host（x64 / arm64），供上游 stageWindowsRuntimeHost 放入包内 tools/
const runtimeHostArgs = [
  resolve(repoRoot, "scripts/build-runtime-host.mjs"),
  "--source",
  sourceRoot,
  "--archs",
  "x64,arm64",
];
if (options["runtime-host-dir"]) {
  runtimeHostArgs.push("--input-dir", resolve(repoRoot, String(options["runtime-host-dir"])));
}
run("node", runtimeHostArgs);

if (skipUpstreamBuild) {
  console.log("[build] 跳过上游编译步骤，复用已有的 packages/*/dist 输出（仅本地调试用）");
  run("pnpm", ["build:zcode", "--skip-build", "--base-url", `${releaseBaseUrl}/`], { cwd: sourceRoot });
} else {
  installDependencies(sourceRoot);
  run("pnpm", ["build:sea:prepare"], { cwd: sourceRoot });
  run("pnpm", ["build:zcode", "--base-url", `${releaseBaseUrl}/`], { cwd: sourceRoot });
}

const officialTarball = resolve(sourceRoot, "dist/zcode/releases", upstreamVersion, `zcode-${upstreamVersion}.tar.gz`);
await stat(officialTarball);

// 2) 补 keyring 并重新组装运行时压缩包（中间产物，不作为 Release 资产）
const patchedTarball = resolve(repoRoot, ".build", `zcode-runtime-${version}.tar.gz`);
run("node", [
  resolve(repoRoot, "scripts/patch-keyring.mjs"),
  "--tarball",
  officialTarball,
  "--out",
  patchedTarball,
  "--upstream",
  sourceRoot,
]);

// 3) 组装 npm 兼容包目录。顶层目录名必须是 package，安装器与 npm 才识别。
const packageStage = await mkdtemp(join(tmpdir(), "zcode-npm-pack-"));
const packageDir = join(packageStage, "package");
await mkdir(packageDir, { recursive: true });

let npmTarball;
try {
  run(tarExecutable(), ["-xzf", patchedTarball, "-C", packageDir, "--strip-components=1"]);

  await cp(resolve(repoRoot, "README.md"), join(packageDir, "README.md"));
  await cp(resolve(repoRoot, "README.en.md"), join(packageDir, "README.en.md"));
  // Apache-2.0 第 4 条：随再分发保留上游 LICENSE 与 NOTICE 原文（构建时从上游源码原样拷入）。
  await cp(join(sourceRoot, "LICENSE"), join(packageDir, "LICENSE"));
  await cp(join(sourceRoot, "NOTICE.md"), join(packageDir, "NOTICE.md"));
  const thirdPartyNotices = join(packageDir, "agent", "THIRD-PARTY-NOTICES.md");
  await stat(thirdPartyNotices).catch(() => {
    throw new Error("构建产物缺少 agent/THIRD-PARTY-NOTICES.md，无法满足再分发声明");
  });

  await writeFile(
    join(packageDir, "package.json"),
    `${JSON.stringify(
      {
        name: packageName,
        version,
        description: `Unofficial third-party build of ZCode v${upstreamVersion} (command-line edition). Not affiliated with Z.ai.`,
        license: "Apache-2.0",
        type: "module",
        bin: { zcode: "bin/zcode.mjs" },
        files: [
          "bin",
          "agent",
          "server",
          "web",
          "tools",
          "node_modules",
          "README.md",
          "README.en.md",
          "LICENSE",
          "NOTICE.md",
        ],
        engines: { node: config.nodeVersion },
        repository: { type: "git", url: repositoryUrl },
        zcodeUpstream: {
          repository: upstream.repository,
          commit,
          version: upstreamVersion,
        },
        zcodeRelease: { channel, version, tag },
      },
      null,
      2,
    )}\n`,
  );

  npmTarball = join(out, `${packageName}-${version}.tgz`);
  run(tarExecutable(), ["-czf", npmTarball, "-C", packageStage, "package"]);
} finally {
  await rm(packageStage, { recursive: true, force: true });
}

// 4) Release 其余资产
const sourceSnapshot = resolve(repoRoot, ".build", `zcode-src-${upstreamVersion}.tar.gz`);
await stat(sourceSnapshot);
const sourceAsset = join(out, `zcode-src-${upstreamVersion}.tar.gz`);
await cp(sourceSnapshot, sourceAsset);

const installerTemplate = await readFile(resolve(repoRoot, "scripts/install.sh.tpl"), "utf8");
const installScript = join(out, "install.sh");
await writeFile(installScript, installerTemplate.replaceAll("{{BASE_URL}}", releaseBaseUrl));
await chmod(installScript, 0o755);

const npmTarballSha256 = await sha256File(npmTarball);
const sourceSha256 = await sha256File(sourceAsset);

const latestJson = join(out, "latest.json");
await writeFile(
  latestJson,
  `${JSON.stringify(
    {
      name: packageName,
      version,
      tag,
      channel,
      prerelease: channel === "pre",
      upstreamVersion,
      upstreamCommit: commit,
      upstreamRepository: upstream.repository,
      appliedPatches: patchesManifest.patches ?? [],
      ...(promotedFromPreTag ? { promotedFromPreTag } : {}),
      releaseBaseUrl,
      tarball: `${packageName}-${version}.tgz`,
      sha256: npmTarballSha256,
      sourceTarball: `zcode-src-${upstreamVersion}.tar.gz`,
      sourceSha256,
      createdAt: new Date().toISOString(),
    },
    null,
    2,
  )}\n`,
);

const hashedAssets = [npmTarball, sourceAsset, installScript, latestJson];
const shaLines = [];
for (const asset of hashedAssets) {
  shaLines.push(`${await sha256File(asset)}  ${basename(asset)}`);
}
const shaFile = join(out, "sha256.txt");
await writeFile(shaFile, `${shaLines.join("\n")}\n`);

console.log(`\n[build] 包：${packageName}@${version}（${channel}，上游 v${upstreamVersion} @ ${commit.slice(0, 8)}）`);
console.log(`[build] npm 兼容压缩包：${npmTarball}（${formatMb((await stat(npmTarball)).size)}）`);
console.log(`[build] 源码快照：${sourceAsset}（${formatMb((await stat(sourceAsset)).size)}）`);
console.log("[build] 其余资产：install.sh / latest.json / sha256.txt");

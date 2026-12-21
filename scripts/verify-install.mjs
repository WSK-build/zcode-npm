#!/usr/bin/env node
// 端到端验证 Release 安装路径：
//   本地 HTTP 服务托管 dist 资产 → 以 ZCODE_DIST_BASE_URL 指向该服务执行 install.sh
//   → 验证生成的 zcode 包装命令与整套运行时（CLI / keyring / Web）。
//
// 用法：node scripts/verify-install.mjs --dist <dist目录> --version <构建版本> --upstream-version <上游版本>

import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";

import { parseArgs, requireArgs } from "./lib/common.mjs";
import { runChecked, runRuntimeSuite } from "./lib/runtime-checks.mjs";

const options = parseArgs(process.argv.slice(2));
requireArgs(options, ["dist", "version"]);
const distDir = resolve(options.dist);
const version = options.version;
const upstreamVersion = options["upstream-version"];

const contentType = (file) => {
  if (file.endsWith(".json")) return "application/json; charset=utf-8";
  if (file.endsWith(".tgz") || file.endsWith(".gz")) return "application/gzip";
  if (file.endsWith(".sh")) return "text/x-shellscript; charset=utf-8";
  return "application/octet-stream";
};

const server = createServer(async (request, response) => {
  try {
    const pathname = decodeURIComponent(new URL(request.url ?? "/", "http://127.0.0.1").pathname);
    const relativePath = pathname.replace(/^\/+/, "");
    const file = resolve(distDir, relativePath);
    const rel = relative(distDir, file);
    if (!rel || rel.startsWith("..") || rel.startsWith(sep)) {
      response.writeHead(403).end("forbidden");
      return;
    }
    const info = await stat(file);
    if (!info.isFile()) {
      response.writeHead(404).end("not found");
      return;
    }
    response.writeHead(200, {
      "content-type": contentType(file),
      "content-length": info.size,
    });
    createReadStream(file).pipe(response);
  } catch {
    response.writeHead(404).end("not found");
  }
});

await new Promise((resolvePromise, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", resolvePromise);
});
const port = server.address().port;
const baseUrl = `http://127.0.0.1:${port}`;
const work = await mkdtemp(join(tmpdir(), "zcode-install-"));

try {
  const home = join(work, "home");
  const installDir = join(work, "runtime");
  const binDir = join(work, "bin");
  await mkdir(home, { recursive: true });

  const installScript = join(distDir, "install.sh");
  await stat(installScript);
  console.log(`[install] 本地托管 ${distDir} → ${baseUrl}`);
  const result = await new Promise((resolvePromise, reject) => {
    const child = spawn("sh", [installScript], {
      cwd: work,
      env: {
        ...process.env,
        HOME: home,
        ZCODE_DIST_BASE_URL: baseUrl,
        ZCODE_DIST_HOME: installDir,
        ZCODE_DIST_BIN_DIR: binDir,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("install.sh 执行超时（300s）"));
    }, 300000);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolvePromise({ status: code ?? 1, signal, stdout, stderr });
    });
  });
  if (result.status !== 0) {
    throw new Error(`install.sh 失败（退出码 ${result.status}）\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  }
  console.log(result.stdout.trim());
  if (!result.stdout.includes(`ZCode ${version} installed`)) {
    throw new Error(`install.sh 输出与预期版本不一致：\n${result.stdout}`);
  }
  if (!result.stdout.includes("Run: zcode (TUI) or zcode --web (Web)")) {
    throw new Error("install.sh 输出缺少运行提示");
  }

  const wrapper = join(binDir, "zcode");
  await stat(wrapper);
  const versionResult = runChecked(wrapper, ["--version"], { cwd: work, label: "已安装的 zcode --version" });
  if (!(versionResult.stdout || "").includes(version)) {
    throw new Error(`安装后的 zcode --version 输出异常：${versionResult.stdout}`);
  }
  const current = join(installDir, "current");
  const suite = await runRuntimeSuite(current, { version, upstreamVersion });
  console.log(`[install] 已安装命令：${versionResult.stdout.trim()}`);
  console.log(`[install] ${suite.keyring}`);
  console.log(`[install] Web：http://127.0.0.1:${suite.web.port}/ (${suite.web.htmlLength} 字节)`);
  console.log(`[install] 协议会话通过：mock 请求 ${suite.protocol.mockRequestCount} 次，回复=${suite.protocol.replySeen}`);
  console.log(`[install] 通过：install.sh 下载 → 校验 → 解压 → 运行全链路正常`);
} finally {
  await new Promise((resolvePromise) => server.close(resolvePromise));
  await rm(work, { recursive: true, force: true });
}

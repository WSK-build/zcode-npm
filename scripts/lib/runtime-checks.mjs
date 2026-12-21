import { spawn, spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { tarExecutable } from "./common.mjs";
import { startMockProvider, writeMockProviderConfig } from "./mock-provider.mjs";
import { runProtocolChecks } from "./protocol-checks.mjs";

export function platformPackageFor(platform = process.platform, arch = process.arch) {
  const table = {
    "linux-x64": "linux-x64-gnu",
    "linux-arm64": "linux-arm64-gnu",
    "darwin-arm64": "darwin-arm64",
    "darwin-x64": "darwin-x64",
    "win32-x64": "win32-x64-msvc",
    "win32-arm64": "win32-arm64-msvc",
  };
  const result = table[`${platform}-${arch}`];
  if (!result) throw new Error(`没有为 ${platform}/${arch} 定义 keyring 平台包`);
  return result;
}

export function runChecked(command, args, options = {}) {
  const { label = `${command} ${args.join(" ")}`, timeout = 120000, ...spawnOptions } = options;
  const result = spawnSync(command, args, {
    encoding: "utf8",
    timeout,
    ...(process.platform === "win32" && command === "npm" ? { shell: true } : {}),
    ...spawnOptions,
  });
  if (result.error) throw new Error(`${label} 执行失败：${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(
      `${label} 失败（退出码 ${result.status}）\nstdout:\n${result.stdout ?? ""}\nstderr:\n${result.stderr ?? ""}`,
    );
  }
  return result;
}

export async function extractPackage(tgz, destination) {
  await mkdir(destination, { recursive: true });
  const result = spawnSync(tarExecutable(), ["-xzf", tgz, "-C", destination], { stdio: "inherit" });
  if (result.error) throw new Error(`解压失败：${result.error.message}`);
  if (result.status !== 0) throw new Error(`解压失败：${tgz}`);
  const root = join(destination, "package");
  const entries = await readdir(root);
  if (entries.length === 0) throw new Error("package/ 目录为空");
  return root;
}

export async function checkPlatformBindingFiles(root, expectedPackage = platformPackageFor()) {
  const candidates = [
    join(root, "node_modules", "@napi-rs", `keyring-${expectedPackage}`),
    join(root, "agent", "node_modules", "@napi-rs", `keyring-${expectedPackage}`),
  ];
  let firstNative;
  for (const scopeDir of candidates) {
    const names = await readdir(scopeDir);
    const native = names.filter((name) => name.endsWith(".node"));
    if (native.length !== 1) throw new Error(`${scopeDir} 应当包含一个 .node，实际 ${native.length}`);
    firstNative ??= join(scopeDir, native[0]);
  }
  for (const scope of [
    join(root, "node_modules", "@napi-rs", "keyring"),
    join(root, "agent", "node_modules", "@napi-rs", "keyring"),
  ]) {
    await stat(join(scope, "index.js"));
  }
  return firstNative;
}

export function checkKeyringLoads(root) {
  const serverEntry = join(root, "server", "entry-http.js");
  const agentEntry = join(root, "agent", "zcode.cjs");
  const code = [
    "const { createRequire } = require('node:module');",
    "const path = require('node:path');",
    "for (const target of process.argv.slice(1)) {",
    "  const req = createRequire(path.resolve(target));",
    "  const mod = req('@napi-rs/keyring');",
    "  const keys = Object.keys(mod || {});",
    "  if (keys.length === 0) { console.error('empty keyring exports at ' + target); process.exit(2); }",
    "  console.log('KEYRING_OK ' + path.basename(target) + ' ' + keys.sort().join(','));",
    "}",
  ].join("\n");
  const result = runChecked(process.execPath, ["-e", code, serverEntry, agentEntry], {
    cwd: root,
    label: "加载 server/agent 的 @napi-rs/keyring",
  });
  const lines = (result.stdout || "").trim().split(/\r?\n/).filter((line) => line.startsWith("KEYRING_OK"));
  if (lines.length !== 2) throw new Error(`keyring 输出异常：${result.stdout}`);
  return lines.join("; ");
}

async function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close((error) => (error ? reject(error) : resolvePort(port)));
    });
  });
}

function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolvePromise) => {
    const timer = setTimeout(resolvePromise, timeoutMs);
    timer.unref?.();
    child.once("exit", () => {
      clearTimeout(timer);
      resolvePromise();
    });
  });
}

async function terminateChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    await waitForExit(child, 5000);
    return;
  }
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {}
  }
  await waitForExit(child, 5000);
  if (child.exitCode === null) {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {}
    }
    await waitForExit(child, 3000);
  }
}

export async function prepareIsolatedEnvironment() {
  const scratch = await mkdtemp(join(tmpdir(), "zcode-verify-"));
  const home = join(scratch, "home");
  // 上游文档建议隔离运行时同时把 HOME/USERPROFILE/ZCODE_DATA_BASE_DIR 指向同一临时目录，
  // 避免不同模块分别按 HOME 与数据基目录解析导致配置分叉。
  const dataBaseDir = home;
  const workspace = join(scratch, "workspace");
  const appData = join(scratch, "appdata");
  const localAppData = join(scratch, "localappdata");
  const xdgConfig = join(scratch, "xdg-config");
  const xdgData = join(scratch, "xdg-data");
  const xdgState = join(scratch, "xdg-state");
  const xdgCache = join(scratch, "xdg-cache");
  const xdgRuntime = join(scratch, "xdg-runtime");
  const credentialSecretFile = join(scratch, "credential-secret");
  for (const dir of [
    home,
    workspace,
    appData,
    localAppData,
    xdgConfig,
    xdgData,
    xdgState,
    xdgCache,
    xdgRuntime,
  ]) {
    await mkdir(dir, { recursive: true });
  }
  // 仅用于隔离环境中的 headless 凭据加密；不是绕过 keyring 缺失检查（模块解析单独验证）。
  await writeFile(credentialSecretFile, randomBytes(32).toString("hex"), { mode: 0o600 });
  if (process.platform !== "win32") await chmod(credentialSecretFile, 0o600);

  // 移除宿主所有 ZCODE_* 覆盖变量，避免读取/污染用户真实数据目录或凭据。
  const baseEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("ZCODE_")),
  );
  const env = {
    ...baseEnv,
    HOME: home,
    USERPROFILE: home,
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_DATA_HOME: xdgData,
    XDG_STATE_HOME: xdgState,
    XDG_CACHE_HOME: xdgCache,
    XDG_RUNTIME_DIR: xdgRuntime,
    ZCODE_DATA_BASE_DIR: dataBaseDir,
    ZCODE_CREDENTIAL_SECRET_FILE: credentialSecretFile,
  };
  if (process.platform === "win32" && /^[A-Za-z]:[\\/]/.test(home)) {
    env.HOMEDRIVE = home.slice(0, 2);
    env.HOMEPATH = home.slice(2);
  }

  return {
    scratch,
    home,
    dataBaseDir,
    workspace,
    credentialSecretFile,
    env,
    cleanup: () => rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }),
  };
}

export async function startWebServer(root, { env, workspace, timeoutMs = 90000 } = {}) {
  const port = await freePort();
  const bin = join(root, "bin", "zcode.mjs");
  let stdout = "";
  let stderr = "";
  const child = spawn(
    process.execPath,
    [bin, "--web", "--host", "127.0.0.1", "--port", String(port), "--workspace", workspace, "--no-open"],
    {
      cwd: workspace,
      env,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  child.stdout.on("data", (chunk) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });
  let exited;
  child.once("exit", (code, signal) => {
    exited = { code, signal };
  });
  const getLogs = () => `stdout:\n${stdout}\nstderr:\n${stderr}`;
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const deadline = Date.now() + timeoutMs;
    let html = "";
    while (Date.now() < deadline) {
      if (exited) throw new Error(`Web 进程提前退出（code=${exited.code}, signal=${exited.signal}）\n${getLogs()}`);
      if (stdout.includes("startup failed")) throw new Error(`Web 服务启动失败\n${getLogs()}`);
      try {
        const response = await fetch(`${baseUrl}/`, { signal: AbortSignal.timeout(5000) });
        if (response.status === 200) {
          html = await response.text();
          if (html.length > 500 && html.toLowerCase().includes("zcode")) break;
        }
      } catch {
        // 服务尚未就绪，继续轮询。
      }
      await sleep(500);
    }
    if (!html || html.length <= 500) throw new Error(`等待 Web 就绪超时（${timeoutMs}ms）\n${getLogs()}`);

    const infoResponse = await fetch(`${baseUrl}/api/server-info`, { signal: AbortSignal.timeout(10000) });
    if (infoResponse.status !== 200) throw new Error(`GET /api/server-info 返回 HTTP ${infoResponse.status}`);
    const info = await infoResponse.json();
    return {
      port,
      baseUrl,
      htmlLength: html.length,
      serverInfo: info,
      getLogs,
      stop: () => terminateChild(child),
    };
  } catch (error) {
    await terminateChild(child);
    throw error;
  }
}

async function runWindowsTuiCheck(root, { env, workspace }) {
  if (process.platform !== "win32") return { skipped: true, reason: "非 Windows 平台" };
  const shell = process.env.ComSpec ?? "cmd.exe";
  const command = `chcp 936>nul & "${process.execPath}" "${join(root, "bin", "zcode.mjs")}"`;
  const ptyEnv = Object.fromEntries(
    Object.entries(env).filter(([, value]) => value !== undefined).map(([key, value]) => [key, String(value)]),
  );
  const scratch = await mkdtemp(join(tmpdir(), "zcode-tui-pty-"));
  const helperPath = join(scratch, "capture.cjs");
  const outputPath = join(scratch, "output.txt");
  // node-pty 的 ConPTY kill() 会 fork conpty_console_list_agent，在无交互控制台的 CI runner 上
  // AttachConsole 失败导致未捕获异常。这里用独立子进程采集 TUI 输出，结束后用 taskkill 杀掉进程树，
  // 不触发该 helper。
  const helper = `
const { createRequire } = require("node:module");
const { spawnSync } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const { join } = require("node:path");
const [root, outFile, cwd, shell, command] = process.argv.slice(2);
const req = createRequire(join(root, "package.json"));
const pty = req("node-pty");
let output = "";
const args = "/d /s /c " + command;
const term = pty.spawn(shell, args, {
  name: "xterm-256color",
  cols: 120,
  rows: 30,
  cwd,
  env: process.env,
});
term.onData((data) => { output += data; });
setTimeout(() => {
  writeFileSync(outFile, output, "utf8");
  try {
    spawnSync("taskkill", ["/PID", String(term.pid), "/T", "/F"], {
      stdio: "ignore",
      timeout: 10000,
      windowsHide: true,
    });
  } catch {}
  process.exit(0);
}, 9000);
`;
  try {
    await writeFile(helperPath, helper, "utf8");
    const capture = spawnSync(
      process.execPath,
      [helperPath, root, outputPath, workspace, shell, command],
      { env: ptyEnv, encoding: "utf8", timeout: 30000, windowsHide: true },
    );
    if (capture.error) throw new Error(`Windows TUI 采集进程失败：${capture.error.message}`);
    if (capture.status !== 0) {
      throw new Error(
        `Windows TUI 采集进程退出码 ${capture.status}\nstdout:\n${capture.stdout ?? ""}\nstderr:\n${capture.stderr ?? ""}`,
      );
    }
    const output = await readFile(outputPath, "utf8");
    const plain = output
      .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")
      .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
    if (plain.length < 200) {
      throw new Error(`Windows TUI 在 CP936 控制台输出过短（${plain.length} 字符）：${plain.slice(0, 500)}`);
    }
    if (plain.includes("锟斤拷") || plain.includes("\uFFFD")) {
      throw new Error(`Windows TUI 在 CP936 控制台仍出现乱码：${plain.slice(0, 800)}`);
    }
    if (!/(ZCODE|ZCode|Type a prompt|Build)/i.test(plain)) {
      throw new Error(`Windows TUI 未见预期启动界面：${plain.slice(0, 800)}`);
    }
    return { skipped: false, outputLength: plain.length };
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

async function readAgentLogTail(home) {
  const logDir = join(home, ".zcode", "cli", "log");
  try {
    const entries = (await readdir(logDir)).filter((name) => name.endsWith(".jsonl")).sort();
    if (entries.length === 0) return "(no agent log files)";
    const latest = entries[entries.length - 1];
    const text = await readFile(join(logDir, latest), "utf8");
    return `--- agent log ${latest} tail ---\n${text.slice(-6000)}`;
  } catch (error) {
    return `(agent log unavailable: ${error instanceof Error ? error.message : String(error)})`;
  }
}

export async function runRuntimeSuite(root, { version, upstreamVersion, skipUi = false } = {}) {
  const bin = join(root, "bin", "zcode.mjs");
  await stat(bin);

  const versionResult = runChecked(process.execPath, [bin, "--version"], {
    cwd: root,
    label: "zcode --version",
    timeout: 30000,
  });
  const printedVersion = (versionResult.stdout || "").trim();
  if (version && !printedVersion.includes(version)) {
    throw new Error(`zcode --version 输出 ${JSON.stringify(printedVersion)}，期望包含 ${version}`);
  }

  const helpResult = runChecked(process.execPath, [bin, "--help"], {
    cwd: root,
    label: "zcode --help",
    timeout: 30000,
  });
  if (!(helpResult.stdout || "").includes("--web")) throw new Error("zcode --help 输出未包含 --web");

  const doctorResult = runChecked(process.execPath, [bin, "doctor"], {
    cwd: root,
    label: "zcode doctor",
    timeout: 60000,
  });
  if (!(doctorResult.stdout || "").toLowerCase().includes("version")) {
    throw new Error("zcode doctor 输出缺少版本信息");
  }

  const keyring = checkKeyringLoads(root);

  const isolation = await prepareIsolatedEnvironment();
  const mockProvider = await startMockProvider();
  let server;
  let result;
  try {
    try {
      await writeMockProviderConfig(isolation.dataBaseDir, mockProvider.baseUrl);
      // 隔离环境无登录账号；设置 providerFamilyDomain 让独立 Web 不进入账号登录欢迎页。
      const settingsPath = join(isolation.dataBaseDir, ".zcode", "v2", "setting.json");
      await mkdir(join(isolation.dataBaseDir, ".zcode", "v2"), { recursive: true });
      await writeFile(
        settingsPath,
        `${JSON.stringify(
          {
            locale: "zh-CN",
            localePreference: "zh-CN",
            providerFamilyDomain: "zai",
            providerFamilyDomainMigrated: true,
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
      server = await startWebServer(root, { env: isolation.env, workspace: isolation.workspace });
      if (upstreamVersion && server.serverInfo.version && server.serverInfo.version !== upstreamVersion) {
        throw new Error(`server-info.version=${server.serverInfo.version}，期望 ${upstreamVersion}`);
      }
      const protocol = await runProtocolChecks({
        baseUrl: server.baseUrl,
        workspacePath: isolation.workspace,
        mockProvider,
        getLogs: server.getLogs,
      }).catch(async (error) => {
        const agentLog = await readAgentLogTail(isolation.home);
        throw new Error(
          `${error instanceof Error ? error.message : String(error)}\n--- server logs ---\n${server.getLogs()}\n${agentLog}`,
          { cause: error },
        );
      });
      if (!protocol.replySeen) {
        throw new Error(
          `协议测试未在会话行中看到 mock 模型回复：${protocol.rowsDebug ?? "无详情"}\n--- server logs ---\n${server.getLogs()}`,
        );
      }

      let ui = null;
      if (!skipUi) {
        const { runUiChecks } = await import("./ui-checks.mjs");
        ui = await runUiChecks({
          root,
          baseUrl: server.baseUrl,
          workspacePath: isolation.workspace,
          workspaceIdentity: protocol.workspaceIdentity,
          mockProvider,
          getLogs: server.getLogs,
        }).catch((error) => {
          throw new Error(
            `UI 测试失败：${error instanceof Error ? error.message : String(error)}\n--- server logs ---\n${server.getLogs()}`,
            { cause: error },
          );
        });
      }

      result = {
        printedVersion,
        keyring,
        web: {
          port: server.port,
          htmlLength: server.htmlLength,
          serverInfoVersion: server.serverInfo.version,
        },
        protocol,
        ui,
      };
    } finally {
      await server?.stop();
      await mockProvider.close();
    }

    // TUI 验收前先关闭 server 与 mock provider，避免共享临时数据目录/数据库锁冲突。
    result.tui = await runWindowsTuiCheck(root, isolation);
    return result;
  } finally {
    await isolation.cleanup();
  }
}

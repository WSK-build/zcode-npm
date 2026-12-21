// 关键前端流程冒烟测试（Playwright + 系统 Chrome/Edge）：
// 1) 不在项目中工作：页面发送消息 -> 收到 mock 模型回复
// 2) 创建项目：选择文件夹能列出目录 -> 选中目录 -> 信任并创建 -> 项目出现在侧栏
// 3) 项目内发送消息 -> 收到 mock 模型回复
// 使用隔离数据目录与假 API Key，不接触真实账号/本机 ZCode 数据。

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

import { MOCK_REPLY } from "./mock-provider.mjs";

async function launchBrowser(root) {
  const requireFromAgent = createRequire(join(root, "agent", "zcode.cjs"));
  const playwright = requireFromAgent("playwright-core");
  const attempts = [
    { channel: "chrome" },
    { channel: "msedge" },
    {},
  ];
  const errors = [];
  const tryLaunch = async () => {
    for (const attempt of attempts) {
      try {
        return await playwright.chromium.launch({
          headless: true,
          args: ["--no-sandbox", "--disable-dev-shm-usage"],
          ...attempt,
        });
      } catch (error) {
        errors.push(`${JSON.stringify(attempt)}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return undefined;
  };

  let browser = await tryLaunch();
  if (browser) return browser;

  if (process.env.ZCODE_VERIFY_INSTALL_BROWSER !== "0") {
    let packageJsonPath;
    try {
      packageJsonPath = requireFromAgent.resolve("playwright-core/package.json");
    } catch {
      packageJsonPath = join(root, "agent", "node_modules", "playwright-core", "package.json");
    }
    const cliPath = join(dirname(packageJsonPath), "cli.js");
    console.warn(`[ui] 未找到系统 Chrome/Edge，尝试安装 Playwright Chromium：${cliPath}`);
    const install = spawnSync(process.execPath, [cliPath, "install", "chromium"], {
      stdio: "inherit",
      timeout: 300000,
    });
    if (install.status === 0) {
      browser = await tryLaunch();
      if (browser) return browser;
    } else {
      errors.push(`install chromium failed: status=${install.status}`);
    }
    try {
      const { readFile } = await import("node:fs/promises");
      const version = JSON.parse(await readFile(packageJsonPath, "utf8")).version;
      const npx = process.platform === "win32" ? "npx.cmd" : "npx";
      const fallback = spawnSync(npx, ["--yes", `playwright@${version}`, "install", "chromium"], {
        stdio: "inherit",
        timeout: 300000,
        shell: process.platform === "win32",
      });
      if (fallback.status === 0) {
        browser = await tryLaunch();
        if (browser) return browser;
      } else {
        errors.push(`npx playwright install chromium failed: status=${fallback.status}`);
      }
    } catch (error) {
      errors.push(`npx fallback failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error(`无法启动浏览器（需系统 Chrome/Edge 或 Playwright 浏览器）：\n${errors.join("\n")}`);
}

function assertNoFatalLogs(getLogs) {
  const text = getLogs();
  for (const marker of [
    "startup failed",
    "CREDENTIAL_SECURE_STORAGE_UNAVAILABLE",
    "ERR_MODULE_NOT_FOUND",
    "Windows runtime host is missing",
    "project.remote-project-required",
    "project.host-offline",
    "project.host-immutable",
  ]) {
    if (text.includes(marker)) {
      throw new Error(`UI 测试期间服务端日志出现致命错误：${marker}\n${text.slice(-4000)}`);
    }
  }
}

async function waitMockRequest(mockProvider, marker, label, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (mockProvider.requests.some((request) => request.body.includes(marker))) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`${label}：mock provider 未收到包含 ${marker} 的请求`);
}

export async function runUiChecks({
  root,
  baseUrl,
  workspacePath,
  workspaceIdentity,
  mockProvider,
  getLogs,
} = {}) {
  const browser = await launchBrowser(root);
  const pageErrors = [];
  try {
    const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1360, height: 900 } });
    const page = await context.newPage();
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
    const composerLocator = async () => {
      const byTestId = page.getByTestId("v4-composer-input");
      if ((await byTestId.count()) === 1) return byTestId;
      return page.locator("main").getByRole("textbox").first();
    };
    const composer = await composerLocator();
    try {
      await composer.waitFor({ timeout: 60000 });
    } catch (error) {
      const debug = await page
        .evaluate(() => ({
          url: location.href,
          title: document.title,
          bodyText: document.body?.innerText?.slice(0, 2500) ?? "",
          htmlSnippet: document.body?.innerHTML?.slice(0, 1200) ?? "",
        }))
        .catch(() => ({ error: "evaluate failed" }));
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}\nUI debug: ${JSON.stringify(debug)}\npageErrors: ${JSON.stringify(pageErrors)}`,
        { cause: error },
      );
    }
    await page.waitForTimeout(1500);

    // 1) 不在项目中工作：发送消息
    const promptOutside = `VERIFY_UI_OUTSIDE_${Date.now()}`;
    await composer.fill(promptOutside);
    await composer.press("Enter");
    await waitMockRequest(mockProvider, promptOutside, "UI 无项目消息");
    await page.getByText(MOCK_REPLY, { exact: false }).last().waitFor({ timeout: 60000 });
    assertNoFatalLogs(getLogs);

    // 2) 创建项目流程（覆盖 hostId/local 身份映射与目录浏览）
    const workspaceTrigger = page.getByTestId("composer-workspace-trigger");
    if ((await workspaceTrigger.count()) === 1) {
      await workspaceTrigger.click();
    } else {
      await page.getByRole("button", { name: /选择项目|Select project/i }).first().click();
    }
    await page.getByRole("menuitem", { name: /创建项目|Create project/i }).click();
    // 对话框标题会随“创建项目 / 选择文件夹”步骤变化，因此不把 accessible name 固定死。
    const dialog = page.getByRole("dialog");
    await dialog.waitFor({ timeout: 15000 });
    await dialog.getByRole("button", { name: /选择文件夹/ }).click();
    const pathInput = page.getByRole("textbox", { name: "输入路径" });
    await pathInput.waitFor({ timeout: 15000 });
    await pathInput.fill(workspacePath);
    await page.getByRole("button", { name: "跳转", exact: true }).click();
    await page.waitForTimeout(1200);
    const dialogText = await dialog.innerText();
    for (const bad of ["无法获取系统信息", "project.host-offline", "host-offline"]) {
      assert.ok(!dialogText.includes(bad), `目录浏览失败：${dialogText.slice(0, 500)}`);
    }
    await dialog.getByRole("button", { name: "选择文件夹", exact: true }).last().click();
    const nameInput = page.getByRole("textbox", { name: "项目名称" });
    await nameInput.waitFor({ timeout: 15000 });
    const projectName = `verify-ui-project-${Date.now()}`;
    await nameInput.fill(projectName);
    await dialog.getByRole("button", { name: "创建项目", exact: true }).click();
    const trustButton = page.getByRole("button", { name: "信任文件夹并创建" });
    await trustButton.waitFor({ timeout: 15000 });
    await trustButton.click();
    await page.getByText(projectName, { exact: false }).first().waitFor({ timeout: 30000 });
    await page.waitForTimeout(1000);
    const bodyAfterCreate = await page.locator("body").innerText();
    for (const bad of [
      "无法获取系统信息",
      "project.host-immutable",
      "remote-project.host-removed",
      "此设备已从项目列表移除",
    ]) {
      assert.ok(!bodyAfterCreate.includes(bad), `创建项目失败：出现 ${bad}`);
    }
    assertNoFatalLogs(getLogs);

    // 3) 项目内发送消息（项目创建成功后草稿自动绑定项目）
    const promptInside = `VERIFY_UI_INSIDE_${Date.now()}`;
    const composer2 = await composerLocator();
    await composer2.fill(promptInside);
    await composer2.press("Enter");
    await waitMockRequest(mockProvider, promptInside, "UI 项目内消息");
    await page.waitForTimeout(1000);
    assertNoFatalLogs(getLogs);
    assert.deepEqual(pageErrors, [], `页面脚本错误：${pageErrors.join("; ")}`);

    return { projectName, workspaceIdentity };
  } finally {
    await browser.close().catch(() => undefined);
  }
}

// 关键前端流程冒烟测试（Playwright + 系统 Chrome/Edge）：
// 1) 创建项目：选择文件夹能列出目录 -> 选中目录 -> 信任并创建 -> 项目出现在侧栏
// 2) 项目内发送消息 -> 收到 mock 模型回复，且任务确实归属该项目
// 3) 新建任务 -> 选择“不在项目中工作” -> 发送消息 -> 收到 mock 模型回复
// 使用隔离数据目录与假 API Key，不接触真实账号/本机 ZCode 数据。

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

import { MOCK_REPLY } from "./mock-provider.mjs";
import { connectRpc } from "./rpc-ws-client.mjs";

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
  let page;
  try {
    const directoryMarker = `verify-folder-${Date.now()}`;
    await mkdir(join(workspacePath, directoryMarker), { recursive: true });
    const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1360, height: 900 } });
    page = await context.newPage();
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
    const composerLocator = async () => {
      const byTestId = page.getByTestId("v4-composer-input");
      if ((await byTestId.count()) === 1) return byTestId;
      return page.locator("main").getByRole("textbox").first();
    };
    const replyCount = () =>
      page.evaluate((text) => (document.body?.innerText.match(new RegExp(text, "g")) ?? []).length, MOCK_REPLY);
    const waitForReplyCount = async (minCount, label) => {
      const deadline = Date.now() + 60000;
      while (Date.now() < deadline) {
        if ((await replyCount()) >= minCount) return;
        await page.waitForTimeout(400);
      }
      throw new Error(`${label}：页面未出现第 ${minCount} 条 ${MOCK_REPLY} 回复`);
    };
    const composer = await composerLocator();
    await composer.waitFor({ timeout: 60000 });
    await page.waitForTimeout(1500);

    // 1) 创建项目流程（草稿项目菜单仅在草稿态存在，覆盖 hostId 映射与目录浏览）
    const workspaceTrigger = page.getByTestId("composer-workspace-trigger");
    await workspaceTrigger.waitFor({ timeout: 30000 });
    await workspaceTrigger.click();
    const createProjectItem = page.getByTestId("composer-create-project");
    await createProjectItem.waitFor({ timeout: 15000 });
    await createProjectItem.click();
    // 对话框标题会随“创建项目 / 选择文件夹”步骤变化，因此不把 accessible name 固定死。
    const dialog = page.getByRole("dialog");
    await dialog.waitFor({ timeout: 15000 });
    await dialog.getByRole("button", { name: /选择文件夹/ }).click();
    const pathInput = page.getByRole("textbox", { name: "输入路径" });
    await pathInput.waitFor({ timeout: 15000 });
    // 初始目录(home)加载完成会回填输入框；必须等它落地再输入，避免模拟用户输入被异步初始化覆盖。
    const initialPathDeadline = Date.now() + 15000;
    while (Date.now() < initialPathDeadline) {
      if ((await pathInput.inputValue()).trim()) break;
      await page.waitForTimeout(100);
    }
    assert.ok((await pathInput.inputValue()).trim(), "目录浏览器初始路径未加载完成");
    await pathInput.fill(workspacePath);
    await page.getByRole("button", { name: "跳转", exact: true }).click();
    // 以 workspace 内的独占目录名为锚，确认 UI 真正完成目录跳转后再选择当前路径。
    await dialog.getByText(directoryMarker, { exact: true }).waitFor({ timeout: 15000 });
    const dialogText = await dialog.innerText();
    for (const bad of ["无法获取系统信息", "project.host-offline", "host-offline"]) {
      assert.ok(!dialogText.includes(bad), `目录浏览失败：${dialogText.slice(0, 500)}`);
    }
    await dialog.getByTestId("directory-browser-confirm").click();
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
    const projectNode = page
      .locator(`[data-project-id][data-project-name="${projectName}"]`)
      .first();
    await projectNode.waitFor({ timeout: 30000 });
    const projectId = await projectNode.getAttribute("data-project-id");
    assert.ok(projectId, `项目节点缺少 projectId：${projectName}`);

    let expectedTaskPath;
    const rpc = await connectRpc(`${baseUrl.replace(/^http/, "ws")}/ws`);
    try {
      const createdTree = await rpc.call("project", "readTree", { includeDeleted: false }, 30000);
      const createdProject = (createdTree.projects ?? []).find((project) => project.id === projectId);
      assert.ok(createdProject, `项目树缺少新建项目：projectId=${projectId}`);
      assert.ok(
        createdProject.roots.some((root) => resolve(root.rootPath) === resolve(workspacePath)),
        `新建项目根目录错误：期望 ${workspacePath}，实际 ${JSON.stringify(createdProject.roots)}`,
      );
      expectedTaskPath =
        createdProject.roots.find((root) => root.isPrimary)?.rootPath ??
        createdProject.roots[0]?.rootPath;

      // 2) 项目内发送消息（项目创建成功后草稿自动绑定项目）
      const promptInside = `VERIFY_UI_INSIDE_${Date.now()}`;
      const repliesBeforeInside = await replyCount();
      const composerInside = await composerLocator();
      await composerInside.fill(promptInside);
      await composerInside.press("Enter");
      await waitMockRequest(mockProvider, promptInside, "UI 项目内消息");
      await waitForReplyCount(repliesBeforeInside + 1, "UI 项目内回复");
      const tree = await rpc.call("project", "readTree", { includeDeleted: false }, 30000);
      const boundTask = (tree.tasks ?? []).find(
        (task) =>
          task.projectId === projectId &&
          expectedTaskPath &&
          resolve(task.workspacePath) === resolve(expectedTaskPath),
      );
      assert.ok(
        boundTask,
        `项目内消息未创建归属该项目的任务：projectId=${projectId} expectedTaskPath=${expectedTaskPath} tasks=${JSON.stringify(
          (tree.tasks ?? []).slice(-5),
        )}`,
      );
    } finally {
      rpc.close();
    }
    assertNoFatalLogs(getLogs);

    // 3) 新任务回到草稿 -> 选择“不在项目中工作” -> 发送消息
    const newTaskButton = page.getByTestId("task-new-button").first();
    await newTaskButton.waitFor({ timeout: 15000 });
    await newTaskButton.click();
    const draftTrigger = page.getByTestId("composer-workspace-trigger");
    await draftTrigger.waitFor({ timeout: 30000 });
    await draftTrigger.click();
    const outsideProjectItem = page.getByTestId("composer-work-outside-project");
    await outsideProjectItem.waitFor({ timeout: 15000 });
    await outsideProjectItem.click();
    await page.waitForFunction(
      (name) => {
        const trigger = document.querySelector('[data-testid="composer-workspace-trigger"]');
        return Boolean(trigger) && !trigger.textContent?.includes(name);
      },
      projectName,
      { timeout: 30000 },
    );
    const promptOutside = `VERIFY_UI_OUTSIDE_${Date.now()}`;
    const repliesBeforeOutside = await replyCount();
    const composerOutside = await composerLocator();
    await composerOutside.fill(promptOutside);
    await composerOutside.press("Enter");
    await waitMockRequest(mockProvider, promptOutside, "UI 无项目消息");
    await waitForReplyCount(repliesBeforeOutside + 1, "UI 无项目回复");
    const rpcOutside = await connectRpc(`${baseUrl.replace(/^http/, "ws")}/ws`);
    try {
      const deadline = Date.now() + 15000;
      let outsideTask;
      let lastTasks = [];
      while (Date.now() < deadline) {
        const tree = await rpcOutside.call("project", "readTree", { includeDeleted: false }, 30000);
        lastTasks = tree.tasks ?? [];
        outsideTask = lastTasks.find(
          (task) =>
            (task.title === promptOutside || task.title?.includes(promptOutside)) &&
            task.workspacePath !== expectedTaskPath,
        );
        if (outsideTask) break;
        await page.waitForTimeout(300);
      }
      assert.ok(
        outsideTask,
        `“不在项目中工作”消息未创建独立任务：prompt=${promptOutside} tasks=${JSON.stringify(
          lastTasks.slice(-5),
        )}`,
      );
      assert.ok(!outsideTask.projectId, `“不在项目中工作”任务仍绑定项目：${JSON.stringify(outsideTask)}`);
    } finally {
      rpcOutside.close();
    }
    assertNoFatalLogs(getLogs);

    assert.deepEqual(pageErrors, [], `页面脚本错误：${pageErrors.join("; ")}`);

    return { projectName, workspaceIdentity };
  } catch (error) {
    const debug = page
      ? await page
          .evaluate(() => ({
            url: location.href,
            title: document.title,
            bodyText: document.body?.innerText?.slice(0, 3500) ?? "",
          }))
          .catch(() => ({ error: "evaluate failed" }))
      : { error: "page not created" };
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\nUI debug: ${JSON.stringify(debug)}\npageErrors: ${JSON.stringify(pageErrors)}`,
      { cause: error },
    );
  } finally {
    await browser.close().catch(() => undefined);
  }
}

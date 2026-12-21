// 协议级真实会话验收：
// 不走 UI 点击，直接通过 WebSocket RPC 验证：
//   - /api/server-info 暴露 workspaceIdentity
//   - project 目录/项目创建（hostId=local 兼容路径）
//   - zcode-agent 创建会话 + 首条输入 -> 本地 mock provider 收到请求 -> 会话行出现回复
//   - 项目内会话创建同样可用

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

import { connectRpc } from "./rpc-ws-client.mjs";

const DEFAULT_TIMEOUT_MS = 90000;

function assertNoFatalLogs(logs) {
  const text = logs();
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
      throw new Error(`服务端日志出现致命错误：${marker}\n--- server log tail ---\n${text.slice(-4000)}`);
    }
  }
}

export async function runProtocolChecks({
  baseUrl,
  workspacePath,
  workspaceIdentity: suppliedIdentity,
  mockProvider,
  getLogs = () => "",
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const infoResponse = await fetch(`${baseUrl}/api/server-info`);
  assert.equal(infoResponse.status, 200, "GET /api/server-info 应返回 200");
  const serverInfo = await infoResponse.json();
  const workspaces = Array.isArray(serverInfo.workspaces) ? serverInfo.workspaces : [];
  const workspaceInfo =
    (workspacePath ? workspaces.find((item) => item.path === workspacePath) : undefined) ?? workspaces[0];
  assert.ok(workspaceInfo?.path, "server-info 缺少 workspace path");
  assert.ok(
    typeof workspaceInfo.workspaceIdentity === "string" &&
      workspaceInfo.workspaceIdentity.startsWith("remote:server:"),
    `server-info 缺少 remote workspaceIdentity：${JSON.stringify(workspaceInfo)}`,
  );
  const effectiveWorkspacePath = workspacePath || workspaceInfo.path;
  const effectiveWorkspaceIdentity = suppliedIdentity || workspaceInfo.workspaceIdentity;

  const wsUrl = `${baseUrl.replace(/^http/, "ws")}/ws`;
  const rpc = await connectRpc(wsUrl);
  const call = async (channel, command, arg, timeout) => {
    try {
      return await rpc.call(channel, command, arg, timeout);
    } catch (error) {
      throw new Error(`RPC ${channel}.${command} 失败：${error instanceof Error ? error.message : String(error)}`, {
        cause: error,
      });
    }
  };
  try {
    // V4 连接必须先完成 hello → clientHello 握手，否则所有会话命令都会被 assertReady 拒绝。
    const hello = await call("zcode-agent", "helloConversationV4", undefined, 30000);
    assert.equal(hello?.kind, "hello", `helloConversationV4 返回异常：${JSON.stringify(hello)}`);
    await call(
      "zcode-agent",
      "initializeConversationV4",
      {
        kind: "clientHello",
        protocolVersion: hello.protocolVersion,
        clientId: "zcode-npm-verify",
        clientKind: "web",
        appVersion: "0.0.0-verify",
      },
      30000,
    );
    // 1) 目录浏览（Web 客户端默认 hostId=local；服务端应映射到 standalone owner）
    const directory = await call("project", "readDirectory", {
      hostId: "local",
      path: effectiveWorkspacePath,
    });
    assert.equal(directory.path, effectiveWorkspacePath, "project.readDirectory 路径不一致");
    assert.ok(Array.isArray(directory.entries), "project.readDirectory 未返回 entries");

    // 2) 创建项目并确认可读回
    const projectName = `verify-project-${Date.now()}`;
    const project = await call("project", "saveProject", {
      hostId: "local",
      name: projectName,
      roots: [effectiveWorkspacePath],
    });
    assert.ok(project?.id, "project.saveProject 未返回项目 id");
    const tree = await call("project", "readTree", { includeDeleted: false });
    assert.ok(
      tree.projects?.some((item) => item.id === project.id),
      "project.readTree 未包含刚创建的项目",
    );

    const waitForMockRequest = async (marker, label, sessionId) => {
      const deadline = Date.now() + timeoutMs;
      let lastRows = "";
      let polls = 0;
      while (Date.now() < deadline) {
        assertNoFatalLogs(getLogs);
        if (mockProvider.requests.some((request) => request.body.includes(marker))) return;
        if (sessionId && polls % 4 === 0) {
          try {
            const rows = await call(
              "zcode-agent",
              "conversationRowsRangeV4",
              {
                workspacePath: effectiveWorkspacePath,
                workspaceIdentity: effectiveWorkspaceIdentity,
                sessionId,
                limit: 50,
              },
              10000,
            );
            lastRows = JSON.stringify(rows).slice(0, 3000);
          } catch (error) {
            lastRows = `rowsRange error: ${error instanceof Error ? error.message : String(error)}`;
          }
        }
        polls += 1;
        await sleep(500);
      }
      throw new Error(
        `${label} 超时：mock provider 未收到包含 ${marker} 的请求；最近会话行：${lastRows || "无"}`,
      );
    };

    const createSession = async ({ projectId, prompt }) => {
      const commandId = randomUUID();
      const envelope = {
        commandId,
        clientId: "zcode-npm-verify",
        sessionId: null,
        type: "createSession",
        issuedAt: Date.now(),
        payload: {
          workspaceId: effectiveWorkspaceIdentity,
          firstInput: {
            text: prompt,
            modelSelection: {
              providerId: "verify-mock",
              modelId: "verify-model",
              options: { reasoningLevel: "disabled" },
            },
          },
          config: { provider: "verify-mock", model: "verify-model", thought: "disabled" },
        },
      };
      const ack = await call(
        "zcode-agent",
        "sendConversationCommandV4",
        {
          workspacePath: effectiveWorkspacePath,
          workspaceIdentity: effectiveWorkspaceIdentity,
          projectId,
          envelope,
        },
        60000,
      );
      assert.ok(["accepted", "duplicate"].includes(ack?.status), `命令未被接受：${JSON.stringify(ack)}`);
      assert.equal(ack.result?.type, "createSession", `ACK 类型异常：${JSON.stringify(ack)}`);
      assert.ok(ack.result?.sessionId, `ACK 缺少 sessionId：${JSON.stringify(ack)}`);
      return ack.result.sessionId;
    };

    // 3) “不在项目中工作”模式：createSession + 首条输入
    const promptOutside = `VERIFY_OUTSIDE_PROJECT_${Date.now()}`;
    const sessionOutside = await createSession({ projectId: null, prompt: promptOutside });
    await waitForMockRequest(promptOutside, "无项目会话", sessionOutside);
    assertNoFatalLogs(getLogs);

    // 4) 项目内会话
    const promptInside = `VERIFY_IN_PROJECT_${Date.now()}`;
    const sessionInside = await createSession({ projectId: project.id, prompt: promptInside });
    await waitForMockRequest(promptInside, "项目会话", sessionInside);
    assertNoFatalLogs(getLogs);

    let replySeen = false;
    let rowsDebug = "";
    const rowsDeadline = Date.now() + timeoutMs;
    while (Date.now() < rowsDeadline) {
      assertNoFatalLogs(getLogs);
      try {
        const rows = await call(
          "zcode-agent",
          "conversationRowsRangeV4",
          {
            workspacePath: effectiveWorkspacePath,
            workspaceIdentity: effectiveWorkspaceIdentity,
            sessionId: sessionInside,
            limit: 50,
          },
          30000,
        );
        if (JSON.stringify(rows).includes("MOCK_OK")) {
          replySeen = true;
          break;
        }
        rowsDebug = JSON.stringify(rows).slice(0, 500);
      } catch (error) {
        rowsDebug = error instanceof Error ? error.message : String(error);
      }
      await sleep(1000);
    }

    return {
      workspaceIdentity: effectiveWorkspaceIdentity,
      projectId: project.id,
      sessionOutside,
      sessionInside,
      mockRequestCount: mockProvider.requests.length,
      replySeen,
      rowsDebug: replySeen ? undefined : rowsDebug,
    };
  } finally {
    rpc.close();
  }
}

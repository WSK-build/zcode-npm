// 本地 mock 模型服务与隔离 Provider 配置：
// 仅监听 127.0.0.1，使用假 API Key，不访问外网；用于验证 server → agent → provider → 流式回复全链路。

import { createServer } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const MOCK_PROVIDER_ID = "verify-mock";
export const MOCK_MODEL_ID = "verify-model";
export const MOCK_REPLY = "MOCK_OK";

async function readBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function sseChunk(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

export async function startMockProvider() {
  const requests = [];
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const bodyText = await readBody(request);
    requests.push({
      method: request.method,
      path: url.pathname,
      body: bodyText.slice(0, 8000),
    });

    if (request.method === "GET" && url.pathname.endsWith("/models")) {
      const payload = JSON.stringify({
        object: "list",
        data: [{ id: MOCK_MODEL_ID, object: "model", owned_by: "verify-mock" }],
      });
      response.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
      response.end(payload);
      return;
    }

    if (request.method !== "POST" || !url.pathname.endsWith("/chat/completions")) {
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "mock provider: unsupported path" } }));
      return;
    }

    let parsed = {};
    try {
      parsed = JSON.parse(bodyText || "{}");
    } catch {
      parsed = {};
    }
    const created = Math.floor(Date.now() / 1000);
    const model = typeof parsed.model === "string" ? parsed.model : MOCK_MODEL_ID;

    if (parsed.stream === false) {
      const payload = JSON.stringify({
        id: "chatcmpl-mock",
        object: "chat.completion",
        created,
        model,
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: MOCK_REPLY },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
      });
      response.writeHead(200, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(payload),
      });
      response.end(payload);
      return;
    }

    response.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    response.write(
      sseChunk({
        id: "chatcmpl-mock",
        object: "chat.completion.chunk",
        created,
        model,
        choices: [{ index: 0, delta: { role: "assistant", content: MOCK_REPLY }, finish_reason: null }],
      }),
    );
    response.write(
      sseChunk({
        id: "chatcmpl-mock",
        object: "chat.completion.chunk",
        created,
        model,
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
      }),
    );
    response.write("data: [DONE]\n\n");
    response.end();
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

export function mockProviderConfig(baseUrl) {
  return {
    schemaVersion: 1,
    config: {
      providerConfigRules: {
        providerRules: [
          {
            providerId: MOCK_PROVIDER_ID,
            providerName: "Verification Mock Provider",
            enabled: true,
            config: {
              group: "standard-personal",
              access: { type: "api-key", apiKey: "mock-test-key" },
              api: { type: "openai-chat-completions", baseUrl },
              personalModelIds: [MOCK_MODEL_ID],
            },
          },
        ],
      },
      modelConfigRules: {
        providerModelRules: [
          {
            providerId: MOCK_PROVIDER_ID,
            modelId: MOCK_MODEL_ID,
            config: {
              enabled: true,
              properties: {
                requiresMfjsToolSchema: false,
                contextWindow: 128000,
                inputFormat: { supportsText: true },
                outputFormat: { supportsText: true },
                supportsToolCall: false,
                supportsJsonSchemaOutput: false,
                supportsNativeWebSearch: false,
                supportsMidConversationSystem: false,
              },
              optionSpecs: {
                reasoningLevel: { values: ["disabled"], map: "{}" },
                maxOutputTokens: { max: 4096, map: '{"max_tokens": maxOutputTokens}' },
              },
            },
          },
        ],
        manualProviderModelRules: [],
      },
      defaultModelSelection: {
        providerId: MOCK_PROVIDER_ID,
        modelId: MOCK_MODEL_ID,
        options: { reasoningLevel: "disabled" },
      },
    },
  };
}

export async function writeMockProviderConfig(dataBaseDir, baseUrl) {
  const file = join(dataBaseDir, ".zcode", "v2", "provider_config.json");
  await mkdir(join(dataBaseDir, ".zcode", "v2"), { recursive: true });
  await writeFile(file, `${JSON.stringify(mockProviderConfig(baseUrl), null, 2)}\n`, {
    mode: 0o600,
  });
  return file;
}

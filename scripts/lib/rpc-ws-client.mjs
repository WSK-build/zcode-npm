// 最小化的 ZCode WebSocket RPC 客户端（仅测试脚本使用，不进入发布包）。
// 帧格式与序列化对应上游 packages/rpc：
//   WebSocket frame = 13 字节头 (type,id,ack,length) + payload
//   RPC payload = serialize(header[]) + serialize(arg)
// 仅实现协议测试需要的 Promise 调用与事件监听。

const HEADER_SIZE = 13;
const PROTOCOL_REGULAR = 1;
const REQUEST_PROMISE = 100;
const REQUEST_EVENT_LISTEN = 102;
const RESPONSE_INITIALIZE = 200;
const RESPONSE_PROMISE_SUCCESS = 201;
const RESPONSE_PROMISE_ERROR = 202;
const RESPONSE_PROMISE_ERROR_OBJ = 203;
const RESPONSE_EVENT_FIRE = 204;
const RESPONSE_EVENT_ERROR = 205;

const DATA_UNDEFINED = 0;
const DATA_STRING = 1;
const DATA_BUFFER = 2;
const DATA_VSBUFFER = 3;
const DATA_ARRAY = 4;
const DATA_OBJECT = 5;
const DATA_INT = 6;

function writeVql(parts, value) {
  if (value === 0) {
    parts.push(Buffer.from([0]));
    return;
  }
  const bytes = [];
  let v = value >>> 0;
  while (v !== 0) {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    bytes.push(b);
  }
  parts.push(Buffer.from(bytes));
}

function serializeValue(parts, value) {
  if (value === undefined) {
    parts.push(Buffer.from([DATA_UNDEFINED]));
  } else if (typeof value === "string") {
    const buf = Buffer.from(value, "utf8");
    parts.push(Buffer.from([DATA_STRING]));
    writeVql(parts, buf.length);
    parts.push(buf);
  } else if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
    parts.push(Buffer.from([DATA_BUFFER]));
    writeVql(parts, buf.length);
    parts.push(buf);
  } else if (Array.isArray(value)) {
    parts.push(Buffer.from([DATA_ARRAY]));
    writeVql(parts, value.length);
    for (const item of value) serializeValue(parts, item);
  } else if (typeof value === "number" && (value | 0) === value) {
    // 与上游一致：只有 32 位有符号整数走 Int；时间戳等大整数走 Object JSON fallback。
    parts.push(Buffer.from([DATA_INT]));
    writeVql(parts, value);
  } else {
    const buf = Buffer.from(JSON.stringify(value), "utf8");
    parts.push(Buffer.from([DATA_OBJECT]));
    writeVql(parts, buf.length);
    parts.push(buf);
  }
}

function serialize(...values) {
  const parts = [];
  serializeValue(parts, values.length === 1 ? values[0] : values);
  return Buffer.concat(parts);
}

function serializeHeaderAndBody(header, body) {
  const parts = [];
  serializeValue(parts, header);
  serializeValue(parts, body);
  return Buffer.concat(parts);
}

class Reader {
  constructor(buffer) {
    this.buffer = buffer;
    this.offset = 0;
  }
  read(count) {
    if (this.offset + count > this.buffer.length) throw new Error("RPC 数据截断");
    const out = this.buffer.subarray(this.offset, this.offset + count);
    this.offset += count;
    return out;
  }
  byte() {
    return this.read(1)[0];
  }
}

function readVql(reader) {
  let value = 0;
  let shift = 0;
  for (;;) {
    const b = reader.byte();
    value += (b & 0x7f) * 2 ** shift;
    if ((b & 0x80) === 0) return value;
    shift += 7;
  }
}

function deserialize(reader) {
  const type = reader.byte();
  switch (type) {
    case DATA_UNDEFINED:
      return undefined;
    case DATA_STRING: {
      const len = readVql(reader);
      return reader.read(len).toString("utf8");
    }
    case DATA_BUFFER:
    case DATA_VSBUFFER: {
      const len = readVql(reader);
      return Buffer.from(reader.read(len));
    }
    case DATA_ARRAY: {
      const len = readVql(reader);
      const result = [];
      for (let i = 0; i < len; i += 1) result.push(deserialize(reader));
      return result;
    }
    case DATA_OBJECT: {
      const len = readVql(reader);
      return JSON.parse(reader.read(len).toString("utf8"));
    }
    case DATA_INT:
      return readVql(reader);
    default:
      throw new Error(`未知 RPC 数据类型标签：${type}`);
  }
}

function framePayload(payload) {
  const header = Buffer.alloc(HEADER_SIZE);
  header.writeUInt8(PROTOCOL_REGULAR, 0);
  header.writeUInt32BE(0, 1);
  header.writeUInt32BE(0, 5);
  header.writeUInt32BE(payload.length, 9);
  return Buffer.concat([header, payload]);
}

export async function connectRpc(wsUrl, { timeoutMs = 15000 } = {}) {
  const ws = new WebSocket(wsUrl);
  ws.binaryType = "arraybuffer";
  let pendingBuffer = Buffer.alloc(0);
  let nextRequestId = 0;
  let initialized = false;
  const pending = new Map();
  const eventHandlers = new Map();
  const initializeWaiters = [];
  let closedError = null;

  const failAll = (error) => {
    closedError = error;
    for (const item of pending.values()) item.reject(error);
    pending.clear();
    for (const waiter of initializeWaiters.splice(0)) waiter.reject(error);
  };

  const handleMessage = (data) => {
    const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
    pendingBuffer = Buffer.concat([pendingBuffer, chunk]);
    while (pendingBuffer.length >= HEADER_SIZE) {
      const type = pendingBuffer.readUInt8(0);
      const length = pendingBuffer.readUInt32BE(9);
      if (pendingBuffer.length < HEADER_SIZE + length) break;
      const body = pendingBuffer.subarray(HEADER_SIZE, HEADER_SIZE + length);
      pendingBuffer = pendingBuffer.subarray(HEADER_SIZE + length);
      if (type !== PROTOCOL_REGULAR) continue;
      let reader = new Reader(body);
      const header = deserialize(reader);
      const responseType = header[0];
      if (responseType === RESPONSE_INITIALIZE) {
        initialized = true;
        for (const waiter of initializeWaiters.splice(0)) waiter.resolve();
        continue;
      }
      const id = header[1];
      const payload = deserialize(reader);
      if (responseType === RESPONSE_EVENT_FIRE) {
        eventHandlers.get(id)?.(payload);
      } else if (responseType === RESPONSE_EVENT_ERROR) {
        const handler = eventHandlers.get(id);
        eventHandlers.delete(id);
        pending.delete(id);
        handler?.({ __eventError: payload });
      } else if (responseType === RESPONSE_PROMISE_SUCCESS) {
        const item = pending.get(id);
        pending.delete(id);
        item?.resolve(payload);
      } else if (responseType === RESPONSE_PROMISE_ERROR) {
        const item = pending.get(id);
        pending.delete(id);
        const error = new Error(payload?.message ?? "RPC error");
        error.name = payload?.name ?? "RPCError";
        if (payload?.code !== undefined) error.code = payload.code;
        item?.reject(error);
      } else if (responseType === RESPONSE_PROMISE_ERROR_OBJ) {
        const item = pending.get(id);
        pending.delete(id);
        item?.reject(new Error(String(payload?.message ?? payload)));
      }
    }
  };

  const opened = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("等待 WebSocket 打开超时")), timeoutMs);
    ws.addEventListener("open", () => {
      clearTimeout(timer);
      resolve();
    });
    ws.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error(`WebSocket 连接失败：${wsUrl}`));
    });
    ws.addEventListener("close", (event) => {
      clearTimeout(timer);
      failAll(new Error(`WebSocket 已关闭（${event.code} ${event.reason || ""}）`));
    });
  });
  ws.addEventListener("message", (event) => handleMessage(event.data));
  await opened;

  const waitInitialized = () => {
    if (initialized) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("等待 RPC Initialize 超时")), timeoutMs);
      initializeWaiters.push({
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
    });
  };
  await waitInitialized();

  const sendPayload = (payload) => {
    if (closedError) throw closedError;
    if (ws.readyState !== WebSocket.OPEN) throw new Error("WebSocket 未处于打开状态");
    ws.send(framePayload(payload));
  };

  return {
    async call(channel, command, arg, callTimeoutMs = 30000) {
      await waitInitialized();
      const id = nextRequestId++;
      // 上游 ProxyChannel.toService 按位置参数数组发送（channel.call(method, [...args])）。
      const methodArgs = arg === undefined ? [] : [arg];
      const body = serializeHeaderAndBody([REQUEST_PROMISE, id, channel, command], methodArgs);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`RPC 调用超时：${channel}.${command}`));
        }, callTimeoutMs);
        pending.set(id, {
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
        sendPayload(body);
      });
    },
    listen(channel, event, arg, handler) {
      const id = nextRequestId++;
      eventHandlers.set(id, handler);
      const body = serializeHeaderAndBody([REQUEST_EVENT_LISTEN, id, channel, event], arg);
      sendPayload(body);
      return () => {
        eventHandlers.delete(id);
      };
    },
    close() {
      try {
        ws.close();
      } catch {
        /* noop */
      }
    },
  };
}

// OpenAI 兼容适配层骨架（Cookbook 方案 B 配套，未实测）
//
// 目的：给 DSH 这类只认 OpenAI 风格接口的工具提供一个本地
// POST /v1/chat/completions 入口，内部转发到 ChatGPT Web Relay 的任务接口。
//
// 已知限制（结构性，无法绕过）：
// - 无 Tool Calling：收到 tools 直接报错，不假装支持。
// - 无真流式：stream=true 时等全文回来再分段吐 SSE（假流式）。
// - relay 单任务排队：并发请求在本层串行化。
// - 长上下文靠把 messages 整段拼进 prompt，越聊越慢、越容易撞免费额度。
//
// 运行（Node 22+，零依赖）：
//   node openai_adapter_skeleton.mjs
// 然后在 DSH 里填 Base URL: http://127.0.0.1:8790/v1 ，模型名: gpt-web-relay
// 只绑 127.0.0.1，不要暴露公网。

import { createServer } from "node:http";

const RELAY = process.env.RELAY_BASE_URL ?? "http://127.0.0.1:8787";
const PORT = Number(process.env.ADAPTER_PORT ?? 8790);
const MODEL_NAME = "gpt-web-relay";

let queue = Promise.resolve();
function enqueue(task) {
  const run = queue.then(task, task);
  queue = run.catch(() => {});
  return run;
}

function messagesToPrompt(messages) {
  return messages
    .map((m) => {
      const text = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
      return `[${m.role}]\n${text}`;
    })
    .join("\n\n");
}

async function relayAsk(prompt, timeoutMs = 10 * 60 * 1000) {
  const created = await fetch(`${RELAY}/jobs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ prompt, mode: "normal", conversation: "new" }),
  }).then((r) => {
    if (!r.ok) throw new Error(`create job failed: ${r.status}`);
    return r.json();
  });

  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const job = await fetch(`${RELAY}/jobs/${created.id}`).then((r) => r.json());
    if (job.status === "completed") break;
    if (job.status === "failed" || job.status === "needs_user_input") {
      throw new Error(`${job.status}: ${job.error ?? "relay job did not complete"}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }

  const result = await fetch(`${RELAY}/jobs/${created.id}/result.json`).then((r) => r.json());
  return result.report ?? "";
}

function completionBody(text) {
  return {
    id: `chatcmpl-relay-${Date.now()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: MODEL_NAME,
    choices: [
      { index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" },
    ],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  };
}

const server = createServer(async (req, res) => {
  const send = (code, obj) => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(obj));
  };

  if (req.method === "GET" && req.url === "/v1/models") {
    return send(200, { object: "list", data: [{ id: MODEL_NAME, object: "model" }] });
  }
  if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
    return send(404, { error: { message: "not found" } });
  }

  let raw = "";
  for await (const chunk of req) raw += chunk;
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return send(400, { error: { message: "invalid json" } });
  }
  if (body.tools?.length) {
    return send(400, {
      error: { message: "gpt-web-relay does not support tool calling; use it as a plain chat side channel" },
    });
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return send(400, { error: { message: "messages is required" } });
  }

  try {
    const text = await enqueue(() => relayAsk(messagesToPrompt(body.messages)));
    if (body.stream) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = {
        id: `chatcmpl-relay-${Date.now()}`,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: MODEL_NAME,
        choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
      };
      res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      res.write("data: [DONE]\n\n");
      return res.end();
    }
    return send(200, completionBody(text));
  } catch (err) {
    return send(502, { error: { message: String(err?.message ?? err) } });
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`openai adapter listening on http://127.0.0.1:${PORT}/v1 (relay: ${RELAY})`);
});

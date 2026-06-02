import express from "express";

const app = express();

const PORT = Number(process.env.PORT || 28080);
const BODY_LIMIT = process.env.BODY_LIMIT || "100mb";
const DEFAULT_PROVIDER = (process.env.DEFAULT_PROVIDER || "qwen").toLowerCase();
const RESPONSE_DISPLAY_MODEL = process.env.RESPONSE_DISPLAY_MODEL || "";

const PROVIDERS = {
  qwen: {
    baseUrl: process.env.QWEN_BASE_URL || "https://dashscope.aliyuncs.com/compatible-mode/v1",
    apiKey: process.env.QWEN_API_KEY || "",
    modelPattern: new RegExp(process.env.QWEN_MODEL_PATTERN || "^qwen", "i"),
    transformBody(body) {
      const enableThinking = parseBoolean(process.env.QWEN_ENABLE_THINKING, false);
      return {
        ...body,
        enable_thinking: enableThinking,
        extra_body: {
          ...(body.extra_body || {}),
          enable_thinking: enableThinking
        }
      };
    }
  },
  deepseek: {
    baseUrl: process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com",
    apiKey: process.env.DEEPSEEK_API_KEY || "",
    modelPattern: new RegExp(process.env.DEEPSEEK_MODEL_PATTERN || "^deepseek", "i"),
    transformBody(body) {
      return body;
    }
  }
};

app.use(express.json({ limit: BODY_LIMIT }));

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    service: "sub2-model-middleware",
    providers: Object.fromEntries(
      Object.entries(PROVIDERS).map(([name, provider]) => [
        name,
        {
          baseUrl: redactUrl(provider.baseUrl),
          hasApiKey: Boolean(provider.apiKey)
        }
      ])
    )
  });
});

app.get(["/v1/models", "/models"], (_req, res) => {
  const models = [
    ...(process.env.QWEN_MODELS || "qwen3.7-max").split(","),
    ...(process.env.DEEPSEEK_MODELS || "deepseek-v4-pro,deepseek-v4-flash").split(",")
  ]
    .map((id) => id.trim())
    .filter(Boolean);

  res.json({
    object: "list",
    data: models.map((id) => ({
      id,
      object: "model",
      created: 0,
      owned_by: selectProviderName(id)
    }))
  });
});

app.post(["/v1/chat/completions", "/chat/completions"], async (req, res) => {
  await forwardOpenAICompatible(req, res, "/chat/completions");
});

app.post(["/v1/responses", "/responses"], async (req, res) => {
  await forwardResponsesAsChatCompletions(req, res);
});

app.use((req, res) => {
  res.status(404).json({
    error: {
      message: `Unsupported path: ${req.method} ${req.path}`,
      type: "not_found"
    }
  });
});

async function forwardOpenAICompatible(req, res, upstreamPath) {
  const provider = selectProvider(req.body?.model);
  const providerName = selectProviderName(req.body?.model);
  if (!provider) {
    res.status(500).json({
      error: {
        message: "No provider configured for this request",
        type: "middleware_error"
      }
    });
    return;
  }

  const body = provider.transformBody(req.body || {});
  const upstreamUrl = `${trimSlash(provider.baseUrl)}${upstreamPath}`;
  const authorization = provider.apiKey
    ? `Bearer ${provider.apiKey}`
    : req.get("Authorization") || "";

  try {
    console.log("forward", {
      mode: "raw",
      provider: providerName,
      model: req.body?.model,
      upstreamPath
    });
    const upstream = await fetch(upstreamUrl, {
      method: "POST",
      headers: buildHeaders(req, authorization),
      body: JSON.stringify(body)
    });

    res.status(upstream.status);
    console.log("upstream_status", {
      mode: "raw",
      provider: providerName,
      model: req.body?.model,
      status: upstream.status
    });
    copyResponseHeaders(upstream.headers, res);

    if (!upstream.body) {
      res.end();
      return;
    }

    for await (const chunk of upstream.body) {
      res.write(chunk);
    }
    res.end();
  } catch (error) {
    console.error("upstream_error", {
      mode: "raw",
      provider: providerName,
      model: req.body?.model,
      message: error?.message || "Upstream request failed"
    });
    res.status(502).json({
      error: {
        message: error?.message || "Upstream request failed",
        type: "middleware_upstream_error"
      }
    });
  }
}

async function forwardResponsesAsChatCompletions(req, res) {
  const chatBody = responsesBodyToChatCompletions(req.body || {});
  const displayModel = RESPONSE_DISPLAY_MODEL || req.body?.model || chatBody.model;
  const provider = selectProvider(chatBody.model);
  const providerName = selectProviderName(chatBody.model);
  if (!provider) {
    res.status(500).json({
      error: {
        message: "No provider configured for this request",
        type: "middleware_error"
      }
    });
    return;
  }

  const body = provider.transformBody(chatBody);
  const upstreamUrl = `${trimSlash(provider.baseUrl)}/chat/completions`;
  const authorization = provider.apiKey
    ? `Bearer ${provider.apiKey}`
    : req.get("Authorization") || "";

  try {
    console.log("forward", {
      mode: "responses_as_chat",
      provider: providerName,
      model: chatBody.model,
      stream: Boolean(chatBody.stream),
      messages: Array.isArray(chatBody.messages) ? chatBody.messages.length : 0
    });
    const upstream = await fetch(upstreamUrl, {
      method: "POST",
      headers: buildHeaders(req, authorization),
      body: JSON.stringify(body)
    });

    if (!upstream.ok) {
      console.log("upstream_status", {
        mode: "responses_as_chat",
        provider: providerName,
        model: chatBody.model,
        status: upstream.status
      });
      res.status(upstream.status);
      copyResponseHeaders(upstream.headers, res);
      if (upstream.body) {
        for await (const chunk of upstream.body) {
          res.write(chunk);
        }
      }
      res.end();
      return;
    }

    if (body.stream) {
      console.log("upstream_status", {
        mode: "responses_as_chat",
        provider: providerName,
        model: chatBody.model,
        status: upstream.status
      });
      await streamChatAsResponses(upstream, res, displayModel);
      return;
    }

    const completion = await upstream.json();
    res.json(chatCompletionToResponse(completion, displayModel));
  } catch (error) {
    console.error("upstream_error", {
      mode: "responses_as_chat",
      provider: providerName,
      model: chatBody.model,
      message: error?.message || "Upstream request failed"
    });
    res.status(502).json({
      error: {
        message: error?.message || "Upstream request failed",
        type: "middleware_upstream_error"
      }
    });
  }
}

function responsesBodyToChatCompletions(body) {
  const messages = normalizeResponsesInput(body.input, body.instructions);
  const out = {
    model: body.model,
    messages,
    stream: Boolean(body.stream)
  };

  copyIfPresent(body, out, "temperature");
  copyIfPresent(body, out, "top_p");
  copyIfPresent(body, out, "presence_penalty");
  copyIfPresent(body, out, "frequency_penalty");
  copyIfPresent(body, out, "tools");
  copyIfPresent(body, out, "tool_choice");
  copyIfPresent(body, out, "response_format");
  copyIfPresent(body, out, "stop");
  copyIfPresent(body, out, "metadata");

  if (body.max_output_tokens != null) {
    out.max_tokens = body.max_output_tokens;
  } else {
    copyIfPresent(body, out, "max_tokens");
  }

  return out;
}

function normalizeResponsesInput(input, instructions) {
  const messages = [];
  if (instructions) {
    messages.push({ role: "system", content: String(instructions) });
  }

  if (typeof input === "string") {
    messages.push({ role: "user", content: input });
    return messages;
  }

  if (Array.isArray(input)) {
    for (const item of input) {
      const message = inputItemToMessage(item);
      if (message) {
        messages.push(message);
      }
    }
  }

  if (messages.length === 0) {
    messages.push({ role: "user", content: "" });
  }
  return messages;
}

function inputItemToMessage(item) {
  if (!item || typeof item !== "object") {
    return null;
  }

  if (item.role && item.content != null) {
    return {
      role: normalizeRole(item.role),
      content: normalizeContent(item.content)
    };
  }

  if (item.type === "message") {
    return {
      role: normalizeRole(item.role || "user"),
      content: normalizeContent(item.content || "")
    };
  }

  if (item.type === "function_call_output") {
    return {
      role: "tool",
      tool_call_id: item.call_id,
      content: normalizeContent(item.output || "")
    };
  }

  return null;
}

function normalizeContent(content) {
  if (typeof content === "string") {
    return content;
  }

  if (!Array.isArray(content)) {
    return String(content ?? "");
  }

  return content
    .map((part) => {
      if (typeof part === "string") {
        return { type: "text", text: part };
      }
      if (part?.type === "input_text" || part?.type === "output_text") {
        return { type: "text", text: part.text || "" };
      }
      if (part?.type === "input_image") {
        return {
          type: "image_url",
          image_url: { url: part.image_url || part.file_id || "" }
        };
      }
      return part;
    })
    .filter(Boolean);
}

function normalizeRole(role) {
  if (role === "developer") {
    return "system";
  }
  if (["system", "user", "assistant", "tool"].includes(role)) {
    return role;
  }
  return "user";
}

async function streamChatAsResponses(upstream, res, model) {
  res.status(upstream.status);
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");

  const responseId = `resp_${cryptoRandomId()}`;
  const itemId = `item_${cryptoRandomId()}`;
  let sequence = 0;
  let text = "";

  writeSSE(res, "response.created", {
    type: "response.created",
    response: {
      id: responseId,
      object: "response",
      model,
      status: "in_progress",
      output: []
    }
  });
  writeSSE(res, "response.output_item.added", {
    type: "response.output_item.added",
    item: { type: "message", id: itemId, role: "assistant", status: "in_progress" },
    sequence_number: ++sequence
  });

  const decoder = new TextDecoder();
  let buffer = "";

  for await (const chunk of upstream.body) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || "";

    for (const line of lines) {
      if (!line.startsWith("data:")) {
        continue;
      }
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") {
        continue;
      }
      let event;
      try {
        event = JSON.parse(payload);
      } catch {
        continue;
      }

      const choice = event.choices?.[0];
      const delta = choice?.delta || {};
      const piece = delta.content || "";
      if (piece) {
        text += piece;
        writeSSE(res, "response.output_text.delta", {
          type: "response.output_text.delta",
          delta: piece,
          item_id: itemId,
          sequence_number: ++sequence
        });
      }
    }
  }

  writeSSE(res, "response.output_text.done", {
    type: "response.output_text.done",
    text,
    item_id: itemId,
    sequence_number: ++sequence
  });
  writeSSE(res, "response.output_item.done", {
    type: "response.output_item.done",
    item: {
      type: "message",
      id: itemId,
      role: "assistant",
      content: [{ type: "output_text", text }],
      status: "completed"
    },
    sequence_number: ++sequence
  });
  writeSSE(res, "response.completed", {
    type: "response.completed",
    response: {
      id: responseId,
      object: "response",
      model,
      status: "completed",
      output: [
        {
          type: "message",
          id: itemId,
          role: "assistant",
          content: [{ type: "output_text", text }],
          status: "completed"
        }
      ]
    },
    sequence_number: ++sequence
  });
  res.end();
}

function chatCompletionToResponse(completion, model) {
  const text = completion?.choices?.[0]?.message?.content || "";
  return {
    id: completion?.id || `resp_${cryptoRandomId()}`,
    object: "response",
    model: completion?.model || model,
    status: "completed",
    output: [
      {
        type: "message",
        id: `item_${cryptoRandomId()}`,
        role: "assistant",
        content: [{ type: "output_text", text }],
        status: "completed"
      }
    ],
    usage: completion?.usage
  };
}

function writeSSE(res, event, data) {
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

function copyIfPresent(from, to, key) {
  if (from[key] != null) {
    to[key] = from[key];
  }
}

function selectProvider(model = "") {
  const named = selectProviderName(model);
  if (named && PROVIDERS[named]) {
    return PROVIDERS[named];
  }
  return PROVIDERS[DEFAULT_PROVIDER] || PROVIDERS.qwen;
}

function selectProviderName(model = "") {
  const modelName = String(model);
  for (const [name, provider] of Object.entries(PROVIDERS)) {
    if (provider.modelPattern.test(modelName)) {
      return name;
    }
  }
  return DEFAULT_PROVIDER;
}

function buildHeaders(req, authorization) {
  const headers = {
    "Content-Type": "application/json"
  };

  if (authorization) {
    headers.Authorization = authorization;
  }

  const passthroughHeaders = [
    "x-request-id",
    "x-stainless-os",
    "x-stainless-arch",
    "x-stainless-lang",
    "x-stainless-package-version"
  ];

  for (const name of passthroughHeaders) {
    const value = req.get(name);
    if (value) {
      headers[name] = value;
    }
  }

  return headers;
}

function copyResponseHeaders(headers, res) {
  const blocked = new Set([
    "content-encoding",
    "content-length",
    "connection",
    "keep-alive",
    "transfer-encoding"
  ]);

  headers.forEach((value, key) => {
    if (!blocked.has(key.toLowerCase())) {
      res.setHeader(key, value);
    }
  });
}

function trimSlash(value) {
  return String(value || "").replace(/\/+$/, "");
}

function parseBoolean(value, fallback) {
  if (value == null || value === "") {
    return fallback;
  }
  return ["1", "true", "yes", "on"].includes(String(value).toLowerCase());
}

function redactUrl(value) {
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    return url.toString().replace(/\/$/, "");
  } catch {
    return value;
  }
}

function cryptoRandomId() {
  return Math.random().toString(16).slice(2) + Date.now().toString(16);
}

app.listen(PORT, "0.0.0.0", () => {
  console.log(`sub2-model-middleware listening on 0.0.0.0:${PORT}`);
});

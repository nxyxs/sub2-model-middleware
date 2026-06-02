# sub2-model-middleware

OpenAI-compatible middleware for using Chat Completions providers behind a gateway that expects the OpenAI Responses API.

Typical flow:

```text
Codex / OpenAI client -> sub2 -> sub2-model-middleware -> Qwen or DeepSeek
```

This project does not modify sub2. It runs as an independent service.

## Features

- Accepts `POST /v1/responses` and converts it to upstream `POST /v1/chat/completions`.
- Accepts `POST /v1/chat/completions` and forwards it directly.
- Preserves streaming output for Responses API clients.
- Routes models by regex:
  - `^qwen` -> Alibaba Cloud DashScope compatible mode
  - `^deepseek` -> DeepSeek OpenAI-compatible endpoint
- Forces Qwen `enable_thinking=false` by default for Codex compatibility.
- Keeps the client-visible model name unless `RESPONSE_DISPLAY_MODEL` is explicitly set.

## Endpoints

- `GET /health`
- `GET /v1/models`
- `POST /v1/responses`
- `POST /responses`
- `POST /v1/chat/completions`
- `POST /chat/completions`

Default port: `28080`.

## Quick Start

```bash
cp .env.example .env
```

Edit `.env` and add your provider keys:

```env
QWEN_API_KEY=your-qwen-key
DEEPSEEK_API_KEY=your-deepseek-key
```

Start with Docker:

```bash
docker compose up -d --build
curl http://127.0.0.1:28080/health
```

Expected health output includes `ok: true` and `hasApiKey` for configured providers.

## Environment Variables

| Name | Default | Description |
| --- | --- | --- |
| `PORT` | `28080` | Middleware listen port. |
| `BODY_LIMIT` | `100mb` | JSON request body limit. |
| `DEFAULT_PROVIDER` | `qwen` | Provider used when no model regex matches. |
| `RESPONSE_DISPLAY_MODEL` | empty | Optional visible model override in Responses output. Leave empty for normal use. |
| `QWEN_BASE_URL` | `https://dashscope.aliyuncs.com/compatible-mode/v1` | Qwen OpenAI-compatible base URL. |
| `QWEN_API_KEY` | empty | Qwen API key. |
| `QWEN_MODEL_PATTERN` | `^qwen` | Regex for routing Qwen models. |
| `QWEN_MODELS` | `qwen3.7-max` | Models returned by `/v1/models`. |
| `QWEN_ENABLE_THINKING` | `false` | Whether to enable Qwen thinking mode. Keep `false` for Codex. |
| `DEEPSEEK_BASE_URL` | `https://api.deepseek.com` | DeepSeek OpenAI-compatible base URL. |
| `DEEPSEEK_API_KEY` | empty | DeepSeek API key. |
| `DEEPSEEK_MODEL_PATTERN` | `^deepseek` | Regex for routing DeepSeek models. |
| `DEEPSEEK_MODELS` | `deepseek-v4-pro,deepseek-v4-flash` | Models returned by `/v1/models`. |

## Configure sub2

Create or edit an OpenAI-compatible account in sub2.

Use this base URL when sub2 and the middleware run on the same Docker network:

```text
http://sub2-model-middleware:28080/v1
```

If sub2 runs on the host and the middleware is exposed on the host:

```text
http://127.0.0.1:28080/v1
```

Recommended OpenAI account capability:

```text
Responses API: enabled / passthrough
Chat Completions: enabled
```

The important point is that `/v1/responses` should reach this middleware. The middleware will convert it to provider Chat Completions.

## Model Mapping Examples

In sub2 channel mapping, the left side is the model requested by the client. The right side is the real upstream model.

Qwen example:

```json
{
  "openai": {
    "gpt-5.5": "qwen3.7-max",
    "gpt-5.4-mini": "qwen3.7-max"
  }
}
```

DeepSeek example:

```json
{
  "openai": {
    "gpt-5.5": "deepseek-v4-pro",
    "gpt-5.4-mini": "deepseek-v4-flash"
  }
}
```

The middleware chooses the provider by the mapped model name:

```text
qwen3.7-max -> Qwen provider
deepseek-v4-pro -> DeepSeek provider
```

## Test Requests

Responses API streaming test:

```bash
curl -N http://127.0.0.1:28080/v1/responses \
  -H "Authorization: Bearer test-key" \
  -H "Content-Type: application/json" \
  -d '{"model":"qwen3.7-max","input":"Reply with hello only.","stream":true}'
```

Chat Completions streaming test:

```bash
curl -N http://127.0.0.1:28080/v1/chat/completions \
  -H "Authorization: Bearer test-key" \
  -H "Content-Type: application/json" \
  -d '{"model":"qwen3.7-max","messages":[{"role":"user","content":"Reply with hello only."}],"stream":true}'
```

If `QWEN_API_KEY` or `DEEPSEEK_API_KEY` is set, the middleware uses that key. If the provider key is empty, it forwards the request `Authorization` header.

## Notes

- Do not commit `.env`.
- Keep `QWEN_ENABLE_THINKING=false` for Codex unless you know the client can handle reasoning-only deltas.
- For switching between Qwen and DeepSeek, use separate sub2 groups/API keys or update the channel mapping.

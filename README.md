# sub2-model-middleware

这是一个给 sub2 / OpenAI 兼容网关使用的独立中间件。

它的主要作用是：让只支持 Chat Completions 的上游模型，也可以被需要 OpenAI Responses API 的客户端调用。

典型链路：

```text
Codex / OpenAI client -> sub2 -> sub2-model-middleware -> Qwen or DeepSeek
```

本项目不需要修改 sub2 源码。中间件独立运行，sub2 只需要把上游账号的 `base_url` 指向这个服务。

## 功能

- 支持 `POST /v1/responses`，并转换为上游 `POST /v1/chat/completions`。
- 支持 `POST /v1/chat/completions` 原样转发。
- 支持流式响应，适合 Codex 这类 Responses API 客户端。
- 按模型名正则自动选择上游：
  - `^qwen` -> 阿里云百炼 DashScope OpenAI 兼容接口
  - `^deepseek` -> DeepSeek OpenAI 兼容接口
- 默认给 Qwen 请求设置 `enable_thinking=false`，提高 Codex 兼容性。
- 默认返回客户端请求的模型名；也可以通过 `RESPONSE_DISPLAY_MODEL` 固定展示模型名。

## 接口

- `GET /health`
- `GET /v1/models`
- `POST /v1/responses`
- `POST /responses`
- `POST /v1/chat/completions`
- `POST /chat/completions`

默认端口：

```text
28080
```

## 快速启动

复制环境变量示例：

```bash
cp .env.example .env
```

编辑 `.env`，填入你的上游 API Key：

```env
QWEN_API_KEY=your-qwen-key
DEEPSEEK_API_KEY=your-deepseek-key
```

使用 Docker 启动：

```bash
docker compose up -d --build
```

检查服务状态：

```bash
curl http://127.0.0.1:28080/health
```

正常情况下会看到：

```json
{
  "ok": true,
  "service": "sub2-model-middleware"
}
```

## 环境变量

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `28080` | 中间件监听端口。 |
| `BODY_LIMIT` | `100mb` | JSON 请求体大小限制。 |
| `DEFAULT_PROVIDER` | `qwen` | 模型名没有匹配到任何规则时使用的默认上游。 |
| `RESPONSE_DISPLAY_MODEL` | 空 | Responses 输出中的展示模型名。留空时使用客户端请求的模型名。 |
| `QWEN_BASE_URL` | `https://dashscope.aliyuncs.com/compatible-mode/v1` | Qwen OpenAI 兼容接口地址。 |
| `QWEN_API_KEY` | 空 | Qwen API Key。 |
| `QWEN_MODEL_PATTERN` | `^qwen` | 匹配 Qwen 模型的正则。 |
| `QWEN_MODELS` | `qwen3.7-max` | `/v1/models` 返回的 Qwen 模型列表。 |
| `QWEN_ENABLE_THINKING` | `false` | 是否开启 Qwen thinking。Codex 场景建议保持 `false`。 |
| `DEEPSEEK_BASE_URL` | `https://api.deepseek.com` | DeepSeek OpenAI 兼容接口地址。 |
| `DEEPSEEK_API_KEY` | 空 | DeepSeek API Key。 |
| `DEEPSEEK_MODEL_PATTERN` | `^deepseek` | 匹配 DeepSeek 模型的正则。 |
| `DEEPSEEK_MODELS` | `deepseek-v4-pro,deepseek-v4-flash` | `/v1/models` 返回的 DeepSeek 模型列表。 |

## 对接 sub2

在 sub2 中创建或编辑一个 OpenAI 兼容账号。

如果 sub2 和中间件在同一个 Docker 网络里，账号的 `base_url` 推荐填写：

```text
http://sub2-model-middleware:28080/v1
```

如果 sub2 在宿主机上访问中间件，账号的 `base_url` 可以填写：

```text
http://127.0.0.1:28080/v1
```

如果 sub2 在 Docker 容器里，而中间件暴露在宿主机端口上，可以根据你的 Docker 环境使用：

```text
http://host.docker.internal:28080/v1
```

推荐账号能力配置：

```text
Responses API: enabled / passthrough
Chat Completions: enabled
```

关键点是：客户端请求的 `/v1/responses` 要能到达这个中间件。中间件会负责把 Responses 请求转换成上游 Chat Completions。

## 模型映射

在 sub2 的渠道模型映射里：

```text
左边 = 客户端请求的模型名
右边 = 实际上游模型名
```

例如客户端仍然请求 `gpt-5.5`，实际走 Qwen：

```json
{
  "openai": {
    "gpt-5.5": "qwen3.7-max",
    "gpt-5.4-mini": "qwen3.7-max"
  }
}
```

实际走 DeepSeek：

```json
{
  "openai": {
    "gpt-5.5": "deepseek-v4-pro",
    "gpt-5.4-mini": "deepseek-v4-flash"
  }
}
```

中间件会根据映射后的模型名选择上游：

```text
qwen3.7-max -> Qwen
deepseek-v4-pro -> DeepSeek
```

如果要同时支持 Qwen 和 DeepSeek，建议在 sub2 里使用不同分组或不同 API Key。这样用户不需要改 Codex 配置，只需要使用对应分组的 key。

## Codex 配置示例

用户侧仍然可以把服务当成 OpenAI Responses API 使用：

```toml
model_provider = "OpenAI"
model = "gpt-5.5"

[model_providers.OpenAI]
name = "OpenAI"
base_url = "https://your-sub2-domain.example/v1"
wire_api = "responses"
requires_openai_auth = true
```

实际请求会由 sub2 渠道映射到 Qwen 或 DeepSeek。

## 测试

直接测试 Responses API：

```bash
curl -N http://127.0.0.1:28080/v1/responses \
  -H "Authorization: Bearer test-key" \
  -H "Content-Type: application/json" \
  -d '{"model":"qwen3.7-max","input":"Reply with hello only.","stream":true}'
```

直接测试 Chat Completions：

```bash
curl -N http://127.0.0.1:28080/v1/chat/completions \
  -H "Authorization: Bearer test-key" \
  -H "Content-Type: application/json" \
  -d '{"model":"qwen3.7-max","messages":[{"role":"user","content":"Reply with hello only."}],"stream":true}'
```

如果 `.env` 中配置了 `QWEN_API_KEY` 或 `DEEPSEEK_API_KEY`，中间件会使用环境变量里的 key。

如果对应 provider 的 key 为空，中间件会转发请求里的 `Authorization` header。

## 注意事项

- 不要提交 `.env`。
- 不要把真实 API Key 写进 README、代码或 Dockerfile。
- Codex 场景建议保持 `QWEN_ENABLE_THINKING=false`。
- 如果 Codex 页面空白，优先检查 sub2 账号是否为 Responses passthrough，而不是强制 Responses 转 Chat。
- 如果模型要从 Qwen 切换到 DeepSeek，只需要改 sub2 渠道映射，或者切换到另一个分组/API Key。

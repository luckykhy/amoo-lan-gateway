# Amoo LAN Gateway

把 StepX 手机上的 Amoo 原生模型通道暴露为局域网 OpenAI 兼容聊天接口。

## 当前能力

- `GET /v1/models`
- `POST /v1/chat/completions`
- 非流式与真实 SSE 增量流式
- OpenAI function-calling 兼容层：`tools`、`tool_choice`、`tool_calls`、`role:"tool"` 续轮
- 独立局域网 API key
- 公开模型：`openclaw/default`、`openclaw/main`、`openclaw/proactive`、`openclaw/task-bot`
- 兼容别名 `amoo`（映射到 `openclaw/main`）
- 通过 ADB forward 连接手机 `@agentbus`，不复制或保存 Amoo 账号 Token

## 工具调用说明

AgentBus v3 没有原生客户端工具注册/工具结果回传 RPC，OpenClaw HTTP 工具请求也会被 Amoo 后端以 403 拒绝。因此本网关实现的是**明确标注的 prompt-level 兼容层**：

- 响应头：`x-amoo-tool-mode: compat`
- 响应体：`system_fingerprint: "amoo-compat-tools-v1"`
- 模型被要求返回严格 JSON，网关解析并做参数 JSON Schema 校验。
- 网关不执行客户端工具；工具由客户端执行后通过 `role:"tool"` 回传。
- 支持 `tool_choice: auto|none|required|{type:"function",function:{name}}`。
- 流式工具调用会返回增量 `delta.tool_calls`，以 `finish_reason:"tool_calls"` 和 `[DONE]` 结束。

这不是 Amoo 原生 function calling，可靠性取决于模型遵守 JSON 协议。

“100 亿 Token”是账户额度，不是可导出的 API key。本网关复用同一 Amoo/AgentBus 通道，但不保证额度数值、模型可用性或并发限制。

## 启动

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\start.ps1
```

默认监听 `0.0.0.0:8787`。首次启动会生成本机局域网密钥，并用 Windows DPAPI 保护后保存。

查看密钥（只应在可信终端执行）：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\show-key.ps1
```

停止并清理 ADB forward：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\stop.ps1
```

无需修改手机 OpenClaw 配置。网关只使用 Amoo 已验证的 AgentBus 通道。

## 保活

Windows 看门狗（每 3 分钟，当前用户登录时运行）：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\Register-AmooWatch.ps1
powershell -ExecutionPolicy Bypass -File .\scripts\Unregister-AmooWatch.ps1
```

看门狗会健康检查 `/v1/models`，网关消失时自动调用 `start.ps1`；日志在 `logs\watchdog.log`。

手机后台白名单（允许熄屏，不修改屏幕常亮策略）：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\phone-keepalive.ps1 -Action Enable
powershell -ExecutionPolicy Bypass -File .\scripts\phone-keepalive.ps1 -Action Status
powershell -ExecutionPolicy Bypass -File .\scripts\phone-keepalive.ps1 -Action Disable
```

为 `com.stepos.agentbus`、`com.stepos.stepclaw`、`com.stepos.ailauncher` 添加 doze 与 StepOS freeze 白名单；回滚只移除本次新增的成员。

## 配置 ZCode

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\configure-zcode.ps1
```

会备份并更新 `%USERPROFILE%\.zcode\v2\provider_config.json`，添加 `Amoo API`：

- Base URL：`http://127.0.0.1:8787/v1`
- 模型：四个 `openclaw/*`
- API Key：从 DPAPI 密钥文件读取，不打印

如果 ZCode 尚未显示供应商，退出并重新打开 ZCode。

Windows 防火墙已配置规则 `Amoo LAN Gateway 8787`：仅允许本地子网访问 TCP 8787。若重装系统或规则被删除，需要在管理员 PowerShell 中重建：

```powershell
New-NetFirewallRule -DisplayName 'Amoo LAN Gateway 8787' -Direction Inbound -Action Allow -Protocol TCP -LocalPort 8787 -RemoteAddress LocalSubnet -Profile Any
```

## 客户端配置

- Base URL：`http://<电脑局域网IP>:8787/v1`
- API Key：`show-key.ps1` 输出的值
- Model：`openclaw/main`（也可选 default / proactive / task-bot）

### curl

```powershell
$key = powershell -ExecutionPolicy Bypass -File .\scripts\show-key.ps1

curl http://127.0.0.1:8787/v1/models `
  -H "Authorization: Bearer $key"

curl http://127.0.0.1:8787/v1/chat/completions `
  -H "Authorization: Bearer $key" `
  -H "Content-Type: application/json" `
  -d '{"model":"openclaw/main","messages":[{"role":"user","content":"你好，用一句话介绍自己"}]}'
```

流式：

```powershell
curl -N http://127.0.0.1:8787/v1/chat/completions `
  -H "Authorization: Bearer $key" `
  -H "Content-Type: application/json" `
  -d '{"model":"openclaw/main","stream":true,"messages":[{"role":"user","content":"写一句晚安"}]}'
```

### OpenAI SDK

```javascript
import OpenAI from 'openai';

const client = new OpenAI({
  baseURL: 'http://<电脑局域网IP>:8787/v1',
  apiKey: process.env.AMOO_LAN_KEY,
});

const result = await client.chat.completions.create({
  model: 'openclaw/main',
  messages: [{ role: 'user', content: '你好' }],
});

console.log(result.choices[0].message.content);
```

### 工具调用示例

```javascript
const tools = [{
  type: 'function',
  function: {
    name: 'get_local_time',
    description: 'Return the current local time.',
    parameters: { type: 'object', properties: {} },
  },
}];

let result = await client.chat.completions.create({
  model: 'openclaw/main',
  messages: [{ role: 'user', content: 'What time is it?' }],
  tools,
  tool_choice: 'required',
});

let message = result.choices[0].message;
if (message.tool_calls) {
  const call = message.tool_calls[0];
  const toolResult = { iso: new Date().toISOString() };
  result = await client.chat.completions.create({
    model: 'openclaw/main',
    messages: [
      { role: 'user', content: 'What time is it?' },
      message,
      { role: 'tool', tool_call_id: call.id, content: JSON.stringify(toolResult) },
    ],
    tools,
  });
  console.log(result.choices[0].message.content);
}
```

## 云端文件自动落盘

默认目录：`D:\Portable\AmooFiles`，按 `日期/会话` 分子目录。可通过 `AMOO_FILES_DIR` 修改。

- 网关每轮聊天结束后立即扫描该会话。
- 后台每 15 秒扫描最近会话，并跟踪 `task_create` / `sessions_spawn` 的子任务会话。
- 支持消息附件、`text_to_image` / `image_to_image` 产物、任务 `artifacts[]` / `files[]`。
- 带签名 URL 的文件直接流式下载；工具 `write` / `exec` 生成的内联文本会直接原子落盘。
- `fileId` 通过 Amoo 文件存储接口换签名 URL；`artifactId-only` 若没有 URL/内联内容，会明确标记失败，不猜路径。
- 下载使用 `.part` 临时文件、size/SHA-256 校验、原子 rename、同名冲突后缀和内容去重。
- 签名 URL/Token 不写日志、不持久化；重启后重新扫描恢复等待项。

管理接口：

```text
GET  /v1/files            列出已同步/等待/失败文件
POST /v1/files/scan       立即扫描最近会话
POST /v1/files/sync       立即同步指定 sessionKey
POST /v1/files/retry      重试失败项，可传 {"id":"..."}
```

示例：

```powershell
$key = powershell -ExecutionPolicy Bypass -File .\scripts\show-key.ps1
$headers = @{ Authorization = "Bearer $key" }

Invoke-RestMethod http://127.0.0.1:8787/v1/files -Headers $headers
Invoke-RestMethod -Method Post http://127.0.0.1:8787/v1/files/scan -Headers $headers -ContentType 'application/json' -Body '{}'
```

已真机验证：图片文件自动下载、文本文件从子任务内联内容自动落盘、重复扫描不重复保存。

## 安全

- 仅用于可信局域网。HTTP 不加密，不要做公网端口映射。
- 手机 Gateway 继续只监听 loopback；电脑通过 ADB forward 访问 `@agentbus`。
- 客户端只持有局域网密钥，不持有手机 Gateway token 或 Amoo 账号 Token。
- 日志只记录请求 ID、状态和耗时，不记录提示词、回复或密钥。
- 更换密钥：停止网关，删除 `%LOCALAPPDATA%\AmooLanGateway\lan-key.dpapi`，再启动。

## 验证

```powershell
& 'D:\Portable\2-tools\agent\nodejs-runtime\node.exe' --test .\test\gateway.test.cjs
```

已完成的真机验收：

- `/v1/models` 返回四个 `openclaw/*` 模型
- 中文非流式聊天成功
- SSE 收到真实文本增量并以 `[DONE]` 结束
- 带 `tools` 的请求返回 `tool_calls`，回传 `role:"tool"` 后得到最终答案
- 流式工具调用返回 `delta.tool_calls`、`finish_reason:"tool_calls"` 和 `[DONE]`
- 手机熄屏后 AgentBus 仍完成真实请求
- Windows 看门狗可拉起已停止的网关

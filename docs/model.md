# M2 · 可选模型分类与草稿

默认不调用模型。启用后，Caeiro 仍优先使用明确规则和授权的当前事实。只有需要进一步判断、已经召回可披露依据的内部聊天才会进入模型队列。M4 自动发送白名单与模型隔离，模型草稿必须由本人审阅。

## 启用范围

[适配器](../gateway/model.ts) 使用 Node 24 内置 `fetch` 调用支持严格 JSON Schema 的 [Chat Completions 接口](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create/)。调用目标由服务端配置固定，聊天和看板不能选择模型或地址。启用前要确认组织许可、数据处理区域、模型端实际留存规则和允许的密级。没有批准时保留关闭。

| 环境变量 | 设置 |
| --- | --- |
| `CAEIRO_MODEL_ENABLED` | 仅值为 `1` 时启用 |
| `CAEIRO_MODEL_URL` | 完整地址，路径以 `/chat/completions` 结尾。远端必须用 HTTPS。HTTP 仅支持 `127.0.0.1` 或 `[::1]`。拒绝 URL 用户信息、查询参数、片段和所有重定向 |
| `CAEIRO_MODEL_NAME` | 服务提供的实际模型名称 |
| `CAEIRO_MODEL_API_KEY` | 远端必填，本机可省略。仅通过服务端秘密管理注入，禁止写进网页、源码或聊天 |
| `CAEIRO_MODEL_LEVEL` | 0 至 3，缺省 0。聊天有效密级上限需不高于该级别。该值不扩大项目、记忆或受众授权 |
| `CAEIRO_MODEL_TIMEOUT_MS` | 请求总期限 1000 至 30000 毫秒，缺省 12000，含响应体读取 |

配置不完整或格式错误时返回 `model:false`。以下 PowerShell 示例假定已有只在本机提供服务的合成测试模型，不会自动安装或启动服务。使用该环境启动网关，停用时去掉启用开关并重启。

```powershell
$env:CAEIRO_MODEL_ENABLED = '1'
$env:CAEIRO_MODEL_URL = 'http://127.0.0.1:8080/v1/chat/completions'
$env:CAEIRO_MODEL_NAME = 'instruct'
$env:CAEIRO_MODEL_LEVEL = '1'
node --input-type=module -e "import {modelConfig} from './gateway/model.ts'; console.log(modelConfig())"
```

## 输入、输出与错误

- 由 Rust 先筛选允许当前接收者和处理用途使用的记忆版本，任务领取时检查消息、策略、受众和证据。向模型仅提供本次合并的 `body` 与每条证据的 `id, rev, kind, topic, value`。不附加租户、聊天标识、授权、Clade 令牌、Teams 凭据或其他会话历史。正文或证据自身可能含个人信息，不能把字段白名单当作脱敏。
- 最多 7 条记忆，正文及单条值分别最多 6000 个 UTF-8 字节，输入 JSON 合计上限 16000 字节。无事实依据、同主题歧义、命中部分敏感关键词或链接时直接转人工。关键词是补充保护，不能覆盖所有语言和变体。
- 单次非流式请求，不配置工具，`store:false`，输出预算 640 个生成 token，实际响应体上限 65536 字节。外部实现对这些选项的支持需单独确认。严格结构化输出仍可能拒绝、返回不完整或不符合业务规则，参见 [Structured Outputs](https://developers.openai.com/api/docs/guides/structured-outputs) 和 [安全实践](https://developers.openai.com/api/docs/guides/safety-best-practices)。
- 模型只能返回 `intent`、`text`、`evidence`。当 `intent=answer`，仅允许一条现行 `fact` 或 `knowledge` 的完整原文，最多 1800 字节，可选固定中英文问候语。必须给出对应 `id` 和 `rev`，服务端逐字比较。`persona` 和 `style` 只能辅助选择语气。签名由 Rust 统一附加。
- `ignore` 表示无需回复。`review` 和 `work` 转本人判断，模型不能发起工具或改变授权。无效结构、额外字段、错误版本、虚构文本、工具调用、拒绝或截断均不会生成可发送草稿。
- 连接、超时、限流、协议或超限错误分别抛出 `MODEL_TRANSPORT`、`MODEL_TIMEOUT`、`MODEL_RATE_LIMIT`、`MODEL_PROTOCOL`、`MODEL_OUTPUT_LIMIT` 等固定错误码。没有自动换模型、切换到公网或废弃校验后重新调用的路径。

例如模型可以基于已批准的会议安排生成下列候选。若将三号改成四号、使用已失效的版本或引用个人风格，适配器只返回 `review`。

```json
{"intent":"answer","text":"你好，评审在三号会议室。","evidence":[{"id":4,"rev":3}]}
```

## 验收

从 Caeiro 目录执行 `node --test gateway/model.test.ts`。测试使用固定模型响应和只绑定回环地址的一次性 HTTP 服务，验证输入投影、密级、授权证据、答复字面校验、越权操作、超时、重定向和错误脱敏。没有使用收费模型，尚未测量真实分类效果和草稿采用率。

# Teams 接入与个人看板

首个真实试点限定在一个 Microsoft 365 工作或学校租户、一个助手主人和少数本人选定的内部私聊及群聊。先观察，再出草稿，最后按聊天开放发送。本文是接入方案，尚未注册应用、取得租户授权或发送消息。

## 先确定对方看到谁

| 场景 | 接入与最小权限 | 限制 |
| --- | --- | --- |
| 继续使用两位同事之间的原私聊，或本人已加入的群聊 | [Microsoft Graph v1.0 委托读取](https://learn.microsoft.com/en-us/graph/api/chat-list-messages?view=graph-rest-1.0) `Chat.Read`。从 [`GET /me/chats`](https://learn.microsoft.com/en-us/graph/api/chat-list?view=graph-rest-1.0) 供本人勾选，按 chat ID 订阅 | 权限覆盖本人可读的聊天。白名单由 Caeiro 强制执行，不能声称令牌只读某个群。首期排除会议、访客、跨租户聊天和频道 |
| 以本人身份回复 | 另行同意委托权限 [`ChatMessage.Send`](https://learn.microsoft.com/en-us/graph/permissions-reference#chatmessagesend)，向 [`POST /chats/{chat-id}/messages`](https://learn.microsoft.com/en-us/graph/api/chat-post-messages?view=graph-rest-1.0) 提交新消息 | 自动代发显式标注「（AI 助手回复）」。不使用迁移权限 `Teamwork.Migrate.All`，不能靠客户端凭证冒用员工身份 |
| 以 Caeiro 身份参与讨论 | 选装 Bot，在目标群或团队安装并获同意。接收未提及机器人的用户消息需分别声明 [RSC 权限](https://learn.microsoft.com/en-us/microsoftteams/platform/bots/how-to/conversations/channel-messages-with-rsc) `ChatMessage.Read.Chat` 或 `ChannelMessage.Read.Group` | 限已安装资源，无法旁听两人原私聊。Bot 与用户的个人会话是另一条对话。Graph [按聊天订阅](https://learn.microsoft.com/en-us/graph/teams-changenotifications-chatmessage#subscribe-to-messages-in-a-chat)对上述聊天 RSC 仍标注 beta，首期不依赖它 |

若组织不允许委托读取，先验证独立 Bot 在已安装群中的工作流，或继续使用脱敏样本。若只禁止代发，保留草稿让本人复制。两种身份均通过 Caeiro 统一出站，每个会话只激活一种，禁止失败时自动换身份。

## Rust 连接器的收发流程

1. **激活。** 以 `(tenant_id, owner_oid, chat_id)` 隔离设置、订阅和检查点。登记启用时间、模式、成员快照与策略版本。白名单在订阅、回调、拉取、入库和发出前均生效。启动时先订阅再按启用时间补读，历史消息只做获准的上下文，不触发补发。
2. **收件。** 对每个目标创建 [Graph 订阅](https://learn.microsoft.com/en-us/graph/teams-changenotifications-chatmessage)，资源为 `/chats/{chat-id}/messages`，变更类型为 `created,updated,deleted`。先用 `includeResourceData=false`，回调仅传引用。从已登记资源和消息 ID 构造 [单条读取](https://learn.microsoft.com/en-us/graph/api/chatmessage-get?view=graph-rest-1.0)，不跟随外部传入的任意 URL。
3. **Webhook。** 部署可公网访问的 HTTPS 接收端，管理 API 单独鉴权。两个回调地址均须在 10 秒内用 `200 text/plain` 回显 URL 解码后的验证令牌。正常通知逐项核对随机 `clientState`、租户、订阅与资源，持久化入队后 3 秒内回 `202`，入队故障回 5xx。正文读取和分类均在后台完成。没有合规公网入口时，可在本地按下述方式定期拉取少量指定聊天。[Webhook 规范](https://learn.microsoft.com/en-us/graph/change-notifications-delivery-webhooks)
4. **合并。** 基于上述隔离键加 `message_id` 定位，按 `etag` 判重，不按其字符串排序。乱序时回源确认。表情也会改变 `lastModifiedDateTime`，用正文指纹及编辑、删除字段区分语义变化。删除立即冻结关联草稿、任务输入和派生记忆，触发清理。回源失败先隔离。本人消息用于检测人工接管，Bot、系统事件和出站回声不触发自动回复。普通聊天的 [`replyToId` 不可用于串联话题](https://learn.microsoft.com/en-us/graph/api/resources/chatmessage?view=graph-rest-1.0)，用已验证的引用、事项编号、参与者和时间窗分段，歧义交还路由器。
5. **发件。** 普通回复和任务结果共用发件箱。发送目标固定为原聊天。重新获取[当前成员](https://learn.microsoft.com/en-us/graph/api/chat-list-members?view=graph-rest-1.0)，核对所有受众、披露范围、授权、依赖版本、最新对话与本人是否已接手。变化或无法验证则失效重审。对同一回复意图只允许一个发送者领取。成功后记录 `201` 返回的消息 ID。请求超时或回执丢失记为结果未知，核对原聊天并交人确认，禁止盲重试。成员校验与远端发送无法原子提交，敏感场景保留人工处理。

### 断线、撤权与补偿

- 普通 `chatMessage` 订阅[最长 4,320 分钟](https://learn.microsoft.com/en-us/graph/api/resources/subscription?view=graph-rest-1.0#subscription-lifetime)，超过一小时必须提供 `lifecycleNotificationUrl`。按实际返回的有效期提前续订，加随机抖动。响应 `reauthorizationRequired`，订阅被移除或过期时先核验授权再重建。Teams 支持 `subscriptionRemoved`，[没有 `missed` 保障](https://learn.microsoft.com/en-us/graph/change-notifications-lifecycle-events#supported-resources)。
- 定期、重启、续订中断后逐聊天[分页补读](https://learn.microsoft.com/en-us/graph/api/chat-list-messages?view=graph-rest-1.0#optional-query-parameters)。以最后成功扫描时间减重叠窗口为下界，用 `$filter=lastModifiedDateTime gt ...` 配合同字段的 `$orderby=lastModifiedDateTime desc`，跟随 `@odata.nextLink`。全部落库后才把检查点推进至本轮开始时间。委托模式不支持[全聊天 delta](https://learn.microsoft.com/en-us/graph/api/chatmessage-delta?view=graph-rest-1.0)。已永久删除或超出保留期的数据可能无法补回，无法确认的依据失效，补齐前禁止自动发。
- [限流](https://learn.microsoft.com/en-us/graph/throttling)遵守 `Retry-After`。授权失效暂停采集及发送并提示重新连接。关闭监控先在本地拒绝后续操作、取消待发，再删除远端订阅。已存数据按保留和删除设置处理。

## Teams App 看板

使用 TypeScript 和 TeamsJS 做 [personal 静态选项卡](https://learn.microsoft.com/en-us/microsoftteams/platform/tabs/what-are-tabs)，清单配置 `staticTabs`、HTTPS `contentUrl`、`validDomains`、`webApplicationInfo`，加载后调用 `app.initialize()`。看板关闭时 Rust 后台独立运行。

- **身份与授权。** [Teams SSO](https://learn.microsoft.com/en-us/microsoftteams/platform/tabs/how-to/authentication/tab-sso-graph-api) 登录管理 API，后端验签、发行方、受众、时效、租户、用户及作用域。仅主人可访问。交互式访问 Graph 时在服务端做 OBO 换票。长期采集另走服务端[授权码流程](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow)与 PKCE，按需申请 `offline_access`，加密保存令牌缓存。Graph 令牌不下发页面、模型或 Clade。条件访问仍可要求重新登录。
- **运行状态。** 逐组件展示上次心跳、队列积压、最老事件年龄、订阅到期、最后补偿、授权错误及结果未知数量。断连显示最后更新时间，不显示为健康。
- **监控与设置。** 默认仅显示脱敏会话名和事件元数据。逐聊天启停、调整观察或回复模式、共享项目、密级上限、可披露范围、允许学习、保留期与静默时段。全局暂停发送独立于停止采集。策略修改需版本匹配并记录审计。
- **待办与审批。** 并排查看目标受众、发送身份、原文、证据版本和草稿。批准绑定目标、正文摘要、版本与期限。编辑需重新校验。拒绝、撤销授权、人工接管即时作用于未发记录。个人内容不放入共享频道页签。

## 租户验收顺序

1. 确认租户云环境、应用安装与同意策略、条件访问、数据留存要求及可用模型区域。在测试租户选一条私聊、一条群聊，另设一条未选对照。验证对照聊天正文零拉取、零入库。
2. 只读验证编辑、表情、删除、重复、乱序、休眠、撤权和订阅过期。模拟故障后检查补偿范围和缺口告警。用第二名用户验证看板 API 拒绝访问。
3. 草稿阶段模拟群成员改变、本人抢先回复、项目状态更新和重复任务完成。确认旧批准失效且零发送。单独获准后才在专用测试聊天验证本人身份、助手署名、回声抑制、未知回执处理及一键停发。

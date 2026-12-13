# Microsoft Graph 连接器与 Teams 登录

第一版以 Node 24 内置的 HTTP、加密和文件接口实现，业务授权仍由 Caeiro 执行。参见[连接器](../gateway/graph/index.ts)、[身份校验](../gateway/graph/auth.ts)和[离线测试](../gateway/graph/graph.test.ts)。默认不发起登录。未配置真实组织租户时可以完整运行模拟测试。

## 测试租户准备

1. 在 Microsoft Entra 中为 Caeiro 单独注册**单租户 Web 应用**，使用工作或学校账号。取目录租户 ID、应用的客户端 ID 和主人在该租户内的用户对象 ID。主人 ID 不能用应用对象 ID、用户名或邮箱代替。当前支持国际云 `login.microsoftonline.com` 和 `graph.microsoft.com`。
2. 为服务端注册**Web** 重定向 URI。用开发环境的实际回调地址，例如 `http://localhost:8787/oauth/callback`。公网部署使用 HTTPS 并关闭代理对回调查询串的日志。客户端密码只配置给后端。登录使用[授权码、PKCE 和 OIDC](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow)。一次登录请求只保留最近的一份 state，10 分钟内完成。
3. 先按组织策略仅授权委托 `Chat.Read` 加 `openid profile offline_access`。这允许应用按用户身份读取其聊天，**白名单不是微软令牌本身的限制**。先选一个专用内部聊天，不给全租户应用权限。需要代表本人发消息时，再单独启用委托 [`ChatMessage.Send`](https://learn.microsoft.com/en-us/graph/api/chat-post-messages?view=graph-rest-1.0) 并走发送登录。即使租户此前同意过发送，只读登录也不会打开本地发送开关。
4. 若作为 Teams 个人应用安装，在 Entra“公开 API”中按实际域名和应用 ID 设置应用程序 ID URI，添加委托范围 `access_as_user`，预授权 [Teams 桌面端、移动端和 Web 的客户端 ID](https://learn.microsoft.com/en-us/microsoftteams/platform/tabs/how-to/authentication/tab-sso-register-aad)。将应用 API 的 `requestedAccessTokenVersion` 设为 2，确保 Teams 包里的 `webApplicationInfo` 与此处匹配。SSO 仅用来认证看板。后台 Graph 权限必须另行登录。
5. [JWT 校验](https://learn.microsoft.com/en-us/entra/identity-platform/claims-validation)使用租户专属[签名密钥](https://learn.microsoft.com/en-us/entra/identity-platform/access-tokens)，限制 RS256、租户、签发者、客户端受众、主人对象、有效时间、Teams 调用方及作用域。登录返回的 ID token 还校验 nonce。Graph access token 不在本地解码，不下发给 Tab、模型或 Worker。

## 服务端环境变量

| 名称 | 含义 |
| --- | --- |
| `CAEIRO_TENANT_ID`、`CAEIRO_OWNER_ID`、`CAEIRO_CLIENT_ID` | 按上述顺序填入租户、主人和应用的 GUID |
| `CAEIRO_CLIENT_SECRET` | 应用客户端密码的值，保存在系统机密存储，不进入版本库 |
| `CAEIRO_REDIRECT_URI` | 与注册值及服务端路由完全一致的绝对 URI，不带查询串或片段 |
| `CAEIRO_TOKEN_FILE`、`CAEIRO_TOKEN_KEY` | 可选，必须成对设置。前者使用私有、非静态托管目录下的独立文件，后者为 32 个独立随机字节的 Base64 编码，分开保管 |
| `CAEIRO_WEBHOOK_URL` | 可选的公开 HTTPS 回调地址，不能带查询串或片段，变更与生命周期共用端点。省略时仍可轮询 |

默认仅保存在进程内，重启要重新连接。配置令牌文件后，仅刷新令牌和已选择的读写模式经 AES-256-GCM 加密落盘，绑定租户、应用和主人。访问令牌仅存于内存。重启第一次调用时刷新，身份平台拒绝刷新时需重新登录。Windows 文件夹权限另在部署侧限制为服务账号。断开服务连接会清除本地令牌，**不会撤销管理员或用户在 Entra 中授予的同意**。若需彻底停用还应撤销授权并检查订阅是否删除。

## 同步和验收

默认每 45 秒轮询一次，常规回看水位前 2 分钟，启动时及每半小时扩大至 2 小时。回看范围受启用时间限制。已核验的更新通知会按消息 ID 回源，只有变化已入库才推进水位。可选通知若连续三次回源返回 404，会改用扩大补偿。发件的必查来源无此豁免。订阅接口单独失败会退避并保留轮询，聊天读取或成员核验确认失权时关闭受影响的聊天。通知 ID 暂存于内存，崩溃并伴随长时间索引延迟时仍有漏采可能。

- `members` 检查聊天类型及[所有成员页](https://learn.microsoft.com/en-us/graph/api/chat-list-members?view=graph-rest-1.0)，对成员、角色和历史可见时间排序后计算指纹。成员不完整、未知类型、外租户、来宾、缺少本人或会话是会议时，不进入内部自动回复。组织目录的来宾标识、历史可见性和条件访问仍需在测试租户实测。
- `poll(chat, sinceMs)` 使用 [lastModifiedDateTime 降序及同字段时间过滤](https://learn.microsoft.com/en-us/graph/api/chat-list-messages?view=graph-rest-1.0)。分页只允许同一 Graph 主机和原资源路径。成功时返回轮询开始时间为新水位。调用方在全部消息完成入库后才推进检查点，复查时留时间重叠，不能补发启用前的旧消息。页面失败、死循环或超过 1,000 页会失败并保留旧水位。永久删除等情况可能无法通过轮询恢复，应核验实际引用消息并拦截状态不明的发送。
- 可选 [Graph 按聊天订阅](https://learn.microsoft.com/en-us/graph/teams-changenotifications-chatmessage) 只接收变更线索，不接收富通知正文。默认订阅 48 小时，在剩余 12 小时内尝试续订。使用与租户、应用、用户、回调地址和聊天绑定的 HMAC 作为 clientState。重启时仅接管本应用、本人、同一回调和资源的订阅。轮换客户端密码或回调地址前应先停用旧订阅，避免残留。服务须正确回显 [validationToken](https://learn.microsoft.com/en-us/graph/change-notifications-delivery-webhooks)，不要把收到的任意资源地址直接用于请求。
- 收到 `reauthorizationRequired` 后下次对齐用 PATCH 同时续订并重授权，`subscriptionRemoved` 后按白名单重建。Teams 消息不提供 [missed 生命周期通知保障](https://learn.microsoft.com/en-us/graph/change-notifications-lifecycle-events)，必须保留周期性补偿。断开时若远端删除失败，本地仍清除令牌，旧通知不会让系统取回正文。
- 仅 [201 和有效消息 ID](https://learn.microsoft.com/en-us/graph/api/chat-post-messages?view=graph-rest-1.0) 记为成功。[429](https://learn.microsoft.com/en-us/graph/throttling) 暴露等待秒数，重试前重新授权。其他明确拒绝交由本人检查。超时、断网、5xx、回执无法验证视为未知，禁止自动重发。
- 在 Caeiro 项目目录运行 `node --test gateway/graph/graph.test.ts`。测试以本地临时签名密钥和模拟传输验证登录、SSO、授权、缓存、成员、分页、订阅和回执。未连接真实租户。实机验收按[试点顺序](teams.md)进行，先确认未选聊天不存在正文读取，再验证编辑、删除、断线、权限撤回、重复通知、两次续订和专用测试聊天的代发。

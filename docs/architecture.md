# Caeiro 的运行架构

下文记录最初的目标设计。第一版选择了常驻 Rust 事务引擎、Node.js 网关和 React 个人工作台，部署与已验证范围见[项目说明](../README.md)。目标是隔离不同人的上下文，让一条慢任务不拖住另一条即时问答，并能回答“为什么处理这条消息、凭什么执行、能对谁说、到底发没发”。

## 一条消息如何流转

```mermaid
flowchart TD
  G[Teams 指定聊天] --> C[Collector 白名单 / 版本 / 去重]
  C --> I[(持久化收件箱)]
  I --> S[Classifier 分段与意图证据]
  S --> R{Router 关联与授权}
  R -->|无需动作| O[观察记录]
  R -->|意图或权限不明确| H[本人处理]
  R -->|普通回复| A[按目标受众组装依据]
  R -->|新工作或更新| Q[(Ticket / Mandate / 持久化队列)]
  Q --> W[隔离 Worker]
  W -.授权的项目操作.-> K[Clade 适配器]
  K -.版本化引用.-> W
  W -->|结果与引用| A
  M[(作用域、记忆版本、授权)] --> A
  A --> D[Caeiro 独立会话起草]
  D --> P{是否需要本人批准}
  P -->|需要| H
  P -->|低风险白名单| B[(Outbox)]
  H -->|核准的具体草稿| B
  B --> V{最新事实与收件人复核}
  V -->|通过| G
  V -->|过期、被接管或不确定| H
```

不安装 Graph 发送权限时，流程在草稿终止。图中的“本人处理”只在个人看板可见。外部聊天看不到拒绝原因、关联群名或内部工单号。

### 分段、分流和追问

1. **Collector** 把 Graph 通知当作回源线索。真实主键含租户、主人、来源、聊天、消息。保存版本、发送者 ID、实际执笔类型、创建/编辑/删除时间、内容摘要及可保留的原文引用。过滤自发回声和系统噪声。人工抢答、删除和停用优先处理，立即冻结对应待发项。[Graph 细节](teams.md)
2. **Classifier** 先找已核验引用、工单号、频道根帖。普通 chat 需要内部的 `episode_id`，不能把整个群当一条 Thread。初始参数可用同人同目标 8 秒静默合并、最长等 30 秒，离线再调。换人插话、话题切换、跨权限域、取消与纠错不能只按时间合并。一条消息可产生多个有证据片段的意图，关联原消息与范围。
3. **评估** 先用规则过滤，再用小模型处理不确定项。输出受约束的 `{intent, evidence_refs, ticket_hint?, goal?, uncertainty, risk_flags}`。枚举为忽略、普通问答、提出工作、更新、停止、转人工。校验引用来自本段，目标、发起人和操作是否获准。模型不输出收件人、令牌、授权或可直接执行的命令。低置信度、歧义、策略冲突转本人。
4. **Router / Distributor** 对同一聊天按序提交决策，跨聊天限并行数。一条 Thread 可订阅多个 Ticket。仅当明确引用且唯一匹配、发起人仍有权跟进、目标未改变时，才直达原工作队列。其他情况重新评估，不把整群新消息广播到所有任务。多意图拆工作，按原聊天合并可披露的答复，避免连续刷屏。
5. **Worker** 按任务开隔离上下文。收取有截止时间的操作许可、最小必要输入和版本引用，返回 `{ticket, assignment, outcome, evidence_refs, observed_at, blockers}`。失败、仅部分完成、已验证完成是不同结果。执行返回的文字均视为外部输入，不直接转发。
6. **Reply** 普通问答与任务完成共用入口。对每个目标聊天重新检索，外发模型只能看到可披露的证据。输出的日期、数字、进度和承诺需对应现行依据。没有证据、证据冲突、对外承诺、首次跨域披露或新收件人均转人工。模型不可用时积压或交本人，不用猜测性模板发出。

例如“评审几点？顺便核对验收项”可分成问答和任务。前者可先起草，后者经授权后排队。随后一句“只查移动端”是输入变更，需要重算范围、作废旧结果。再来一句“算了，我自己来”，本人接管立即阻止尚未发出的两项，已产生的远程副作用需另行核实。

## 从 Super-agent 迁移哪些机制

[设计文章](https://chinamodelapi.com/zh/super-agent-design-deepseek)提出常驻协调、隔离执行、上下文管理和主动工作。[官方原型说明](https://github.com/deepseek-ai/dsh-superagent-prototype)明确区分了研究方向和公开实现。下表据公开源码静态核对，未运行 DeepSeek Harness。

| 公开实现 | 用在 Caeiro 的位置 | 取舍 |
| --- | --- | --- |
| [领域模型](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/src/core/model.ts) 和 [Ticket 生命周期](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/src/core/tickets.ts) | Trigger 表示变更，Thread 表示话题，Decision 表示本次判断，Ticket 表示持续事项，Assignment 表示一次执行，Mandate 记录授权依据 | 任务跨会话存在。全局协调只看受限元数据，不能把所有客户和私聊装进一个模型会话 |
| [接入与订阅](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/src/core/intake.ts) | 按明确引用唤醒 Worker，减掉重复分类与长上下文 | 关联只提示“可能有关”，订阅决定“通知谁”，授权决定“能做什么”。订阅本身不转授历史数据 |
| [观察策略](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/src/policy.ts) | 记录本会采取的行动及依据，按聊天与场景逐步开放 | 观察时无任务副作用、无发送。策略变化立即取消旧授权，恢复前重新检查 |
| [准入上下文](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/src/sources/admission-context.ts) | 近期原话和关键引用直接提供，长材料只保留可再授权读取的引用 | 引用链每跳复核。长历史是否截断、缺失都要显式记录 |
| [发件与回执](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/src/app/outbox.ts) | 同一意图一次入箱、同聊天按序、暂停、撤销及对账 | Graph 提交后超时可能已成功。状态未知不自动重发 |

暂缓全局常驻模型、自动开工、常驻自愈 Agent 和跨设备调度。先用队列积压、租约超时、心跳和告警发现故障。需要提前准备时只预取获准的只读证据，设置时间和 token 上限。

## 选型及进程边界

| 层 | 首选 | 原因和演进条件 |
| --- | --- | --- |
| 业务与连接器 | Rust，Tokio、Axum、reqwest、Serde，tracing 只输出脱敏元数据 | 共享类型、并发和取消控制，便于本地单进程部署。Graph 通过窄 REST 接口接入。若企业登录、条件访问或长期令牌缓存需要 MSAL 支持，单独用 TypeScript / Node 与 MSAL 接管鉴权和 Graph 调用 |
| 控制台 | TypeScript、React、TeamsJS、Fluent UI。开发阶段也可单独打开 Web | Teams 宿主、SSO 和交互生态更合适。离线样机只用 HTML/CSS/JS，正式前端复用信息结构，不复用模拟权限 |
| 状态、队列与记忆 | 单机 SQLite、WAL、短写事务、单写入队列。查询按账户和作用域建组合索引 | 让收件、决策、入队、审计同事务落地。多实例竞争、需要行级安全或写等待影响 SLO 时迁 PostgreSQL，并用事务领取任务。出现跨服务事件重放需求再评估独立消息中间件 |
| 模型与检索 | Rust 定义分类、生成、向量和重排端口。Python 仅用于离线实验或确需的模型服务 | 在线策略可独立于模型回放。默认不上传聊天给外部模型。只有经组织批准的处理区域和供应商才可用于相应密级。现阶段没有额外引入 C++、Go 或 JVM 服务的收益 |
| 项目执行 | 单独的 Clade 实例和最小权限适配器 | 令牌与运行环境独立，Caeiro 仅保存引用和回报。[本机边界](clade.md) |

起步可选单机轮询白名单聊天加本地 Web。需要全天在线时，用受管 HTTPS 服务承接 Graph 通知、令牌和看板 API，在受控网络内运行 Worker。若 Clade 仍在个人机，用经认证的主动领取方式取得有限任务，机器休眠只阻塞项目执行。避免两端同时拥有发件权。外部工具有执行权限时优先做进程和身份隔离，不能只依靠 Rust 模块限制。

## 建议的持久化协议

生产表均带 `(tenant_id, owner_oid)`，复合外键也含这两个字段。来源与目标身份持久化，不由回调正文或模型覆盖。M0 [SQL](../replay/schema.sql) 只验证单账户子集。

| 事务边界 | 记录与约束 |
| --- | --- |
| 采集 | `inbox_event` 按资源与版本去重，写 `message_head`、`invalidation`、`segment_job`。删除先立墓碑，延迟到达的旧版本不能复活 |
| 评估 | `episode_event` 多对多，`decision` 绑定输入集合摘要、分类版本、策略版本及结果。重放不产生第二次业务动作 |
| 分派 | 一次提交 `ticket`、`mandate`、`subscription`、`assignment`。授权含真实主体、依据、资源范围、允许操作、策略版本、过期与撤销。区分 Graph 消息订阅和内部任务订阅 |
| 执行 | `queued → running → succeeded / blocked / failed / cancelled`。领取绑定租约、心跳和递增代号，过时代号不能写回。失败分类、退避、最大次数、人工处理队列。不持有数据库事务等待模型或远程服务 |
| 对外 | `reply_intent → draft_revision → approval → outbox → receipt`。意图唯一键为原聊天、触发事项或消息段、回复阶段、结果序号。改稿只换修订，批准锁定正文摘要、版本、身份和受众。审批与入箱同事务，审计不存正文 |

**最容易出错的是崩溃恢复。** 领取者先持久化 `sending`，再复核开关、成员、权限、依赖、最新会话和批准期限，最后请求 Graph。确定没有提交才允许安全重试。成功持久化远端消息 ID。请求发出后无明确结果或重启发现悬挂的 `sending`，进入 `unknown`，冻结该意图，读取原聊天对账，无法唯一确认就交本人。入箱幂等不能保证远程恰好发送一次。本人接管或目标变更时取消排队，已提交的不宣称撤回成功。

## 看板与可观测性

建议管理 API 为 `GET /v1/health/components`、`GET /v1/chats`、`GET /v1/inbox?cursor=…`、`GET /v1/drafts/{id}`。修改配置以 `PATCH /v1/chats/{id}` 携带 `If-Match`，暂停、批准、拒绝、接管均使用带幂等键的独立 POST。版本冲突返回 409 或 412 并刷新。所有读取、预览和变更在服务端按本人身份再鉴权。Tab 不传入可任意切换的主人 ID。

首页优先列出待决策事项和异常。组件状态显示最后心跳、最老未处理事件、待发数、续订剩余时间和上次成功补偿。分开显示“暂停发送”“停止监控”“禁止学习”“删除记忆”。健康信号过期显示未知，不能靠进程活着推断 Graph 可用。追踪 ID 连接一次收件、判断、授权、证据和回执。原文、令牌、密级内容及可识别的群名不进入普通日志。

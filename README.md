# Caeiro 1.0 · Teams 个人助手

Caeiro 帮你处理选定聊天中的日常问答和项目请求。它能根据获准共享的事实起草回复，把需要核对记录或查询 Clade 的工作放进队列，完成后回到原聊天等待确认。你可以在个人工作台改稿、接管、暂停发送和管理每条记忆的受众。

**先用本机演示验收。** 从 GitHub 克隆后请先按[源码构建步骤](#从源码运行)编译引擎和工作台。Windows 用户完成构建后可双击 [start-demo.cmd](start-demo.cmd)，保持终端窗口打开。如果浏览器没有自动打开，复制终端中的完整临时链接。运行需要 Node.js 24.6 或更高版本，本次验证使用 24.13.0。自行生成的 Windows x64 发布包已包含引擎和编译后的页面。

演示模式使用独立的合成数据，审批会生成本机模拟回执。它不连接 Microsoft、Clade 或外部模型。按 Ctrl+C 结束服务。重启后用新链接登录，原有设置保存在 `data/demo.sqlite`。不要分享登录链接。

[分步验收与检查结果](docs/acceptance.md) · [正式接入 Teams](docs/graph-setup.md) · [个人选项卡](docs/tab.md) · [可选模型](docs/model.md) · [Clade 授权](docs/clade-setup.md)

## 先体验这三条路径

| 在「消息工作台」中操作 | 预期结果 |
| --- | --- |
| 打开北辰项目协作群的评审问题，检查引用并改稿 | 版本递增，批准后显示模拟回执，重复批准被拦截 |
| 在研发小组模拟「请核对验收记录」，再模拟「查询 Clade 项目进度」 | 两类工单分别处理，结果带回原聊天。演示中的 Clade 状态明确标为模拟 |
| 分别在研发小组、项目协作群和客户沟通里模拟「内部排期？」 | 只有获准的研发小组拿到内部日期。客户沟通仅是隔离测试，正式接入当前只接受同组织私聊和群聊 |

## 第一版的实现范围

| 阶段 | 实现与代码 | 验证边界 |
| --- | --- | --- |
| M0 回放 | [独立回放器](src/replay.rs)、[静态样例](dashboard/index.html) | 保留最初的确定性基线，静态页面不写入运行中的服务 |
| M1 采集 | [Graph 与 Entra](gateway/graph/index.ts)、[轮询与订阅](gateway/sync.ts)、[收件箱](src/engine/inbox.rs) | 合成分页、重复通知、成员变化、断线、编辑和撤回已测。真实 Graph 权限及续订仍需租户验收 |
| M2 分类与记忆 | [Rust 记忆检索](src/engine/memory.rs)、[可选模型](gateway/model.ts)、[双语评测](gateway/evaluate.ts) | 中文词组与英文词法 BM25、明确主题、候选确认、版本依赖、有效期与删除。外部模型默认关闭 |
| M3 本人审批 | [个人工作台](tab/src/app.tsx)、[鉴权 API](gateway/server.ts)、[发件箱](src/engine/delivery.rs) | 真实 HTTP、SQLite、页面与模拟回执联测。Teams 安装、宿主 SSO 和委托代发仍需测试租户 |
| M4 有限自动回复 | [样本、静默期与限频](src/engine/delivery.rs)、[门槛测试](src/engine/tests.rs) | 限内部低风险白名单。正式模式默认关闭，未累积任何真实评审样本 |
| M5 项目任务 | [工单、租约和结果](src/engine/jobs.rs)、[受限 Clade 适配器](gateway/clade/index.ts) | 可查获准的验收记录、已绑定活动运行和指定版本，可经本人单独批准提出交接记忆候选。真实 CLI 在合成仓库完成验证，未开放任意命令、改代码、代审批或部署 |

## 运行架构

```mermaid
flowchart LR
    Teams[选定的 Teams 聊天] --> Graph[Graph 委托连接]
    Graph --> Inbox[去重、分段、分类]
    Inbox --> Route{路由}
    Route -->|受限任务| Queue[SQLite 工单]
    Queue --> Worker[验收记录 / Clade]
    Worker --> Reply[组装草稿与证据]
    Route -->|一般问答| Reply
    Memory[项目、受众、密级与版本] --> Reply
    Reply --> Gate[本人审批或低风险规则]
    Gate --> Check[发件前复查]
    Check --> Outbox[唯一发件箱]
    Outbox --> Graph
    Tab[本人工作台] --> Gate
    Tab --> Memory
```

- **Rust + SQLite** 持有收件箱、消息分段、授权、记忆版本、工单、审批、回执和审计。逻辑组件先分模块，共享短事务。一个数据库绑定一个环境、租户和主人。见 [数据表与可见性视图](src/engine/schema.sql)。
- **Node.js + TypeScript** 持有 Microsoft 令牌、HTTP 接口、轮询、模型请求和 Clade 进程适配。通过标准输入输出驱动常驻 Rust 进程。模型和 Clade 无法调用发件箱。网关与调度器共进程，生产使用需保护网关进程和宿主机。见 [调度与发送](gateway/service.ts)。
- **React + TeamsJS** 通过同源 API 提供消息、聊天设置、记忆、工单和组件状态。个人标签页关闭后，只要网关在运行仍可同步。当前面向单人单实例，建议一个数据库只运行一份服务。
- **记忆先授权再检索**。人格、风格、知识和事实都要求明确项目及聊天授权。密级决定上限，同项目不会自动合并原文。候选记忆在本人确认前不可用于回复。修改、撤回、过期和成员变更会让相关草稿失效。基于聊天的事实在发件前还会核验来源。第一版使用短时分段和已确认记忆，未实现自由跨群总结或无限历史对话。

## 从源码运行

需要支持 edition 2024 的 Rust、可编译 SQLite 的本机 C 工具链、Node.js 24.6+ 和 npm。以下命令在 Caeiro 目录执行。构建默认用 `target/debug`，Windows 发布包优先用 `bin/caeiro.exe`，另可显式指定 `CAEIRO_ENGINE`。

```powershell
cargo build --locked
npm --prefix tab ci --ignore-scripts --no-audit --no-fund
npm --prefix tab run build
node gateway/server.ts demo
```

提前缓存了依赖的环境可以使用 `cargo build --offline --locked`。只有启用项目适配器或运行可选的 Clade 联调时才需要单独安装 Clade。

## 接入正式服务

1. 按 [Graph 配置说明](docs/graph-setup.md) 准备单租户应用和主人身份，先只读。可参照 [.env.example](.env.example) 注入变量。本机开发可用 `node --env-file=.env gateway/server.ts live`，使用机密管理服务时用 `node gateway/server.ts live`。正式模式不会自动读取示例文件或导入演示消息。
2. 从个人链接打开看板，完成 Microsoft 读取授权。先选择一个本人参与的内部测试聊天，开启「仅观察」。核对成员、同步和权限。设置了 `CAEIRO_PUBLIC_ORIGIN` 时须通过该 HTTPS 域名反代到本机服务。参照 [Teams 打包步骤](docs/tab.md) 替换域名和 ID 并上传组织许可的应用包。
3. 确认租户允许后，单独申请发送授权，先试本人确认。正式模式下批准会以本人身份提交真实消息。可选开启 [受限模型](docs/model.md) 和 [Clade](docs/clade-setup.md)。自动化条件和故障处置见 [验收手册](docs/acceptance.md)。

**数据存储** 默认数据库为 `data/live.sqlite`。SQLite、WAL 和本地备份未做应用层整库加密。应使用受保护的本机目录、磁盘加密及组织许可的备份策略。不要把项目根目录作为静态站点。默认留存 30 天的正文，长期手工记忆需要独立修订或删除。Graph 刷新令牌可选加密落盘，默认仅在内存。

## 设计依据与复现

[最初分阶段方案](PLAN.md) · [架构和 Super-agent 取舍](docs/architecture.md) · [记忆设计](docs/memory.md) · [Teams 方案](docs/teams.md) · [Clade 设计](docs/clade.md) · [研究与评测依据](docs/research.md)

原方案记录目标和备选方案。实际支持范围以本页和[验收手册](docs/acceptance.md)为准。原型保留在 `dashboard/`，本版入口为 `start-demo.cmd` 或 `gateway/server.ts`。

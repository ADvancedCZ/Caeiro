# Clade 接入计划

Caeiro 管理聊天、Ticket、授权和最终回复。项目 Worker 通过一个受限适配器请求项目依据，Clade 管理研发文档、工作规则及运行记录。两边用版本化引用连接，数据库各自管理。普通问候、澄清和追问无需等待 Clade。

## 适配器的依赖与限制

本项目通过 [受限适配器](../gateway/clade/index.ts) 对接独立安装的 Clade Windows M4 开发预览。实际使用需核实上游版本、权限和可执行文件摘要。配置和合成测试见 [接入说明](clade-setup.md)。

| 本机接口 | 可以依赖的行为 | 限制 |
| --- | --- | --- |
| 受限客户端和管道 | Windows 所有者先启动 `clade daemon`，再为已建运行签发 `grant-agent <run> --ttl 900`。子进程使用 `CLADE_AGENT_PIPE` 与 `CLADE_AGENT_TOKEN` | 重启、换授或撤销后旧授权失效。同一 Windows 用户下的管道权限无法隔离有工作区文件权限的进程 |
| 运行与权限中的 `agent` 与 `status` | 令牌限于一个运行。受限状态只返回 `id/repo/step/generation/lease/phase/stale/receipt_valid/snapshot` | 无全库 `search`、创建 `run`、详细差异或审批权限。令牌本身仍能执行 `check/finish` 和部分记忆提议 |
| 项目记忆与章节读取 | 活动运行可按已声明路径获取记忆包，再按绑定的有效修订读章节 | 取包会记录访问事件。`estimated_tokens` 实为条目数组 UTF-8 字节数，模型预算另算 |
| 交工流程 | `check` 运行 Git 差异空白检查，`finish` 记录待派发事件 | `dispatch` 只做本机模拟。三者都无法证明业务测试通过、上线成功或 Teams 已发送 |

## 第一步，仅读取已授权任务

先用合成仓库，由所有者在 Clade 中建立活动运行并绑定已批准的文档和路径。Caeiro 端记录 `(tenant, owner, project, ticket, assignment) → (workspace, repo, run_id, path, mandate_version)`。一张 Ticket 可分多次执行，每次执行只绑定一个运行。工作区和路径取自所有者配置，禁止从聊天正文推导授权。缺少映射就转人工绑定。

第一版由 TypeScript 适配器固定程序路径、命令及参数类型，用独立参数数组启动 CLI。仅传系统必需变量和本次管道、短期令牌，缺任何一项即停止，禁止回退到所有者 CLI 或 `serve`。模型、看板和队列均拿不到令牌。Clade 不接收聊天原文、成员名单或 Teams 凭据。

以下为适配器内部的受限调用示意。假设运行 `ca-42` 已绑定 `DES-1` 第 2 版及所示路径。

```text
clade status ca-42 --json
clade memory pack --repo main --run-id ca-42 --for-path src/auth.rs --tool caeiro --budget 4000 --json
clade outline DES-1 --rev 2 --current --json
clade read DES-1 --rev 2 --current --section s2 --budget 2048 --json
```

1. 校验响应封装的退出状态、`version=1`、`error=null` 及数据形状。运行和仓库必须匹配，要求 `phase=active`、`stale=false`。仅在包的 `ready=true` 且无冲突、无溢出时使用 `entries`。从文档条目提取 ID 和版本，再从目录选章节。
2. 保存 `generation/lease/snapshot`、已用章节的 `doc.id/rev/sid/digest`、包条目及版本的摘要。排除每次新生成的 `access`。在读取项目前后重新比对。发信前再核对引用与受众权限。版本变化、授权过期或无法核验都让旧草稿失效，等待复核。
3. Worker 交回带来源和密级的结果。默认仅对项目内部可见。客户群提问时，只把获准向该受众披露的事实送入回复模型。没有发布证据时，不能把「已交工」改写成「已上线」。Caeiro 统一处理审批与发件。

## 第二步，按操作开放写入

先在隔离环境中只允许经授权的 `memory propose` 提交脱敏的交接候选，由 Clade 所有者确认。后续写代码、跑项目测试需另配执行器和独立验证记录。自动建运行需要新增细粒度授权接口，完成后复查也需要可独立读取的交付证据。当前 `memory pack` 仅支持活动运行，不能靠重新授权恢复旧交工结果。缺少这些能力时保留人工交接。

每个写操作先持久化操作号、参数与输入摘要、运行及租约。同一租约重试须沿用 `--request-id` 与相同输入。请求去重按 `agent/{run}/{lease}` 和请求号生效。响应丢失时先查状态，换租约后无法证明结果就转人工对账。项目操作号与 Teams 发件去重键分开。

**联调验收** 同一项目两个聊天只能得到各自获准的事实。错误路径、跨运行访问、规则冲突、必需项超预算、推理中撤权和管道重启均应阻止旧结果发出。模拟写入超时重放不得新增第二条候选。Clade 离线时仅挂起依赖它的任务，看板显示阻塞原因，普通聊天继续处理。

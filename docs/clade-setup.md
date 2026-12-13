# M5 · Clade 受限连接

Caeiro 使用 [Node 24 适配器](../gateway/clade/index.ts) 调用同机的 Windows Clade M4 CLI，保留了 [原接入方案](clade.md) 的权限边界。此处选 TypeScript 以便和负责调度、鉴权的网关共用进程。数据库、授权和代码仓仍由 Clade 所有者独立管理。开发预览的验证范围是隔离的合成项目。

## 能做什么

- `readClade({tenant,owner,chat,project,ticket})` 精确匹配一条所有者配置。一个绑定指向一个既有活动运行、一条声明的仓库相对路径和一个授权版本。未绑定、重复绑定、工作区或租约不符都拒绝执行。新工单如果已进入阻塞状态，补齐配置后从看板重试。更换分配、授权或运行时提高 `mandateVersion`，重新核验。
- 用受限管道先读状态，再取 `caeiro` 记忆包，按配置读取一个已绑定且仍生效的文档章节，最后重读记忆包和状态。检查进程退出码、协议版本、运行、租约、记忆冲突、超预算、章节修订和字节数。每次取包都在 Clade 留下访问审计。
- 结果包含 `level: 2`、状态摘要、运行 ID、generation、lease、snapshot、可选的章节版本与内容摘要，以及供后续使用的 `digest`。模型和聊天不获取项目文件正文、目录标题、管道名或凭据。读取动作只能证明某次运行及所选版本仍有效，不能证明已部署、测试通过或客户获准知悉。
- `verifyClade(ref, digest)` 重新读取全部依据。上游授权、代码、记忆或映射变化以及不可用时返回 false。应在执行完成和发件前复查，同时核对 Caeiro 的当前受众、密级、披露权限和批准。远端提交与本机复核不能组成一个原子事务。
- `proposeClade` 只创建交接记忆候选。没有代批、提交代码、执行模型脚本、交工或派发接口。模型、消息正文或客户端请求不能传 CLI 参数。未绑定项目不影响普通聊天。

## 绑定一个合成运行

使用 PowerShell 7。以下示例假设已确认 PATH 中的 clade.exe 为可信安装，且 Clade 所有者已经按所安装版本的手册建好可信工作区、已提交的测试代码仓和活动运行 `ca-42`，其声明路径为 `src/auth.rs`。若还没有可用工作区，先运行文末一次性联调，无需真实账户。

1. 在独立的 Clade 所有者进程启动 `clade daemon`，记录本次返回的 `data.workspace` 和 `data.pipe`。在另一个同一 Windows 用户下的所有者终端签发授权。短期令牌必须与这一工作区、运行和管道配套。受限状态本身不返回工作区 ID，工作区与管道的对应关系依赖受信配置及本次签发。
2. 复制 [配置样例](../gateway/clade/bindings.example.json) 至由所有者控制的专用目录，填入真实安装路径、经核验的可执行文件 SHA-256 小写值、工作区 ID、租户、主人、项目、原聊天 ID 和票号。不要把令牌放入配置、聊天、源码或网页。文档章节可选，只有运行绑定了该修订时才加入 `"section": {"id":"DES-1","rev":2,"sid":2}`。
3. 给 Caeiro 指定绝对路径 `CAEIRO_CLADE_CONFIG`。每次调用重新读取映射。凭据任选其一。单会话使用 `grantEnv`。需在后台运行期间换授时删除 `grantEnv`，改用 `grantFile`，值为受保护文件的绝对路径，内容与下面的短期授权 JSON 相同。文件为明文，须限制 ACL、排除同步与备份并在到期后移除。

下列片段在**所有者**的 PowerShell 读取令牌。示例只处理已核准的合成运行，签发新租约会撤销上一份。先在此终端按 Clade 手册选定正确的 `CLADE_HOME` 和数据库。不要把这些所有者变量传给网关。可以使用单独的受信启动器转交短期授权，或在预先设好 ACL 的私有目录写入 `grantFile`。

```powershell
$cli = (Get-Command clade.exe -CommandType Application -ErrorAction Stop).Source
(Get-FileHash -LiteralPath $cli -Algorithm SHA256).Hash.ToLowerInvariant()
$workspace = '替换成守护进程报告的工作区 ID'
$pipe = '替换成守护进程报告的管道名'
$grant = & $cli grant-agent ca-42 --ttl 900 --json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $grant.error -or $grant.data.id -ne 'ca-42') { throw '签发失败' }
$grantJson = @{
    workspace = $workspace
    pipe = $pipe
    id = $grant.data.id
    token = $grant.data.token
    expires = $grant.data.expires
    lease = $grant.data.lease
} | ConvertTo-Json -Compress
```

使用环境变量方式时，由启动器把 `$grantJson` 作为 `CAEIRO_CLADE_GRANT_42` 传给网关。选择文件方式时，以 UTF-8 将它写入绑定的私有 `grantFile`。管道与令牌在每个 CLI 子进程单独注入，保留的其他环境变量只有 SystemRoot。适配器使用绝对路径、哈希固定、禁用 shell、限制输出及单次调用超时。相同 Windows 身份下的代码仍可能直接访问文件，需由部署环境保证配置和安装目录不可被非受信者写入。

在 Caeiro 目录中，使用只持有授权、没有所有者环境变量的进程验证。

```powershell
$env:CAEIRO_CLADE_CONFIG = Join-Path $env:LOCALAPPDATA 'Caeiro\bindings.local.json'
$ref = @{ tenant='TENANT_ID'; owner='OWNER_OID'; project='north'; chat='CHAT_ID'; ticket=42 }
@{ ref=$ref } | ConvertTo-Json -Compress | node gateway/clade/owner.ts snapshot
```

## 交接候选需单独授权

默认禁止经看板创建交接候选。仅在特定绑定上显式设置 `allowOwnerApiProposal: true` 才允许网关在验证本人和具体内容后，以服务器生成的第四参数 `{ownerApproved:true}` 调用。该路径请求号固定为 `caeiro-propose-<票号>`。配置变化后需要重新获取快照。候选使用 stdin，不进命令行，范围限定在已绑定的 run、repo 和 path。

也可以不启用看板写入，由所有者在本机审批。下例只处理独立脱敏的合成交接内容。第一个命令生成待核签指纹，本身不会授权。核对文本与来源后，所有者将返回的 `approval` 对象原样加到所选绑定，保持配置受限。指纹包含基线摘要、确切文本 SHA-256、请求号和最长五分钟的有效期。

```powershell
$OutputEncoding = [Text.UTF8Encoding]::new($false)
$inputData = @{ ref=$ref; requestId='handoff-42-a'; text='合成任务已核对需求版本。' }
$review = $inputData | ConvertTo-Json -Compress | node gateway/clade/owner.ts review | ConvertFrom-Json
$review | ConvertTo-Json
# 本人完成上述配置审批后再执行后两行
$inputData.digest = $review.approval.digest
$inputData | ConvertTo-Json -Compress | node gateway/clade/owner.ts propose
```

Clade 仍需所有者在上游单独确认候选。请求在相同租约和请求号下按输入去重。请求号和工单绑定决定稳定的候选 ID，不要更改输入重放。超时、回执缺失或换授后状态不确定时，在 Clade 所有者侧核实，禁止自动换号重发。原文最长 2048 UTF-8 字节，不接受空内容和控制字符，换行用 LF。

| 错误码 | 建议处理 |
| --- | --- |
| `CLADE_UNBOUND`、`CLADE_BINDING` | 核对精确映射，消除重复，检查路径、仓库、租约及工作区 |
| `CLADE_CONFIG`、`CLADE_EXECUTABLE` | 核对 JSON、绝对路径和经验证的安装哈希 |
| `CLADE_GRANT`、`CLADE_DENIED`、`CLADE_GATE` | 检查守护进程、Windows 用户、管道、授权及有效期，重新绑定再审 |
| `CLADE_STALE`、`CLADE_PACK_BLOCKED`、`CLADE_SECTION` | 停止旧草稿，复核上游版本、冲突或预算，重新生成 |
| `CLADE_APPROVAL_REQUIRED`、`CLADE_REQUEST_CONFLICT`、`CLADE_SUPPRESSED` | 检查本人批准、输入和候选历史，不绕过上游拒绝 |
| `CLADE_TIMEOUT`、`CLADE_UNAVAILABLE`、`CLADE_INVALID_RESPONSE` | 保持阻塞，核对受限通道和协议版本 |
| `CLADE_WRITE_UNKNOWN` | 停止自动写入，核实候选和请求记录 |

## 可复现测试

```powershell
node --test gateway/clade/index.test.ts
# 确认 PATH 中的 Clade Windows M4、Git 和 jj 来自可信安装后运行
$env:CAEIRO_TEST_CLADE_EXE = (Get-Command clade.exe -CommandType Application -ErrorAction Stop).Source
$env:CAEIRO_TEST_JJ_EXE = (Get-Command jj.exe -CommandType Application -ErrorAction Stop).Source
node --test gateway/clade/integration.test.ts
```

第一组用合成 CLI 响应覆盖数据隔离、协议、审批、超时和错误处理。第二组在 `gateway/clade` 下生成一次性短路径的 Git 仓和 SQLite 工作区，启动本地命名管道，退出时停止守护进程并清理。只在该临时数据库标记合成文档的批准状态，不构成真人审批。2026-12-13 在 Node 24.13.0、Windows 和Clade M4 测试构建上通过了章节读取、候选幂等、记忆更新、换授、撤权及代码快照变更测试。需允许同一 Windows 用户使用本地命名管道，拒绝访问时应停止测试。未验证真实租户、PostgreSQL 及上游生产部署。

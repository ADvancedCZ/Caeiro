# Caeiro 个人工作台

[React 与 TypeScript 源码](../tab/src/app.tsx)由 Node 网关同源托管。它读写服务中的状态，浏览器关闭后工作进程仍可运行。项目里的 [M0 静态回放](../dashboard/index.html) 保留为独立演示，不能操作服务。

## 本机验收

在 `Caeiro` 目录使用 Node.js 24。先按[项目说明](../README.md)编译 Rust，再执行以下命令。已安装依赖时可省略第一行。

```powershell
npm --prefix tab ci --ignore-scripts --no-audit --no-fund
npm --prefix tab run build
npm --prefix tab test
node gateway/server.ts demo
```

打开启动时显示的完整本机链接。URL 的临时密钥只用于当前本机服务，**不要转发链接、截图密钥或保存到代码库**。工作台读取片段后立即清除地址栏里的密钥，将其留在当前标签页的 `sessionStorage`。重启服务须使用新链接。前端编译到 `tab/dist`，服务启动时读取静态文件，重新构建后要重启网关。

### 建议走一遍以下流程

1. 在「消息工作台」打开评审问题，检查草稿、原文和依据版本。保存一次编辑，核对新版本和 AI 标记，再点击「批准模拟发送」。演示模式只记录本地回执。选择客户交期问题，检查未披露内部排期并由本人接管。
2. 在「聊天设置」把一个群设为「仅观察」，向该群模拟一条消息。核对没有新草稿。关闭聊天与「暂停发送」是独立操作，暂停后监控仍可继续。重新载入页面确认配置已保留。
3. 在「记忆库」查看已确认记录，修订前检查项目、类型、密级、授权聊天和截止时间。变更项目或密级需重新选择受众。对已有待审消息修订依据后，回到工作台检查旧草稿失效。删除会清理这条记忆的本地版本，不能删除原 Teams 消息。
4. 向北辰研发小组模拟「帮忙核对验收记录」或「查询 Clade 项目进度」。从「工单」查看任务和来源消息。演示模式使用合成数据，不访问 Clade。实际项目记忆提议须单独确认，只能使用允许披露的脱敏内容。
5. 「组件状态」提供采集、分类、执行、记忆、发件箱等状态和近期操作。前台约每 8 秒刷新，隐藏时停止定时刷新，恢复可见时立即获取状态。刷新看板不等于「立即同步」远端消息。连接异常时按页面显示的最后更新时间判断，不将快照视作实时状态。

## 部署为 Teams 个人选项卡

1. 先按 [Graph 登录配置](graph-setup.md) 注册组织的单租户 Web 应用，在 Entra 公开 API，设置 v2 访问令牌和 `access_as_user`。应用程序 ID URI 为 `api://<专用域名>/<客户端 GUID>`。预授权与服务校验相符的 Teams 桌面端、移动端和 Web 客户端。参见 [Microsoft 的 SSO 注册说明](https://learn.microsoft.com/en-us/microsoftteams/platform/tabs/how-to/authentication/tab-sso-register-aad)。
2. 在专用 HTTPS 域名的根路径部署反向代理，将请求交给本机网关。保留对外 Host、Origin、Authorization 和网关的 CSP 头。不要另加阻断 Teams 的 X-Frame-Options。按[选项卡宿主要求](https://learn.microsoft.com/en-us/microsoftteams/platform/tabs/how-to/tab-requirements)允许 Teams 与新宿主 `*.cloud.microsoft` 嵌入。只暴露服务路由，不托管项目或数据库目录。代理日志中屏蔽认证头、回调查询串和请求体。
3. 在网关和打包环境设置相同的 `CAEIRO_PUBLIC_ORIGIN` 和 `CAEIRO_CLIENT_ID`。前者为实际 HTTPS 域名，例如 `https://assistant.example.org`，不含路径、参数或自定义端口。Teams 应用 ID 默认采用客户端 ID，也可单独设置固定 GUID `CAEIRO_TEAMS_APP_ID`。再次发布需递增 `CAEIRO_TAB_VERSION`，默认 `1.0.0`。只给网关配置机密，打包无需密码、令牌或证书。部署人员需检查并按组织要求替换 [数据使用说明](../tab/public/privacy.html)、[使用说明](../tab/public/terms.html) 和开发者署名。
4. 在 `Caeiro` 目录运行 `npm --prefix tab run package`，生成 `tab/package/tenant/Caeiro.zip`。此命令只打包根目录清单、192×192 彩色图标和 32×32 透明白色图标。Web 页面由网关提供。离线查看可用 `npm --prefix tab run package -- --sample` 生成 `tab/package/sample/Caeiro.zip`，其域名和 ID 为占位值，**不能用于正式安装**。参考 [打包规范](https://learn.microsoft.com/en-us/microsoftteams/platform/concepts/build-and-test/apps-package) 与 [v1.20 官方 Schema](https://developer.microsoft.com/en-us/json-schemas/teams/v1.20/MicrosoftTeams.schema.json)。
5. 在测试租户通过组织允许的方式上传正式包。应用只声明个人选项卡，没有频道页签、Bot、RSC 或全租户读权限。清单的 [webApplicationInfo](https://learn.microsoft.com/en-us/microsoftteams/platform/tabs/how-to/authentication/tab-sso-manifest) 必须与 Entra 注册一致。Tab 在宿主内调用 [TeamsJS 的 app.initialize 和 authentication.getAuthToken](https://learn.microsoft.com/en-us/microsoftteams/platform/tabs/how-to/authentication/tab-sso-code)。宿主认证失败时不回退到本地密钥。
6. 用主人账号与一个非主人账号分别验证 API 授权。正式消息队列默认仅显示序号、时间、分类和状态，点击后才展示聊天名称与正文。这是界面防误展示措施，服务向已鉴权本人返回的状态仍含消息内容。随后在「聊天设置」另行授权后台读取，选择专用测试聊天，再根据需要另行授权本人代发。

**正式环境中批准会提交真实消息。** 审核前检查目标、版本和正文。发件状态未知时先核实原聊天，再选择已送达或未送达，人工对账不会再次提交。自动回复还要求服务允许自动化、聊天设为有限自动模式、场景样本达标及各项即时校验通过。实际首次安装、组织策略、Teams SSO 与跨端表现需要租户环境验证。

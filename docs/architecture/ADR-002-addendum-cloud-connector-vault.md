# ADR-002 Addendum · Trust Zone 2B — Hub Cloud Connector Secret Vault

RHEA-621 决策 `approve_adr002_addendum`，RHEA-649 契约草案，生产实现归 RHEA-630 Rust Hub。
[ADR-002](./ADR-002-standalone-hub-and-cross-bot-delegation.md) 保持原文。基线
`b927b4585ad36dc923036068c3d231cb1820262d`。本增补只定义边界和测试向量。
TS hubPrototype 尚未提供云端执行或密钥库，不能据此宣称真实 Bot 已可离线于桌面运行。

## 决策与数据流

1. Zone 1 客户端仅持设备绑定的短期 BotArk 会话令牌（最长 900 秒）。Zone 3 桌面
   Cookie、API Key、私钥、浏览器分区和 CLI 凭据始终留在原设备。禁止扫描、导入、同步或作为故障回退。
   旧账号维持本机绑定，升级不自动建云副本。
2. 用户本人重新认证并确认目标账号、用途、权限与费用后，在 Hub 服务端专用入口主动录入独立
   Key 或完成官方 OAuth。秘密只写入 2B，普通注册、同步、导出、推送和客户端查询都没有凭据字段。
   OAuth 使用已注册的精确回调、一次性 state 绑定用户/设备/连接器、PKCE S256、短时单次兑换，
   核验发行方和目标账号，服务端换取及刷新令牌。无官方授权路径就不启用。
3. Zone 2 核心从会话和目录解析目标，先验权限、审批、限额及重放，再向 2B 签发短期单次调用许可。
   2B 仅允许专用执行身份按用户、Hub、Provider、账号、Bot、连接器、动作和版本取用对应秘密，
   在受限进程内向 Zone 4 固定目标注入认证头。核心只见状态和结果引用。T3 私网令牌同样须在
   服务端独立授权，禁止复用 PC 令牌。Zone 3 只接授权任务，在本机鉴权执行。
4. 同一账号按四元组精确寻址，重名不合并。跨 Provider 或账号仅在同 Hub、双方选择共享、
   同一有效工作区且动作获准时可通信。任一方隔离则目录、委派和结果均不可见。
   只送已批准消息版本及必要引用，历史、记忆、配额、账单和会话相互独立。退出空间立即重算权限。

选择独立授权的成本是额外的密钥运维与泄露风险，收益是云端执行不再依赖 PC 心跳。
仅转发本机节点无法满足关机场景。拒绝复制浏览器态或同时维护 TS 生产执行器。

## 文件级迁移矩阵

下面认证行号取自 `src/adapters/capabilities.ts`，实现路径相对 `src/main/`。
分层表示候选能力，代码中存在登录或请求路径不能证明供应商允许托管。所有远端绑定默认关闭。

|层 / Provider / 认证行|基线证据|Rust 拆分与准入|
|---|---|---|
|T1 gemini 240|gemini/geminiClient.ts:6–12,35–37,202,268；gemini/geminiStore.ts:5,30,72|移植 models/streamGenerateContent 与 SSE，固定审核后的 baseUrl，2B 注入 x-goog-api-key|
|T1 qwen 265|qwen/qwenClient.ts:5–12,73–77,162,221；qwen/qwenStore.ts:5,29,77|保留 qwenChatUrl 区域规则和 SSE，限制区域与端点，服务端注入 Bearer|
|T1 doubao 290|doubao/doubaoClient.ts:5–12,63–67,156,217；doubao/doubaoStore.ts:5,29,68|保留 DOUBAO_CHAT_URL、模型映射及 SSE，服务端注入 Bearer|
|T2 grok 166|grok/grokLogin.ts:2,95–102,134–135,218|BrowserWindow/外部浏览器与 PKCE 轮询留桌面。先核验官方服务端客户端注册、授权范围和回调，禁止挪用桌面客户端身份|
|T2 cue 364|cue/cueLogin.ts:11；cue/cueDesktopHandoff.ts:20；cue/cueOpenApi.ts:99–106|仅核准的 Open API Key 路径可迁移。窗口、子进程 handoff 与浏览器会话留本机|
|T2 dot 191|dot/dotLogin.ts:2,15；dot/dotAuth.ts:589–614|隔离 Electron 分区同步、手工 token 导入及原始错误体。只接受经核准的独立官方 OAuth 回调|
|T3 hermes 340|hermes/hermesStore.ts:296–297；hermes/hermesClient.ts:28,98,128|本机回环及环境发现留 PC。独立部署、授权并可从 Hub 直达的私网 API 才可绑定网关|
|T3 ds-bot 388|dsbot/dsBotClient.ts:1–8；dsbot/dsBotRelay.ts:4–6|独立私网 channel 或 MCP 可评估网关。依赖配对 PC 的 relay 仍为本机，不能以中继在线代替主机在线|
|T4 antigravity 116|antigravity/antigravityLogin.ts:3–11|Google 登录窗口与持久分区仅 Zone 3|
|T4 meta-muse 141|muse/museSessionManager.ts:2,24|Electron session、WebContentsViewManager 仅 Zone 3|
|T4 gemini-web 315|gemini-web/geminiWebLogin.ts:3–10|窗口与分区仅 Zone 3，不映射为 gemini API|
|T4 hark 216|hark/harkLogin.ts:3–11,23|Cookie 探测与账号分区仅 Zone 3|
|T4 orca 437|orca/orcaClient.ts:30|execFile 启动的 CLI 及文件访问仅 Zone 3|
|T4 today 413|today/todayClient.ts:1–7,24–25|桌面 credentials 文件与本地进程仅 Zone 3，禁止上传文件或提取 token|

T1 三个 Client 都直接引入 Store、muse/accountProxy、proxyTransport 和 sseParser。
各自的 gemini/geminiIpc.ts、qwen/qwenIpc.ts、doubao/doubaoIpc.ts 和 Store 的 Electron app、
本地 SQLite 历史、securityVault.ts:183–204 的 safeStorage 加解密都留桌面。
Rust 用授权消息投影、受限出口、2B 和流解析器替换这些依赖，不拼接桌面历史。
T2 未核准时仅可另选已有授权本机绑定。T4 禁止两类服务端绑定。任何失败均禁止静默切换账号或节点。

## 威胁与运行要求

- **库或备份泄露、密文串换**。每连接器版本独立随机数据密钥，使用成熟库的 AES-256-GCM、
  每密钥唯一 nonce，关联数据绑定租户、四元组、连接器和版本。独立 KMS 管理包装密钥，
  仅保存密文、nonce、标签、包装后的数据密钥和版本。备份独立加密、限权、定期隔离恢复，
  恢复前重放最新吊销记录，无法确认则禁用。KMS 不可用拒绝执行，禁止明文回退。
- **越权、重放、恶意端点**。HTTPS/WSS 验证主机和证书，校验 Origin，禁止 URL 携带令牌。
  每次执行、取消、订阅、重连、取块均重新校验设备、用户、房间、Bot 与资源 ACL。限流、一次性
  nonce 和时间窗沿用 ADR-002。出口按连接器锁定协议、主机、端口与解析地址，禁任意代理、
  重定向和元数据地址。私网仅准入预注册网关。提示词及工具参数不能改变授权或读取秘密。
- **轮换与失窃**。新版本最小权限探测成功后原子切换，停止旧租约并撤销旧凭据。失败不激活新版本，
  疑似泄露立即封禁。吊销先持久化禁用并递增授权版本，使缓存、队列及在途许可失效，断流并尽力取消，
  再撤销上游授权、销毁密钥，记录外部撤销失败并重试。设备丢失单独吊销该设备，不能借刷新重新入场。
- **日志或响应泄密**。禁记录请求头、原始异常、OAuth 参数、正文及秘密。只审计主体、设备、
  连接器、版本、请求 ID、动作、时间、结果码和授权变更，追加写、限制读权限、按保留期清理。
  解密仅限调用期，禁转储，及时清理内存。执行进程被接管仍有暴露风险，按租户隔离、限制出口并告警。

设计参考 [OWASP Secrets Management](https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html)
与 [OAuth Security BCP](https://www.rfc-editor.org/rfc/rfc9700.html)。

## v1 JSON 交接契约（拟议，尚未挂路由）

以 `src/shared/hub/cloudConnectorContract.ts` 为可执行样例。字段区分大小写，拒绝重复键和额外字段。
ID 为 Hub 分配的 1–128 位 ASCII 字母、数字、下划线或连字符。序号为正安全整数。
Policy 只能由服务端构造，grant 必须绑定当前主体、设备和确切操作，禁止把输入原样当作 grant。
approved 表示该绑定已通过授权、合规和凭据有效性检查。心跳过期或未知按离线处理。

|传输|JSON 与语义|
|---|---|
|POST /api/hub/v1/connectors|管理员完成独立授权后提交 Registration 绑定预分配 ID。核对服务端授权记录与拓扑，拒绝覆盖。201 返回 Status|
|GET /api/hub/v1/connectors/{connectorId}|200 返回 Registration 加 state。先鉴权，再调用 connectorState|
|POST /api/hub/v1/connector-runs|Command，execute 绑定不可变消息引用；cancel 沿用原 requestId、目标和会话，单独授权且不含 messageId。202 返回首个 Status，接受取消不等于已取消|
|WSS /ws/hub/v1|已认证连接按 requestId 和 afterSequence 订阅 RunEvent，从 1 递增，按请求及序号去重，缺口重放。completed、failed、cancelled 互斥终态。失权立即断流|
|GET /api/hub/v1/connector-runs/{requestId}/chunks/{chunkId}|逐块核对归属和权限，返回经内容安全检查的消息片段。不得返回原始供应商响应或调试信息|

示例依次为注册、执行、增量、取消及终态，各行为独立 JSON。

~~~jsonl
{"hubId":"h","providerId":"gemini","accountId":"a","botId":"b","connectorId":"c","locality":"hub_cloud_connector"}
{"hubId":"h","providerId":"gemini","accountId":"a","botId":"b","connectorId":"c","requestId":"r","conversationId":"room","action":"execute","messageId":"m"}
{"requestId":"r","sequence":1,"kind":"delta","chunkId":"part1"}
{"hubId":"h","providerId":"gemini","accountId":"a","botId":"b","connectorId":"c","requestId":"r","conversationId":"room","action":"cancel"}
{"requestId":"r","sequence":2,"kind":"cancelled"}
~~~

401 会话无效，403 denied 统一隐藏未授权目标，422 unsupported 禁止绑定，429 限流。
执行仅 ready 放行。503 desktop_offline、gateway_offline、cloud_offline 区分故障来源。
取消先在 Hub 记录停止意图，离线时阻止重新派发，未确认停止前不得伪造 cancelled。
按用户、Hub、requestId 和动作持久去重，同键不同内容返回 409，超时结果未知时先查状态。
Status 和 RunEvent 发送前用 isPublicFrame 校验封闭结构和已知敏感值，拒绝时丢弃整帧。
该守卫无法识别任意未知秘密或跨块拼接，ID 不得来自供应商正文。Rust 端另需对实际内容跨块检查，
未通过时阻断内容读取并审计。

## 验收

运行 `npx vitest run src/shared/hub/cloudConnectorContract.test.ts`。Rust 端复用同组输入和期望，
尤其验证 PC 关机时已授权 T1 与独立 T3 仍可调度，PC relay 和 T4 明确离线。
上线前另须在隔离环境验证密文错租户、轮换竞争、恢复后吊销、OAuth 重放、掉线续传、
重复执行与取消竞态、原始错误及跨块泄密。逐家核实平台许可与实际回调能力后再启用。
本次未使用真实凭据、未部署，未完成这些运行时验收。

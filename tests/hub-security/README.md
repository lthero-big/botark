# Hub 发布前安全验收 · RHEA-622

**公网发布仍阻断。** Overview rev6，fork 基线 `41c02d01faca80a3448e1b9ae9e6bb2bf5992234`。
仅静态走读与独立内存 mock。未运行桌面、手机、真实 Hub 或 provider，未观察到实际泄漏事件。以下是旧版信任假设迁移到 Hub 时的风险。

## 可复核的源码证据

在基线运行下列只读命令，按符号追踪调用方与返回值。无需配对或打开端口。

```sh
git grep -nE 'createServer|authenticateToken|revokeDevice|pairExpiresAtMs|rotatePairingSecretsInternal|snapshotForClient|includeDirectCredentials|collectDirectHermesCredentials' 41c02d0 -- src/main/mobileSync
git grep -nE 'ws://|botark_vault_fallback|savePairedDesktop|saveDirectHermesCredentials|writeText' 41c02d0 -- '*DesktopBridgeClient.*' '*SecureVault.kt' '*BotArkViewModel.kt'
```

| 阻断项 | 观察与触发条件 | 修复与验收 |
|---|---|---|
| 传输与日志 | 启用同步时 `src/main/mobileSync/mobileSyncServer.ts:12,525–580` 使用 HTTP、监听全部 IPv4 接口，升级可读查询令牌。Android `DesktopBridgeClient.kt:197` 和 iOS `DesktopBridgeClient.swift:325,784–785` 使用明文 WS 查询令牌，iOS 配对也用 HTTP。外层网络保护取决于环境。 | Hub 仅 HTTPS/WSS，校验主机和证书，拒绝降级。原生用受保护请求头，浏览器用短期一次性握手凭证，禁止 URL 带密。错误证书、过期证书必须失败，代理日志不得出现令牌。参见 [RFC 6750 §2.3](https://www.rfc-editor.org/rfc/rfc6750#section-2.3)。 |
| 生命周期 | 同文件 1627–1678 检查配对期限，成功轮换；670–686 撤销会关闭连接。424–439 设备令牌按摘要匹配并更新活跃时间，此处无过期判断。 | 保留撤销，增加设备证明、短会话、轮换与旧令牌失效。并发消费配对票只成功一次。到期、注销、丢失设备时中止流和队列，重新注册才可恢复。 |
| 数据范围 | 1095–1147、1708、1757 由共享快照按能力裁剪，`src/renderer/src/services/mobileSnapshotBuilder.ts:651–653,788–789` 含房间消息和账号消息。能力参数无法表达设备逐房间授权。 | 先按主体授权再序列化，快照、补丁、搜索、缓存、推送和重连统一过滤。权限变更使旧缓存失效。 |
| 凭据转移 | 服务端 349、664–665、1552–1565、1666–1671 默认开启可关闭的直连凭据选项。`mobileSyncIpc.ts:375–400` 收集有地址的 Hermes 账号及 API key。配对或离线导出时可包含加密凭据。 | 默认关闭，逐账号、逐设备明确授权。Hub 不接收原密钥。取消、重启和未选账号的导出均须零凭据。撤销设备后另行轮换已复制的 provider 密钥。 |
| 本地失效降级 | Android `SecureVault.kt:25–75` 加密初始化失败转普通私有偏好，仍可写配对信息和 Hermes 凭据；快照另存 JSON。`BotArkViewModel.kt:314,1454` 调用保存。应用私有目录仍有系统隔离。 | 注入密钥库不可用时拒绝保存并提示，迁移清除旧副本，加密缓存并排除敏感备份。对照 iOS `KeychainStore.swift:28` 和桌面 `src/main/dsbot/dsBotStore.ts:199–204` 的存储路径，逐平台实测。 |

远程节点可复用 `src/main/peersync/room-hub.ts:811,1406` 的成员密钥绑定检查。桌面 `src/main/mcp/dispatchServer.ts:410,1180–1187,1324,1473` 默认回环、Bearer 校验及审批后重查范围可作参考。节点身份、房间成员和业务批准须分别验证。

## 信任边界与最小权限

客户端 → Hub 的字段均为声明，服务端从已验证连接和会话派生主体。Hub → 节点只发限定资源与动作，节点再次核准。节点 → provider 仅发授权上下文。返回内容一律视为不可信数据，禁止据此自动调用工具。拒绝优先，缺少授权即拒绝。

| 对象与分类 | 客户端允许范围 | Hub 检查及节点出口 |
|---|---|---|
| 账号 · 极密凭据 | 本机密钥库，管理者看脱敏状态 | 租户和账号绑定，不转发 Cookie、密钥 |
| 设备 · 极密会话 | 仅本人注册、注销、挂失 | 配对票绑定目标与期限，按设备吊销 |
| 房间 · 受限成员关系 | 成员按角色读写，管理员变更成员 | 每次投递检查当前成员，退出立即停止 |
| Agent · 受限目录 | 只列可见好友，调用需独立授权 | 校验账号、目标、能力，拒绝冒名 |
| 消息 · 私密正文 | 按线程和受众读取，作者按策略修改 | 引用、摘要、附件继承限制，私聊默认不外发 |
| 附件 · 私密文件 | 有父消息权限且获文件授权才可读 | 校验归属和下载期限，禁止裸 ID 跨域取回 |
| 工具 · 高风险操作 | 只请求获准动作，敏感操作逐次审批 | 校验节点、Agent、工具、参数、审批和幂等键，执行前复核 |
| 审计 · 受限元数据 | 仅审计角色按租户读取 | 记录时间、主体代号、动作、结果与关联 ID，禁记原请求、正文、凭据 |

## 隔离重跑与交接

仓库根目录执行 `node --test tests/hub-security/access.test.mjs`（Node 22.22.0，17 项）。无依赖安装、网络、真实凭据或持久化。独立临时副本分别去掉配对消费、连接绑定、附件父消息可见性、字段投影或将请求写入审计，五次各触发对应失败。

- **614** 可用隔离适配器替换测试中的 createFixture 导入。每例重置状态，request(peer, input) 的 peer 由测试连接提供，不能从正文读取。advance 为秒，revoke 对应设备注销，leave 对应退房，calls 和 audit 捕获实际出口。适配器只转字段和状态，不能帮被测服务过滤或鉴权。
- **615** 可映射 tenant/account/actor/device 到会话主体，room 到 conversation，seq 到事件游标，file.parent 到 message，agent/tool 到能力授权。401 表示会话无效，403 表示范围不足，400 表示游标非法。仅为测试语义。固定票据、数字游标、单用户、只读工具和内存时钟不定义正式协议。生产游标须绑定主体和范围，避免序号暴露隐藏事件数量。
- **放行条件** 在隔离真实实现上复跑并补齐双租户同名资源、并发与重启防重放、设备证明、TLS、限流与负载上限、乱序写入幂等、审批后撤权、文件独立授权、客户端恶意内容渲染、密钥轮换及加密备份恢复后撤销仍生效。核对响应、日志和出口，要求越权数据与副作用均为零，合法恢复无丢重。当前 mock 未覆盖这些集成条件。

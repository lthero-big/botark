# Mac 登录与外部 AI 授权能力矩阵（RHEA-744）

**为什么在 Safari 登录后还要在 BotArk 登录？** 系统浏览器保留自己的登录状态。Dot 等网页适配器使用 BotArk 为每个账号单独保存的网页会话。换一个窗口打开官网，网站仍然没有把授权交给 BotArk。隔离能避免两个账号串用会话，也让用户可以单独退出。BotArk 不应读取或搬运系统浏览器的 Cookie 或凭据。

2026-12-27 只读核对，基线 `06dcecb1b6aedd70d73c7219d530f6c7f4391777`。以 `src/adapters/index.ts` 的注册项和 `src/adapters/platforms.ts` 的产品身份为准。下表文件相对 `src/main/`，链接为公开资料。**未证实**指未找到允许 BotArk 注册客户端并取得对应产品会话权限的官方依据。仅有产品帮助页时保留未知，不能据此断定平台不支持。未登录账号、调用业务接口或实测 macOS 回调。文案均为建议。

## 先区分三种授权

- **登录 BotArk Hub**。沿用 RHEA-727 和 [Hub 契约](rhea-724-oauth-engine-contract.md)。仅在管理员配置且目标 Hub 声明可用时，用系统默认浏览器，经 Hub 完成身份验证，桌面端使用临时回环与 PKCE。Google/GitHub 默认关闭，邀请及绑定限制继续生效。参见 `rust/botark-hub/src/oauth.rs` 和 `src/renderer/src/services/hubClient.desktopOAuth.test.ts`。建议提示「在默认浏览器登录 BotArk」。此会话不授予任何外部 Bot 权限。
- **连接第三方账号**。需要厂商允许第三方客户端注册、授权目标资源并回调本应用。网站自身的 Google 登录、官方 App 深链和打开官网均不能证明这些条件成立。
- **官方客户端调用工具**。MCP 客户端可按授权调用工具。即使连接器允许用户向 BotArk 授权，也不能反向推导 BotArk 能读取或发送该客户端的消息。

## 依赖网页状态的七个平台

以下各行的目标会话回调均未证实。系统浏览器目前只宜用于「打开官网」，不能据此标记已连接。`webContentsViewManager.ts:63` 的 `partitionForAccount` 按账号生成持久分区。仅在平台允许的登录方式下保留分区，否则停止并说明限制。按 [Google OAuth 政策](https://developers.google.com/identity/protocols/oauth2/policies) 不在嵌入式窗口发起 Google OAuth，不用兼容模式规避限制。

| 平台与代码 | 官方证据及边界 | 保留隔离的原因 | 建议短提示 |
|---|---|---|---|
| Dot · `dot/dotLogin.ts:104` | [Dots](https://chatgpt.com/dots/) 的 [Hooks](https://learn.chatgpt.com/docs/hooks) 可在支持的事件调用已连接 MCP，未证实可授权第三方接管 Dot | 网页会话决定当前个人助手与记忆归属 | 请在独立窗口登录此 Dot 账号 |
| Meta Muse · `webContentsViewManager.ts:189` | [Connector 指南](https://platform.muse.ai/docs) 的 OAuth 用于 Muse 连接外部服务，未证实反向会话 API | 每个账号的网页视图和连接器授权需分开 | 每个 Muse 账号单独登录 |
| Grok Bot · `grok/grokLogin.ts:130` | [xAI API 的远程 MCP](https://docs.x.ai/developers/tools/remote-mcp) 是模型工具能力。目录中的 Cursor 登录地址不能证明有 Grok Bot 授权回调 | 登录弹窗与所选 Bot 账号需同分区，避免错绑 | 请核对当前 Grok Bot 账号 |
| Hark · `hark/harkLogin.ts:145` | [产品指南](https://hark.com/using-hark) 未确认对外会话 API、MCP 或第三方回调 | 网页助手依赖本账号会话，单点登录完成也需核对归属 | 仅支持此账号的独立会话 |
| Gemini Web · `gemini-web/geminiWebLogin.ts:120` | [Gemini API OAuth](https://ai.google.dev/gemini-api/docs/oauth) 未证明能访问个人网页版历史和 Gems | 网页历史与当前 Google 账号绑定，禁止借用默认浏览器账号 | 无法授权网页版时，可另配 Gemini API |
| Antigravity · `antigravity/antigravityLogin.ts:123` | [官方 MCP](https://antigravity.google/docs/mcp/) 支持连接工具，未证实第三方可接管云端会话 | 云端工作区依赖所选账号的站点状态 | 官方登录受限时无法连接工作区 |
| Cue · `cue/cueLogin.ts:194` | [连接应用](https://help.cue.im/en/articles/18457320-how-can-i-connect-and-manage-apps-in-cue) 描述 Cue 调用外部服务，未证实可导入 Cue 会话；遵守[服务条款](https://cue.im/terms) | 站点弹窗与原窗口关联，跨分区无法确认所属 Agent | 请在同一窗口完成 Cue 登录 |

## 系统浏览器、API 和本地连接

| 平台与代码 | 官方证据及回调判定 | 默认浏览器前提与隔离方式 | 建议短提示 |
|---|---|---|---|
| Today · `today/todayClient.ts:567–809` | [官方支持](https://today.ai/support?language=en) 说明 App/网页登录，未确认 BotArk 客户端登记、协议归属或开放会话 API/MCP | **已有外开 PKCE 代码，授权资格未证实**。代码尝试设为 `today-connector` 默认处理器。不得接管官方协议或借用客户端身份、桌面凭据。先取得独立注册及专属回调，再按账号保管授权 | Today 第三方授权尚未确认 |
| Gemini API · `src/adapters/gemini/adapter.ts`（仓库根目录起） | [官方 API 支持 OAuth](https://ai.google.dev/gemini-api/docs/oauth)，当前适配器用 Key | 当前只外开密钥管理页。独立注册[桌面客户端](https://developers.google.com/identity/protocols/oauth2/native-app)、核准范围和回调后可评估外开授权。按项目隔离，无需网页分区 | 配置 Gemini API，不同步网页历史 |
| Qwen · `src/adapters/qwen/adapter.ts`（仓库根目录起） | [百炼 API Key](https://help.aliyun.com/zh/model-studio/get-api-key)，未确认本适配器的用户授权回调 | 仅外开控制台，按地域和业务空间区分 Key，无需网页登录分区 | 请配置对应地域的百炼密钥 |
| Doubao · `src/adapters/doubao/adapter.ts`（仓库根目录起） | [方舟 API Key](https://docs.volcengine.com/docs/ark/api-key?lang=zh)，未确认豆包个人会话回调 | 仅外开控制台，按项目和接入点隔离配置 | 请配置火山方舟 API 密钥 |
| Hermes · `hermes/hermesClient.ts` | [网关 API 源码](https://github.com/NousResearch/hermes-agent/blob/main/gateway/platforms/api_server.py)，HTTP/SSE | 连接已授权网关，按实例分开认证。无浏览器回调依赖 | 连接你的 Hermes 网关 |
| DS Bot · `dsbot/dsBotClient.ts` | [项目文档](https://github.com/Fei-Craft/DS-Bot) 有 REST/SSE 和 MCP；本地支持 channel、relay、MCP，须核对部署版本 | 按节点和配对关系隔离，使用已授权连接。MCP 地址本身不表示支持 OAuth | 选择已配对节点或 MCP 服务 |
| Orca · `orca/orcaClient.ts` | [官方 CLI](https://orca.dev/docs/cli/overview) 与 [Bots](https://orca.dev/docs/bots) | 本机 CLI 或已配对主机，按环境区分。官方客户端自行完成认证，BotArk 无回调依赖 | 请选择已连接的 Orca 主机 |

## 复用与验收建议

1. 优先评估 Gemini API 的独立 OAuth 选项。复用 Hub 的状态校验、超时清理和主进程保管模式，分开客户端、授权范围和凭据命名空间。按 [RFC 8252](https://www.rfc-editor.org/rfc/rfc8252) 使用系统浏览器、授权码与 PKCE S256、一次性 state 和已登记的回调方式。桌面临时回环只监听本机。校验目标平台、账号、回调路径和授权结果后才能显示已连接。
2. 沿用 [RHEA-689](rhea-689-closed-platform-collab-relay-contract.md) 的能力边界。连接器单独评估工具调用方向。网页会话、API Key、节点配对保持各自入口，禁止静默切换或共享权限。浏览器已打开但未收到合法回调时提示「尚未连接，请返回重试」。
3. 后续只用合成 IdP 和双账号夹具验证。成功回调仅绑定发起账号一次；取消、超时、错误 state、回放、切换账号后迟到的回调均不得写入。外开官网、禁用提供商、协议已被其他应用占用均不得变为已连接。退出 A 保留 B 的会话。以上为待验用例，本次不启用任何提供商。

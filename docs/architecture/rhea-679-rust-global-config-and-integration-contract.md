# RHEA-679 Rust-First 全局配置权威同步、安全契约与 `18852` 集成验收标准

- **状态**：Stage 3 Implemented & Verified (`RHEA-679`, aligned with `RHEA-677` PR #31, `RHEA-678` PR #33, and `RHEA-681` adversarial security review)
- **唯一新功能后端**：`rust/botark-hub`（Tokio + Axum，`18852` 隔离实例；零新增 Cargo 依赖，`cargo test --locked` / `cargo build --locked --bin botark-hub` 全绿）
- **历史基线保护**：旧 TS Hub（`src/main/hubPrototype/`，`18842`）保持历史基线/回滚状态，**不再新增重复后端功能**，不触碰 `/srv/botark-hub-lab/**`，保留既有 TS 单元与安全回归全绿（`tests/hub-security/access.test.mjs` 17/17 PASS、`npm test` 全绿）。

---

## 1. 统一单调 `configSeq` 全局配置同步契约（`RHEA-681` Rust 权威收口）

### 1.1 持久化模型与实体版本（向后兼容 `schemaVersion: 1`）

| 持久化字段 | 位置 | 语义与安全约束 |
|---|---|---|
| `config_seq: u64` / `min_retained_config_seq: u64` | `EventLogSnapshot` (`models.rs`) | 单调递增全局配置序列号；`config_events` 环缓冲默认保留最近 `2048` 条脱敏投影事件，用于断线重连 `afterConfigSeq` 增量补偿。 |
| `title_customized: bool`、`primary_bot_route: Option<BotRouteTuple>`、`config_version: u64` | `HubConversation` & `LightweightConversationPreview` | 严格按四元组 `(hubId, providerId, accountId, botId)` 派生非自定义 DM 标题；用户显式重命名置 `titleCustomized = true` 后，Bot 改名**绝不覆盖**自定义标题；历史 `HubMessageRecord.author_route` 不可变。 |
| `avatar: Option<BotAvatarConfig>`、`role: Option<String>`、`group_id: Option<String>`、`config_version: u64` | `CloudConnectorNonSecretConfig` & `HubBotDirectoryItem` | 所有非密文字段经 `parse_and_validate_bot_avatar` 与 `assert_no_secrets` 校验（拒 `<script>`/`javascript:`/`sk-`/`AIza`/`__Secure-1PSID` 等）。 |
| `isolated_friend_pairs: Vec<String>`、`bot_groups: Vec<BotGroupRecord>` | `EventLogSnapshot` (`event-log.json`) | 好友隔离策略与 Bot 分组均 AES-256-GCM 加密落盘，重启 Rust Hub 零丢失；严格按 `(tenantId, accountId)` 隔离。 |

### 1.2 HTTP 与 WebSocket 端点契约

| 能力 | 接口 | 鉴权 / 防重放 / 冲突语义 |
|---|---|---|
| **会话元数据更新** | `PATCH /api/hub/v1/conversations/{id}` | `sync:write` + HTTP replay + `ensure_device_active_locked`；拒绝非参与者/已离开/`observer`/`muted`；群聊改名/`resetTitleToDefault`/`groupMode`/`maxTurns` 仅 `owner\|admin`；同 `Idempotency-Key` 异载荷返回 `409 IDEMPOTENCY_CONFLICT`；过期 `expectedConfigVersion` 返回 `409 VERSION_CONFLICT`。 |
| **会话删除 / 置顶** | `DELETE /api/hub/v1/conversations/{id}`、`POST /api/hub/v1/conversations/{id}/pin` | 校验活跃成员、非 observer/muted 及群管理角色；递增 `configSeq` 并向活跃成员广播 `conversation.updated` / `config.changed`。 |
| **Bot 形象与配置更新** | `PATCH /api/hub/v1/connectors/{id}/config`、`PATCH /api/hub/v1/directory/bots/{routeKey}` | 单写锁原子更新 Vault + 目录 + 匹配四元组的会话参与者名与非自定义 DM 标题（零吞错），广播 `bot.updated` + `conversation.updated`。 |
| **Bot 分组与好友关系** | `GET/POST /api/hub/v1/bot-groups`、`PATCH/DELETE /api/hub/v1/bot-groups/{groupId}`、`PATCH /api/hub/v1/friends/relationships` | 持久化至 `event-log.json`，递增 `configSeq` 并广播受权 `config.changed`。 |
| **断线增量补偿** | `GET /api/hub/v1/config/events?afterConfigSeq=<u64>` & WS `{ "type": "config.sync", "afterConfigSeq": <u64> }` | `ws.ready` 携带 `latestConfigSeq`/`minRetainedConfigSeq`；超窗返回 `requiresFullRefresh: true` 触发权威全量刷新；未超窗按 `configSeq` 严格升序回放。 |
| **版本健康与受权统计** | `GET /api/hub/v1/health`（公开） & `GET /api/hub/v1/stats`（`sync:read`） | `/health` 暴露 `runtime: "rust"`, `hubVersion`, `buildCommit`, `builtAt`, `updatedAt`, `proxy.webBuild` 并**移除未认证内部 `stats`**；静态回退对 `build-info.json` 与 `.html` 一律下发 `Cache-Control: no-store`。 |

### 1.3 下一次新请求真实生效与在途隔离机制

1. **启动快照隔离**：`handle_connector_run` 通过 `authorize_and_open_connector_for_run` 在读入上游调用前一次性原子捕获 `(view, cfg, secret, configSeq)` 值快照；请求在途期间并发修改模型/提示词/温度绝不污染或重跑在途请求。
2. **全 Provider 推理参数透传**：Gemini（`model`, `systemInstruction`, `temperature`, `thinkingConfig`, `google_search`）、Qwen（`model`, `system`, `temperature`）、Doubao（`model`, `system`, `temperature`）与 Hermes（`model`, `system`, `history_turns`, `temperature`）均从下一次新请求立即使用新值，并在响应 `appliedConfig` 返回非敏感摘要与 `systemInstructionSha256`。
3. **在途撤权零写回**：`revoke_connector` / `revoke_device` 立即调用 `abort_runs_for_connector` / `abort_runs_for_device` 中止在途任务，且 `handle_connector_run` 在二次 loopback 与 `post_bot_message` 写回前二次校验 `verify_run_writeback_authorized`，确保撤权后**零消息写回**。

### 1.4 显式安全降级条件（方案 B 兜底策略）

若后续演进中在超过 3 类共享配置上出现前端合并/回滚竞态、跨账号策略泄漏或与本地偏好冲突，立即切换至 **方案 B（纯通知失效 `{ type: "config.invalidated", scope, configSeq }` 零内容字段 + 前端按 `configSeq > localSeq` 权威拉取）**，前端 `hubConnectionStore.ts` 已同步原生兼容 `config.invalidated`。

---

## 2. 对抗性安全修复与负向门禁映射（`P0-RS-1..3`, `P1-1..4`, `NEG-RS-01..09`）

| 门禁项 | 修复位置 | 自动化测试 |
|---|---|---|
| **P0-RS-1** 跨账号连接器执行鉴权 | `hub_state.rs::authorize_and_open_connector_for_run`, `server.rs::handle_connector_run` | `neg_rs_01_cross_account_connector_run_strictly_forbidden` |
| **P0-RS-2** Vault SecretGuard + 原子无吞错落盘 | `connectors.rs::{enroll,update_config,parse_and_validate_bot_avatar}`, `hub_state.rs::{enroll_connector,update_connector_config}` | `neg_rs_02_vault_secret_guard_and_atomic_no_write_on_reject` |
| **P0-RS-3** WS 撤权读循环即刻终止 + 隔离踢流 | `server.rs::run_ws_connection` (`watch` + `tokio::select!`), `hub_state.rs::{ensure_device_active_locked,set_account_collaboration_policy}` | `neg_rs_04_half_open_ws_revoked_device_immediately_terminated`, `neg_rs_05_isolation_policy_immediately_kicks_cross_account_group_ws_and_default_fail_closed` |
| **P1-1..4** 默认隔离、`PATCH /conversations` RBAC/幂等/重放、Hermes 参数与在途撤权、`/health` 裁剪与 `build-info.json` `no-store` | `build.rs`, `main.rs`, `hub_state.rs`, `connectors.rs`, `server.rs` | `neg_rs_03`, `neg_rs_05`, `neg_rs_06`, `neg_rs_07`, `neg_rs_08` |
| **NEG-RS-09** 既有 TS 安全基线零回归 | `tests/hub-security/access.test.mjs` (17/17), `npm test` | `npm test` + `node --test tests/hub-security/access.test.mjs` |

---

## 3. `18852` 隔离实例安全更新、回滚检查表与 Dot 真实 Gemini 复验交接清单

### 3.1 `18852` 安全更新与一键回滚检查表（保留 `18842` TS 完好）

1. **更新前基线只读确认**：`GET http://127.0.0.1:18842/health` 返回 `ok: true`；全程严禁写入 `/srv/botark-hub-lab/**` 或读取任何真实 Key。
2. **强制加密备份**：运行 `scripts/rust-hub-lab/backup.sh /srv/botark-rust-hub-lab/data /srv/botark-rust-hub-lab/backups`（归档 5 个 AES-256-GCM 状态文件及白名单 `attachments/att_*.bin.enc` 并生成 `.sha256`）；同时备份 `bin/botark-hub.prev` 与 `web-dist.prev`。
3. **演练验证**：运行 `scripts/rust-hub-lab/rollback-drill.sh --source-dir /srv/botark-rust-hub-lab/data` 确认回滚后字节级一致、权限 `0700/0600` 完整。
4. **原子发布**：
   - 使用目标 commit 编译 `BOTARK_BUILD_COMMIT=<sha> BOTARK_BUILT_AT=<iso> cargo build --release --locked --bin botark-hub` 与 `BOTARK_BUILD_COMMIT=<sha> npm run build:web`；
   - 原子替换 `/srv/botark-rust-hub-lab/bin/botark-hub` 与 `/srv/botark-rust-hub-lab/web-dist`，重启 `botark-rust-hub-lab`（维持 `MemoryMax=256M`, `ProtectSystem=strict`, 仅监听 `127.0.0.1:18851/18852`）。
5. **发布后三方一致性核验**：
   - `GET http://127.0.0.1:18852/api/hub/v1/health`：`runtime == "rust"`, `buildCommit == <sha>`, `builtAt`/`updatedAt` 非空, `proxy.webBuild.buildCommit == <sha>`, `webDistMounted == true`, `auth.selfRegistrationEnabled == false`, 无未认证 `stats`；
   - `GET http://127.0.0.1:18852/build-info.json`：`Cache-Control: no-store` 且 SHA 与 `/health` 一致；
   - 核实 `127.0.0.1:18842/health` 仍正常且无非回环监听。
6. **回滚步骤**：停止服务 → 还原 `bin/botark-hub.prev` + `web-dist.prev` → 如数据异常执行 `scripts/rust-hub-lab/restore.sh <archive.tar.gz> /srv/botark-rust-hub-lab/data` → 重启并复核 `/health`。

### 3.2 Dot `18852` 真实 Gemini 复验交接清单（区分合成验收 vs 真实复验）

- **本单已完成（隔离合成上游 + 双浏览器 E2E）**：
  - `NEG-RS-01`–`NEG-RS-09` 全量自动化通过（Rust + TS 安全基线 + 合成双端浏览器 E2E）。
  - 附件跨会话/跨账号/非法 MIME/路径穿越 & 本地工作区离线 fail-closed（复用 `RHEA-678` 测试套件回归全绿）。
- **待 Dot 在 `18852` 使用受控真实 Gemini 环境复验（本单严禁接触真实 Key）**：
  1. **双浏览器实时配置同步**：在浏览器 A 修改真实 Gemini Bot 名称/头像/角色，确认浏览器 B 无需刷新在 `< 1s` 内同步侧栏、消息头、群成员与 `@` 候选；自定义 DM/群名不被覆盖。
  2. **真实 Gemini 参数下一次生效**：向真实 Gemini 发起长回答请求期间切换模型（如 Flash → Pro）或 System Prompt，确认当前在途回答顺利完成且未被重跑，随后下一轮回答真实按新模型/新提示词生效。
  3. **真实多模态读图（承接 `RHEA-678`）**：Ctrl/Cmd+V 粘贴真实截图发送给真实 Gemini，确认模型准确识别图片内容，气泡缩略图正常渲染且无 `?token=` 泄露。
  4. **关于页与热更新提示（承接 `RHEA-677`）**：核对关于页显示 `runtime: rust`、实际前端 SHA、`buildCommit` 与 `builtAt`/`updatedAt`；更新 `web-dist/build-info.json` 后浏览器弹出低打扰刷新提示且保留输入草稿。

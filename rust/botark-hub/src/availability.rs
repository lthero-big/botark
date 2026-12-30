//! Authoritative Orthogonal Bot Availability State Machine (exact port of `botAvailability.ts`).
//!
//! Separates:
//! 1. Platform Tier (`T1|T2|T3|T4`) & Effective Execution Locality (`hub_cloud_connector`,
//!    `hub_private_gateway`, `desktop_local_node`)
//! 2. Real Provider Auth / Connector State (`unauthenticated | authenticated | expired | revoked | error`)
//! 3. Desktop Execution Node Health & Heartbeat Freshness (evaluated ONLY for `desktop_local_node`)

use crate::crypto::now_ms;
use crate::models::{
    CloudConnectorPublicView, HubBotDirectoryItem, HubExecutionNodeStatus, RelaySessionKind,
};
use serde::{Deserialize, Serialize};

pub const DEFAULT_NODE_HEARTBEAT_TIMEOUT_MS: i64 = 90_000;
const MAX_FUTURE_HEARTBEAT_SKEW_MS: i64 = 60_000;

/// Providers verified for human-initiated Direct DM Local Relay (`RHEA-767` / `RHEA-769` P1-2 / `RHEA-923`).
/// `gemini-web` and `meta-muse` support isolated fresh sessions (`Named`).
/// `grok` does NOT support isolated fresh sessions (`isolated_fresh_session_supported = Some(false)`)
/// and requires explicit per-bot owner authorization for `Main` session Direct DM.
/// `dot` is intentionally excluded at provider level: Calpico single-room mode remains
/// `catalog_only_manual_bridge` and must NEVER be blanket-enabled by `provider_id == "dot"`.
pub const VERIFIED_LOCAL_DIRECT_DM_RELAY_PROVIDERS: &[&str] = &[
    "gemini-web",
    "grok",
    "meta-muse",
];

/// Local providers verified to create isolated fresh sub-sessions (`Named`).
pub const VERIFIED_LOCAL_ISOLATED_FRESH_SESSION_PROVIDERS: &[&str] = &[
    "gemini-web",
    "meta-muse",
];

/// Local providers verified for explicit per-bot owner-authorized Main Session Direct DM (`RHEA-918` / `RHEA-923`).
pub const VERIFIED_LOCAL_MAIN_SESSION_DIRECT_DM_PROVIDERS: &[&str] = &["grok"];

/// Providers with a server-verified isolated remote Local Relay execution channel for autonomous
/// background collaboration / delegation / hybrid group relay (`RHEA-760` / `RHEA-789` / `RHEA-923`).
///
/// Audited isolated-session providers:
/// - `gemini-web`: isolated `AbortController` + 5-tuple `RelaySessionStore` + `includesFullHistory=false`.
/// - `meta-muse`: native Noise gateway `session.start` + `strictSessionIsolation: true` + `chat.cancel`
///   + `egress.approvals` + 5-tuple `RelaySessionStore` + `includesFullHistory=false`.
///
/// Strictly excluded (fail-closed `catalog_only_manual_bridge`):
/// - `grok`: live verification (`RHEA-914`) proved `StartFreshGrokBotConversation` fails with
///   `failed_precondition`; Grok has NO isolated fresh session and is STRICTLY forbidden from
///   autonomous background collaboration, group `@` relay, and friend delegation targets.
/// - `dot` (Calpico single `messagingRoomId` -> `TARGET_NO_ISOLATED_SESSION`).
/// - `cue`, `today`, `orca`, `ds-bot` (`TARGET_NO_ISOLATED_SESSION`).
/// - `hark`, `antigravity` (`CAPABILITY_RESTRICTED_MANUAL_BRIDGE`).
pub const VERIFIED_LOCAL_AUTO_COLLAB_RELAY_PROVIDERS: &[&str] = &[
    "gemini-web",
    "meta-muse",
];

/// Backwards-compatible alias for autonomous background collaboration Local Relay verification.
pub const VERIFIED_LOCAL_RELAY_PROVIDERS: &[&str] = VERIFIED_LOCAL_AUTO_COLLAB_RELAY_PROVIDERS;

pub const ALLOWED_CONNECTOR_STATES: &[&str] = &[
    "ready",
    "login_required",
    "auth_expired",
    "error",
    "unknown",
];

pub const ALLOWED_EXECUTION_CAPABILITIES: &[&str] = &[
    "cloud_direct",
    "private_gateway",
    "remote_isolated_relay",
    "catalog_only_manual_bridge",
];

/// Orthogonal policy #1 (`RHEA-769` P1-2): whether a `desktop_local_node` provider supports
/// human-initiated Direct DM Local Relay (isolated fresh session OR explicit main-session opt-in).
pub fn supports_local_direct_dm_relay(provider_id: &str) -> bool {
    let norm = provider_id.trim().to_ascii_lowercase();
    VERIFIED_LOCAL_DIRECT_DM_RELAY_PROVIDERS.contains(&norm.as_str())
}

/// Whether a `desktop_local_node` provider supports isolated fresh sub-sessions (`Named`).
pub fn supports_local_isolated_fresh_session(provider_id: &str) -> bool {
    let norm = provider_id.trim().to_ascii_lowercase();
    VERIFIED_LOCAL_ISOLATED_FRESH_SESSION_PROVIDERS.contains(&norm.as_str())
}

/// Orthogonal policy #1b (`RHEA-918` / `RHEA-923`): whether a `desktop_local_node` provider
/// supports explicit per-bot owner-authorized Main Session Direct DM.
pub fn supports_local_main_session_direct_dm(provider_id: &str) -> bool {
    let norm = provider_id.trim().to_ascii_lowercase();
    VERIFIED_LOCAL_MAIN_SESSION_DIRECT_DM_PROVIDERS.contains(&norm.as_str())
}

/// Whether a Direct DM targeting this provider MUST use `RelaySessionKind::Main`
/// (i.e. supports main-session Direct DM and does NOT support isolated fresh sessions).
pub fn requires_main_session_for_direct_dm(provider_id: &str) -> bool {
    supports_local_main_session_direct_dm(provider_id)
        && !supports_local_isolated_fresh_session(provider_id)
}

/// Server-authoritative projection of `isolated_fresh_session_supported`.
/// `grok` is explicitly `Some(false)`; `gemini-web` and `meta-muse` are `Some(true)`;
/// other `desktop_local_node` providers are `Some(false)`; cloud providers return `None`.
pub fn resolve_isolated_fresh_session_supported(
    provider_id: &str,
    locality: Option<&str>,
) -> Option<bool> {
    let tier = resolve_platform_tier(provider_id, None);
    let eff = resolve_effective_locality(tier, locality, false);
    if eff != "desktop_local_node" {
        return None;
    }
    Some(supports_local_isolated_fresh_session(provider_id))
}

/// Orthogonal policy #2 (`RHEA-769` P1-2): whether a `desktop_local_node` provider supports
/// autonomous background collaboration / delegation / hybrid group Local Relay.
pub fn supports_local_auto_collab_relay(provider_id: &str) -> bool {
    let norm = provider_id.trim().to_ascii_lowercase();
    VERIFIED_LOCAL_AUTO_COLLAB_RELAY_PROVIDERS.contains(&norm.as_str())
}

pub fn is_verified_local_relay_provider(provider_id: &str) -> bool {
    supports_local_auto_collab_relay(provider_id)
}

pub fn normalize_connector_state(raw: Option<&str>) -> crate::error::HubResult<Option<String>> {
    let Some(s) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let lower = s.to_ascii_lowercase();
    if ALLOWED_CONNECTOR_STATES.contains(&lower.as_str()) {
        Ok(Some(lower))
    } else {
        Err(crate::error::HubError::invalid_input(format!(
            "Unsupported connectorState: {}",
            s
        )))
    }
}

pub fn validate_requested_execution_capability(
    raw: Option<&str>,
) -> crate::error::HubResult<Option<String>> {
    let Some(s) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let lower = s.to_ascii_lowercase();
    if ALLOWED_EXECUTION_CAPABILITIES.contains(&lower.as_str()) {
        Ok(Some(lower))
    } else {
        Err(crate::error::HubError::invalid_input(format!(
            "Unsupported executionCapability: {}",
            s
        )))
    }
}

/// Server-authoritative 4-layer execution capability for autonomous collab / group relay (`RHEA-760`).
/// Unverified `desktop_local_node` providers are ALWAYS downgraded to `catalog_only_manual_bridge`.
pub fn resolve_execution_capability(
    provider_id: &str,
    locality: Option<&str>,
    official_oauth_verified: bool,
) -> &'static str {
    let tier = resolve_platform_tier(provider_id, None);
    let eff = resolve_effective_locality(tier, locality, official_oauth_verified);
    match eff {
        "hub_cloud_connector" => "cloud_direct",
        "hub_private_gateway" => "private_gateway",
        _ => {
            if supports_local_auto_collab_relay(provider_id) {
                "remote_isolated_relay"
            } else {
                "catalog_only_manual_bridge"
            }
        }
    }
}

/// Server-authoritative 4-layer execution capability for human-initiated Direct DM (`RHEA-769` P1-2).
/// Strictly orthogonal to `resolve_execution_capability`: grants `remote_isolated_relay` to
/// `gemini-web`, `grok`, and `meta-muse` for Direct DM ONLY while keeping `dot` (Calpico) and
/// other unverified local providers at `catalog_only_manual_bridge`.
pub fn resolve_direct_dm_execution_capability(
    provider_id: &str,
    locality: Option<&str>,
    official_oauth_verified: bool,
) -> &'static str {
    let tier = resolve_platform_tier(provider_id, None);
    let eff = resolve_effective_locality(tier, locality, official_oauth_verified);
    match eff {
        "hub_cloud_connector" => "cloud_direct",
        "hub_private_gateway" => "private_gateway",
        _ => {
            if supports_local_direct_dm_relay(provider_id) {
                "remote_isolated_relay"
            } else {
                "catalog_only_manual_bridge"
            }
        }
    }
}

/// Effective connector readiness for a registered `HubBotDirectoryItem`.
pub fn effective_connector_state_for_bot(bot: &HubBotDirectoryItem) -> String {
    if let Some(ref cs) = bot.connector_state {
        let lower = cs.trim().to_ascii_lowercase();
        if ALLOWED_CONNECTOR_STATES.contains(&lower.as_str()) {
            return lower;
        }
    }
    if !bot.enabled {
        return "unknown".to_string();
    }
    match bot.online_status.as_str() {
        "error" => "error".to_string(),
        "online" | "busy" => "ready".to_string(),
        _ => {
            if bot.locality == "desktop_local_node" {
                "unknown".to_string()
            } else {
                "ready".to_string()
            }
        }
    }
}

pub fn require_remote_relay_capability(
    provider_id: &str,
    locality: Option<&str>,
) -> crate::error::HubResult<()> {
    let exec_cap = resolve_execution_capability(provider_id, locality, false);
    if exec_cap == "catalog_only_manual_bridge" {
        let (code, msg) = if no_isolated_session(provider_id) {
            (
                "TARGET_NO_ISOLATED_SESSION",
                "Target lacks isolated sessions",
            )
        } else {
            (
                "CAPABILITY_RESTRICTED_MANUAL_BRIDGE",
                "Local provider lacks a verified isolated remote relay channel; catalog sync and manual bridge only",
            )
        };
        return Err(crate::error::HubError::new(
            code,
            msg,
            http::StatusCode::FORBIDDEN,
        ));
    }
    Ok(())
}

pub fn require_direct_dm_relay_capability(
    provider_id: &str,
    locality: Option<&str>,
) -> crate::error::HubResult<()> {
    let exec_cap = resolve_direct_dm_execution_capability(provider_id, locality, false);
    if exec_cap == "catalog_only_manual_bridge" {
        let (code, msg) = if no_isolated_session(provider_id) {
            (
                "TARGET_NO_ISOLATED_SESSION",
                "Target lacks isolated sessions (e.g. Dot Calpico single-room mode); catalog sync and manual bridge only",
            )
        } else {
            (
                "CAPABILITY_RESTRICTED_MANUAL_BRIDGE",
                "Local provider lacks a verified isolated Direct DM Local Relay channel; catalog sync and manual bridge only",
            )
        };
        return Err(crate::error::HubError::new(
            code,
            msg,
            http::StatusCode::FORBIDDEN,
        ));
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotAvailabilityInput {
    pub provider_id: String,
    pub tier: Option<String>,
    pub locality: Option<String>,
    pub provider_auth_state: String,
    pub official_oauth_verified: Option<bool>,
    pub node_health: Option<String>,
    pub node_id: Option<String>,
    pub node_display_name: Option<String>,
    pub node_offline_reason: Option<String>,
    pub last_heartbeat_at_ms: Option<i64>,
    pub heartbeat_timeout_ms: Option<i64>,
    pub now_ms: Option<i64>,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotAvailabilityResolution {
    pub state: String,
    pub provider_id: String,
    pub tier: String,
    pub effective_locality: String,
    #[serde(default)]
    pub execution_capability: String,
    #[serde(default)]
    pub direct_dm_execution_capability: String,
    #[serde(default)]
    pub direct_dm_available: bool,
    #[serde(default)]
    pub direct_dm_state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub direct_dm_session_kind: Option<RelaySessionKind>,
    #[serde(default)]
    pub main_session_direct_dm_authorized: bool,
    #[serde(default)]
    pub main_session_auth_version: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub isolated_fresh_session_supported: Option<bool>,
    #[serde(default)]
    pub auto_collab_execution_capability: String,
    #[serde(default)]
    pub auto_collab_available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connector_state: Option<String>,
    pub provider_auth_state: String,
    pub node_health: String,
    pub heartbeat_fresh: Option<bool>,
    pub local_node_independent: bool,
    pub is_available: bool,
    pub is_healthy_normal: bool,
    pub label: String,
    pub compact_label: String,
    pub detail: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    pub recovery_action: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recovery_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recovery_hint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub official_web_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_display_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_heartbeat_at_ms: Option<i64>,
}

pub fn get_official_web_fallback_url(provider_id: &str) -> Option<&'static str> {
    match provider_id.trim().to_ascii_lowercase().as_str() {
        "grok" => Some("https://x.ai/bot"),
        "meta-muse" => Some("https://muse.ai/"),
        "dot" => Some("https://chatgpt.com/dots"),
        "codex" => Some("https://chatgpt.com/codex"),
        "gemini" => Some("https://aistudio.google.com/apikey"),
        "gemini-web" => Some("https://gemini.google.com/app"),
        "antigravity" => Some("https://antigravity.google.com/"),
        "qwen" => Some("https://dashscope.console.aliyun.com/"),
        "doubao" => Some("https://ark.volcengine.com/"),
        "hark" => Some("https://app.hark.com/"),
        "cue" => Some("https://cue.im/"),
        "today" => Some("https://today.ai/"),
        "orca" => Some("https://orca.dev/docs/bots"),
        _ => None,
    }
}

pub fn resolve_platform_tier(provider_id: &str, override_tier: Option<&str>) -> &'static str {
    if let Some(ov) = override_tier {
        match ov {
            "T1" => return "T1",
            "T2" => return "T2",
            "T3" => return "T3",
            "T4" => return "T4",
            _ => {}
        }
    }
    match provider_id.trim().to_ascii_lowercase().as_str() {
        "gemini" | "qwen" | "doubao" => "T1",
        "grok" | "cue" | "dot" | "codex" => "T2",
        "hermes" | "ds-bot" => "T3",
        _ => "T4",
    }
}

pub fn resolve_effective_locality(
    tier: &str,
    locality: Option<&str>,
    official_oauth_verified: bool,
) -> &'static str {
    if locality == Some("desktop_local_node") {
        return "desktop_local_node";
    }
    match tier {
        "T4" => "desktop_local_node",
        "T2" => {
            if official_oauth_verified
                && matches!(locality, Some("hub_cloud_connector") | Some("cloud_bot"))
            {
                "hub_cloud_connector"
            } else {
                "desktop_local_node"
            }
        }
        "T3" => {
            if locality == Some("hub_cloud_connector") {
                "hub_cloud_connector"
            } else {
                "hub_private_gateway"
            }
        }
        _ => "hub_cloud_connector",
    }
}

pub fn resolve_bot_availability(input: &BotAvailabilityInput) -> BotAvailabilityResolution {
    let provider_id = input.provider_id.trim().to_ascii_lowercase();
    let tier = resolve_platform_tier(&provider_id, input.tier.as_deref());
    let effective_locality = resolve_effective_locality(
        tier,
        input.locality.as_deref(),
        input.official_oauth_verified.unwrap_or(false),
    );
    let execution_capability = resolve_execution_capability(
        &provider_id,
        input.locality.as_deref(),
        input.official_oauth_verified.unwrap_or(false),
    );
    let direct_dm_execution_capability = resolve_direct_dm_execution_capability(
        &provider_id,
        input.locality.as_deref(),
        input.official_oauth_verified.unwrap_or(false),
    );
    let is_cloud = effective_locality != "desktop_local_node";
    let node_health = input
        .node_health
        .clone()
        .unwrap_or_else(|| "unknown".to_string());
    let now = input.now_ms.unwrap_or_else(now_ms);
    let timeout_ms = input
        .heartbeat_timeout_ms
        .unwrap_or(DEFAULT_NODE_HEARTBEAT_TIMEOUT_MS)
        .max(1_000);
    let official_web_url = get_official_web_fallback_url(&provider_id).map(|s| s.to_string());

    let heartbeat_fresh = if is_cloud {
        None
    } else if let Some(hb) = input.last_heartbeat_at_ms {
        Some(now - hb <= timeout_ms && hb - now <= MAX_FUTURE_HEARTBEAT_SKEW_MS)
    } else {
        Some(node_health == "online")
    };

    let make = |state: &str,
                is_available: bool,
                is_healthy_normal: bool,
                label: &str,
                compact_label: &str,
                detail: String,
                error_code: Option<String>,
                recovery_action: &str,
                recovery_label: Option<&str>,
                recovery_hint: Option<&str>| BotAvailabilityResolution {
        state: state.to_string(),
        provider_id: provider_id.clone(),
        tier: tier.to_string(),
        effective_locality: effective_locality.to_string(),
        execution_capability: execution_capability.to_string(),
        direct_dm_execution_capability: direct_dm_execution_capability.to_string(),
        direct_dm_available: is_available
            && direct_dm_execution_capability != "catalog_only_manual_bridge"
            && !requires_main_session_for_direct_dm(&provider_id),
        direct_dm_state: if !is_cloud
            && direct_dm_execution_capability == "catalog_only_manual_bridge"
        {
            "catalog_only_manual_bridge".to_string()
        } else if !is_cloud && requires_main_session_for_direct_dm(&provider_id) {
            "main_session_auth_required".to_string()
        } else {
            state.to_string()
        },
        direct_dm_session_kind: if !is_cloud && supports_local_isolated_fresh_session(&provider_id) {
            Some(RelaySessionKind::Named)
        } else {
            None
        },
        main_session_direct_dm_authorized: false,
        main_session_auth_version: 0,
        isolated_fresh_session_supported: resolve_isolated_fresh_session_supported(
            &provider_id,
            input.locality.as_deref(),
        ),
        auto_collab_execution_capability: execution_capability.to_string(),
        auto_collab_available: is_available && execution_capability != "catalog_only_manual_bridge",
        connector_state: None,
        provider_auth_state: input.provider_auth_state.clone(),
        node_health: node_health.clone(),
        heartbeat_fresh,
        local_node_independent: is_cloud,
        is_available,
        is_healthy_normal,
        label: label.to_string(),
        compact_label: compact_label.to_string(),
        detail,
        error_code,
        recovery_action: recovery_action.to_string(),
        recovery_label: recovery_label.map(|s| s.to_string()),
        recovery_hint: recovery_hint.map(|s| s.to_string()),
        official_web_url: official_web_url.clone(),
        node_id: input.node_id.clone(),
        node_display_name: input.node_display_name.clone(),
        last_heartbeat_at_ms: input.last_heartbeat_at_ms,
    };

    if input.provider_auth_state == "revoked" {
        return make(
            "revoked",
            false,
            false,
            "已撤销",
            "已撤销",
            input
                .error_message
                .clone()
                .unwrap_or_else(|| "该平台连接器或账号授权已被撤销，需要重新完成授权后才能继续使用。".to_string()),
            Some(
                input
                    .error_code
                    .clone()
                    .unwrap_or_else(|| "PROVIDER_AUTH_REVOKED".to_string()),
            ),
            "reauthorize",
            Some("重新授权"),
            Some(if is_cloud {
                "在连接器面板重新录入有效 API Key / 网关令牌并测试连通。"
            } else {
                "在桌面端重新登录该平台账号并确认本地执行节点在线。"
            }),
        );
    }

    if input.provider_auth_state == "error" || input.provider_auth_state == "expired" {
        let is_expired = input.provider_auth_state == "expired";
        return make(
            "degraded_error",
            false,
            false,
            if is_expired { "授权已过期" } else { "连接异常" },
            if is_expired { "授权过期" } else { "连接异常" },
            input.error_message.clone().unwrap_or_else(|| {
                if is_expired {
                    "平台登录态或云端凭据已过期，请刷新或重新授权。".to_string()
                } else {
                    "平台连接器测试或调用失败，请检查凭据、网关地址与网络连通性。".to_string()
                }
            }),
            Some(input.error_code.clone().unwrap_or_else(|| {
                if is_expired {
                    "PROVIDER_AUTH_EXPIRED".to_string()
                } else {
                    "PROVIDER_CONNECTION_ERROR".to_string()
                }
            })),
            if is_expired { "reauthorize" } else { "retry" },
            Some(if is_expired { "重新授权" } else { "诊断并重试" }),
            Some(if is_cloud {
                "检查 API Key / 网关地址并点击「测试连通」，或撤销后重新录入。"
            } else {
                "在桌面执行节点重新登录原生会话，或临时打开官方网页继续对话。"
            }),
        );
    }

    if input.provider_auth_state == "unauthenticated" {
        return make(
            "unconnected",
            false,
            false,
            "未连接",
            "未连接",
            if is_cloud {
                "尚未在中央服务器配置有效云端连接器，录入并验证凭据后即可使用。".to_string()
            } else {
                "尚未在已授权桌面执行节点登录真实账号（不上传本地 Cookie/私钥）。".to_string()
            },
            None,
            "configure",
            Some(if is_cloud { "配置连接器" } else { "去桌面端登录" }),
            Some(if is_cloud {
                "录入该平台的 API Key 或私网网关令牌并执行连通测试。"
            } else {
                "打开桌面端 BotArk 完成真实账号登录后即可接入，也可先打开官方原生网页。"
            }),
        );
    }

    if is_cloud {
        let is_gateway = effective_locality == "hub_private_gateway";
        return make(
            "cloud_ready",
            true,
            true,
            "云端可用",
            if is_gateway { "云端网关" } else { "云端可用" },
            if is_gateway {
                "已通过中央服务器私网网关授权就绪，桌面离线时仍可独立对话。".to_string()
            } else {
                "已通过中央服务器云端连接器授权就绪，不受本地桌面节点离线影响。".to_string()
            },
            None,
            "none",
            None,
            None,
        );
    }

    if node_health == "degraded" {
        return make(
            "degraded_error",
            false,
            false,
            "节点异常",
            "节点异常",
            input
                .error_message
                .clone()
                .or_else(|| input.node_offline_reason.clone())
                .unwrap_or_else(|| "对应桌面执行节点处于异常降级状态，请检查桌面客户端日志后重试。".to_string()),
            Some(
                input
                    .error_code
                    .clone()
                    .unwrap_or_else(|| "EXECUTION_NODE_DEGRADED".to_string()),
            ),
            "start_desktop_node",
            Some("检查桌面节点"),
            Some("重启桌面端 BotArk 或检查本机执行节点状态，也可打开官方网页回退。"),
        );
    }

    if node_health == "online" && heartbeat_fresh == Some(true) {
        let detail = match &input.node_display_name {
            Some(name) => format!("已授权并连接桌面执行节点「{}」，心跳正常。", name),
            None => "已授权并连接桌面执行节点，心跳正常。".to_string(),
        };
        return make(
            "local_online",
            true,
            true,
            "本机在线",
            "本机在线",
            detail,
            None,
            "none",
            None,
            None,
        );
    }

    let is_hb_timeout = node_health == "online" && heartbeat_fresh == Some(false);
    let node_label = input
        .node_display_name
        .as_ref()
        .map(|n| format!("「{}」", n))
        .unwrap_or_default();
    let detail = if is_hb_timeout {
        format!("桌面执行节点{}心跳已超时，暂无法路由原生会话。", node_label)
    } else {
        input.node_offline_reason.clone().unwrap_or_else(|| {
            format!(
                "该平台依赖已授权桌面执行节点{}，当前节点离线，请启动桌面端 BotArk 恢复。",
                node_label
            )
        })
    };
    make(
        "waiting_local_node",
        false,
        false,
        "等待本地节点",
        "等待本地节点",
        detail,
        Some(input.error_code.clone().unwrap_or_else(|| {
            if is_hb_timeout {
                "NODE_HEARTBEAT_TIMEOUT".to_string()
            } else {
                "EXECUTION_NODE_OFFLINE".to_string()
            }
        })),
        "start_desktop_node",
        Some("启动桌面节点"),
        Some("打开并保持桌面端 BotArk 在线以恢复原生执行，或点击打开官方网页进行临时回退。"),
    )
}

pub fn resolve_hub_bot_availability(
    bot: &HubBotDirectoryItem,
    nodes: &[HubExecutionNodeStatus],
    connector: Option<&CloudConnectorPublicView>,
    now: i64,
) -> BotAvailabilityResolution {
    let tier = resolve_platform_tier(&bot.provider_id, None);
    let exec_cap = resolve_execution_capability(&bot.provider_id, Some(&bot.locality), false);
    let direct_dm_cap =
        resolve_direct_dm_execution_capability(&bot.provider_id, Some(&bot.locality), false);
    let conn_state = effective_connector_state_for_bot(bot);

    // Node where the bot is actively exposed for autonomous collab / group Local Relay
    let relay_node = bot
        .execution_node_id
        .as_deref()
        .and_then(|nid| {
            nodes.iter().find(|n| {
                n.node_id == nid
                    && n.account_id == bot.route.account_id
                    && n.exposed_bot_keys.contains(&bot.route_key)
            })
        })
        .or_else(|| {
            if bot.execution_node_id.is_some() {
                None
            } else {
                nodes.iter().find(|n| {
                    n.account_id == bot.route.account_id
                        && n.exposed_bot_keys.iter().any(|k| k == &bot.route_key)
                })
            }
        });

    // Node where the bot is actively exposed for human-initiated Direct DM Local Relay
    let requires_main = requires_main_session_for_direct_dm(&bot.provider_id);
    let direct_dm_node = if requires_main {
        if bot.main_session_direct_dm_authorized
            && bot.visibility_scope.as_deref() == Some("owner_only")
        {
            bot.execution_node_id
                .as_deref()
                .and_then(|nid| {
                    nodes.iter().find(|n| {
                        n.node_id == nid
                            && n.account_id == bot.route.account_id
                            && n.main_session_direct_dm_bot_keys.contains(&bot.route_key)
                    })
                })
                .or_else(|| {
                    if bot.execution_node_id.is_some() {
                        None
                    } else {
                        nodes.iter().find(|n| {
                            n.account_id == bot.route.account_id
                                && n.main_session_direct_dm_bot_keys
                                    .iter()
                                    .any(|k| k == &bot.route_key)
                        })
                    }
                })
        } else {
            None
        }
    } else if supports_local_direct_dm_relay(&bot.provider_id) {
        bot.execution_node_id
            .as_deref()
            .and_then(|nid| {
                nodes.iter().find(|n| {
                    n.node_id == nid
                        && n.account_id == bot.route.account_id
                        && (n.direct_dm_bot_keys.contains(&bot.route_key)
                            || n.exposed_bot_keys.contains(&bot.route_key))
                })
            })
            .or_else(|| {
                if bot.execution_node_id.is_some() {
                    None
                } else {
                    nodes.iter().find(|n| {
                        n.account_id == bot.route.account_id
                            && (n.direct_dm_bot_keys.iter().any(|k| k == &bot.route_key)
                                || n.exposed_bot_keys.iter().any(|k| k == &bot.route_key))
                    })
                }
            })
    } else {
        None
    };

    // Node for catalog & status visibility (covers `catalog_bot_keys`, `direct_dm_bot_keys`,
    // `main_session_direct_dm_bot_keys`, `exposed_bot_keys`, or pinned `execution_node_id`)
    let catalog_node = relay_node.or(direct_dm_node).or_else(|| {
        bot.execution_node_id
            .as_deref()
            .and_then(|nid| {
                nodes.iter().find(|n| {
                    n.node_id == nid && n.account_id == bot.route.account_id
                })
            })
            .or_else(|| {
                nodes.iter().find(|n| {
                    n.account_id == bot.route.account_id
                        && (n.catalog_bot_keys.iter().any(|k| k == &bot.route_key)
                            || n.direct_dm_bot_keys.iter().any(|k| k == &bot.route_key)
                            || n.main_session_direct_dm_bot_keys
                                .iter()
                                .any(|k| k == &bot.route_key)
                            || n.exposed_bot_keys.iter().any(|k| k == &bot.route_key))
                })
            })
    });

    let is_local = bot.locality == "desktop_local_node"
        || resolve_effective_locality(tier, Some(&bot.locality), false) == "desktop_local_node";

    let (provider_auth_state, error_code) = if let Some(conn) = connector {
        if conn.revoked {
            ("revoked", Some("CONNECTOR_REVOKED".to_string()))
        } else if conn.last_test_status == "failed" || conn.state == "error" {
            (
                "error",
                Some(
                    conn.last_test_error_code
                        .clone()
                        .unwrap_or_else(|| "CONNECTOR_TEST_FAILED".to_string()),
                ),
            )
        } else if conn.has_credential || conn.state == "ready" {
            ("authenticated", None)
        } else {
            ("unauthenticated", None)
        }
    } else if !bot.enabled {
        ("revoked", Some("BOT_DISABLED".to_string()))
    } else if is_local {
        match conn_state.as_str() {
            "ready" => ("authenticated", None),
            "auth_expired" => ("expired", Some("PROVIDER_AUTH_EXPIRED".to_string())),
            "error" => ("error", Some("CONNECTOR_ERROR".to_string())),
            "login_required" => ("unauthenticated", Some("CONNECTOR_LOGIN_REQUIRED".to_string())),
            _ => {
                // For legacy offline records with no explicit connector_state and no node,
                // keep `unauthenticated` if node is missing, or `CONNECTOR_STATE_UNKNOWN`.
                if bot.connector_state.is_some() {
                    ("unauthenticated", Some("CONNECTOR_STATE_UNKNOWN".to_string()))
                } else if bot.online_status == "offline" && catalog_node.is_none() {
                    ("unauthenticated", None)
                } else {
                    ("authenticated", None)
                }
            }
        }
    } else if bot.online_status == "error" {
        ("error", Some("BOT_PROVIDER_ERROR".to_string()))
    } else if tier == "T2" && bot.locality == "cloud_bot" {
        ("unauthenticated", None)
    } else {
        ("authenticated", None)
    };

    let mut res = resolve_bot_availability(&BotAvailabilityInput {
        provider_id: bot.provider_id.clone(),
        tier: Some(tier.to_string()),
        locality: Some(bot.locality.clone()),
        provider_auth_state: provider_auth_state.to_string(),
        official_oauth_verified: Some(false),
        node_health: Some(
            catalog_node
                .map(|n| n.status.clone())
                .unwrap_or_else(|| "offline".to_string()),
        ),
        node_id: catalog_node
            .map(|n| n.node_id.clone())
            .or_else(|| bot.execution_node_id.clone()),
        node_display_name: catalog_node.map(|n| n.display_name.clone()),
        node_offline_reason: catalog_node.and_then(|n| n.offline_reason.clone()),
        last_heartbeat_at_ms: catalog_node.map(|n| n.heartbeat_ms()),
        heartbeat_timeout_ms: Some(DEFAULT_NODE_HEARTBEAT_TIMEOUT_MS),
        now_ms: Some(now),
        error_code,
        error_message: None,
    });

    res.execution_capability = exec_cap.to_string();
    res.direct_dm_execution_capability = direct_dm_cap.to_string();
    res.auto_collab_execution_capability = exec_cap.to_string();
    res.connector_state = Some(conn_state.clone());
    res.main_session_direct_dm_authorized = bot.main_session_direct_dm_authorized;
    res.main_session_auth_version = bot.main_session_auth_version;
    res.isolated_fresh_session_supported =
        resolve_isolated_fresh_session_supported(&bot.provider_id, Some(&bot.locality));

    if is_local && bot.enabled {
        // Compute orthogonal Direct DM availability independently of auto-collab capability
        if requires_main {
            if !bot.main_session_direct_dm_authorized
                || bot.visibility_scope.as_deref() != Some("owner_only")
            {
                res.direct_dm_available = false;
                res.direct_dm_state = "main_session_auth_required".to_string();
                res.direct_dm_session_kind = None;
            } else if conn_state != "ready" {
                res.direct_dm_available = false;
                res.direct_dm_state = if conn_state == "auth_expired" || conn_state == "error" {
                    "degraded_error".to_string()
                } else {
                    "unconnected".to_string()
                };
                res.direct_dm_session_kind = Some(RelaySessionKind::Main);
            } else if let Some(dn) = direct_dm_node {
                let dn_fresh = now - dn.heartbeat_ms() <= DEFAULT_NODE_HEARTBEAT_TIMEOUT_MS
                    && dn.heartbeat_ms() - now <= MAX_FUTURE_HEARTBEAT_SKEW_MS;
                if dn.status == "online" && dn_fresh {
                    res.direct_dm_available = true;
                    res.direct_dm_state = "local_online".to_string();
                    res.direct_dm_session_kind = Some(RelaySessionKind::Main);
                } else if dn.status == "degraded" {
                    res.direct_dm_available = false;
                    res.direct_dm_state = "degraded_error".to_string();
                    res.direct_dm_session_kind = Some(RelaySessionKind::Main);
                } else {
                    res.direct_dm_available = false;
                    res.direct_dm_state = "waiting_local_node".to_string();
                    res.direct_dm_session_kind = Some(RelaySessionKind::Main);
                }
            } else {
                res.direct_dm_available = false;
                res.direct_dm_state = "waiting_local_node".to_string();
                res.direct_dm_session_kind = Some(RelaySessionKind::Main);
            }
        } else if direct_dm_cap == "catalog_only_manual_bridge" {
            res.direct_dm_available = false;
            res.direct_dm_state = "catalog_only_manual_bridge".to_string();
            res.direct_dm_session_kind = None;
        } else if conn_state != "ready" {
            res.direct_dm_available = false;
            res.direct_dm_state = if conn_state == "auth_expired" || conn_state == "error" {
                "degraded_error".to_string()
            } else {
                "unconnected".to_string()
            };
            res.direct_dm_session_kind = Some(RelaySessionKind::Named);
        } else if let Some(dn) = direct_dm_node {
            let dn_fresh = now - dn.heartbeat_ms() <= DEFAULT_NODE_HEARTBEAT_TIMEOUT_MS
                && dn.heartbeat_ms() - now <= MAX_FUTURE_HEARTBEAT_SKEW_MS;
            if dn.status == "online" && dn_fresh {
                res.direct_dm_available = true;
                res.direct_dm_state = "local_online".to_string();
            } else if dn.status == "degraded" {
                res.direct_dm_available = false;
                res.direct_dm_state = "degraded_error".to_string();
            } else {
                res.direct_dm_available = false;
                res.direct_dm_state = "waiting_local_node".to_string();
            }
            res.direct_dm_session_kind = Some(RelaySessionKind::Named);
        } else {
            res.direct_dm_available = false;
            res.direct_dm_state = "waiting_local_node".to_string();
            res.direct_dm_session_kind = Some(RelaySessionKind::Named);
        }

        if exec_cap == "catalog_only_manual_bridge" {
            // Unverified local providers NEVER report `is_available = true` for remote auto-collab execution.
            res.state = "catalog_only_manual_bridge".to_string();
            res.is_available = false;
            res.is_healthy_normal = false;
            res.label = "仅目录可见 · 手工桥接".to_string();
            res.compact_label = "仅目录/手工".to_string();
            res.detail = "该本地连接器仅同步目录与状态，尚未具备已验证独立远程执行通道，请使用本机桌面或官方网页/MCP 手工桥接。".to_string();
            res.error_code = Some(if no_isolated_session(&bot.provider_id) {
                "TARGET_NO_ISOLATED_SESSION".to_string()
            } else {
                "CAPABILITY_RESTRICTED_MANUAL_BRIDGE".to_string()
            });
            res.recovery_action = "open_official_web".to_string();
            res.recovery_label = Some("打开官方网页 / 本机处理".to_string());
            res.recovery_hint = Some(
                "此本地 Bot 仅支持跨端查看目录与在线状态，不支持远程自动派发或 Local Relay 认领。"
                    .to_string(),
            );
        } else if exec_cap == "remote_isolated_relay" && !bot.accepts_delegation {
            // Orthogonal per-bot opt-in gate (`RHEA-789`): Direct DM stays independently available
            // when `direct_dm_available == true`, while auto-collab stays strictly disabled!
            res.is_available = false;
            res.is_healthy_normal = false;
            res.state = if res.direct_dm_available {
                "direct_dm_only".to_string()
            } else {
                "waiting_local_node".to_string()
            };
            res.label = if res.direct_dm_available {
                "仅支持本人直聊（未开启自动协作）".to_string()
            } else {
                "未开启自动协作权限".to_string()
            };
            res.compact_label = if res.direct_dm_available {
                "仅直聊".to_string()
            } else {
                "未开协作".to_string()
            };
            res.detail = "该本地 Bot 当前未开启自动协作权限（acceptsDelegation=false），仅允许授权范围内的本人直聊或目录查看。".to_string();
            res.error_code = Some("DELEGATION_DISABLED".to_string());
            res.recovery_action = "none".to_string();
            res.recovery_label = None;
            res.recovery_hint = None;
        } else if exec_cap == "remote_isolated_relay" && res.is_available {
            // Strict 5-condition gate: MUST be in `node.exposed_bot_keys` and `connector_state == "ready"`!
            let exposed_on_online_node = relay_node.is_some();
            if !exposed_on_online_node || conn_state != "ready" {
                res.is_available = false;
                res.is_healthy_normal = false;
                if conn_state != "ready" {
                    res.state = if conn_state == "auth_expired" || conn_state == "error" {
                        "degraded_error".to_string()
                    } else {
                        "unconnected".to_string()
                    };
                    res.error_code = Some(if conn_state == "auth_expired" {
                        "PROVIDER_AUTH_EXPIRED".to_string()
                    } else {
                        "CONNECTOR_NOT_READY".to_string()
                    });
                } else {
                    res.state = "waiting_local_node".to_string();
                    res.label = "仅目录同步（未开启远程中继）".to_string();
                    res.compact_label = "未开中继".to_string();
                    res.detail =
                        "桌面节点在线且已同步目录，但该 Bot 尚未加入节点的远程隔离中继列表（exposedBotKeys）。"
                            .to_string();
                    res.error_code = Some("REMOTE_RELAY_NOT_ENABLED".to_string());
                    res.recovery_action = "start_desktop_node".to_string();
                    res.recovery_label = Some("开启远程中继".to_string());
                }
            }
        }
    } else if !bot.enabled {
        res.direct_dm_available = false;
        res.direct_dm_state = "revoked".to_string();
    } else {
        res.direct_dm_available = res.is_available;
        res.direct_dm_state = res.state.clone();
    }
    res.auto_collab_available = res.is_available && bot.accepts_delegation;

    res
}

pub fn no_isolated_session(id: &str) -> bool {
    matches!(id, "orca" | "today" | "cue" | "dot" | "ds-bot")
}

pub fn capability<'a>(
    id: &'a str,
    tier: &'a str,
    locality: &str,
    ready: bool,
    isolated: bool,
) -> crate::models::ClosedPlatformCollabCapability<'a> {
    use serde_json::json;
    let local = locality == "desktop_local_node";
    let unsupported = no_isolated_session(id);
    let manual = isolated || unsupported;
    let auto = ready && !manual;
    let cloud_api = matches!(id, "gemini" | "qwen" | "doubao");
    let link: Option<&str> = match id {
        "gemini" => Some("https://gemini.google.com/app"),
        "qwen" => Some("https://dashscope.console.aliyun.com"),
        "doubao" => Some("https://ark.volcengine.com"),
        "dot" => Some("https://chatgpt.com/dots"),
        "grok" => Some("https://x.ai/bot"),
        "cue" => Some("https://cue.im/"),
        "antigravity" => Some("https://antigravity.google.com"),
        "meta-muse" => Some("https://muse.ai"),
        "hark" => Some("https://app.hark.com"),
        "gemini-web" => Some("https://gemini.google.com/app"),
        "today" => Some("https://today.ai"),
        "orca" => Some("https://orca.dev/docs/bots"),
        _ => None,
    };
    let mut caller = json!({"autonomousViaOfficialMcp":matches!(id,"dot"|"grok"|"hermes"),"autonomousViaHostFunctionCalling":cloud_api,"manualHubOrchestration":true,
 "verificationStatus":if matches!(id,"dot"|"grok"){"pending_live_authorization"}else if cloud_api||id=="hermes"{"verified_synthetic"}else{"platform_unsupported"}});
    let mut target = json!({"canAutoBackgroundConsult":auto,"transportChannel":if manual{"none_manual_bridge_only"}else if local{"local_node_relay"}else{"hub_cloud_direct"},
 "isolatedSessionMode":if unsupported{"none"}else if cloud_api{"ephemeral_stateless"}else{"fresh_session"},
 "cancellationSemantics":if matches!(id,"today"|"gemini-web"){"local_wait_aborted"}else{"server_interrupt"},
 "requiresDesktopNodeOnline":local,"requiresHumanApprovalOnHighRisk":matches!(id,"dot"|"cue"|"meta-muse"|"orca"|"antigravity"),
 "offlineFallbackPolicy":"fail_closed","nativeDeepLinkUrl":link,"verificationStatus":if unsupported{"platform_unsupported"}else{"verified_synthetic"}});
    if isolated && !unsupported {
        target["honestLimitation"] = json!(
            "Account or friend relationship is isolated; background consult denied fail-closed"
        );
    } else {
        match (id, ready) {
            ("dot", _) => {
                target["honestLimitation"]=json!("Default Calpico single messagingRoomId has no isolated session; Codex thread/start requires explicit opt-in & L3 live verification");
                caller["honestLimitation"]=json!("Text Developer Mode MCP client supported; realtime voice dynamic MCP writes remain unverified");
            }
            ("grok", true) => {
                caller["honestLimitation"] = json!(
                    "Custom MCP client callbacks pending live user-authorized verification (L6)"
                );
            }
            ("grok", false) => {
                target["honestLimitation"]=json!("Desktop execution node offline; official Routine webhook path requires explicit live authorization");
            }
            ("cue", _) => {
                target["honestLimitation"]=json!("Default OpenAPI falls back to shared IM_TASK (agent-default-main_task); no isolated session by default");
            }
            ("hermes", false) => {
                target["honestLimitation"] = json!(
                    "Loopback 127.0.0.1 Hermes instance requires desktop execution node online"
                );
            }
            ("ds-bot", _) => {
                target["honestLimitation"]=json!("Fixed channel/group transport lacks isolated delegation session; Noise_IK relay forbidden in cloud vault");
            }
            ("meta-muse", true) => {
                caller["honestLimitation"] =
                    json!("No verified generic external MCP client; user triggers via BotArk UI");
            }
            ("meta-muse", false) => {
                target["honestLimitation"]=json!("Electron session & Noise_XX credentials stay in desktop Zone 3; desktop node must be online");
            }
            ("gemini-web", true) => {
                target["honestLimitation"]=json!("No remote cancel RPC (local_wait_aborted); never silently route to T1 gemini API key");
            }
            ("gemini-web", false) => {
                target["honestLimitation"]=json!("Google browser partition & OSID stay in desktop Zone 3; never fallback to gemini API key");
            }
            ("hark", true) => {
                caller["honestLimitation"] =
                    json!("refusesRoomFrame=true; multi-agent [TOOL] prompt injection forbidden");
            }
            ("antigravity", true) => {
                target["honestLimitation"]=json!("Outbound attachments unsupported; needs_approval pauses run and deep-links to Antigravity Web");
            }
            ("today", _) => {
                target["honestLimitation"]=json!("Single sticky personal polling thread; auto background consult forbidden to protect main DM");
            }
            ("orca", _) => {
                target["honestLimitation"]=json!("Local CLI writes strictly to user Home Chat with no isolated session; auto background consult forbidden");
            }
            _ => {}
        }
    }
    crate::models::ClosedPlatformCollabCapability {
        provider_id: id,
        tier,
        caller_support: caller,
        target_support: target,
        ui_badge_mode: if auto {
            "auto_background_collab"
        } else if local && !manual {
            "requires_local_node_online"
        } else {
            "manual_bridge_or_deeplink"
        },
    }
}

pub fn require_isolation(id: &str) -> crate::error::HubResult<()> {
    if no_isolated_session(id) {
        return Err(crate::error::HubError::new(
            "TARGET_NO_ISOLATED_SESSION",
            "Target lacks isolated sessions",
            http::StatusCode::FORBIDDEN,
        ));
    }
    Ok(())
}

/// Node-aware capability projection (`RHEA-731` §3.2): keeps `capability()` default-deny
/// compatible with `rhea-689-closed-platform-test-vectors.json`, and dynamically reflects
/// explicit `relayMediaCapabilities` when an online Local Relay node authorizes media.
pub fn capability_with_node_media<'a>(
    id: &'a str,
    tier: &'a str,
    locality: &str,
    ready: bool,
    isolated: bool,
    node: Option<&crate::models::HubExecutionNodeStatus>,
    target_route_key: Option<&str>,
) -> crate::models::ClosedPlatformCollabCapability<'a> {
    let mut cap = capability(id, tier, locality, ready, isolated);
    if locality == "desktop_local_node" && ready && !isolated && !no_isolated_session(id) {
        if let Some(n) = node {
            if let Some(ref media) = n.relay_media_capabilities {
                let (in_ok, in_mimes, out_ok, out_mimes) = match target_route_key
                    .and_then(|rk| media.per_bot_overrides.get(rk))
                {
                    Some(ov) => (
                        ov.supports_inbound_attachments,
                        ov.allowed_inbound_mimes.clone(),
                        ov.supports_outbound_artifacts,
                        ov.allowed_outbound_mimes.clone(),
                    ),
                    None => (
                        media.supports_inbound_attachments,
                        media.allowed_inbound_mimes.clone(),
                        media.supports_outbound_artifacts,
                        media.allowed_outbound_mimes.clone(),
                    ),
                };
                cap.target_support["relayMediaAuthorized"] = serde_json::json!(in_ok);
                cap.target_support["allowedInboundMimes"] = serde_json::json!(in_mimes);
                cap.target_support["supportsOutboundArtifacts"] = serde_json::json!(out_ok);
                cap.target_support["allowedOutboundMimes"] = serde_json::json!(out_mimes);
                if id == "antigravity" && (in_ok || out_ok) {
                    cap.target_support["honestLimitation"] = serde_json::json!(
                        "Authorized node relayMediaCapabilities active (scoped one-time grant); needs_approval pauses run and deep-links to Antigravity Web"
                    );
                }
            }
        }
    }
    cap
}

/// Fail-closed Local Relay inbound media capability gate (`RHEA-731` §3.2).
/// Default-deny unless the execution node (or per-bot override) explicitly declares
/// `supportsInboundAttachments == true` and allows every attachment's MIME, size, and count.
pub fn evaluate_local_relay_media_capability(
    node: &crate::models::HubExecutionNodeStatus,
    target_route_key: &str,
    attachments: &[crate::models::CollabMediaRefSummary],
) -> crate::error::HubResult<()> {
    if attachments.is_empty() {
        return Ok(());
    }
    let Some(ref caps) = node.relay_media_capabilities else {
        return Err(crate::error::HubError::new(
            "RELAY_MEDIA_CAPABILITY_UNSUPPORTED",
            format!(
                "Local Relay node {} has not declared authorized relayMediaCapabilities for {}",
                node.node_id, target_route_key
            ),
            http::StatusCode::UNSUPPORTED_MEDIA_TYPE,
        ));
    };
    let (supported, allowed_mimes, max_bytes, max_files): (bool, &[String], usize, usize) =
        if let Some(ov) = caps.per_bot_overrides.get(target_route_key) {
            (
                ov.supports_inbound_attachments,
                ov.allowed_inbound_mimes.as_slice(),
                ov.max_inbound_bytes_per_file
                    .unwrap_or(caps.max_inbound_bytes_per_file),
                ov.max_inbound_files_per_run
                    .unwrap_or(caps.max_inbound_files_per_run),
            )
        } else {
            (
                caps.supports_inbound_attachments,
                caps.allowed_inbound_mimes.as_slice(),
                caps.max_inbound_bytes_per_file,
                caps.max_inbound_files_per_run,
            )
        };
    if !supported {
        return Err(crate::error::HubError::new(
            "RELAY_MEDIA_CAPABILITY_UNSUPPORTED",
            format!(
                "Local Relay node {} does not authorize inbound attachments for {}",
                node.node_id, target_route_key
            ),
            http::StatusCode::UNSUPPORTED_MEDIA_TYPE,
        ));
    }
    if max_files == 0 || attachments.len() > max_files {
        return Err(crate::error::HubError::new(
            "RELAY_MEDIA_CAPABILITY_UNSUPPORTED",
            format!(
                "Local Relay node {} allows at most {} inbound attachments per run (requested {})",
                node.node_id,
                max_files,
                attachments.len()
            ),
            http::StatusCode::UNSUPPORTED_MEDIA_TYPE,
        ));
    }
    for att in attachments {
        let norm_mime = att
            .mime_type
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if max_bytes == 0 || att.size_bytes > max_bytes {
            return Err(crate::error::HubError::new(
                "RELAY_MEDIA_CAPABILITY_UNSUPPORTED",
                format!(
                    "Attachment \"{}\" ({} bytes) exceeds Local Relay node {} per-file limit ({} bytes)",
                    att.name, att.size_bytes, node.node_id, max_bytes
                ),
                http::StatusCode::UNSUPPORTED_MEDIA_TYPE,
            ));
        }
        let mime_ok = allowed_mimes
            .iter()
            .any(|m| m.trim().eq_ignore_ascii_case(&norm_mime));
        if !mime_ok {
            return Err(crate::error::HubError::new(
                "RELAY_MEDIA_CAPABILITY_UNSUPPORTED",
                format!(
                    "Local Relay node {} does not authorize inbound MIME type \"{}\" for {}",
                    node.node_id, norm_mime, target_route_key
                ),
                http::StatusCode::UNSUPPORTED_MEDIA_TYPE,
            ));
        }
    }
    Ok(())
}

/// Fail-closed Local Relay outbound generated artifact gate (`RHEA-731` §3.2 / §4).
/// Rejects any returned artifact unless the node explicitly declares `supportsOutboundArtifacts == true`
/// and allows the MIME, count, and size.
pub fn evaluate_local_relay_outbound_artifact_capability(
    node: &crate::models::HubExecutionNodeStatus,
    target_route_key: &str,
    artifacts: &[(String, usize)],
) -> crate::error::HubResult<()> {
    if artifacts.is_empty() {
        return Ok(());
    }
    let Some(ref caps) = node.relay_media_capabilities else {
        return Err(crate::error::HubError::new(
            "RELAY_OUTBOUND_ARTIFACT_FORBIDDEN",
            format!(
                "Local Relay node {} is not authorized to return outbound artifacts for {}",
                node.node_id, target_route_key
            ),
            http::StatusCode::FORBIDDEN,
        ));
    };
    let (supported, allowed_mimes, max_bytes, max_count): (bool, &[String], usize, usize) =
        if let Some(ov) = caps.per_bot_overrides.get(target_route_key) {
            (
                ov.supports_outbound_artifacts,
                ov.allowed_outbound_mimes.as_slice(),
                ov.max_outbound_bytes_per_file
                    .unwrap_or(caps.max_outbound_bytes_per_file),
                ov.max_outbound_artifacts_per_run
                    .unwrap_or(caps.max_outbound_artifacts_per_run),
            )
        } else {
            (
                caps.supports_outbound_artifacts,
                caps.allowed_outbound_mimes.as_slice(),
                caps.max_outbound_bytes_per_file,
                caps.max_outbound_artifacts_per_run,
            )
        };
    if !supported {
        return Err(crate::error::HubError::new(
            "RELAY_OUTBOUND_ARTIFACT_FORBIDDEN",
            format!(
                "Local Relay node {} has not authorized outbound artifacts for {}",
                node.node_id, target_route_key
            ),
            http::StatusCode::FORBIDDEN,
        ));
    }
    if max_count == 0 || artifacts.len() > max_count {
        return Err(crate::error::HubError::new(
            "RELAY_OUTBOUND_ARTIFACT_FORBIDDEN",
            format!(
                "Local Relay node {} exceeds authorized outbound artifact count (max {}, got {})",
                node.node_id,
                max_count,
                artifacts.len()
            ),
            http::StatusCode::FORBIDDEN,
        ));
    }
    for (mime, size_bytes) in artifacts {
        let norm_mime = mime
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if max_bytes == 0 || *size_bytes > max_bytes {
            return Err(crate::error::HubError::new(
                "RELAY_OUTBOUND_ARTIFACT_FORBIDDEN",
                format!(
                    "Outbound artifact exceeds Local Relay node {} per-file limit ({} bytes)",
                    node.node_id, max_bytes
                ),
                http::StatusCode::FORBIDDEN,
            ));
        }
        let mime_ok = allowed_mimes
            .iter()
            .any(|m| m.trim().eq_ignore_ascii_case(&norm_mime));
        if !mime_ok {
            return Err(crate::error::HubError::new(
                "RELAY_OUTBOUND_ARTIFACT_FORBIDDEN",
                format!(
                    "Local Relay node {} is not authorized to return outbound MIME type \"{}\"",
                    node.node_id, norm_mime
                ),
                http::StatusCode::FORBIDDEN,
            ));
        }
    }
    Ok(())
}

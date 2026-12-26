//! Trust Zone 2B 14-platform Cloud Connector Catalog, Encrypted Vault & Runtime
//! (aligned with `cloudConnectorVault.ts` & `cloudConnectorRuntime.ts`).

use crate::crypto::{
    build_connector_aad, decode_master_key, derive_tz2b_vault_key_base64url, now_ms, random_hex,
    seal_record_secret, sha256_hex, unseal_record_secret,
};
use crate::error::{HubError, HubResult};
use crate::models::{
    BotRouteTuple, CloudConnectorNonSecretConfig, CloudConnectorPublicView,
    CloudConnectorSecretPayload, RequestContext, StoredConnectorRecord, VaultSnapshotFile,
};
use crate::security::{is_valid_connector_id, validate_connector_endpoint_url};
use http::StatusCode;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::OnceLock;
use std::time::Duration;
use zeroize::Zeroizing;

pub const GEMINI_BASE_URL: &str = "https://generativelanguage.googleapis.com";
pub const GEMINI_MODEL: &str = "gemini-2.5-flash";
pub const QWEN_MODEL: &str = "qwen-plus";
pub const QWEN_CHAT_URL: &str =
    "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions";
pub const QWEN_INTL_CHAT_URL: &str =
    "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions";
pub const DOUBAO_MODEL: &str = "doubao-seed-2-2-turbo-261215";
pub const DOUBAO_CHAT_URL: &str = "https://ark.cn-beijing.volces.com/api/v3/chat/completions";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorEnrollmentFieldSpec {
    pub name: String,
    pub label: String,
    #[serde(rename = "type")]
    pub field_type: String,
    pub required: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_value: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlatformConnectorCatalogEntry {
    pub provider_id: String,
    pub display_name: String,
    pub tier: String,
    pub auth_mode: String,
    pub default_locality: String,
    pub supported_localities: Vec<String>,
    pub can_enroll_in_hub: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hub_reject_reason: Option<String>,
    pub web_standalone_capable: bool,
    pub requires_desktop_node: bool,
    pub supports_streaming: bool,
    pub supports_cancellation: bool,
    pub isolated_delegation: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub native_web_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub login_url: Option<String>,
    pub enrollment_fields: Vec<ConnectorEnrollmentFieldSpec>,
    pub notes: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct EnrollConnectorInput {
    pub connector_id: Option<String>,
    pub provider_id: String,
    pub account_id: Option<String>,
    pub bot_id: Option<String>,
    pub alias: Option<String>,
    pub display_name: Option<String>,
    pub locality: Option<String>,
    pub binding: Option<String>,
    pub idempotency_key: Option<String>,
    pub secret: Option<Value>,
    pub config: Option<Value>,
    pub api_key: Option<String>,
    pub token: Option<String>,
    pub gateway_url: Option<String>,
    pub base_url: Option<String>,
    pub region: Option<String>,
    pub model: Option<String>,
    pub transport_mode: Option<String>,
    pub agent_id: Option<String>,
    pub system_instruction: Option<String>,
    pub temperature: Option<f64>,
    pub enable_search_grounding: Option<bool>,
    pub show_thinking: Option<bool>,
    pub loopback_endpoint_override: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConnectorTestResult {
    pub ok: bool,
    pub connector: CloudConnectorPublicView,
    pub latency_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_count: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorRunChunk {
    pub request_id: String,
    pub chunk_id: String,
    pub sequence: usize,
    pub text: String,
    pub owner_id: String,
    pub tenant_id: String,
    pub conversation_id: String,
}

pub fn list_connector_catalog() -> &'static [PlatformConnectorCatalogEntry] {
    static CATALOG: OnceLock<Vec<PlatformConnectorCatalogEntry>> = OnceLock::new();
    CATALOG.get_or_init(|| {
        let field = |name: &str,
                     label: &str,
                     ft: &str,
                     required: bool,
                     options: Option<Vec<&str>>,
                     default_value: Option<Value>| ConnectorEnrollmentFieldSpec {
            name: name.to_string(),
            label: label.to_string(),
            field_type: ft.to_string(),
            required,
            options: options.map(|v| v.into_iter().map(String::from).collect()),
            default_value,
        };
        vec![
            PlatformConnectorCatalogEntry {
                provider_id: "antigravity".into(),
                display_name: "Antigravity".into(),
                tier: "T4".into(),
                auth_mode: "browser-session".into(),
                default_locality: "desktop_local_node".into(),
                supported_localities: vec!["desktop_local_node".into()],
                can_enroll_in_hub: false,
                hub_reject_reason: Some("LOCAL_NODE_ONLY".into()),
                web_standalone_capable: false,
                requires_desktop_node: true,
                supports_streaming: true,
                supports_cancellation: true,
                isolated_delegation: "fresh-session".into(),
                native_web_url: Some("https://antigravity.google.com".into()),
                login_url: Some("https://antigravity.google.com".into()),
                enrollment_fields: vec![],
                notes: "Google 登录窗口与持久 Electron 分区严格保留在桌面执行节点（Zone 3）。".into(),
            },
            PlatformConnectorCatalogEntry {
                provider_id: "meta-muse".into(),
                display_name: "Meta Muse".into(),
                tier: "T4".into(),
                auth_mode: "browser-session".into(),
                default_locality: "desktop_local_node".into(),
                supported_localities: vec!["desktop_local_node".into()],
                can_enroll_in_hub: false,
                hub_reject_reason: Some("LOCAL_NODE_ONLY".into()),
                web_standalone_capable: false,
                requires_desktop_node: true,
                supports_streaming: true,
                supports_cancellation: true,
                isolated_delegation: "fresh-session".into(),
                native_web_url: Some("https://muse.ai".into()),
                login_url: None,
                enrollment_fields: vec![],
                notes: "Electron Session 与 Noise_XX 网关凭据仅留桌面执行节点，禁止上传 Cookie 或 notary。".into(),
            },
            PlatformConnectorCatalogEntry {
                provider_id: "grok".into(),
                display_name: "Grok Bot".into(),
                tier: "T2".into(),
                auth_mode: "oauth-pkce".into(),
                default_locality: "desktop_local_node".into(),
                supported_localities: vec!["desktop_local_node".into()],
                can_enroll_in_hub: false,
                hub_reject_reason: Some("OFFICIAL_OAUTH_PENDING".into()),
                web_standalone_capable: false,
                requires_desktop_node: true,
                supports_streaming: true,
                supports_cancellation: true,
                isolated_delegation: "fresh-session".into(),
                native_web_url: Some("https://x.ai/bot".into()),
                login_url: Some("https://authenticator.cursor.sh".into()),
                enrollment_fields: vec![],
                notes: "本阶段待官方服务端 OAuth 回调合规核准；当前通过已授权桌面执行节点提供能力。".into(),
            },
            PlatformConnectorCatalogEntry {
                provider_id: "dot".into(),
                display_name: "Dot".into(),
                tier: "T2".into(),
                auth_mode: "hybrid-oauth-or-browser".into(),
                default_locality: "desktop_local_node".into(),
                supported_localities: vec!["desktop_local_node".into()],
                can_enroll_in_hub: false,
                hub_reject_reason: Some("OFFICIAL_OAUTH_PENDING".into()),
                web_standalone_capable: false,
                requires_desktop_node: true,
                supports_streaming: true,
                supports_cancellation: true,
                isolated_delegation: "none".into(),
                native_web_url: Some("https://chatgpt.com/dots".into()),
                login_url: Some("https://chatgpt.com/dots".into()),
                enrollment_fields: vec![],
                notes: "本阶段待官方服务端 OAuth 回调合规核准；桌面分区/手工 Token 仅留桌面执行节点。".into(),
            },
            PlatformConnectorCatalogEntry {
                provider_id: "hark".into(),
                display_name: "Hark".into(),
                tier: "T4".into(),
                auth_mode: "browser-session".into(),
                default_locality: "desktop_local_node".into(),
                supported_localities: vec!["desktop_local_node".into()],
                can_enroll_in_hub: false,
                hub_reject_reason: Some("LOCAL_NODE_ONLY".into()),
                web_standalone_capable: false,
                requires_desktop_node: true,
                supports_streaming: true,
                supports_cancellation: true,
                isolated_delegation: "fresh-session".into(),
                native_web_url: Some("https://app.hark.com".into()),
                login_url: Some("https://app.hark.com/login".into()),
                enrollment_fields: vec![],
                notes: "依赖本机 Google 登录分区与 Cookie 探测，仅通过桌面执行节点运行。".into(),
            },
            PlatformConnectorCatalogEntry {
                provider_id: "gemini".into(),
                display_name: "Google Gemini (API Key)".into(),
                tier: "T1".into(),
                auth_mode: "api-key".into(),
                default_locality: "hub_cloud_connector".into(),
                supported_localities: vec!["hub_cloud_connector".into(), "desktop_local_node".into()],
                can_enroll_in_hub: true,
                hub_reject_reason: None,
                web_standalone_capable: true,
                requires_desktop_node: false,
                supports_streaming: true,
                supports_cancellation: true,
                isolated_delegation: "ephemeral-stateless".into(),
                native_web_url: Some("https://gemini.google.com/app".into()),
                login_url: Some("https://aistudio.google.com/apikey".into()),
                enrollment_fields: vec![
                    field("apiKey", "Gemini API Key", "secret", true, None, None),
                    field("model", "Model", "text", false, None, Some(json!(GEMINI_MODEL))),
                    field("baseUrl", "API Base URL", "url", false, None, Some(json!(GEMINI_BASE_URL))),
                    field("systemInstruction", "System Instruction", "text", false, None, None),
                    field("temperature", "Temperature", "number", false, None, None),
                    field("enableSearchGrounding", "Google Search Grounding", "boolean", false, None, Some(json!(false))),
                    field("showThinking", "Show Thinking", "boolean", false, None, Some(json!(false))),
                ],
                notes: "支持用户在 Hub 侧主动录入本人 Gemini API Key（Trust Zone 2B 加密托管），PC 关机可独立对话与委派。".into(),
            },
            PlatformConnectorCatalogEntry {
                provider_id: "qwen".into(),
                display_name: "Qwen (API Key)".into(),
                tier: "T1".into(),
                auth_mode: "api-key".into(),
                default_locality: "hub_cloud_connector".into(),
                supported_localities: vec!["hub_cloud_connector".into(), "desktop_local_node".into()],
                can_enroll_in_hub: true,
                hub_reject_reason: None,
                web_standalone_capable: true,
                requires_desktop_node: false,
                supports_streaming: true,
                supports_cancellation: true,
                isolated_delegation: "ephemeral-stateless".into(),
                native_web_url: Some("https://dashscope.console.aliyun.com".into()),
                login_url: Some("https://dashscope.console.aliyun.com/apiKey".into()),
                enrollment_fields: vec![
                    field("apiKey", "DashScope API Key", "secret", true, None, None),
                    field("region", "Region", "select", false, Some(vec!["cn", "intl"]), Some(json!("cn"))),
                    field("model", "Model", "text", false, None, Some(json!(QWEN_MODEL))),
                    field("systemInstruction", "System Instruction", "text", false, None, None),
                    field("temperature", "Temperature", "number", false, None, None),
                ],
                notes: "支持用户在 Hub 侧选择 cn/intl 区域并主动录入 DashScope API Key，锁定官方域名，PC 关机可用。".into(),
            },
            PlatformConnectorCatalogEntry {
                provider_id: "doubao".into(),
                display_name: "Doubao (API Key)".into(),
                tier: "T1".into(),
                auth_mode: "api-key".into(),
                default_locality: "hub_cloud_connector".into(),
                supported_localities: vec!["hub_cloud_connector".into(), "desktop_local_node".into()],
                can_enroll_in_hub: true,
                hub_reject_reason: None,
                web_standalone_capable: true,
                requires_desktop_node: false,
                supports_streaming: true,
                supports_cancellation: true,
                isolated_delegation: "ephemeral-stateless".into(),
                native_web_url: Some("https://ark.volcengine.com".into()),
                login_url: Some("https://ark.volcengine.com/region:cn-beijing/apikey".into()),
                enrollment_fields: vec![
                    field("apiKey", "Volcengine Ark API Key", "secret", true, None, None),
                    field("model", "Model ID", "text", false, None, Some(json!(DOUBAO_MODEL))),
                    field("systemInstruction", "System Instruction", "text", false, None, None),
                    field("temperature", "Temperature", "number", false, None, None),
                ],
                notes: "支持用户在 Hub 侧主动录入火山方舟 API Key，锁定官方 Ark 域名，需先在方舟控制台开通模型。".into(),
            },
            PlatformConnectorCatalogEntry {
                provider_id: "gemini-web".into(),
                display_name: "Gemini Web (网页版)".into(),
                tier: "T4".into(),
                auth_mode: "browser-session".into(),
                default_locality: "desktop_local_node".into(),
                supported_localities: vec!["desktop_local_node".into()],
                can_enroll_in_hub: false,
                hub_reject_reason: Some("LOCAL_NODE_ONLY".into()),
                web_standalone_capable: false,
                requires_desktop_node: true,
                supports_streaming: true,
                supports_cancellation: true,
                isolated_delegation: "fresh-session".into(),
                native_web_url: Some("https://gemini.google.com/app".into()),
                login_url: Some("https://gemini.google.com/app".into()),
                enrollment_fields: vec![],
                notes: "依赖本机 Google 网页分区 Cookie（含 OSID），仅桌面执行节点可用，严禁映射到 gemini API Key。".into(),
            },
            PlatformConnectorCatalogEntry {
                provider_id: "hermes".into(),
                display_name: "Hermes".into(),
                tier: "T3".into(),
                auth_mode: "local-gateway-token".into(),
                default_locality: "hub_private_gateway".into(),
                supported_localities: vec!["hub_private_gateway".into(), "desktop_local_node".into()],
                can_enroll_in_hub: true,
                hub_reject_reason: None,
                web_standalone_capable: true,
                requires_desktop_node: false,
                supports_streaming: true,
                supports_cancellation: true,
                isolated_delegation: "fresh-session".into(),
                native_web_url: None,
                login_url: None,
                enrollment_fields: vec![
                    field("gatewayUrl", "Private Gateway URL", "url", true, None, None),
                    field("token", "Gateway Bearer Token", "secret", true, None, None),
                    field("model", "Model (optional)", "text", false, None, None),
                ],
                notes: "独立部署且 Hub 可达的 Hermes 私网网关可在 Hub 独立授权接入；仅运行于个人电脑回环时仍归桌面执行节点。".into(),
            },
            PlatformConnectorCatalogEntry {
                provider_id: "cue".into(),
                display_name: "Cue".into(),
                tier: "T2".into(),
                auth_mode: "hybrid-apikey-or-browser".into(),
                default_locality: "desktop_local_node".into(),
                supported_localities: vec!["desktop_local_node".into()],
                can_enroll_in_hub: false,
                hub_reject_reason: Some("OFFICIAL_OAUTH_PENDING".into()),
                web_standalone_capable: false,
                requires_desktop_node: true,
                supports_streaming: true,
                supports_cancellation: true,
                isolated_delegation: "none".into(),
                native_web_url: Some("https://cue.im/".into()),
                login_url: Some("https://cue.im/login".into()),
                enrollment_fields: vec![],
                notes: "本阶段待 Manus OpenAPI / OAuth 合规核准；窗口、子进程 handoff 与浏览器会话仅留桌面执行节点。".into(),
            },
            PlatformConnectorCatalogEntry {
                provider_id: "ds-bot".into(),
                display_name: "DS Bot".into(),
                tier: "T3".into(),
                auth_mode: "local-gateway-token".into(),
                default_locality: "hub_private_gateway".into(),
                supported_localities: vec!["hub_private_gateway".into(), "desktop_local_node".into()],
                can_enroll_in_hub: true,
                hub_reject_reason: None,
                web_standalone_capable: true,
                requires_desktop_node: false,
                supports_streaming: true,
                supports_cancellation: true,
                isolated_delegation: "none".into(),
                native_web_url: None,
                login_url: None,
                enrollment_fields: vec![
                    field("gatewayUrl", "Private Gateway URL", "url", true, None, None),
                    field("token", "Gateway Token", "secret", true, None, None),
                    field("transportMode", "Transport", "select", false, Some(vec!["channel", "mcp"]), Some(json!("channel"))),
                    field("agentId", "Target Agent ID", "text", false, None, None),
                ],
                notes: "仅独立部署的私网 channel/mcp 网关允许在 Hub 绑定；依赖配对主机的 Noise relay 模式严禁作云托管。".into(),
            },
            PlatformConnectorCatalogEntry {
                provider_id: "today".into(),
                display_name: "Today".into(),
                tier: "T4".into(),
                auth_mode: "desktop-credential-import".into(),
                default_locality: "desktop_local_node".into(),
                supported_localities: vec!["desktop_local_node".into()],
                can_enroll_in_hub: false,
                hub_reject_reason: Some("LOCAL_NODE_ONLY".into()),
                web_standalone_capable: false,
                requires_desktop_node: true,
                supports_streaming: false,
                supports_cancellation: true,
                isolated_delegation: "none".into(),
                native_web_url: Some("https://today.ai".into()),
                login_url: None,
                enrollment_fields: vec![],
                notes: "桌面本机凭据文件与粘性个人轮询线程严格保留在桌面执行节点，禁止上传凭据。".into(),
            },
            PlatformConnectorCatalogEntry {
                provider_id: "orca".into(),
                display_name: "Orca".into(),
                tier: "T4".into(),
                auth_mode: "local-cli".into(),
                default_locality: "desktop_local_node".into(),
                supported_localities: vec!["desktop_local_node".into()],
                can_enroll_in_hub: false,
                hub_reject_reason: Some("LOCAL_NODE_ONLY".into()),
                web_standalone_capable: false,
                requires_desktop_node: true,
                supports_streaming: false,
                supports_cancellation: true,
                isolated_delegation: "none".into(),
                native_web_url: Some("https://orca.dev/docs/bots".into()),
                login_url: None,
                enrollment_fields: vec![],
                notes: "依赖本机 `orca` CLI（execFile）与本机运行时认证，仅通过桌面执行节点调用。".into(),
            },
        ]
    })
}

pub fn get_catalog_entry(provider_id: &str) -> Option<&'static PlatformConnectorCatalogEntry> {
    list_connector_catalog()
        .iter()
        .find(|e| e.provider_id == provider_id)
}

pub fn default_capabilities_for_provider(provider_id: &str) -> Vec<String> {
    let mut tags = vec!["writing".to_string()];
    if let Some(cat) = get_catalog_entry(provider_id) {
        if cat.isolated_delegation != "none" {
            tags.push("analysis".to_string());
        }
    }
    if matches!(provider_id, "gemini" | "qwen" | "doubao") {
        tags.push("search".to_string());
        tags.push("reasoning".to_string());
    }
    if matches!(provider_id, "hermes" | "ds-bot") {
        tags.push("coding".to_string());
        tags.push("execution".to_string());
    }
    tags
}

pub fn autonomous_tool_calling_mode(provider_id: &str) -> (&'static str, &'static str) {
    match provider_id {
        "grok" => (
            "mcp_native",
            "Grok Bot supports Custom MCP client configuration and Connect-RPC tool calls.",
        ),
        "dot" => (
            "mcp_native",
            "Codex / ChatGPT & Dot Developer Mode support standard Streamable HTTP MCP connectors.",
        ),
        "hermes" => (
            "mcp_native",
            "Hermes supports mcp_servers and can autonomously invoke authorized botark.friends.* MCP tools.",
        ),
        "gemini" => (
            "native_function_calling",
            "Google Gemini REST API supports native functionDeclarations / functionCall / functionResponse loops.",
        ),
        "qwen" => (
            "native_function_calling",
            "Alibaba DashScope Qwen OpenAI-compatible API supports native tools / tool_calls loops.",
        ),
        "doubao" => (
            "native_function_calling",
            "Volcengine Ark Doubao OpenAI-compatible API supports native tools / tool_calls loops.",
        ),
        _ => (
            "unsupported",
            "Platform does not expose an authorized autonomous tool-calling surface; use manual trigger or native session.",
        ),
    }
}

fn validate_secret_material(raw: Option<&str>, label: &str) -> HubResult<String> {
    static ASCII_RE: OnceLock<Regex> = OnceLock::new();
    static BLOCKED: OnceLock<Vec<Regex>> = OnceLock::new();
    let ascii = ASCII_RE.get_or_init(|| Regex::new(r"^[!-~]{6,512}$").unwrap());
    let blocked = BLOCKED.get_or_init(|| {
        vec![
            Regex::new(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----").unwrap(),
            Regex::new(r"(?i)\b(?:SAPISID|__Secure-1PSID|__Secure-3PSID|SIDCC|OSID)=[^\s;]{4,}")
                .unwrap(),
            Regex::new(r"\binternal\.[a-zA-Z0-9._:-]{3,}\b").unwrap(),
        ]
    });

    let trimmed = raw.unwrap_or("").trim();
    if !ascii.is_match(trimmed) {
        return Err(HubError::invalid_input(format!(
            "{} must be 6–512 printable ASCII characters without whitespace",
            label
        )));
    }
    for pat in blocked {
        if pat.is_match(trimmed) {
            return Err(HubError::new(
                "FORBIDDEN",
                format!(
                    "{} rejected: desktop cookies, PEM keys, and local vault blobs are prohibited",
                    label
                ),
                StatusCode::UNPROCESSABLE_ENTITY,
            ));
        }
    }
    Ok(trimmed.to_string())
}

fn is_valid_model_name(model: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"^[\w.-]+$").unwrap());
    re.is_match(model) && model != "." && model != ".."
}

pub struct ConnectorVaultState {
    pub hub_id: String,
    pub vault_master_key: Zeroizing<[u8; 32]>,
    pub allow_loopback_endpoints: bool,
    pub records: HashMap<String, StoredConnectorRecord>,
}

impl ConnectorVaultState {
    pub fn new(
        hub_id: String,
        hub_master_key_b64url: &str,
        allow_loopback_endpoints: bool,
        snapshot: Option<VaultSnapshotFile>,
    ) -> HubResult<Self> {
        let derived_b64 = derive_tz2b_vault_key_base64url(hub_master_key_b64url, &hub_id)?;
        let vault_master_key = decode_master_key(&derived_b64)?;
        let mut records = HashMap::new();
        if let Some(snap) = snapshot {
            for r in snap.records {
                records.insert(r.connector_id.clone(), r);
            }
        }
        Ok(Self {
            hub_id,
            vault_master_key,
            allow_loopback_endpoints,
            records,
        })
    }

    pub fn to_snapshot(&self) -> VaultSnapshotFile {
        VaultSnapshotFile {
            schema_version: 1,
            hub_id: self.hub_id.clone(),
            records: self.records.values().cloned().collect(),
        }
    }

    pub fn compute_state(rec: &StoredConnectorRecord) -> &'static str {
        if rec.revoked || rec.sealed_secret.is_none() || !rec.approved {
            return "unsupported";
        }
        match rec.locality.as_str() {
            "desktop_local_node" => "desktop_offline",
            "hub_private_gateway" => {
                if rec.endpoint_online {
                    "ready"
                } else {
                    "gateway_offline"
                }
            }
            "hub_cloud_connector" => {
                if rec.endpoint_online {
                    "ready"
                } else {
                    "cloud_offline"
                }
            }
            _ => "unsupported",
        }
    }

    pub fn to_public_view(rec: &StoredConnectorRecord) -> CloudConnectorPublicView {
        let mut public_cfg = rec.config.clone();
        public_cfg.loopback_endpoint_override = None;
        CloudConnectorPublicView {
            id: rec.connector_id.clone(),
            connector_id: rec.connector_id.clone(),
            hub_id: rec.hub_id.clone(),
            tenant_id: rec.tenant_id.clone(),
            owner_id: rec.owner_id.clone(),
            provider_id: rec.provider_id.clone(),
            account_id: rec.account_id.clone(),
            bot_id: rec.bot_id.clone(),
            alias: rec.alias.clone(),
            tier: rec.tier.clone(),
            locality: rec.locality.clone(),
            binding: rec.binding.clone(),
            approved: rec.approved,
            revoked: rec.revoked,
            revoked_at_ms: rec.revoked_at_ms,
            key_version: rec.key_version,
            key_fingerprint: rec.key_fingerprint.clone(),
            has_credential: !rec.revoked && rec.sealed_secret.is_some(),
            config: public_cfg,
            state: Self::compute_state(rec).to_string(),
            last_tested_at_ms: rec.last_tested_at_ms,
            last_test_status: rec
                .last_test_status
                .clone()
                .unwrap_or_else(|| "untested".to_string()),
            last_test_error_code: rec.last_test_error_code.clone(),
            created_at_ms: rec.created_at_ms,
            updated_at_ms: rec.updated_at_ms,
        }
    }

    pub fn enroll(
        &mut self,
        ctx: &RequestContext,
        input: &EnrollConnectorInput,
    ) -> HubResult<CloudConnectorPublicView> {
        let provider = input.provider_id.trim();
        let catalog = get_catalog_entry(provider).ok_or_else(|| {
            HubError::invalid_input(format!("Unsupported platform providerId: {}", provider))
        })?;

        if !catalog.can_enroll_in_hub {
            let reason = catalog
                .hub_reject_reason
                .as_deref()
                .unwrap_or("LOCAL_NODE_ONLY");
            let msg = if catalog.tier == "T2" {
                format!(
                    "Platform \"{}\" ({}) is restricted to authorized desktop execution nodes pending official server OAuth approval ({}).",
                    catalog.provider_id, catalog.tier, reason
                )
            } else {
                format!(
                    "Platform \"{}\" ({}) is strictly local-node-only; Hub cloud secret enrollment is prohibited.",
                    catalog.provider_id, catalog.tier
                )
            };
            let mut details = json!({
                "providerId": catalog.provider_id,
                "tier": catalog.tier,
                "reason": reason
            });
            if let Some(ref url) = catalog.native_web_url {
                details["nativeWebUrl"] = json!(url);
            }
            return Err(HubError::with_details(
                "LOCAL_NODE_ONLY",
                msg,
                StatusCode::FORBIDDEN,
                details,
            ));
        }

        let account_id = input
            .account_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&ctx.account_id);
        if !is_valid_connector_id(account_id) {
            return Err(HubError::invalid_input("Invalid accountId"));
        }
        if account_id != ctx.account_id {
            return Err(HubError::forbidden(
                "Cannot enroll a connector under a different accountId than the authenticated session",
            ));
        }

        let connector_id = match input.connector_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(id) => {
                if !is_valid_connector_id(id) {
                    return Err(HubError::invalid_input("Invalid connectorId"));
                }
                id.to_string()
            }
            None => format!(
                "conn_{}_{}",
                catalog.provider_id.replace('-', "_"),
                random_hex(6)
            ),
        };

        if self.records.contains_key(&connector_id) {
            return Err(HubError::conflict(
                "CONFLICT",
                format!(
                    "Connector ID \"{}\" already exists; overwriting active or revoked IDs is forbidden",
                    connector_id
                ),
            ));
        }

        // Reject sensitive fields placed accidentally inside `config`
        if let Some(Value::Object(cfg_map)) = &input.config {
            if cfg_map.contains_key("apiKey") || cfg_map.contains_key("token") {
                return Err(HubError::invalid_input(
                    "Sensitive credentials (apiKey/token) must be placed in `secret`, never inside `config`",
                ));
            }
        }

        let secret_obj = input.secret.as_ref().and_then(|v| v.as_object());
        let config_obj = input.config.as_ref().and_then(|v| v.as_object());

        let str_from = |obj: Option<&serde_json::Map<String, Value>>, key: &str| -> Option<String> {
            obj.and_then(|m| m.get(key))
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
        };

        let resolved_api_key = str_from(secret_obj, "apiKey").or_else(|| input.api_key.clone());
        let resolved_token = str_from(secret_obj, "token").or_else(|| input.token.clone());
        let resolved_base_url = str_from(config_obj, "baseUrl").or_else(|| input.base_url.clone());
        let resolved_gateway_url = str_from(config_obj, "gatewayUrl")
            .or_else(|| str_from(config_obj, "endpointUrl"))
            .or_else(|| input.gateway_url.clone());
        let resolved_region = str_from(config_obj, "region").or_else(|| input.region.clone());
        let resolved_model = str_from(config_obj, "model").or_else(|| input.model.clone());
        let resolved_transport =
            str_from(config_obj, "transportMode").or_else(|| input.transport_mode.clone());
        let resolved_agent_id = str_from(config_obj, "agentId").or_else(|| input.agent_id.clone());
        let resolved_sys_instr =
            str_from(config_obj, "systemInstruction").or_else(|| input.system_instruction.clone());
        let resolved_temp = config_obj
            .and_then(|m| m.get("temperature"))
            .and_then(|v| v.as_f64())
            .or(input.temperature);
        let resolved_grounding = config_obj
            .and_then(|m| m.get("enableSearchGrounding"))
            .and_then(|v| v.as_bool())
            .or(input.enable_search_grounding);
        let resolved_thinking = config_obj
            .and_then(|m| m.get("showThinking"))
            .and_then(|v| v.as_bool())
            .or(input.show_thinking);
        let resolved_loopback_override = str_from(config_obj, "loopbackEndpointOverride")
            .or_else(|| input.loopback_endpoint_override.clone());

        if resolved_loopback_override
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .is_some()
            && !self.allow_loopback_endpoints
        {
            return Err(HubError::new(
                "UNSAFE_ENDPOINT",
                "loopbackEndpointOverride is forbidden when loopback endpoints are disabled",
                StatusCode::BAD_REQUEST,
            ));
        }

        let bot_id = match input.bot_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(id) => {
                if !is_valid_connector_id(id) {
                    return Err(HubError::invalid_input("Invalid botId"));
                }
                id.to_string()
            }
            None => format!(
                "bot_{}_{}",
                catalog.provider_id.replace('-', "_"),
                random_hex(4)
            ),
        };

        let alias_raw = input
            .alias
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                input
                    .display_name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })
            .map(|s| s.to_string())
            .unwrap_or_else(|| format!("{} ({})", catalog.display_name, bot_id));
        let alias: String = alias_raw.chars().take(80).collect();

        let mut config = CloudConnectorNonSecretConfig::default();
        let (locality, binding, secret_payload, secret_for_fp) = if catalog.tier == "T1" {
            let api_key = validate_secret_material(
                resolved_api_key.as_deref(),
                &format!("{} apiKey", catalog.provider_id),
            )?;
            if let Some(t) = resolved_temp {
                if !t.is_finite() || !(0.0..=2.0).contains(&t) {
                    return Err(HubError::invalid_input("temperature must be between 0 and 2"));
                }
                config.temperature = Some(t);
            }
            if let Some(ref si) = resolved_sys_instr {
                if !si.trim().is_empty() {
                    config.system_instruction = Some(si.trim().chars().take(8192).collect());
                }
            }

            match catalog.provider_id.as_str() {
                "gemini" => {
                    let raw_base = resolved_base_url
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or(GEMINI_BASE_URL);
                    let validated = validate_connector_endpoint_url(
                        raw_base,
                        self.allow_loopback_endpoints,
                        "Gemini baseUrl",
                    )?;
                    config.base_url = Some(validated.trim_end_matches("/v1beta").to_string());
                    let model = resolved_model
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or(GEMINI_MODEL);
                    if !is_valid_model_name(model) {
                        return Err(HubError::invalid_input("Invalid Gemini model"));
                    }
                    config.model = Some(model.to_string());
                    config.enable_search_grounding = Some(resolved_grounding.unwrap_or(false));
                    config.show_thinking = Some(resolved_thinking.unwrap_or(false));
                }
                "qwen" => {
                    if resolved_base_url
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .is_some()
                    {
                        return Err(HubError::new(
                            "UNSAFE_ENDPOINT",
                            "Qwen pins official DashScope endpoints and does not accept arbitrary baseUrl",
                            StatusCode::BAD_REQUEST,
                        ));
                    }
                    let region = resolved_region
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("cn");
                    if region != "cn" && region != "intl" {
                        return Err(HubError::invalid_input("Qwen region must be cn or intl"));
                    }
                    config.region = Some(region.to_string());
                    let model = resolved_model
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or(QWEN_MODEL);
                    if !is_valid_model_name(model) {
                        return Err(HubError::invalid_input("Invalid Qwen model"));
                    }
                    config.model = Some(model.to_string());
                    if let Some(ov) = resolved_loopback_override
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        let v = validate_connector_endpoint_url(ov, true, "Qwen loopbackEndpointOverride")?;
                        config.loopback_endpoint_override = Some(v);
                    }
                }
                "doubao" => {
                    if resolved_base_url
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .is_some()
                    {
                        return Err(HubError::new(
                            "UNSAFE_ENDPOINT",
                            "Doubao pins the official Volcengine Ark endpoint and does not accept arbitrary baseUrl",
                            StatusCode::BAD_REQUEST,
                        ));
                    }
                    let model = resolved_model
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or(DOUBAO_MODEL);
                    if !is_valid_model_name(model) {
                        return Err(HubError::invalid_input("Invalid Doubao model"));
                    }
                    config.model = Some(model.to_string());
                    if let Some(ov) = resolved_loopback_override
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        let v = validate_connector_endpoint_url(ov, true, "Doubao loopbackEndpointOverride")?;
                        config.loopback_endpoint_override = Some(v);
                    }
                }
                _ => {}
            }

            (
                "hub_cloud_connector".to_string(),
                "server_key".to_string(),
                CloudConnectorSecretPayload {
                    api_key: Some(api_key.clone()),
                    token: None,
                },
                api_key,
            )
        } else {
            // T3 private gateway
            if catalog.provider_id == "ds-bot" {
                let tm = resolved_transport
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("channel")
                    .to_ascii_lowercase();
                if tm == "relay" {
                    return Err(HubError::with_details(
                        "LOCAL_NODE_ONLY",
                        "DS-Bot Noise relay depends on a paired desktop host and cannot be enrolled as a standalone Hub cloud connector.",
                        StatusCode::FORBIDDEN,
                        json!({
                            "providerId": "ds-bot",
                            "tier": "T3",
                            "reason": "RELAY_REQUIRES_DESKTOP_HOST"
                        }),
                    ));
                }
                if tm != "channel" && tm != "mcp" {
                    return Err(HubError::invalid_input(
                        "DS-Bot private gateway transportMode must be \"channel\" or \"mcp\"",
                    ));
                }
                config.transport_mode = Some(tm);
                if let Some(aid) = resolved_agent_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    config.agent_id = Some(aid.chars().take(128).collect());
                }
            }
            let gw = validate_connector_endpoint_url(
                resolved_gateway_url.as_deref().unwrap_or(""),
                self.allow_loopback_endpoints,
                &format!("{} gatewayUrl", catalog.provider_id),
            )?;
            config.gateway_url = Some(gw);
            if let Some(m) = resolved_model.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                config.model = Some(m.chars().take(128).collect());
            }
            let tok = validate_secret_material(
                resolved_token.as_deref().or(resolved_api_key.as_deref()),
                &format!("{} gateway token", catalog.provider_id),
            )?;
            (
                "hub_private_gateway".to_string(),
                "private_token".to_string(),
                CloudConnectorSecretPayload {
                    api_key: None,
                    token: Some(tok.clone()),
                },
                tok,
            )
        };

        let ts = now_ms();
        let aad = build_connector_aad(
            &ctx.tenant_id,
            &self.hub_id,
            &catalog.provider_id,
            account_id,
            &bot_id,
            &connector_id,
            1,
        );
        let secret_json = serde_json::to_string(&secret_payload)
            .map_err(|_| HubError::internal("Secret serialization failed"))?;
        let sealed = seal_record_secret(&secret_json, &self.vault_master_key, &aad, 1)?;

        let rec = StoredConnectorRecord {
            connector_id: connector_id.clone(),
            hub_id: self.hub_id.clone(),
            tenant_id: ctx.tenant_id.clone(),
            owner_id: ctx.actor_id.clone(),
            provider_id: catalog.provider_id.clone(),
            account_id: account_id.to_string(),
            bot_id,
            alias,
            tier: catalog.tier.clone(),
            locality,
            binding,
            approved: true,
            revoked: false,
            revoked_at_ms: None,
            key_version: 1,
            revocation_version: 0,
            key_fingerprint: sha256_hex(&secret_for_fp)[..16].to_string(),
            config,
            sealed_secret: Some(sealed),
            last_tested_at_ms: None,
            last_test_status: Some("untested".to_string()),
            last_test_error_code: None,
            endpoint_online: true,
            created_at_ms: ts,
            updated_at_ms: ts,
        };
        let view = Self::to_public_view(&rec);
        self.records.insert(connector_id, rec);
        Ok(view)
    }

    pub fn list(&self, ctx: &RequestContext, include_revoked: bool) -> Vec<CloudConnectorPublicView> {
        let mut out: Vec<CloudConnectorPublicView> = self
            .records
            .values()
            .filter(|r| {
                r.tenant_id == ctx.tenant_id
                    && r.owner_id == ctx.actor_id
                    && r.account_id == ctx.account_id
                    && (include_revoked || !r.revoked)
            })
            .map(Self::to_public_view)
            .collect();
        out.sort_by(|a, b| b.created_at_ms.cmp(&a.created_at_ms));
        out
    }

    pub fn get(&self, ctx: &RequestContext, connector_id: &str) -> HubResult<CloudConnectorPublicView> {
        let rec = self
            .records
            .get(connector_id)
            .filter(|r| r.tenant_id == ctx.tenant_id)
            .ok_or_else(|| HubError::not_found("Connector not found"))?;
        if rec.owner_id != ctx.actor_id || rec.account_id != ctx.account_id {
            return Err(HubError::forbidden("Connector access denied"));
        }
        Ok(Self::to_public_view(rec))
    }

    pub fn revoke(
        &mut self,
        ctx: &RequestContext,
        connector_id: &str,
    ) -> HubResult<CloudConnectorPublicView> {
        let rec = self
            .records
            .get_mut(connector_id)
            .filter(|r| r.tenant_id == ctx.tenant_id)
            .ok_or_else(|| HubError::not_found("Connector not found"))?;
        if rec.owner_id != ctx.actor_id || rec.account_id != ctx.account_id {
            return Err(HubError::forbidden("Connector access denied"));
        }
        let ts = now_ms();
        rec.revoked = true;
        rec.revoked_at_ms = Some(ts);
        rec.revocation_version += 1;
        rec.sealed_secret = None; // Physical erasure of sealed secret blob
        rec.endpoint_online = false;
        rec.updated_at_ms = ts;
        Ok(Self::to_public_view(rec))
    }

    pub fn record_test_result(
        &mut self,
        ctx: &RequestContext,
        connector_id: &str,
        ok: bool,
        error_code: Option<String>,
    ) -> HubResult<CloudConnectorPublicView> {
        let rec = self
            .records
            .get_mut(connector_id)
            .filter(|r| r.tenant_id == ctx.tenant_id)
            .ok_or_else(|| HubError::not_found("Connector not found"))?;
        if rec.owner_id != ctx.actor_id || rec.account_id != ctx.account_id {
            return Err(HubError::forbidden("Connector access denied"));
        }
        let ts = now_ms();
        rec.last_tested_at_ms = Some(ts);
        rec.last_test_status = Some(if ok { "ok" } else { "failed" }.to_string());
        rec.last_test_error_code = if ok { None } else { error_code };
        rec.endpoint_online = ok;
        rec.updated_at_ms = ts;
        Ok(Self::to_public_view(rec))
    }

    pub fn find_active_by_route(
        &self,
        tenant_id: &str,
        route: &BotRouteTuple,
    ) -> Option<CloudConnectorPublicView> {
        self.records
            .values()
            .find(|r| {
                !r.revoked
                    && r.sealed_secret.is_some()
                    && r.tenant_id == tenant_id
                    && r.hub_id == route.hub_id
                    && r.provider_id == route.provider_id
                    && r.account_id == route.account_id
                    && r.bot_id == route.bot_id
            })
            .map(Self::to_public_view)
    }

    pub fn has_revoked_for_route(&self, tenant_id: &str, route: &BotRouteTuple) -> bool {
        self.records.values().any(|r| {
            r.revoked
                && r.tenant_id == tenant_id
                && r.hub_id == route.hub_id
                && r.provider_id == route.provider_id
                && r.account_id == route.account_id
                && r.bot_id == route.bot_id
        })
    }

    pub fn inspect(&self, tenant_id: &str, connector_id: &str) -> Option<CloudConnectorPublicView> {
        self.records
            .get(connector_id)
            .filter(|r| r.tenant_id == tenant_id)
            .map(Self::to_public_view)
    }

    pub fn open_secret_for_execution(
        &self,
        tenant_id: &str,
        connector_id: &str,
        expected_owner_id: Option<&str>,
        expected_account_id: Option<&str>,
        allow_shared_workspace: bool,
        expected_target_account_id: Option<&str>,
    ) -> HubResult<(
        CloudConnectorPublicView,
        CloudConnectorNonSecretConfig,
        CloudConnectorSecretPayload,
        Vec<String>,
    )> {
        let rec = self
            .records
            .get(connector_id)
            .filter(|r| r.tenant_id == tenant_id)
            .ok_or_else(|| HubError::not_found("Connector not found"))?;

        if allow_shared_workspace {
            let target_acc = expected_target_account_id.map(str::trim).unwrap_or("");
            if target_acc.is_empty() || rec.account_id != target_acc {
                return Err(HubError::forbidden(
                    "Cross-account connector access denied (verified target account mismatch)",
                ));
            }
        } else {
            let exp_owner = expected_owner_id.map(str::trim).unwrap_or("");
            let exp_acc = expected_account_id.map(str::trim).unwrap_or("");
            if exp_owner.is_empty()
                || exp_acc.is_empty()
                || rec.owner_id != exp_owner
                || rec.account_id != exp_acc
            {
                return Err(HubError::forbidden("Connector access denied"));
            }
        }

        if rec.revoked {
            return Err(HubError::new(
                "REVOKED",
                "Connector has been revoked",
                StatusCode::FORBIDDEN,
            ));
        }
        let sealed = rec.sealed_secret.as_ref().ok_or_else(|| {
            HubError::new("REVOKED", "Connector has been revoked", StatusCode::FORBIDDEN)
        })?;
        let aad = build_connector_aad(
            &rec.tenant_id,
            &rec.hub_id,
            &rec.provider_id,
            &rec.account_id,
            &rec.bot_id,
            &rec.connector_id,
            rec.key_version,
        );
        let raw_json = unseal_record_secret(sealed, &self.vault_master_key, &aad)?;
        let secret: CloudConnectorSecretPayload = serde_json::from_str(&raw_json)
            .map_err(|_| HubError::forbidden("Connector secret integrity check failed"))?;
        let mut sensitive = Vec::new();
        if let Some(ref k) = secret.api_key {
            sensitive.push(k.clone());
        }
        if let Some(ref t) = secret.token {
            sensitive.push(t.clone());
        }
        Ok((Self::to_public_view(rec), rec.config.clone(), secret, sensitive))
    }
}

/// Probes an enrolled T1/T3 upstream endpoint with strict redirect=none & timeout.
pub async fn probe_connector_upstream(
    provider_id: &str,
    config: &CloudConnectorNonSecretConfig,
    secret: &CloudConnectorSecretPayload,
    allow_loopback: bool,
) -> Result<Option<usize>, String> {
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| e.to_string())?;

    match provider_id {
        "gemini" => {
            let base = config
                .base_url
                .as_deref()
                .unwrap_or(GEMINI_BASE_URL)
                .trim_end_matches('/');
            validate_connector_endpoint_url(base, allow_loopback, "Gemini baseUrl")
                .map_err(|e| e.code)?;
            let api_key = secret.api_key.as_deref().unwrap_or("");
            let url = format!("{}/v1beta/models?key={}", base, api_key);
            let resp = client.get(&url).send().await.map_err(|e| e.to_string())?;
            if !resp.status().is_success() {
                return Err(format!("HTTP {}", resp.status().as_u16()));
            }
            let body: Value = resp.json().await.unwrap_or(json!({}));
            let count = body
                .get("models")
                .and_then(|m| m.as_array())
                .map(|a| a.len())
                .unwrap_or(0);
            Ok(Some(count))
        }
        "qwen" | "doubao" => {
            let endpoint = if provider_id == "qwen" {
                config
                    .loopback_endpoint_override
                    .as_deref()
                    .unwrap_or_else(|| {
                        if config.region.as_deref() == Some("intl") {
                            QWEN_INTL_CHAT_URL
                        } else {
                            QWEN_CHAT_URL
                        }
                    })
            } else {
                config
                    .loopback_endpoint_override
                    .as_deref()
                    .unwrap_or(DOUBAO_CHAT_URL)
            };
            validate_connector_endpoint_url(endpoint, allow_loopback, provider_id)
                .map_err(|e| e.code)?;
            let api_key = secret.api_key.as_deref().unwrap_or("");
            let model = config.model.as_deref().unwrap_or(if provider_id == "qwen" {
                QWEN_MODEL
            } else {
                DOUBAO_MODEL
            });
            let resp = client
                .post(endpoint)
                .bearer_auth(api_key)
                .json(&json!({
                    "model": model,
                    "messages": [{ "role": "user", "content": "ping" }],
                    "max_tokens": 1
                }))
                .send()
                .await
                .map_err(|e| e.to_string())?;
            if !resp.status().is_success() {
                return Err(format!("HTTP {}", resp.status().as_u16()));
            }
            Ok(Some(1))
        }
        "hermes" => {
            let base = config
                .gateway_url
                .as_deref()
                .unwrap_or("")
                .trim_end_matches('/');
            validate_connector_endpoint_url(base, allow_loopback, "Hermes gatewayUrl")
                .map_err(|e| e.code)?;
            let token = secret.token.as_deref().unwrap_or("");
            let resp = client
                .get(format!("{}/health", base))
                .bearer_auth(token)
                .send()
                .await
                .map_err(|e| e.to_string())?;
            if !resp.status().is_success() {
                return Err(format!("HTTP {}", resp.status().as_u16()));
            }
            Ok(None)
        }
        "ds-bot" => {
            let base = config
                .gateway_url
                .as_deref()
                .unwrap_or("")
                .trim_end_matches('/');
            validate_connector_endpoint_url(base, allow_loopback, "DS-Bot gatewayUrl")
                .map_err(|e| e.code)?;
            let token = secret.token.as_deref().unwrap_or("");
            let resp = if config.transport_mode.as_deref() == Some("mcp") {
                client
                    .post(base)
                    .bearer_auth(token)
                    .json(&json!({
                        "jsonrpc": "2.0",
                        "id": random_hex(6),
                        "method": "tools/list",
                        "params": {}
                    }))
                    .send()
                    .await
                    .map_err(|e| e.to_string())?
            } else {
                client
                    .get(format!("{}/api/bot", base))
                    .bearer_auth(token)
                    .send()
                    .await
                    .map_err(|e| e.to_string())?
            };
            if !resp.status().is_success() {
                return Err(format!("HTTP {}", resp.status().as_u16()));
            }
            Ok(None)
        }
        _ => Err("LOCAL_NODE_ONLY".to_string()),
    }
}

/// Invokes an enrolled T1/T3 upstream endpoint for a single prompt (supports JSON & SSE responses).
pub async fn invoke_connector_upstream(
    provider_id: &str,
    config: &CloudConnectorNonSecretConfig,
    secret: &CloudConnectorSecretPayload,
    prompt: &str,
    allow_loopback: bool,
    timeout_ms: u64,
) -> HubResult<String> {
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_millis(timeout_ms.clamp(500, 90_000)))
        .build()
        .map_err(|e| HubError::new("UPSTREAM_ERROR", e.to_string(), StatusCode::BAD_GATEWAY))?;

    match provider_id {
        "gemini" => {
            let base = config
                .base_url
                .as_deref()
                .unwrap_or(GEMINI_BASE_URL)
                .trim_end_matches('/');
            validate_connector_endpoint_url(base, allow_loopback, "Gemini baseUrl")?;
            let model = config.model.as_deref().unwrap_or(GEMINI_MODEL);
            let api_key = secret.api_key.as_deref().unwrap_or("");
            let url = format!(
                "{}/v1beta/models/{}:streamGenerateContent?alt=sse&key={}",
                base, model, api_key
            );
            let resp = client
                .post(&url)
                .json(&json!({
                    "contents": [{ "role": "user", "parts": [{ "text": prompt }] }]
                }))
                .send()
                .await
                .map_err(|e| {
                    HubError::new("UPSTREAM_ERROR", sanitize_upstream_error(&e.to_string()), StatusCode::BAD_GATEWAY)
                })?;
            if !resp.status().is_success() {
                return Err(HubError::new(
                    "UPSTREAM_ERROR",
                    format!("UPSTREAM_HTTP_{}", resp.status().as_u16()),
                    StatusCode::BAD_GATEWAY,
                ));
            }
            let text_body = resp.text().await.unwrap_or_default();
            let mut acc = String::new();
            for line in text_body.lines() {
                let trimmed = line.trim();
                let payload = trimmed.strip_prefix("data:").map(str::trim).unwrap_or(trimmed);
                if payload.is_empty() || payload == "[DONE]" {
                    continue;
                }
                if let Ok(v) = serde_json::from_str::<Value>(payload) {
                    if let Some(parts) = v
                        .pointer("/candidates/0/content/parts")
                        .and_then(|p| p.as_array())
                    {
                        for part in parts {
                            if let Some(t) = part.get("text").and_then(|x| x.as_str()) {
                                acc.push_str(t);
                            }
                        }
                    }
                }
            }
            if acc.trim().is_empty() {
                return Err(HubError::new(
                    "UPSTREAM_ERROR",
                    "Gemini upstream returned empty response",
                    StatusCode::BAD_GATEWAY,
                ));
            }
            Ok(acc)
        }
        "qwen" | "doubao" | "hermes" | "ds-bot" => {
            let (url, token, body) = match provider_id {
                "qwen" => {
                    let ep = config
                        .loopback_endpoint_override
                        .as_deref()
                        .unwrap_or_else(|| {
                            if config.region.as_deref() == Some("intl") {
                                QWEN_INTL_CHAT_URL
                            } else {
                                QWEN_CHAT_URL
                            }
                        });
                    validate_connector_endpoint_url(ep, allow_loopback, "Qwen endpoint")?;
                    (
                        ep.to_string(),
                        secret.api_key.as_deref().unwrap_or(""),
                        json!({
                            "model": config.model.as_deref().unwrap_or(QWEN_MODEL),
                            "messages": [{ "role": "user", "content": prompt }],
                            "stream": false
                        }),
                    )
                }
                "doubao" => {
                    let ep = config
                        .loopback_endpoint_override
                        .as_deref()
                        .unwrap_or(DOUBAO_CHAT_URL);
                    validate_connector_endpoint_url(ep, allow_loopback, "Doubao endpoint")?;
                    (
                        ep.to_string(),
                        secret.api_key.as_deref().unwrap_or(""),
                        json!({
                            "model": config.model.as_deref().unwrap_or(DOUBAO_MODEL),
                            "messages": [{ "role": "user", "content": prompt }],
                            "stream": false
                        }),
                    )
                }
                "hermes" => {
                    let base = config
                        .gateway_url
                        .as_deref()
                        .unwrap_or("")
                        .trim_end_matches('/');
                    validate_connector_endpoint_url(base, allow_loopback, "Hermes gatewayUrl")?;
                    (
                        format!("{}/v1/chat/completions", base),
                        secret.token.as_deref().unwrap_or(""),
                        json!({
                            "model": config.model.as_deref().unwrap_or("hermes-agent"),
                            "messages": [{ "role": "user", "content": prompt }],
                            "stream": false
                        }),
                    )
                }
                _ => {
                    let base = config
                        .gateway_url
                        .as_deref()
                        .unwrap_or("")
                        .trim_end_matches('/');
                    validate_connector_endpoint_url(base, allow_loopback, "DS-Bot gatewayUrl")?;
                    let is_mcp = config.transport_mode.as_deref() == Some("mcp");
                    let u = if is_mcp {
                        base.to_string()
                    } else {
                        format!("{}/api/bot", base)
                    };
                    let b = if is_mcp {
                        json!({
                            "jsonrpc": "2.0",
                            "id": random_hex(6),
                            "method": "tools/call",
                            "params": {
                                "name": "send_message",
                                "arguments": { "text": prompt }
                            }
                        })
                    } else {
                        json!({ "text": prompt, "stream": false })
                    };
                    (u, secret.token.as_deref().unwrap_or(""), b)
                }
            };

            let resp = client
                .post(&url)
                .bearer_auth(token)
                .json(&body)
                .send()
                .await
                .map_err(|e| {
                    HubError::new(
                        "UPSTREAM_ERROR",
                        sanitize_upstream_error(&e.to_string()),
                        StatusCode::BAD_GATEWAY,
                    )
                })?;
            if !resp.status().is_success() {
                return Err(HubError::new(
                    "UPSTREAM_ERROR",
                    format!("UPSTREAM_HTTP_{}", resp.status().as_u16()),
                    StatusCode::BAD_GATEWAY,
                ));
            }
            let raw = resp.text().await.unwrap_or_default();
            if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                let extracted = v
                    .pointer("/choices/0/message/content")
                    .and_then(|x| x.as_str())
                    .or_else(|| v.get("text").and_then(|x| x.as_str()))
                    .or_else(|| v.get("reply").and_then(|x| x.as_str()))
                    .or_else(|| v.pointer("/result/text").and_then(|x| x.as_str()))
                    .unwrap_or("");
                if !extracted.trim().is_empty() {
                    return Ok(extracted.to_string());
                }
            }
            // Fallback SSE parsing
            let mut acc = String::new();
            for line in raw.lines() {
                if let Some(data) = line.trim().strip_prefix("data:").map(str::trim) {
                    if data.is_empty() || data == "[DONE]" {
                        continue;
                    }
                    if let Ok(v) = serde_json::from_str::<Value>(data) {
                        if let Some(piece) = v
                            .pointer("/choices/0/delta/content")
                            .and_then(|x| x.as_str())
                            .or_else(|| v.get("delta").and_then(|x| x.as_str()))
                            .or_else(|| v.get("text").and_then(|x| x.as_str()))
                        {
                            acc.push_str(piece);
                        }
                    }
                }
            }
            if acc.trim().is_empty() {
                return Err(HubError::new(
                    "UPSTREAM_ERROR",
                    "Upstream returned empty reply",
                    StatusCode::BAD_GATEWAY,
                ));
            }
            Ok(acc)
        }
        _ => Err(HubError::new(
            "LOCAL_NODE_ONLY",
            "Platform cannot execute in Hub cloud",
            StatusCode::FORBIDDEN,
        )),
    }
}

pub fn sanitize_upstream_error(msg: &str) -> String {
    if msg.contains("401") {
        "UPSTREAM_HTTP_401".into()
    } else if msg.contains("403") {
        "UPSTREAM_HTTP_403".into()
    } else if msg.contains("404") {
        "UPSTREAM_HTTP_404".into()
    } else if msg.contains("429") {
        "UPSTREAM_HTTP_429".into()
    } else if msg.to_ascii_lowercase().contains("timeout") {
        "UPSTREAM_TIMEOUT".into()
    } else {
        "UPSTREAM_UNAVAILABLE".into()
    }
}

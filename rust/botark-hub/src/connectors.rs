//! Trust Zone 2B 14-platform Cloud Connector Catalog, Encrypted Vault & Runtime
//! (aligned with `cloudConnectorVault.ts` & `cloudConnectorRuntime.ts`).

use crate::crypto::{
    build_connector_aad, decode_master_key, derive_tz2b_vault_key_base64url, now_ms, random_hex,
    seal_record_secret, sha256_hex, unseal_record_secret,
};
use crate::error::{HubError, HubResult};
use crate::models::{
    BotAvatarConfig, BotRouteTuple, CloudConnectorNonSecretConfig, CloudConnectorPublicView,
    CloudConnectorSecretPayload, GeminiModel, RequestContext, StoredConnectorRecord,
    VaultSnapshotFile,
};
use crate::security::{
    assert_no_secrets, assert_safe_outbound_endpoint_dns, is_valid_connector_id,
    validate_connector_endpoint_url,
};
use base64::Engine;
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
pub struct AttachmentCapabilities {
    pub supported: bool,
    pub max_files_per_message: usize,
    pub max_bytes_per_file: usize,
    pub allowed_mimes: Vec<String>,
    pub supports_image_vision: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParameterCapabilities {
    pub supports_model_selection: bool,
    pub supports_live_model_refresh: bool,
    pub supports_system_instruction: bool,
    pub supports_temperature: bool,
    pub supports_search_grounding: bool,
    pub supports_thinking_toggle: bool,
    pub supports_thinking_level: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceCapabilities {
    pub supports_remote_sandbox: bool,
    pub supports_local_node_workspace: bool,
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
    pub attachment_capabilities: AttachmentCapabilities,
    pub parameter_capabilities: ParameterCapabilities,
    pub workspace_capabilities: WorkspaceCapabilities,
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
    pub thinking_level: Option<String>,
    pub models: Option<Value>,
    pub avatar: Option<Value>,
    pub role: Option<String>,
    pub group_id: Option<String>,
    pub loopback_endpoint_override: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct UpdateConnectorConfigInput {
    pub display_name: Option<String>,
    pub alias: Option<String>,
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
    pub temperature: Option<Value>,
    pub enable_search_grounding: Option<bool>,
    pub show_thinking: Option<bool>,
    pub thinking_level: Option<Value>,
    pub models: Option<Value>,
    pub avatar: Option<Value>,
    pub role: Option<Value>,
    pub group_id: Option<Value>,
    pub expected_config_version: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct FetchProviderModelsInput {
    pub provider_id: Option<String>,
    pub connector_id: Option<String>,
    pub secret: Option<Value>,
    pub config: Option<Value>,
    pub api_key: Option<String>,
    pub base_url: Option<String>,
    pub region: Option<String>,
    pub model: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchProviderModelsResult {
    pub provider_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub connector_id: Option<String>,
    pub base_url: String,
    pub model_list_mode: String,
    pub models: Vec<GeminiModel>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notice: Option<String>,
    pub fetched_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorGeneratedArtifact {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub mime_type: String,
    pub data_base64: String,
    pub size_bytes: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorStreamOutcome {
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thought: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub output_artifacts: Vec<ConnectorGeneratedArtifact>,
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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub models: Option<Vec<GeminiModel>>,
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
    /// Set when the text is that of a consultation card, whose deletion erases it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub card_id: Option<String>,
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
        let image_mimes = || -> Vec<String> {
            vec![
                "image/png".into(),
                "image/jpeg".into(),
                "image/webp".into(),
                "image/gif".into(),
            ]
        };
        let gemini_mimes = || -> Vec<String> {
            vec![
                "image/png".into(),
                "image/jpeg".into(),
                "image/webp".into(),
                "image/gif".into(),
                "application/pdf".into(),
                "text/plain".into(),
                "text/markdown".into(),
                "text/csv".into(),
                "application/json".into(),
                "audio/wav".into(),
                "audio/mpeg".into(),
                "audio/mp4".into(),
                "audio/ogg".into(),
                "audio/aac".into(),
            ]
        };
        let openai_vision_mimes = || -> Vec<String> {
            vec![
                "image/png".into(),
                "image/jpeg".into(),
                "image/webp".into(),
                "image/gif".into(),
                "text/plain".into(),
                "text/markdown".into(),
                "text/csv".into(),
                "application/json".into(),
            ]
        };
        let no_attachments = || AttachmentCapabilities {
            supported: false,
            max_files_per_message: 0,
            max_bytes_per_file: 0,
            allowed_mimes: vec![],
            supports_image_vision: false,
        };
        let no_params = || ParameterCapabilities {
            supports_model_selection: false,
            supports_live_model_refresh: false,
            supports_system_instruction: false,
            supports_temperature: false,
            supports_search_grounding: false,
            supports_thinking_toggle: false,
            supports_thinking_level: false,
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
                attachment_capabilities: AttachmentCapabilities {
                    supported: true,
                    max_files_per_message: 10,
                    max_bytes_per_file: 20 * 1024 * 1024,
                    allowed_mimes: image_mimes(),
                    supports_image_vision: true,
                },
                parameter_capabilities: no_params(),
                workspace_capabilities: WorkspaceCapabilities {
                    supports_remote_sandbox: true,
                    supports_local_node_workspace: true,
                },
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
                attachment_capabilities: AttachmentCapabilities {
                    supported: true,
                    max_files_per_message: 10,
                    max_bytes_per_file: 20 * 1024 * 1024,
                    allowed_mimes: image_mimes(),
                    supports_image_vision: true,
                },
                parameter_capabilities: no_params(),
                workspace_capabilities: WorkspaceCapabilities {
                    supports_remote_sandbox: true,
                    supports_local_node_workspace: true,
                },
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
                attachment_capabilities: AttachmentCapabilities {
                    supported: true,
                    max_files_per_message: 10,
                    max_bytes_per_file: 20 * 1024 * 1024,
                    allowed_mimes: image_mimes(),
                    supports_image_vision: true,
                },
                parameter_capabilities: no_params(),
                workspace_capabilities: WorkspaceCapabilities {
                    supports_remote_sandbox: true,
                    supports_local_node_workspace: true,
                },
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
                attachment_capabilities: AttachmentCapabilities {
                    supported: true,
                    max_files_per_message: 10,
                    max_bytes_per_file: 20 * 1024 * 1024,
                    allowed_mimes: image_mimes(),
                    supports_image_vision: true,
                },
                parameter_capabilities: no_params(),
                workspace_capabilities: WorkspaceCapabilities {
                    supports_remote_sandbox: false,
                    supports_local_node_workspace: true,
                },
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
                attachment_capabilities: AttachmentCapabilities {
                    supported: true,
                    max_files_per_message: 10,
                    max_bytes_per_file: 20 * 1024 * 1024,
                    allowed_mimes: image_mimes(),
                    supports_image_vision: true,
                },
                parameter_capabilities: no_params(),
                workspace_capabilities: WorkspaceCapabilities {
                    supports_remote_sandbox: true,
                    supports_local_node_workspace: true,
                },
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
                attachment_capabilities: AttachmentCapabilities {
                    supported: true,
                    max_files_per_message: 10,
                    max_bytes_per_file: 20 * 1024 * 1024,
                    allowed_mimes: gemini_mimes(),
                    supports_image_vision: true,
                },
                parameter_capabilities: ParameterCapabilities {
                    supports_model_selection: true,
                    supports_live_model_refresh: true,
                    supports_system_instruction: true,
                    supports_temperature: true,
                    supports_search_grounding: true,
                    supports_thinking_toggle: true,
                    supports_thinking_level: true,
                },
                workspace_capabilities: WorkspaceCapabilities {
                    supports_remote_sandbox: false,
                    supports_local_node_workspace: true,
                },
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
                attachment_capabilities: AttachmentCapabilities {
                    supported: true,
                    max_files_per_message: 10,
                    max_bytes_per_file: 20 * 1024 * 1024,
                    allowed_mimes: openai_vision_mimes(),
                    supports_image_vision: true,
                },
                parameter_capabilities: ParameterCapabilities {
                    supports_model_selection: true,
                    supports_live_model_refresh: true,
                    supports_system_instruction: true,
                    supports_temperature: true,
                    supports_search_grounding: false,
                    supports_thinking_toggle: false,
                    supports_thinking_level: false,
                },
                workspace_capabilities: WorkspaceCapabilities {
                    supports_remote_sandbox: false,
                    supports_local_node_workspace: true,
                },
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
                attachment_capabilities: AttachmentCapabilities {
                    supported: true,
                    max_files_per_message: 10,
                    max_bytes_per_file: 20 * 1024 * 1024,
                    allowed_mimes: openai_vision_mimes(),
                    supports_image_vision: true,
                },
                parameter_capabilities: ParameterCapabilities {
                    supports_model_selection: true,
                    supports_live_model_refresh: false,
                    supports_system_instruction: true,
                    supports_temperature: true,
                    supports_search_grounding: false,
                    supports_thinking_toggle: false,
                    supports_thinking_level: false,
                },
                workspace_capabilities: WorkspaceCapabilities {
                    supports_remote_sandbox: false,
                    supports_local_node_workspace: true,
                },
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
                attachment_capabilities: AttachmentCapabilities {
                    supported: true,
                    max_files_per_message: 10,
                    max_bytes_per_file: 20 * 1024 * 1024,
                    allowed_mimes: image_mimes(),
                    supports_image_vision: true,
                },
                parameter_capabilities: no_params(),
                workspace_capabilities: WorkspaceCapabilities {
                    supports_remote_sandbox: false,
                    supports_local_node_workspace: true,
                },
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
                attachment_capabilities: AttachmentCapabilities {
                    supported: true,
                    max_files_per_message: 10,
                    max_bytes_per_file: 20 * 1024 * 1024,
                    allowed_mimes: openai_vision_mimes(),
                    supports_image_vision: true,
                },
                parameter_capabilities: ParameterCapabilities {
                    supports_model_selection: true,
                    supports_live_model_refresh: false,
                    supports_system_instruction: false,
                    supports_temperature: false,
                    supports_search_grounding: false,
                    supports_thinking_toggle: false,
                    supports_thinking_level: false,
                },
                workspace_capabilities: WorkspaceCapabilities {
                    supports_remote_sandbox: true,
                    supports_local_node_workspace: true,
                },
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
                attachment_capabilities: AttachmentCapabilities {
                    supported: true,
                    max_files_per_message: 10,
                    max_bytes_per_file: 20 * 1024 * 1024,
                    allowed_mimes: image_mimes(),
                    supports_image_vision: true,
                },
                parameter_capabilities: no_params(),
                workspace_capabilities: WorkspaceCapabilities {
                    supports_remote_sandbox: true,
                    supports_local_node_workspace: true,
                },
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
                attachment_capabilities: no_attachments(),
                parameter_capabilities: no_params(),
                workspace_capabilities: WorkspaceCapabilities {
                    supports_remote_sandbox: true,
                    supports_local_node_workspace: true,
                },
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
                attachment_capabilities: no_attachments(),
                parameter_capabilities: no_params(),
                workspace_capabilities: WorkspaceCapabilities {
                    supports_remote_sandbox: false,
                    supports_local_node_workspace: true,
                },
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
                attachment_capabilities: no_attachments(),
                parameter_capabilities: no_params(),
                workspace_capabilities: WorkspaceCapabilities {
                    supports_remote_sandbox: false,
                    supports_local_node_workspace: true,
                },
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

/// Validates structured Bot avatar metadata strictly as plain-text / allowlisted tokens
/// (zero HTML/XSS, zero `javascript:` URLs, zero secret leakage).
pub fn parse_and_validate_bot_avatar(raw: &Value) -> HubResult<Option<BotAvatarConfig>> {
    if raw.is_null() {
        return Ok(None);
    }
    if let Some(s) = raw.as_str() {
        let trimmed = s.trim();
        if trimmed.is_empty() {
            return Ok(None);
        }
        assert_no_secrets(trimmed, None)?;
        if trimmed.contains('<') || trimmed.contains('>') || trimmed.to_ascii_lowercase().contains("javascript:") {
            return Err(HubError::invalid_input("Avatar value contains forbidden characters"));
        }
        return Ok(Some(BotAvatarConfig {
            kind: "emoji".to_string(),
            value: trimmed.chars().take(64).collect(),
            color: None,
        }));
    }
    let obj = raw
        .as_object()
        .ok_or_else(|| HubError::invalid_input("avatar must be an object, string, or null"))?;
    let kind = obj
        .get("kind")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("preset")
        .to_ascii_lowercase();
    if !matches!(
        kind.as_str(),
        "preset" | "emoji" | "initials" | "color" | "attachment"
    ) {
        return Err(HubError::invalid_input(
            "avatar.kind must be preset|emoji|initials|color|attachment",
        ));
    }
    let value = obj
        .get("value")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("");
    if value.is_empty() || value.len() > 128 {
        return Err(HubError::invalid_input(
            "avatar.value must be 1-128 characters",
        ));
    }
    assert_no_secrets(value, None)?;
    if value.contains('<')
        || value.contains('>')
        || value.to_ascii_lowercase().contains("javascript:")
        || value.to_ascii_lowercase().contains("data:text/html")
    {
        return Err(HubError::invalid_input(
            "avatar.value contains forbidden characters",
        ));
    }
    let color = match obj.get("color") {
        None | Some(Value::Null) => None,
        Some(Value::String(c)) => {
            let trimmed = c.trim();
            if trimmed.is_empty() {
                None
            } else {
                assert_no_secrets(trimmed, None)?;
                if trimmed.len() > 32 || trimmed.contains('<') || trimmed.contains('>') {
                    return Err(HubError::invalid_input("Invalid avatar.color"));
                }
                Some(trimmed.to_string())
            }
        }
        Some(_) => return Err(HubError::invalid_input("avatar.color must be a string")),
    };
    Ok(Some(BotAvatarConfig {
        kind,
        value: value.to_string(),
        color,
    }))
}

fn reject_secrets_inside_config_map(cfg_map: &serde_json::Map<String, Value>) -> HubResult<()> {
    for forbidden in [
        "apiKey",
        "token",
        "secret",
        "cookie",
        "cookies",
        "password",
        "privateKey",
        "accessToken",
        "refreshToken",
    ] {
        if cfg_map.contains_key(forbidden) {
            return Err(HubError::invalid_input(format!(
                "Sensitive credential field `{}` must never be placed inside `config`",
                forbidden
            )));
        }
    }
    Ok(())
}

fn is_thinking_capable_gemini_model(id: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"^gemini-(2\.5|3[.-]|4[.-])").unwrap());
    re.is_match(id)
}

pub fn sanitize_gemini_models(raw: &Value) -> HubResult<Vec<GeminiModel>> {
    let arr = raw
        .as_array()
        .ok_or_else(|| HubError::invalid_input("models must be an array"))?;
    let mut seen: HashMap<String, usize> = HashMap::new();
    let mut out: Vec<GeminiModel> = Vec::new();
    for item in arr.iter().take(500) {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let raw_id = obj
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .strip_prefix("models/")
            .unwrap_or_else(|| {
                obj.get("id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
            });
        if raw_id.is_empty() || !is_valid_model_name(raw_id) {
            continue;
        }
        let label_raw = obj
            .get("label")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(raw_id);
        let label: String = label_raw.chars().take(160).collect();
        let thinking = obj
            .get("thinking")
            .and_then(|v| v.as_bool())
            .unwrap_or_else(|| is_thinking_capable_gemini_model(raw_id));
        let model = GeminiModel {
            id: raw_id.to_string(),
            label,
            thinking,
        };
        if let Some(&idx) = seen.get(raw_id) {
            out[idx] = model;
        } else {
            seen.insert(raw_id.to_string(), out.len());
            out.push(model);
        }
    }
    Ok(out)
}

pub fn gemini_fallback_models() -> Vec<GeminiModel> {
    ["gemini-2.5-pro", GEMINI_MODEL, "gemini-2.5-flash-lite"]
        .into_iter()
        .map(|id| GeminiModel {
            id: id.to_string(),
            label: id.to_string(),
            thinking: true,
        })
        .collect()
}

pub fn qwen_preset_models() -> Vec<GeminiModel> {
    [
        ("qwen-plus", "Qwen Plus"),
        ("qwen-max", "Qwen Max"),
        ("qwen-turbo", "Qwen Turbo"),
    ]
    .into_iter()
    .map(|(id, label)| GeminiModel {
        id: id.to_string(),
        label: label.to_string(),
        thinking: false,
    })
    .collect()
}

pub fn doubao_preset_models() -> Vec<GeminiModel> {
    [
        ("doubao-seed-2-2-turbo-261215", "Doubao Seed 2.2 Turbo"),
        ("doubao-seed-2-1-pro-260915", "Doubao Seed 2.1 Pro"),
        ("doubao-seed-2-1-lite-260915", "Doubao Seed 2.1 Lite"),
    ]
    .into_iter()
    .map(|(id, label)| GeminiModel {
        id: id.to_string(),
        label: label.to_string(),
        thinking: true,
    })
    .collect()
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
            idempotency_key: rec.idempotency_key.clone(),
            key_version: rec.key_version,
            config_version: rec.config_version,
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

        // Idempotent enrollment scoped to (tenantId, ownerId, accountId, providerId)
        let idem_key = input
            .idempotency_key
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        if let Some(ref ik) = idem_key {
            if let Some(existing) = self.records.values().find(|r| {
                !r.revoked
                    && r.tenant_id == ctx.tenant_id
                    && r.owner_id == ctx.actor_id
                    && r.account_id == account_id
                    && r.provider_id == catalog.provider_id
                    && r.idempotency_key.as_deref() == Some(ik.as_str())
            }) {
                return Ok(Self::to_public_view(existing));
            }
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
            reject_secrets_inside_config_map(cfg_map)?;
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
        let resolved_thinking_level = str_from(config_obj, "thinkingLevel")
            .or_else(|| input.thinking_level.clone());
        let resolved_models = config_obj
            .and_then(|m| m.get("models"))
            .cloned()
            .or_else(|| input.models.clone());
        let resolved_avatar = config_obj
            .and_then(|m| m.get("avatar"))
            .cloned()
            .or_else(|| input.avatar.clone());
        let resolved_role = str_from(config_obj, "role").or_else(|| input.role.clone());
        let resolved_group_id = str_from(config_obj, "groupId").or_else(|| input.group_id.clone());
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
        // P0-RS-2: Enforce SecretGuard on ALL non-secret fields before mutating Vault
        assert_no_secrets(&alias, None)?;
        if let Some(ref si) = resolved_sys_instr {
            if !si.trim().is_empty() {
                assert_no_secrets(si, None)?;
            }
        }
        if let Some(ref m) = resolved_model {
            if !m.trim().is_empty() {
                assert_no_secrets(m, None)?;
            }
        }
        if let Some(ref aid) = resolved_agent_id {
            if !aid.trim().is_empty() {
                assert_no_secrets(aid, None)?;
            }
        }

        let mut config = CloudConnectorNonSecretConfig::default();
        if let Some(ref av) = resolved_avatar {
            config.avatar = parse_and_validate_bot_avatar(av)?;
        }
        if let Some(ref r) = resolved_role {
            let trimmed = r.trim();
            if !trimmed.is_empty() {
                assert_no_secrets(trimmed, None)?;
                config.role = Some(trimmed.chars().take(120).collect());
            }
        }
        if let Some(ref gid) = resolved_group_id {
            let trimmed = gid.trim();
            if !trimmed.is_empty() {
                assert_no_secrets(trimmed, None)?;
                config.group_id = Some(trimmed.chars().take(128).collect());
            }
        }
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
                    if let Some(ref tl) = resolved_thinking_level {
                        let clean_tl = tl.trim().to_ascii_lowercase();
                        if !matches!(clean_tl.as_str(), "low" | "medium" | "high") {
                            return Err(HubError::invalid_input(
                                "thinkingLevel must be \"low\", \"medium\", or \"high\"",
                            ));
                        }
                        config.thinking_level = Some(clean_tl);
                    }
                    if let Some(ref rm) = resolved_models {
                        let sanitized = sanitize_gemini_models(rm)?;
                        if !sanitized.is_empty() {
                            config.models = Some(sanitized);
                        }
                    }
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
                    if let Some(ref rm) = resolved_models {
                        let sanitized = sanitize_gemini_models(rm)?;
                        if !sanitized.is_empty() {
                            config.models = Some(sanitized);
                        }
                    }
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
                    if let Some(ref rm) = resolved_models {
                        let sanitized = sanitize_gemini_models(rm)?;
                        if !sanitized.is_empty() {
                            config.models = Some(sanitized);
                        }
                    }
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
            idempotency_key: idem_key,
            key_version: 1,
            revocation_version: 0,
            config_version: 1,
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

    pub fn validate_draft_secret(&self, raw: Option<&str>, label: &str) -> HubResult<String> {
        validate_secret_material(raw, label)
    }

    pub fn validate_endpoint_url(&self, raw: &str, label: &str) -> HubResult<String> {
        validate_connector_endpoint_url(raw, self.allow_loopback_endpoints, label)
    }

    pub fn save_models_cache(
        &mut self,
        ctx: &RequestContext,
        connector_id: &str,
        models: &[GeminiModel],
    ) -> HubResult<CloudConnectorPublicView> {
        let rec = self
            .records
            .get_mut(connector_id)
            .filter(|r| r.tenant_id == ctx.tenant_id)
            .ok_or_else(|| HubError::not_found("Connector not found"))?;
        if rec.owner_id != ctx.actor_id || rec.account_id != ctx.account_id {
            return Err(HubError::forbidden("Connector access denied"));
        }
        if rec.revoked {
            return Err(HubError::new(
                "REVOKED",
                "Connector has been revoked",
                StatusCode::FORBIDDEN,
            ));
        }
        if !models.is_empty() {
            rec.config.models = Some(models.to_vec());
            rec.updated_at_ms = now_ms();
        }
        Ok(Self::to_public_view(rec))
    }

    /// Updates non-secret per-connector configuration while preserving the sealed API key
    /// in Trust Zone 2B (`PATCH /api/hub/v1/connectors/:connectorId/config`, RHEA-665 §2.3).
    pub fn update_config(
        &mut self,
        ctx: &RequestContext,
        connector_id: &str,
        input: &UpdateConnectorConfigInput,
    ) -> HubResult<CloudConnectorPublicView> {
        let rec = self
            .records
            .get_mut(connector_id)
            .filter(|r| r.tenant_id == ctx.tenant_id)
            .ok_or_else(|| HubError::not_found("Connector not found"))?;
        if rec.owner_id != ctx.actor_id || rec.account_id != ctx.account_id {
            return Err(HubError::forbidden("Connector access denied"));
        }
        if rec.revoked {
            return Err(HubError::new(
                "REVOKED",
                "Connector has been revoked",
                StatusCode::FORBIDDEN,
            ));
        }
        if let Some(exp) = input.expected_config_version {
            if rec.config_version != exp {
                return Err(HubError::conflict(
                    "VERSION_CONFLICT",
                    format!(
                        "Connector configVersion mismatch (expected {}, current {})",
                        exp, rec.config_version
                    ),
                ));
            }
        }

        if let Some(Value::Object(cfg_map)) = &input.config {
            reject_secrets_inside_config_map(cfg_map)?;
        }

        let secret_obj = input.secret.as_ref().and_then(|v| v.as_object());
        let config_obj = input.config.as_ref().and_then(|v| v.as_object());

        let str_opt = |obj: Option<&serde_json::Map<String, Value>>, key: &str| -> Option<String> {
            obj.and_then(|m| m.get(key))
                .and_then(|v| v.as_str())
                .map(String::from)
        };

        let resolved_api_key = str_opt(secret_obj, "apiKey").or_else(|| input.api_key.clone());
        let resolved_token = str_opt(secret_obj, "token").or_else(|| input.token.clone());
        let resolved_base_url = str_opt(config_obj, "baseUrl").or_else(|| input.base_url.clone());
        let resolved_gateway_url = str_opt(config_obj, "gatewayUrl")
            .or_else(|| str_opt(config_obj, "endpointUrl"))
            .or_else(|| input.gateway_url.clone());
        let resolved_region = str_opt(config_obj, "region").or_else(|| input.region.clone());
        let resolved_model = str_opt(config_obj, "model").or_else(|| input.model.clone());
        let resolved_transport =
            str_opt(config_obj, "transportMode").or_else(|| input.transport_mode.clone());
        let resolved_agent_id = str_opt(config_obj, "agentId").or_else(|| input.agent_id.clone());
        let resolved_sys_instr = if let Some(v) = config_obj.and_then(|m| m.get("systemInstruction"))
        {
            match v {
                Value::String(s) => Some(s.clone()),
                _ => {
                    return Err(HubError::invalid_input(
                        "systemInstruction must be a string",
                    ));
                }
            }
        } else {
            input.system_instruction.clone()
        };
        let resolved_temp = config_obj
            .and_then(|m| m.get("temperature"))
            .cloned()
            .or_else(|| input.temperature.clone());
        let resolved_grounding = config_obj
            .and_then(|m| m.get("enableSearchGrounding"))
            .and_then(|v| v.as_bool())
            .or(input.enable_search_grounding);
        let resolved_thinking = config_obj
            .and_then(|m| m.get("showThinking"))
            .and_then(|v| v.as_bool())
            .or(input.show_thinking);
        let resolved_thinking_level = config_obj
            .and_then(|m| m.get("thinkingLevel"))
            .cloned()
            .or_else(|| input.thinking_level.clone());
        let resolved_models = config_obj
            .and_then(|m| m.get("models"))
            .cloned()
            .or_else(|| input.models.clone());
        let resolved_avatar = config_obj
            .and_then(|m| m.get("avatar"))
            .cloned()
            .or_else(|| input.avatar.clone());
        let resolved_role = config_obj
            .and_then(|m| m.get("role"))
            .cloned()
            .or_else(|| input.role.clone());
        let resolved_group_id = config_obj
            .and_then(|m| m.get("groupId"))
            .cloned()
            .or_else(|| input.group_id.clone());
        let resolved_alias = input.alias.as_deref().or(input.display_name.as_deref());

        // P0-RS-2: Validate ALL non-secret fields with SecretGuard BEFORE mutating Vault record
        if let Some(alias_raw) = resolved_alias {
            let clean = alias_raw.trim();
            if clean.is_empty() {
                return Err(HubError::invalid_input(
                    "displayName/alias must not be empty",
                ));
            }
            assert_no_secrets(clean, None)?;
        }
        if let Some(ref si) = resolved_sys_instr {
            if !si.trim().is_empty() {
                assert_no_secrets(si, None)?;
            }
        }
        if let Some(ref m) = resolved_model {
            if !m.trim().is_empty() {
                assert_no_secrets(m, None)?;
            }
        }
        if let Some(ref aid) = resolved_agent_id {
            if !aid.trim().is_empty() {
                assert_no_secrets(aid, None)?;
            }
        }

        let mut next_config = rec.config.clone();
        if let Some(ref av) = resolved_avatar {
            next_config.avatar = parse_and_validate_bot_avatar(av)?;
        }
        if let Some(ref rv) = resolved_role {
            if rv.is_null() {
                next_config.role = None;
            } else if let Some(s) = rv.as_str() {
                let trimmed = s.trim();
                if trimmed.is_empty() {
                    next_config.role = None;
                } else {
                    assert_no_secrets(trimmed, None)?;
                    next_config.role = Some(trimmed.chars().take(120).collect());
                }
            } else {
                return Err(HubError::invalid_input("role must be a string or null"));
            }
        }
        if let Some(ref gv) = resolved_group_id {
            if gv.is_null() {
                next_config.group_id = None;
            } else if let Some(s) = gv.as_str() {
                let trimmed = s.trim();
                if trimmed.is_empty() {
                    next_config.group_id = None;
                } else {
                    assert_no_secrets(trimmed, None)?;
                    next_config.group_id = Some(trimmed.chars().take(128).collect());
                }
            } else {
                return Err(HubError::invalid_input("groupId must be a string or null"));
            }
        }
        let mut rotated_secret: Option<CloudConnectorSecretPayload> = None;
        let mut rotated_fp: Option<String> = None;

        if rec.tier == "T1" {
            let has_new_key = resolved_api_key
                .as_deref()
                .map(str::trim)
                .is_some_and(|s| !s.is_empty());
            if has_new_key {
                let valid_key = validate_secret_material(
                    resolved_api_key.as_deref(),
                    &format!("{} apiKey", rec.provider_id),
                )?;
                rotated_fp = Some(sha256_hex(&valid_key)[..16].to_string());
                rotated_secret = Some(CloudConnectorSecretPayload {
                    api_key: Some(valid_key),
                    token: None,
                });
            }

            if let Some(ref tv) = resolved_temp {
                if tv.is_null() {
                    next_config.temperature = None;
                } else if let Some(n) = tv.as_f64() {
                    if !n.is_finite() || !(0.0..=2.0).contains(&n) {
                        return Err(HubError::invalid_input(
                            "temperature must be between 0 and 2",
                        ));
                    }
                    next_config.temperature = Some(n);
                } else {
                    return Err(HubError::invalid_input(
                        "temperature must be a number between 0 and 2 or null",
                    ));
                }
            }

            if let Some(ref si) = resolved_sys_instr {
                let trimmed = si.trim();
                if trimmed.is_empty() {
                    next_config.system_instruction = None;
                } else {
                    next_config.system_instruction = Some(trimmed.chars().take(8192).collect());
                }
            }

            match rec.provider_id.as_str() {
                "gemini" => {
                    if let Some(ref raw_bu) = resolved_base_url {
                        let candidate = if raw_bu.trim().is_empty() {
                            GEMINI_BASE_URL
                        } else {
                            raw_bu.trim()
                        };
                        let norm = validate_connector_endpoint_url(
                            candidate,
                            self.allow_loopback_endpoints,
                            "Gemini baseUrl",
                        )?
                        .trim_end_matches("/v1beta")
                        .to_string();
                        let current_base = rec
                            .config
                            .base_url
                            .as_deref()
                            .unwrap_or(GEMINI_BASE_URL)
                            .trim_end_matches("/v1beta");
                        if norm != current_base && !has_new_key {
                            return Err(HubError::invalid_input(
                                "Changing Gemini baseUrl requires providing a new secret.apiKey for the new endpoint",
                            ));
                        }
                        next_config.base_url = Some(norm);
                    }
                    if let Some(ref m) = resolved_model {
                        let clean = m.trim();
                        if !is_valid_model_name(clean) {
                            return Err(HubError::invalid_input("Invalid Gemini model"));
                        }
                        next_config.model = Some(clean.to_string());
                    }
                    if let Some(g) = resolved_grounding {
                        next_config.enable_search_grounding = Some(g);
                    }
                    if let Some(st) = resolved_thinking {
                        next_config.show_thinking = Some(st);
                    }
                    if let Some(ref tl) = resolved_thinking_level {
                        if tl.is_null() {
                            next_config.thinking_level = None;
                        } else if let Some(s) = tl.as_str() {
                            let clean = s.trim().to_ascii_lowercase();
                            if !matches!(clean.as_str(), "low" | "medium" | "high") {
                                return Err(HubError::invalid_input(
                                    "thinkingLevel must be \"low\", \"medium\", or \"high\"",
                                ));
                            }
                            next_config.thinking_level = Some(clean);
                        } else {
                            return Err(HubError::invalid_input(
                                "thinkingLevel must be \"low\", \"medium\", \"high\", or null",
                            ));
                        }
                    }
                    if let Some(ref rm) = resolved_models {
                        let sanitized = sanitize_gemini_models(rm)?;
                        if !sanitized.is_empty() {
                            next_config.models = Some(sanitized);
                        }
                    }
                }
                "qwen" => {
                    if let Some(ref bu) = resolved_base_url {
                        if !bu.trim().is_empty() {
                            return Err(HubError::new(
                                "UNSAFE_ENDPOINT",
                                "Qwen pins official DashScope endpoints and does not accept arbitrary baseUrl",
                                StatusCode::BAD_REQUEST,
                            ));
                        }
                    }
                    if let Some(ref reg) = resolved_region {
                        let clean = reg.trim();
                        if clean != "cn" && clean != "intl" {
                            return Err(HubError::invalid_input(
                                "Qwen region must be cn or intl",
                            ));
                        }
                        next_config.region = Some(clean.to_string());
                    }
                    if let Some(ref m) = resolved_model {
                        let clean = m.trim();
                        if !is_valid_model_name(clean) {
                            return Err(HubError::invalid_input("Invalid Qwen model"));
                        }
                        next_config.model = Some(clean.to_string());
                    }
                    if let Some(ref rm) = resolved_models {
                        let sanitized = sanitize_gemini_models(rm)?;
                        if !sanitized.is_empty() {
                            next_config.models = Some(sanitized);
                        }
                    }
                }
                "doubao" => {
                    if let Some(ref bu) = resolved_base_url {
                        if !bu.trim().is_empty() {
                            return Err(HubError::new(
                                "UNSAFE_ENDPOINT",
                                "Doubao pins the official Volcengine Ark endpoint and does not accept arbitrary baseUrl",
                                StatusCode::BAD_REQUEST,
                            ));
                        }
                    }
                    if let Some(ref m) = resolved_model {
                        let clean = m.trim();
                        if !is_valid_model_name(clean) {
                            return Err(HubError::invalid_input("Invalid Doubao model"));
                        }
                        next_config.model = Some(clean.to_string());
                    }
                    if let Some(ref rm) = resolved_models {
                        let sanitized = sanitize_gemini_models(rm)?;
                        if !sanitized.is_empty() {
                            next_config.models = Some(sanitized);
                        }
                    }
                }
                _ => {}
            }
        } else {
            // T3 private gateway
            let raw_new_tok = resolved_token.as_deref().or(resolved_api_key.as_deref());
            let has_new_tok = raw_new_tok.map(str::trim).is_some_and(|s| !s.is_empty());
            if has_new_tok {
                let valid_tok = validate_secret_material(
                    raw_new_tok,
                    &format!("{} gateway token", rec.provider_id),
                )?;
                rotated_fp = Some(sha256_hex(&valid_tok)[..16].to_string());
                rotated_secret = Some(CloudConnectorSecretPayload {
                    api_key: None,
                    token: Some(valid_tok),
                });
            }
            if let Some(ref gw) = resolved_gateway_url {
                let next_url = validate_connector_endpoint_url(
                    gw,
                    self.allow_loopback_endpoints,
                    &format!("{} gatewayUrl", rec.provider_id),
                )?;
                if rec.config.gateway_url.as_deref() != Some(next_url.as_str()) && !has_new_tok {
                    return Err(HubError::invalid_input(format!(
                        "Changing {} gatewayUrl requires providing a new secret.token",
                        rec.provider_id
                    )));
                }
                next_config.gateway_url = Some(next_url);
            }
            if rec.provider_id == "ds-bot" {
                if let Some(ref tm) = resolved_transport {
                    let clean = tm.trim().to_ascii_lowercase();
                    if clean != "channel" && clean != "mcp" {
                        return Err(HubError::invalid_input(
                            "DS-Bot private gateway transportMode must be \"channel\" or \"mcp\"",
                        ));
                    }
                    next_config.transport_mode = Some(clean);
                }
                if let Some(ref aid) = resolved_agent_id {
                    let clean = aid.trim();
                    next_config.agent_id = if clean.is_empty() {
                        None
                    } else {
                        Some(clean.chars().take(128).collect())
                    };
                }
            }
            if let Some(ref m) = resolved_model {
                let clean = m.trim();
                next_config.model = if clean.is_empty() {
                    None
                } else {
                    Some(clean.chars().take(128).collect())
                };
            }
            if let Some(ref tv) = resolved_temp {
                if tv.is_null() {
                    next_config.temperature = None;
                } else if let Some(n) = tv.as_f64() {
                    if !n.is_finite() || !(0.0..=2.0).contains(&n) {
                        return Err(HubError::invalid_input(
                            "temperature must be between 0 and 2",
                        ));
                    }
                    next_config.temperature = Some(n);
                } else {
                    return Err(HubError::invalid_input(
                        "temperature must be a number between 0 and 2 or null",
                    ));
                }
            }
            if let Some(ref si) = resolved_sys_instr {
                let trimmed = si.trim();
                if trimmed.is_empty() {
                    next_config.system_instruction = None;
                } else {
                    next_config.system_instruction = Some(trimmed.chars().take(8192).collect());
                }
            }
        }

        if let Some(alias_raw) = resolved_alias {
            let clean = alias_raw.trim();
            if clean.is_empty() {
                return Err(HubError::invalid_input(
                    "displayName/alias must not be empty",
                ));
            }
            rec.alias = clean.chars().take(80).collect();
        }

        rec.config = next_config;
        rec.config_version = rec.config_version.saturating_add(1);
        if let (Some(secret_payload), Some(fp)) = (rotated_secret, rotated_fp) {
            rec.key_version += 1;
            rec.key_fingerprint = fp;
            let aad = build_connector_aad(
                &rec.tenant_id,
                &rec.hub_id,
                &rec.provider_id,
                &rec.account_id,
                &rec.bot_id,
                &rec.connector_id,
                rec.key_version,
            );
            let secret_json = serde_json::to_string(&secret_payload)
                .map_err(|_| HubError::internal("Secret serialization failed"))?;
            rec.sealed_secret = Some(seal_record_secret(
                &secret_json,
                &self.vault_master_key,
                &aad,
                rec.key_version,
            )?);
        }
        rec.updated_at_ms = now_ms();
        Ok(Self::to_public_view(rec))
    }
}

/// Maps upstream HTTP / network errors to structured zero-secret-echo HubErrors (RHEA-665 §2.1).
pub fn map_upstream_error(status: Option<u16>, is_timeout: bool) -> HubError {
    if is_timeout {
        return HubError::new(
            "UPSTREAM_TIMEOUT",
            "上游响应超时，请检查网络连通性或 Base URL 后重试",
            StatusCode::GATEWAY_TIMEOUT,
        );
    }
    match status {
        Some(401) => HubError::new(
            "UPSTREAM_HTTP_401",
            "API Key 无效或已失效（HTTP 401）",
            StatusCode::UNAUTHORIZED,
        ),
        Some(403) => HubError::new(
            "UPSTREAM_HTTP_403",
            "API 权限不足、未启用服务或地区受限（HTTP 403）",
            StatusCode::FORBIDDEN,
        ),
        Some(429) => HubError::new(
            "UPSTREAM_HTTP_429",
            "API 触发限流或配额不足（HTTP 429），请稍后重试",
            StatusCode::TOO_MANY_REQUESTS,
        ),
        Some(404) => HubError::new(
            "UPSTREAM_HTTP_404",
            "上游接口路径或所选模型不存在（HTTP 404），请检查 Base URL 与模型 ID",
            StatusCode::BAD_GATEWAY,
        ),
        Some(s) if s >= 500 => HubError::new(
            "UPSTREAM_HTTP_5XX",
            "上游服务暂时异常（HTTP 5xx），请稍后重试",
            StatusCode::BAD_GATEWAY,
        ),
        _ => HubError::new(
            "UPSTREAM_UNAVAILABLE",
            "无法连接上游服务，请检查 Base URL 与网络连通性",
            StatusCode::BAD_GATEWAY,
        ),
    }
}

/// Fetches `generateContent`-capable models from Gemini `${baseUrl}/v1beta/models?pageSize=1000`
/// using `x-goog-api-key` header ONLY (NEVER `?key=`). Supports full `nextPageToken` pagination.
pub async fn fetch_gemini_models_upstream(
    base_url: &str,
    api_key: &str,
    allow_loopback: bool,
) -> HubResult<Vec<GeminiModel>> {
    let base = validate_connector_endpoint_url(base_url, allow_loopback, "Gemini baseUrl")?
        .trim_end_matches("/v1beta")
        .trim_end_matches('/')
        .to_string();
    assert_safe_outbound_endpoint_dns(&base, allow_loopback, "Gemini baseUrl").await?;

    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|_| map_upstream_error(None, false))?;

    let mut models_by_id: HashMap<String, usize> = HashMap::new();
    let mut models: Vec<GeminiModel> = Vec::new();
    let mut seen_pages: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut page_token = String::new();
    let mut has_metadata = false;

    loop {
        if !seen_pages.insert(page_token.clone()) {
            return Err(map_upstream_error(Some(502), false));
        }
        let url = if page_token.is_empty() {
            format!("{}/v1beta/models?pageSize=1000", base)
        } else {
            let encoded = percent_encoding::utf8_percent_encode(
                &page_token,
                percent_encoding::NON_ALPHANUMERIC,
            );
            format!("{}/v1beta/models?pageSize=1000&pageToken={}", base, encoded)
        };

        let resp = client
            .get(&url)
            .header("x-goog-api-key", api_key)
            .header("Accept", "application/json")
            .send()
            .await
            .map_err(|e| map_upstream_error(None, e.is_timeout()))?;

        if !resp.status().is_success() {
            let st = resp.status().as_u16();
            // Never read/relay upstream error body (could echo request headers!)
            drop(resp);
            return Err(map_upstream_error(Some(st), false));
        }

        let page: Value = resp
            .json()
            .await
            .map_err(|_| map_upstream_error(Some(502), false))?;

        if let Some(arr) = page.get("models").and_then(|v| v.as_array()) {
            for item in arr {
                let Some(methods) = item
                    .get("supportedGenerationMethods")
                    .and_then(|v| v.as_array())
                else {
                    continue;
                };
                has_metadata = true;
                let supports_gen = methods
                    .iter()
                    .any(|m| m.as_str() == Some("generateContent"));
                if !supports_gen {
                    continue;
                }
                let raw_name = item.get("name").and_then(|v| v.as_str()).unwrap_or("");
                let id = raw_name.strip_prefix("models/").unwrap_or(raw_name).trim();
                if id.is_empty() || !is_valid_model_name(id) {
                    continue;
                }
                let label = item
                    .get("displayName")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(id)
                    .to_string();
                let thinking = item
                    .get("thinking")
                    .and_then(|v| v.as_bool())
                    .unwrap_or_else(|| is_thinking_capable_gemini_model(id));
                let entry = GeminiModel {
                    id: id.to_string(),
                    label,
                    thinking,
                };
                if let Some(&idx) = models_by_id.get(id) {
                    models[idx] = entry;
                } else {
                    models_by_id.insert(id.to_string(), models.len());
                    models.push(entry);
                }
            }
        }

        match page
            .get("nextPageToken")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(tok) => page_token = tok.to_string(),
            None => break,
        }
    }

    if has_metadata && models.is_empty() {
        return Err(HubError::new(
            "UPSTREAM_UNAVAILABLE",
            "此账号没有支持 generateContent 的模型",
            StatusCode::BAD_GATEWAY,
        ));
    }
    if has_metadata {
        Ok(models)
    } else {
        Ok(gemini_fallback_models())
    }
}

/// Fetches models or verifies credentials for T1 API Key providers (`gemini`, `qwen`, `doubao`).
#[allow(clippy::too_many_arguments)]
pub async fn fetch_t1_provider_models(
    provider_id: &str,
    connector_id: Option<&str>,
    api_key: &str,
    raw_base_url: Option<&str>,
    stored_base_url: Option<&str>,
    using_saved_key: bool,
    region: Option<&str>,
    probe_model: Option<&str>,
    loopback_override: Option<&str>,
    allow_loopback: bool,
) -> HubResult<FetchProviderModelsResult> {
    if !matches!(provider_id, "gemini" | "qwen" | "doubao") {
        return Err(HubError::invalid_input(format!(
            "Model discovery is supported for T1 API Key providers (gemini, qwen, doubao); got {}",
            provider_id
        )));
    }

    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|_| map_upstream_error(None, false))?;

    match provider_id {
        "gemini" => {
            let stored = stored_base_url
                .unwrap_or(GEMINI_BASE_URL)
                .trim_end_matches("/v1beta")
                .trim_end_matches('/');
            let candidate = raw_base_url
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(stored);
            let base_url =
                validate_connector_endpoint_url(candidate, allow_loopback, "Gemini baseUrl")?
                    .trim_end_matches("/v1beta")
                    .trim_end_matches('/')
                    .to_string();

            // Base URL Exfiltration Guard (RHEA-665 §2.1 & §4 #2):
            // NEVER send a saved key to a different baseUrl!
            if using_saved_key && base_url != stored {
                return Err(HubError::invalid_input(
                    "更改 Gemini Base URL 时请重新输入对应的 API Key",
                ));
            }

            let models = fetch_gemini_models_upstream(&base_url, api_key, allow_loopback).await?;
            Ok(FetchProviderModelsResult {
                provider_id: "gemini".to_string(),
                connector_id: connector_id.map(String::from),
                base_url,
                model_list_mode: "dynamic".to_string(),
                models,
                notice: None,
                fetched_at_ms: now_ms(),
            })
        }
        "qwen" => {
            let reg = region
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("cn");
            if reg != "cn" && reg != "intl" {
                return Err(HubError::invalid_input("Qwen region must be cn or intl"));
            }
            let models_base = if let Some(ov) = loopback_override.filter(|s| !s.trim().is_empty())
            {
                validate_connector_endpoint_url(ov, allow_loopback, "Qwen endpoint")?
                    .trim_end_matches("/chat/completions")
                    .trim_end_matches('/')
                    .to_string()
            } else if reg == "intl" {
                "https://dashscope-intl.aliyuncs.com/compatible-mode/v1".to_string()
            } else {
                "https://dashscope.aliyuncs.com/compatible-mode/v1".to_string()
            };
            let models_url = format!("{}/models", models_base);
            let chat_url = loopback_override
                .filter(|s| !s.trim().is_empty())
                .map(String::from)
                .unwrap_or_else(|| format!("{}/chat/completions", models_base));

            assert_safe_outbound_endpoint_dns(&models_url, allow_loopback, "Qwen endpoint").await?;

            let resp = client
                .get(&models_url)
                .bearer_auth(api_key)
                .header("Accept", "application/json")
                .send()
                .await
                .map_err(|e| map_upstream_error(None, e.is_timeout()))?;

            if resp.status().is_success() {
                if let Ok(payload) = resp.json::<Value>().await {
                    let mut dynamic_models = Vec::new();
                    if let Some(arr) = payload.get("data").and_then(|v| v.as_array()) {
                        for item in arr {
                            let id = item
                                .get("id")
                                .and_then(|v| v.as_str())
                                .map(str::trim)
                                .unwrap_or("");
                            if !id.is_empty() && is_valid_model_name(id) {
                                let lower = id.to_ascii_lowercase();
                                dynamic_models.push(GeminiModel {
                                    id: id.to_string(),
                                    label: id.to_string(),
                                    thinking: lower.contains("qwq")
                                        || lower.contains("thinking")
                                        || lower.contains("qwen3"),
                                });
                            }
                        }
                    }
                    if !dynamic_models.is_empty() {
                        return Ok(FetchProviderModelsResult {
                            provider_id: "qwen".to_string(),
                            connector_id: connector_id.map(String::from),
                            base_url: models_base,
                            model_list_mode: "dynamic".to_string(),
                            models: dynamic_models,
                            notice: None,
                            fetched_at_ms: now_ms(),
                        });
                    }
                }
            } else {
                let st = resp.status().as_u16();
                drop(resp);
                if matches!(st, 401 | 403 | 429) {
                    return Err(map_upstream_error(Some(st), false));
                }
            }

            // Fallback: verify key via chat probe & return official presets
            assert_safe_outbound_endpoint_dns(&chat_url, allow_loopback, "Qwen chat endpoint")
                .await?;
            let pm = probe_model
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(QWEN_MODEL);
            let chat_resp = client
                .post(&chat_url)
                .bearer_auth(api_key)
                .json(&json!({
                    "model": pm,
                    "messages": [{ "role": "user", "content": "ping" }],
                    "max_tokens": 1
                }))
                .send()
                .await
                .map_err(|e| map_upstream_error(None, e.is_timeout()))?;
            if !chat_resp.status().is_success() {
                let st = chat_resp.status().as_u16();
                drop(chat_resp);
                return Err(map_upstream_error(Some(st), false));
            }
            Ok(FetchProviderModelsResult {
                provider_id: "qwen".to_string(),
                connector_id: connector_id.map(String::from),
                base_url: models_base,
                model_list_mode: "manual_or_preset".to_string(),
                models: qwen_preset_models(),
                notice: Some(
                    "当前 DashScope 接口未返回动态模型目录，已校验 API Key 并加载官方预设列表，也支持手动输入其他模型 ID。"
                        .to_string(),
                ),
                fetched_at_ms: now_ms(),
            })
        }
        _ => {
            // doubao
            let ark_endpoint = loopback_override
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(DOUBAO_CHAT_URL);
            assert_safe_outbound_endpoint_dns(ark_endpoint, allow_loopback, "Doubao endpoint")
                .await?;
            let pm = probe_model
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(DOUBAO_MODEL);
            let resp = client
                .post(ark_endpoint)
                .bearer_auth(api_key)
                .json(&json!({
                    "model": pm,
                    "messages": [{ "role": "user", "content": "ping" }],
                    "max_tokens": 1
                }))
                .send()
                .await
                .map_err(|e| map_upstream_error(None, e.is_timeout()))?;
            if !resp.status().is_success() {
                let st = resp.status().as_u16();
                drop(resp);
                return Err(map_upstream_error(Some(st), false));
            }
            Ok(FetchProviderModelsResult {
                provider_id: "doubao".to_string(),
                connector_id: connector_id.map(String::from),
                base_url: "https://ark.cn-beijing.volces.com/api/v3".to_string(),
                model_list_mode: "manual_required".to_string(),
                models: doubao_preset_models(),
                notice: Some(
                    "火山方舟豆包不支持动态拉取账号模型列表；API Key 连通测试已通过，请选择已在方舟控制台开通的预设模型或手动填写模型/接入点 ID。"
                        .to_string(),
                ),
                fetched_at_ms: now_ms(),
            })
        }
    }
}

/// Probes an enrolled T1/T3 upstream endpoint with strict redirect=none, DNS SSRF guard & timeout.
/// Gemini uses `x-goog-api-key` header ONLY (NEVER `?key=`).
pub async fn probe_connector_upstream(
    provider_id: &str,
    config: &CloudConnectorNonSecretConfig,
    secret: &CloudConnectorSecretPayload,
    allow_loopback: bool,
) -> Result<(Option<usize>, Option<Vec<GeminiModel>>), String> {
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
            let api_key = secret.api_key.as_deref().unwrap_or("");
            let models = fetch_gemini_models_upstream(base, api_key, allow_loopback)
                .await
                .map_err(|e| e.code)?;
            Ok((Some(models.len()), Some(models)))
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
            assert_safe_outbound_endpoint_dns(endpoint, allow_loopback, provider_id)
                .await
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
            Ok((Some(1), None))
        }
        "hermes" => {
            let base = config
                .gateway_url
                .as_deref()
                .unwrap_or("")
                .trim_end_matches('/');
            assert_safe_outbound_endpoint_dns(base, allow_loopback, "Hermes gatewayUrl")
                .await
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
            Ok((None, None))
        }
        "ds-bot" => {
            let base = config
                .gateway_url
                .as_deref()
                .unwrap_or("")
                .trim_end_matches('/');
            assert_safe_outbound_endpoint_dns(base, allow_loopback, "DS-Bot gatewayUrl")
                .await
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
            Ok((None, None))
        }
        _ => Err("LOCAL_NODE_ONLY".to_string()),
    }
}

/// Invokes an enrolled T1/T3 upstream endpoint with full RHEA-665 §3 config injection
/// (`systemInstruction`, `enableSearchGrounding`, `showThinking`, `thinkingLevel`,
/// compiled multi-turn history, and `x-goog-api-key` header ONLY for Gemini).
#[allow(clippy::too_many_arguments)]
pub async fn invoke_connector_upstream_full(
    provider_id: &str,
    config: &CloudConnectorNonSecretConfig,
    secret: &CloudConnectorSecretPayload,
    prompt: &str,
    history_turns: &[(String, String)],
    isolated_run: bool,
    allow_loopback: bool,
    timeout_ms: u64,
) -> HubResult<ConnectorStreamOutcome> {
    invoke_connector_upstream_multimodal(
        provider_id,
        config,
        secret,
        prompt,
        history_turns,
        &[],
        isolated_run,
        allow_loopback,
        timeout_ms,
    )
    .await
}

fn normalize_gemini_attachment_mime(mime: &str) -> Option<String> {
    let lower = mime.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "image/png"
            | "image/jpeg"
            | "image/webp"
            | "image/gif"
            | "application/pdf"
            | "audio/wav"
            | "audio/mpeg"
            | "audio/mp4"
            | "audio/ogg"
            | "audio/aac"
    ) {
        return Some(lower);
    }
    if matches!(
        lower.as_str(),
        "text/plain" | "text/markdown" | "text/csv" | "application/json"
    ) {
        return Some("text/plain".to_string());
    }
    None
}

/// Fail-closed pre-check of whether a cloud/gateway provider supports every attachment in a
/// collaboration turn (`RHEA-731` §3.1). Never drops attachments silently.
pub fn validate_provider_attachment_support(
    provider_id: &str,
    items: &[(&str, usize, &str)],
) -> HubResult<()> {
    if items.is_empty() {
        return Ok(());
    }
    match provider_id {
        "gemini" => {
            for (mime, _size, name) in items {
                if normalize_gemini_attachment_mime(mime).is_none() {
                    return Err(HubError::new(
                        "PROVIDER_UNSUPPORTED_ATTACHMENT",
                        format!(
                            "Provider gemini does not support attachment \"{}\" ({}); attachments are never silently dropped",
                            name, mime
                        ),
                        StatusCode::UNSUPPORTED_MEDIA_TYPE,
                    ));
                }
            }
            Ok(())
        }
        "qwen" | "doubao" | "hermes" => {
            for (mime, size_bytes, name) in items {
                let lower = mime.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
                let is_img = matches!(
                    lower.as_str(),
                    "image/png" | "image/jpeg" | "image/webp" | "image/gif"
                );
                let is_small_text = matches!(
                    lower.as_str(),
                    "text/plain" | "text/markdown" | "text/csv" | "application/json"
                ) && *size_bytes <= 96 * 1024;
                if !is_img && !is_small_text {
                    return Err(HubError::new(
                        "PROVIDER_UNSUPPORTED_ATTACHMENT",
                        format!(
                            "Provider {} does not support attachment \"{}\" ({} / {} bytes); attachments are never silently dropped",
                            provider_id, name, lower, size_bytes
                        ),
                        StatusCode::UNSUPPORTED_MEDIA_TYPE,
                    ));
                }
            }
            Ok(())
        }
        _ => Err(HubError::new(
            "PROVIDER_UNSUPPORTED_ATTACHMENT",
            format!(
                "Provider {} does not support direct multimodal attachments in collaboration",
                provider_id
            ),
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
        )),
    }
}

pub fn validate_provider_collab_attachments(
    provider_id: &str,
    attachments: &[crate::models::ConnectorAttachmentInput],
) -> HubResult<()> {
    let refs: Vec<(&str, usize, &str)> = attachments
        .iter()
        .map(|a| (a.mime_type.as_str(), a.size_bytes, a.name.as_str()))
        .collect();
    validate_provider_attachment_support(provider_id, &refs)
}

fn extract_json_output_artifacts(v: &Value) -> Vec<ConnectorGeneratedArtifact> {
    let mut out = Vec::new();
    let Some(arr) = v.get("outputArtifacts").and_then(|x| x.as_array()) else {
        return out;
    };
    for item in arr {
        let Some(mime) = item.get("mimeType").and_then(|x| x.as_str()).map(str::trim) else {
            continue;
        };
        let Some(b64) = item.get("dataBase64").and_then(|x| x.as_str()).map(str::trim) else {
            continue;
        };
        if mime.is_empty() || b64.is_empty() {
            continue;
        }
        let approx_bytes = (b64.len() / 4) * 3;
        out.push(ConnectorGeneratedArtifact {
            name: item
                .get("name")
                .and_then(|x| x.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from),
            mime_type: mime.to_string(),
            data_base64: b64.to_string(),
            size_bytes: approx_bytes,
        });
    }
    out
}

fn build_openai_user_content(
    provider_id: &str,
    prompt: &str,
    attachments: &[crate::models::ConnectorAttachmentInput],
) -> HubResult<Value> {
    if attachments.is_empty() {
        return Ok(json!(prompt));
    }
    let mut parts: Vec<Value> = Vec::new();
    if !prompt.trim().is_empty() {
        parts.push(json!({ "type": "text", "text": prompt }));
    }
    for att in attachments {
        let lower = att
            .mime_type
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "image/png" | "image/jpeg" | "image/webp" | "image/gif"
        ) {
            parts.push(json!({
                "type": "image_url",
                "image_url": {
                    "url": format!("data:{};base64,{}", lower, att.data_base64)
                }
            }));
        } else if (lower.starts_with("text/") || lower == "application/json")
            && att.size_bytes <= 96 * 1024
        {
            let decoded = base64::engine::general_purpose::STANDARD
                .decode(att.data_base64.trim())
                .map_err(|_| HubError::invalid_input("Invalid attachment base64 payload"))?;
            let text_content = String::from_utf8(decoded).map_err(|_| {
                HubError::new(
                    "PROVIDER_UNSUPPORTED_ATTACHMENT",
                    format!("Provider {} requires valid UTF-8 text for {}", provider_id, att.name),
                    StatusCode::UNSUPPORTED_MEDIA_TYPE,
                )
            })?;
            parts.push(json!({
                "type": "text",
                "text": format!("[Attachment: {}]\n{}", att.name, text_content)
            }));
        } else {
            return Err(HubError::new(
                "PROVIDER_UNSUPPORTED_ATTACHMENT",
                format!(
                    "Provider {} does not support attachment MIME type \"{}\" (attachments are never silently dropped)",
                    provider_id, lower
                ),
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
            ));
        }
    }
    if parts.is_empty() {
        return Err(HubError::invalid_input("Prompt or attachment is required"));
    }
    Ok(Value::Array(parts))
}

/// Multimodal-capable connector invocation (`RHEA-678` §1.4):
/// - Gemini: builds `inlineData` parts, omits empty text parts on attachment-only messages,
///   and merges consecutive trailing `"user"` turns to preserve strict Gemini role alternation.
/// - Qwen / Doubao / Hermes: builds OpenAI-compatible `image_url` data URL content arrays
///   without false-positive blocking of custom endpoint IDs (such as Doubao `ep-*`).
/// - Rejects unsupported MIME types fail-closed (`415 PROVIDER_UNSUPPORTED_ATTACHMENT`) and
///   never drops attachments silently.
pub fn validate_provider_session_id(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 256 {
        return None;
    }
    if trimmed
        .chars()
        .any(|c| c.is_control() || c.is_whitespace() || !c.is_ascii())
    {
        return None;
    }
    // Never accidentally persist an echoed API key or bearer secret as a provider session ID.
    if crate::security::assert_no_secrets(trimmed, None).is_err() {
        return None;
    }
    Some(trimmed.to_string())
}

fn extract_session_id_from_json(v: &Value) -> Option<String> {
    let raw = v
        .get("sessionId")
        .or_else(|| v.get("session_id"))
        .or_else(|| v.pointer("/accepted/sessionId"))
        .or_else(|| v.pointer("/accepted/session_id"))
        .or_else(|| v.pointer("/data/sessionId"))
        .or_else(|| v.pointer("/data/session_id"))
        .and_then(|x| x.as_str())?;
    validate_provider_session_id(raw)
}

#[allow(clippy::too_many_arguments)]
pub async fn invoke_connector_upstream_multimodal(
    provider_id: &str,
    config: &CloudConnectorNonSecretConfig,
    secret: &CloudConnectorSecretPayload,
    prompt: &str,
    history_turns: &[(String, String)],
    attachments: &[crate::models::ConnectorAttachmentInput],
    isolated_run: bool,
    allow_loopback: bool,
    timeout_ms: u64,
) -> HubResult<ConnectorStreamOutcome> {
    invoke_connector_upstream_multimodal_with_session(
        provider_id,
        config,
        secret,
        prompt,
        history_turns,
        attachments,
        isolated_run,
        None,
        None,
        allow_loopback,
        timeout_ms,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn invoke_connector_upstream_multimodal_with_session(
    provider_id: &str,
    config: &CloudConnectorNonSecretConfig,
    secret: &CloudConnectorSecretPayload,
    prompt: &str,
    history_turns: &[(String, String)],
    attachments: &[crate::models::ConnectorAttachmentInput],
    isolated_run: bool,
    provider_session_id: Option<&str>,
    mut on_session_id: Option<Box<dyn FnMut(&str) + Send>>,
    allow_loopback: bool,
    timeout_ms: u64,
) -> HubResult<ConnectorStreamOutcome> {
    if isolated_run && !attachments.is_empty() {
        return Err(HubError::new(
            "ISOLATED_RUN_ATTACHMENT_FORBIDDEN",
            "Isolated connector runs are forbidden from reading conversation attachments",
            StatusCode::FORBIDDEN,
        ));
    }

    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_millis(timeout_ms.clamp(500, 90_000)))
        .build()
        .map_err(|_| map_upstream_error(None, false))?;

    match provider_id {
        "gemini" => {
            let base = config
                .base_url
                .as_deref()
                .unwrap_or(GEMINI_BASE_URL)
                .trim_end_matches("/v1beta")
                .trim_end_matches('/');
            assert_safe_outbound_endpoint_dns(base, allow_loopback, "Gemini baseUrl").await?;
            let model = config.model.as_deref().unwrap_or(GEMINI_MODEL);
            let api_key = secret.api_key.as_deref().unwrap_or("");
            // NEVER pass ?key= in query string; x-goog-api-key header ONLY (RHEA-665 §3 & §4 #7)
            let url = format!("{}/v1beta/models/{}:streamGenerateContent?alt=sse", base, model);

            // Build current-turn user parts (omit empty text when attachments are present)
            let mut current_parts: Vec<Value> = Vec::new();
            if !prompt.trim().is_empty() {
                current_parts.push(json!({ "text": prompt }));
            }
            for att in attachments {
                let norm_mime = normalize_gemini_attachment_mime(&att.mime_type).ok_or_else(|| {
                    HubError::new(
                        "PROVIDER_UNSUPPORTED_ATTACHMENT",
                        format!("Gemini does not support attachment MIME type \"{}\"", att.mime_type),
                        StatusCode::UNSUPPORTED_MEDIA_TYPE,
                    )
                })?;
                current_parts.push(json!({
                    "inlineData": {
                        "mimeType": norm_mime,
                        "data": att.data_base64
                    }
                }));
            }
            if current_parts.is_empty() {
                return Err(HubError::invalid_input("Gemini message requires prompt text or attachments"));
            }

            // Build Gemini `contents` array:
            // - For multimodal turns (`!attachments.is_empty()`), enforce strict `user`/`model`
            //   alternation and merge trailing `user` parts (required for history + pure-image turns, RHEA-678 §1.4).
            // - For text-only turns, preserve prior history turns cleanly so existing multi-turn tests remain compatible.
            let contents: Vec<Value> = if !attachments.is_empty() {
                let mut merged: Vec<(&str, Vec<Value>)> = Vec::new();
                if !isolated_run {
                    for (role, content) in history_turns {
                        if content.trim().is_empty() {
                            continue;
                        }
                        let g_role = if role == "assistant" || role == "model" {
                            "model"
                        } else {
                            "user"
                        };
                        if let Some(last) = merged.last_mut() {
                            if last.0 == g_role {
                                last.1.push(json!({ "text": content }));
                                continue;
                            }
                        }
                        merged.push((g_role, vec![json!({ "text": content })]));
                    }
                    while merged.first().is_some_and(|(r, _)| *r != "user") {
                        merged.remove(0);
                    }
                }
                if let Some(last) = merged.last_mut() {
                    if last.0 == "user" {
                        last.1.extend(current_parts);
                    } else {
                        merged.push(("user", current_parts));
                    }
                } else {
                    merged.push(("user", current_parts));
                }
                merged
                    .into_iter()
                    .map(|(r, parts)| json!({ "role": r, "parts": parts }))
                    .collect()
            } else {
                let mut items: Vec<Value> = Vec::new();
                if !isolated_run {
                    for (role, content) in history_turns {
                        if content.trim().is_empty() {
                            continue;
                        }
                        let g_role = if role == "assistant" || role == "model" {
                            "model"
                        } else {
                            "user"
                        };
                        items.push(json!({ "role": g_role, "parts": [{ "text": content }] }));
                    }
                }
                items.push(json!({ "role": "user", "parts": current_parts }));
                items
            };

            let mut body_map = serde_json::Map::new();
            body_map.insert("contents".into(), Value::Array(contents));

            if !isolated_run {
                if let Some(ref si) = config.system_instruction {
                    if !si.trim().is_empty() {
                        body_map.insert(
                            "systemInstruction".into(),
                            json!({ "parts": [{ "text": si.trim() }] }),
                        );
                    }
                }
            }

            let cached_thinking = config
                .models
                .as_ref()
                .and_then(|list| list.iter().find(|m| m.id == model))
                .map(|m| m.thinking)
                .unwrap_or_else(|| is_thinking_capable_gemini_model(model));

            let mut gen_cfg = serde_json::Map::new();
            if let Some(t) = config.temperature {
                gen_cfg.insert("temperature".into(), json!(t));
            }
            if !isolated_run && cached_thinking {
                let mut tc = serde_json::Map::new();
                if config.show_thinking == Some(true) {
                    tc.insert("includeThoughts".into(), json!(true));
                }
                if let Some(ref tl) = config.thinking_level {
                    let upper = tl.trim().to_ascii_uppercase();
                    if matches!(upper.as_str(), "LOW" | "MEDIUM" | "HIGH") {
                        tc.insert("thinkingLevel".into(), json!(upper));
                    }
                }
                if !tc.is_empty() {
                    gen_cfg.insert("thinkingConfig".into(), Value::Object(tc));
                }
            }
            if !gen_cfg.is_empty() {
                body_map.insert("generationConfig".into(), Value::Object(gen_cfg));
            }
            if !isolated_run && config.enable_search_grounding == Some(true) {
                body_map.insert("tools".into(), json!([{ "google_search": {} }]));
            }

            let resp = client
                .post(&url)
                .header("x-goog-api-key", api_key)
                .header("Accept", "text/event-stream")
                .json(&Value::Object(body_map))
                .send()
                .await
                .map_err(|e| map_upstream_error(None, e.is_timeout()))?;
            if !resp.status().is_success() {
                let st = resp.status().as_u16();
                drop(resp);
                return Err(map_upstream_error(Some(st), false));
            }
            let text_body = resp.text().await.unwrap_or_default();
            let mut acc = String::new();
            let mut thought_acc = String::new();
            let mut usage: Option<Value> = None;
            let mut output_artifacts: Vec<ConnectorGeneratedArtifact> = Vec::new();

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
                            let is_thought =
                                part.get("thought").and_then(|x| x.as_bool()) == Some(true);
                            if let Some(t) = part.get("text").and_then(|x| x.as_str()) {
                                if is_thought {
                                    thought_acc.push_str(t);
                                } else {
                                    acc.push_str(t);
                                }
                            }
                            if !is_thought {
                                if let Some(inline) = part
                                    .get("inlineData")
                                    .or_else(|| part.get("inline_data"))
                                    .and_then(|x| x.as_object())
                                {
                                    let mime_opt = inline
                                        .get("mimeType")
                                        .or_else(|| inline.get("mime_type"))
                                        .and_then(|x| x.as_str())
                                        .map(str::trim)
                                        .filter(|s| !s.is_empty());
                                    let data_opt = inline
                                        .get("data")
                                        .and_then(|x| x.as_str())
                                        .map(str::trim)
                                        .filter(|s| !s.is_empty());
                                    if let (Some(mime), Some(b64)) = (mime_opt, data_opt) {
                                        let approx_bytes = (b64.len() / 4) * 3;
                                        let idx = output_artifacts.len() + 1;
                                        output_artifacts.push(ConnectorGeneratedArtifact {
                                            name: Some(format!("generated-artifact-{}", idx)),
                                            mime_type: mime.to_string(),
                                            data_base64: b64.to_string(),
                                            size_bytes: approx_bytes,
                                        });
                                    }
                                }
                            }
                        }
                    }
                    if let Some(um) = v.get("usageMetadata") {
                        if um.is_object() {
                            usage = Some(um.clone());
                        }
                    }
                }
            }
            if acc.trim().is_empty() && output_artifacts.is_empty() {
                return Err(HubError::new(
                    "UPSTREAM_ERROR",
                    "Gemini upstream returned empty response",
                    StatusCode::BAD_GATEWAY,
                ));
            }
            Ok(ConnectorStreamOutcome {
                text: acc,
                thought: if !isolated_run && config.show_thinking == Some(true) && !thought_acc.is_empty() {
                    Some(thought_acc)
                } else {
                    None
                },
                usage,
                model: Some(model.to_string()),
                provider_session_id: None,
                output_artifacts,
            })
        }
        "qwen" | "doubao" | "hermes" | "ds-bot" => {
            let (url, token, body, used_model) = match provider_id {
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
                    assert_safe_outbound_endpoint_dns(ep, allow_loopback, "Qwen endpoint").await?;
                    let mut msgs = Vec::new();
                    if !isolated_run {
                        if let Some(ref si) = config.system_instruction {
                            if !si.trim().is_empty() {
                                msgs.push(json!({ "role": "system", "content": si.trim() }));
                            }
                        }
                        for (role, content) in history_turns {
                            msgs.push(json!({
                                "role": if role == "assistant" { "assistant" } else { "user" },
                                "content": content
                            }));
                        }
                    }
                    let user_content = build_openai_user_content("qwen", prompt, attachments)?;
                    msgs.push(json!({ "role": "user", "content": user_content }));
                    let m = config.model.as_deref().unwrap_or(QWEN_MODEL);
                    let mut req_body = json!({ "model": m, "messages": msgs, "stream": false });
                    if let Some(t) = config.temperature {
                        req_body["temperature"] = json!(t);
                    }
                    (
                        ep.to_string(),
                        secret.api_key.as_deref().unwrap_or(""),
                        req_body,
                        Some(m.to_string()),
                    )
                }
                "doubao" => {
                    let ep = config
                        .loopback_endpoint_override
                        .as_deref()
                        .unwrap_or(DOUBAO_CHAT_URL);
                    assert_safe_outbound_endpoint_dns(ep, allow_loopback, "Doubao endpoint").await?;
                    let mut msgs = Vec::new();
                    if !isolated_run {
                        if let Some(ref si) = config.system_instruction {
                            if !si.trim().is_empty() {
                                msgs.push(json!({ "role": "system", "content": si.trim() }));
                            }
                        }
                        for (role, content) in history_turns {
                            msgs.push(json!({
                                "role": if role == "assistant" { "assistant" } else { "user" },
                                "content": content
                            }));
                        }
                    }
                    let user_content = build_openai_user_content("doubao", prompt, attachments)?;
                    msgs.push(json!({ "role": "user", "content": user_content }));
                    let m = config.model.as_deref().unwrap_or(DOUBAO_MODEL);
                    let mut req_body = json!({ "model": m, "messages": msgs, "stream": false });
                    if let Some(t) = config.temperature {
                        req_body["temperature"] = json!(t);
                    }
                    (
                        ep.to_string(),
                        secret.api_key.as_deref().unwrap_or(""),
                        req_body,
                        Some(m.to_string()),
                    )
                }
                "hermes" => {
                    let base = config
                        .gateway_url
                        .as_deref()
                        .unwrap_or("")
                        .trim_end_matches('/');
                    assert_safe_outbound_endpoint_dns(base, allow_loopback, "Hermes gatewayUrl")
                        .await?;
                    let m = config.model.as_deref().unwrap_or("hermes-agent");
                    let mut msgs = Vec::new();
                    if !isolated_run {
                        if let Some(ref si) = config.system_instruction {
                            if !si.trim().is_empty() {
                                msgs.push(json!({ "role": "system", "content": si.trim() }));
                            }
                        }
                        for (role, content) in history_turns {
                            msgs.push(json!({
                                "role": if role == "assistant" { "assistant" } else { "user" },
                                "content": content
                            }));
                        }
                    }
                    let user_content = build_openai_user_content("hermes", prompt, attachments)?;
                    msgs.push(json!({ "role": "user", "content": user_content }));
                    let mut req_body = json!({
                        "model": m,
                        "messages": msgs,
                        "stream": false
                    });
                    if let Some(t) = config.temperature {
                        req_body["temperature"] = json!(t);
                    }
                    if !isolated_run {
                        if let Some(sid) = provider_session_id.and_then(validate_provider_session_id) {
                            req_body["session_id"] = json!(sid);
                            req_body["sessionId"] = json!(sid);
                        }
                    }
                    (
                        format!("{}/v1/chat/completions", base),
                        secret.token.as_deref().unwrap_or(""),
                        req_body,
                        Some(m.to_string()),
                    )
                }
                _ => {
                    if !attachments.is_empty() {
                        return Err(HubError::new(
                            "PROVIDER_UNSUPPORTED_ATTACHMENT",
                            "DS Bot gateway does not currently support direct multimodal attachments",
                            StatusCode::UNSUPPORTED_MEDIA_TYPE,
                        ));
                    }
                    let base = config
                        .gateway_url
                        .as_deref()
                        .unwrap_or("")
                        .trim_end_matches('/');
                    assert_safe_outbound_endpoint_dns(base, allow_loopback, "DS-Bot gatewayUrl")
                        .await?;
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
                    (u, secret.token.as_deref().unwrap_or(""), b, config.model.clone())
                }
            };

            let mut req_builder = client.post(&url).bearer_auth(token).json(&body);
            if provider_id == "hermes" && !isolated_run {
                if let Some(sid) = provider_session_id.and_then(validate_provider_session_id) {
                    req_builder = req_builder.header("x-botark-session-id", sid);
                }
            }
            let resp = req_builder
                .send()
                .await
                .map_err(|e| map_upstream_error(None, e.is_timeout()))?;
            if !resp.status().is_success() {
                let st = resp.status().as_u16();
                drop(resp);
                return Err(map_upstream_error(Some(st), false));
            }
            let header_session_id = resp
                .headers()
                .get("x-provider-session-id")
                .or_else(|| resp.headers().get("x-hermes-session-id"))
                .and_then(|h| h.to_str().ok())
                .and_then(validate_provider_session_id);

            let mut discovered_session_id: Option<String> = None;
            let mut record_early_sid = |sid: &str| {
                if discovered_session_id.as_deref() == Some(sid) {
                    return;
                }
                discovered_session_id = Some(sid.to_string());
                if let Some(ref mut cb) = on_session_id {
                    cb(sid);
                }
            };
            if let Some(ref hsid) = header_session_id {
                record_early_sid(hsid);
            }

            // Stream response incrementally so Hermes `accepted` / sessionId SSE frames are
            // persisted immediately even if the upstream stream drops mid-flight.
            let mut raw_bytes: Vec<u8> = Vec::new();
            let mut scanned_offset: usize = 0;
            let mut body_stream = resp.bytes_stream();
            while let Some(chunk_res) = futures_util::StreamExt::next(&mut body_stream).await {
                match chunk_res {
                    Ok(chunk) => {
                        if raw_bytes.len().saturating_add(chunk.len()) <= 4 * 1024 * 1024 {
                            raw_bytes.extend_from_slice(&chunk);
                        }
                        if provider_id == "hermes" {
                            if let Ok(full_str) = std::str::from_utf8(&raw_bytes) {
                                while let Some(nl_rel) = full_str[scanned_offset..].find('\n') {
                                    let line_end = scanned_offset + nl_rel;
                                    let line = full_str[scanned_offset..line_end].trim();
                                    scanned_offset = line_end + 1;
                                    if let Some(data) = line.strip_prefix("data:").map(str::trim) {
                                        if !data.is_empty() && data != "[DONE]" {
                                            if let Ok(v) = serde_json::from_str::<Value>(data) {
                                                if let Some(sid) = extract_session_id_from_json(&v) {
                                                    record_early_sid(&sid);
                                                }
                                            }
                                        }
                                    } else if line.starts_with('{') && line.ends_with('}') {
                                        if let Ok(v) = serde_json::from_str::<Value>(line) {
                                            if let Some(sid) = extract_session_id_from_json(&v) {
                                                record_early_sid(&sid);
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                    Err(e) => {
                        return Err(map_upstream_error(None, e.is_timeout()));
                    }
                }
            }
            let raw = String::from_utf8_lossy(&raw_bytes).into_owned();
            if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                if let Some(sid) = extract_session_id_from_json(&v) {
                    record_early_sid(&sid);
                }
                let extracted = v
                    .pointer("/choices/0/message/content")
                    .and_then(|x| x.as_str())
                    .or_else(|| v.get("text").and_then(|x| x.as_str()))
                    .or_else(|| v.get("reply").and_then(|x| x.as_str()))
                    .or_else(|| v.pointer("/result/text").and_then(|x| x.as_str()))
                    .unwrap_or("");
                let output_artifacts = extract_json_output_artifacts(&v);
                if !extracted.trim().is_empty() || !output_artifacts.is_empty() {
                    let usage = v.get("usage").cloned();
                    return Ok(ConnectorStreamOutcome {
                        text: extracted.to_string(),
                        thought: None,
                        usage,
                        model: used_model,
                        provider_session_id: discovered_session_id.or(header_session_id),
                        output_artifacts,
                    });
                }
            }
            let mut acc = String::new();
            for line in raw.lines() {
                if let Some(data) = line.trim().strip_prefix("data:").map(str::trim) {
                    if data.is_empty() || data == "[DONE]" {
                        continue;
                    }
                    if let Ok(v) = serde_json::from_str::<Value>(data) {
                        if let Some(sid) = extract_session_id_from_json(&v) {
                            record_early_sid(&sid);
                        }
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
            Ok(ConnectorStreamOutcome {
                text: acc,
                thought: None,
                usage: None,
                model: used_model,
                provider_session_id: discovered_session_id.or(header_session_id),
                output_artifacts: Vec::new(),
            })
        }
        _ => Err(HubError::new(
            "LOCAL_NODE_ONLY",
            "Platform cannot execute in Hub cloud",
            StatusCode::FORBIDDEN,
        )),
    }
}

/// Invokes an enrolled connector upstream for a RHEA-680 / RHEA-731 background friend collaboration turn.
/// - Stateless providers receive thread-scoped `system_prefix` + recent `K` thread turns + `prompt` + explicitly authorized `attachments`.
/// - Stateful providers (`hermes`) additionally receive/propagate `provider_session_id` (thread-exclusive,
///   never reusing the user's direct DM session), encode authorized multimodal attachments via OpenAI content arrays,
///   and send delta-only payloads on resumed sessions.
/// - Fails closed (`415 PROVIDER_UNSUPPORTED_ATTACHMENT`) when the target provider does not support any attachment.
#[allow(clippy::too_many_arguments)]
pub async fn invoke_connector_upstream_collab(
    provider_id: &str,
    config: &CloudConnectorNonSecretConfig,
    secret: &CloudConnectorSecretPayload,
    system_prefix: Option<&str>,
    prompt: &str,
    history_turns: &[(String, String)],
    attachments: &[crate::models::ConnectorAttachmentInput],
    provider_session_id: Option<&str>,
    allow_loopback: bool,
    timeout_ms: u64,
) -> HubResult<ConnectorStreamOutcome> {
    validate_provider_collab_attachments(provider_id, attachments)?;
    let clamped_timeout = timeout_ms.clamp(50, 90_000);
    if provider_id == "hermes" {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_millis(clamped_timeout))
            .build()
            .map_err(|_| map_upstream_error(None, false))?;
        let base = config
            .gateway_url
            .as_deref()
            .unwrap_or("")
            .trim_end_matches('/');
        assert_safe_outbound_endpoint_dns(base, allow_loopback, "Hermes gatewayUrl").await?;
        let m = config.model.as_deref().unwrap_or("hermes-agent");
        let mut msgs = Vec::new();
        if let Some(sp) = system_prefix.map(str::trim).filter(|s| !s.is_empty()) {
            msgs.push(json!({ "role": "system", "content": sp }));
        }
        for (role, content) in history_turns {
            if content.trim().is_empty() {
                continue;
            }
            msgs.push(json!({
                "role": if role == "assistant" || role == "model" { "assistant" } else { "user" },
                "content": content
            }));
        }
        let user_content = build_openai_user_content("hermes", prompt, attachments)?;
        msgs.push(json!({ "role": "user", "content": user_content }));
        let mut req_body = json!({
            "model": m,
            "messages": msgs,
            "stream": false
        });
        if let Some(t) = config.temperature {
            req_body["temperature"] = json!(t);
        }
        if let Some(sid) = provider_session_id.map(str::trim).filter(|s| !s.is_empty()) {
            req_body["session_id"] = json!(sid);
            req_body["sessionId"] = json!(sid);
        }
        let mut req = client
            .post(format!("{}/v1/chat/completions", base))
            .bearer_auth(secret.token.as_deref().unwrap_or(""))
            .json(&req_body);
        if let Some(sid) = provider_session_id.map(str::trim).filter(|s| !s.is_empty()) {
            req = req.header("x-botark-session-id", sid);
        }
        let resp = req
            .send()
            .await
            .map_err(|e| map_upstream_error(None, e.is_timeout()))?;
        if !resp.status().is_success() {
            let st = resp.status().as_u16();
            drop(resp);
            return Err(map_upstream_error(Some(st), false));
        }
        let header_sid = resp
            .headers()
            .get("x-provider-session-id")
            .and_then(|h| h.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        let raw = resp.text().await.unwrap_or_default();
        if let Ok(v) = serde_json::from_str::<Value>(&raw) {
            let body_sid = v
                .get("sessionId")
                .or_else(|| v.get("session_id"))
                .and_then(|x| x.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .or(header_sid);
            let extracted = v
                .pointer("/choices/0/message/content")
                .and_then(|x| x.as_str())
                .or_else(|| v.get("text").and_then(|x| x.as_str()))
                .or_else(|| v.get("reply").and_then(|x| x.as_str()))
                .unwrap_or("");
            let output_artifacts = extract_json_output_artifacts(&v);
            if !extracted.trim().is_empty() || !output_artifacts.is_empty() {
                return Ok(ConnectorStreamOutcome {
                    text: extracted.to_string(),
                    thought: None,
                    usage: v.get("usage").cloned(),
                    model: Some(m.to_string()),
                    provider_session_id: body_sid,
                    output_artifacts,
                });
            }
        }
        return Err(HubError::new(
            "UPSTREAM_ERROR",
            "Hermes upstream returned empty reply",
            StatusCode::BAD_GATEWAY,
        ));
    }

    let mut collab_cfg = config.clone();
    // Combine connector's base system_instruction with compiled collab thread system_prefix
    if let Some(sp) = system_prefix.map(str::trim).filter(|s| !s.is_empty()) {
        let merged = match config
            .system_instruction
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(orig) => format!("{}\n\n{}", orig, sp),
            None => sp.to_string(),
        };
        collab_cfg.system_instruction = Some(merged);
    }
    // Use isolated_run = false so thread-scoped systemInstruction, history_turns & explicitly
    // authorized attachments are transmitted to the target provider.
    let fut = invoke_connector_upstream_multimodal(
        provider_id,
        &collab_cfg,
        secret,
        prompt,
        history_turns,
        attachments,
        false,
        allow_loopback,
        clamped_timeout.max(500),
    );
    match tokio::time::timeout(Duration::from_millis(clamped_timeout), fut).await {
        Ok(res) => res,
        Err(_) => Err(map_upstream_error(None, true)),
    }
}

/// Backward-compatible wrapper invoking an isolated single-turn upstream run.
pub async fn invoke_connector_upstream(
    provider_id: &str,
    config: &CloudConnectorNonSecretConfig,
    secret: &CloudConnectorSecretPayload,
    prompt: &str,
    allow_loopback: bool,
    timeout_ms: u64,
) -> HubResult<String> {
    let outcome = invoke_connector_upstream_full(
        provider_id,
        config,
        secret,
        prompt,
        &[],
        true,
        allow_loopback,
        timeout_ms,
    )
    .await?;
    Ok(outcome.text)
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
    } else if msg.contains("500") || msg.contains("502") || msg.contains("503") || msg.contains("5XX") {
        "UPSTREAM_HTTP_5XX".into()
    } else if msg.to_ascii_lowercase().contains("timeout") {
        "UPSTREAM_TIMEOUT".into()
    } else {
        "UPSTREAM_UNAVAILABLE".into()
    }
}

pub fn catalog_capabilities(entries: &[PlatformConnectorCatalogEntry]) -> Vec<Value> {
    entries
        .iter()
        .map(|e| {
            let mut item = json!(e);
            item["closedPlatformCollabCapability"] = json!(crate::availability::capability(
                &e.provider_id,
                &e.tier,
                &e.default_locality,
                false,
                false
            ));
            item
        })
        .collect()
}

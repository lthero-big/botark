//! Tokio + Axum HTTP & RFC 6455 WebSocket Server implementing 100% of the BotArk Hub API,
//! same-origin `--web-dist` static SPA mounting with security headers, CORS allowlisting,
//! pre-auth rate limiting, URL query token ban, and instant WS revocation disconnect.

use crate::availability::resolve_hub_bot_availability;
use crate::connectors::{
    fetch_t1_provider_models, get_catalog_entry,
    invoke_connector_upstream_multimodal_with_session, list_connector_catalog,
    probe_connector_upstream, sanitize_upstream_error, CloudConnectorTestResult, ConnectorRunChunk,
    EnrollConnectorInput, FetchProviderModelsInput, UpdateConnectorConfigInput,
};
use crate::context_governance::{build_bidirectional_contracts_payload, CorrectRoomMemoryInput};
use crate::crypto::{now_ms, random_hex, sha256_hex};
use crate::delegation::{
    build_controlled_friend_directory_prompt_for_kind, build_group_speaker_role_boundary_prompt,
    consult_scope, has_group_delegation_intent, is_negated_friend_delegation, is_parallel_group_peer_mention,
    parse_structured_friend_dm_directive, resolve_authorized_directive_targets,
    AutonomousFriendDmInput, ConsultScope, ControlledDelegationInput, DelegateParallelInput, DelegationEngine,
};
use crate::error::{HubError, HubResult};
use crate::hub_state::consult;
use crate::hub_state::connector_dedup::{
    AcquireConnectorRunSlotOutcome, ConnectorRunDedupMode, ConnectorRunLeaderTicket,
    ConnectorRunSlotKey, LeaderFlightGuard, SingleflightOutcome, ABORT_REASON_NONE,
    ABORT_REASON_REVOKED,
};
use crate::hub_state::{bot_groups, CookieTransportSpec, HubEngine, WsOutgoingSignal};
use crate::models::{
    compute_effective_collab_idempotency_key, AuthorizedNodeWorkspace, BotRouteTuple,
    CollabMediaRefSummary, ConnectorAttachmentInput, ConnectorRunDedupState, DeviceGrantView,
    InternalBotAuthor, MessageReference, MessageVisibility, OfflineQueuePolicy,
    OfflineQueueReplayItem, RefreshTransport, RelayMediaCapabilities, RequestContext,
    WorkspaceOriginMetadata,
};
use crate::security::{
    assert_directory_minimal_metadata, assert_no_auth_payload_secrets,
    assert_no_local_credential_upload, assert_no_url_query_token,
    build_clear_refresh_cookie_header, canonicalize_origin_header, expected_refresh_cookie_name,
    is_valid_idempotency_key, parse_client_capabilities_header, resolve_allowed_cors_origin,
    resolve_effective_scheme, scan_cookie_headers, validate_sec_fetch_site_same_origin,
    validate_single_host_header, EffectiveScheme, ProxyHeaderError, CORS_ALLOWED_HEADERS,
    CORS_ALLOWED_METHODS, CORS_EXPOSED_HEADERS,
};
use axum::body::{Body, Bytes};
use axum::extract::ws::{CloseFrame, Message as WsMessage, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, DefaultBodyLimit, Path, Query, State};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Method, Request, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, patch, post, put};
use axum::{Json, Router};
use futures_util::{SinkExt, StreamExt};
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::path::{Component, Path as StdPath, PathBuf};
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::Arc;
use tokio::sync::mpsc;

#[derive(Clone)]
pub struct AppState {
    pub hub: Arc<HubEngine>,
    pub delegation: Arc<DelegationEngine>,
}

/// Authoritative TCP listener port injected per `TcpListener` instance (`RHEA-708` §1.2).
/// Never derived from client-supplied `Host` headers.
#[derive(Debug, Clone, Copy)]
pub struct LocalListenPort(pub u16);

pub fn build_router_for_port(state: AppState, listen_port: u16) -> Router {
    build_router(state).layer(axum::Extension(LocalListenPort(listen_port)))
}

pub fn build_router(state: AppState) -> Router {
    let api = Router::new()
        // Health & Handshake (unauthenticated; no operational stats leaked)
        .route("/health", get(handle_health))
        .route("/api/hub/v1/health", get(handle_health))
        .route("/api/hub/v1/handshake", get(handle_health))
        // Authenticated Operational Stats & Config Sync Catch-Up
        .route("/api/hub/v1/stats", get(handle_auth_stats))
        .route("/api/hub/v1/config/events", get(handle_pull_config_events))
        // User Auth & Device Governance
        .route("/api/hub/v1/auth/invites/{token}", get(handle_preview))
        .route(
            "/api/hub/v1/auth/invites/{token}/activate",
            post(handle_activation),
        )
        .route("/api/hub/v1/auth/register", post(handle_registration))
        .route("/api/hub/v1/auth/bootstrap", post(handle_registration))
        .route("/api/hub/v1/auth/methods", get(handle_methods))
        .route("/api/hub/v1/auth/identities", get(handle_auth_identities))
        .route("/api/hub/v1/auth/oauth/exchange", post(handle_oauth_exchange))
        .route(
            "/api/hub/v1/auth/oauth/{provider}/start",
            get(handle_oauth_start).post(handle_oauth_start),
        )
        .route(
            "/api/hub/v1/auth/oauth/{provider}/link/start",
            post(handle_oauth_link_start),
        )
        .route(
            "/api/hub/v1/auth/oauth/{provider}/callback",
            get(handle_oauth_callback),
        )
        .route(
            "/api/hub/v1/auth/oauth/{provider}",
            delete(handle_oauth_unlink),
        )
        .route(
            "/api/hub/v1/auth/password/change",
            post(handle_change_password),
        )
        .route(
            "/api/hub/v1/auth/pairing/challenges",
            post(handle_self_pairing),
        )
        .route(
            "/api/hub/v1/admin/{*path}",
            get(handle_admin)
                .post(handle_admin)
                .patch(handle_admin)
                .delete(handle_admin),
        )
        .route("/api/hub/v1/auth/login", post(handle_auth_login))
        .route("/api/hub/v1/auth/refresh", post(handle_auth_refresh))
        .route("/api/hub/v1/auth/me", get(handle_auth_me))
        .route("/api/hub/v1/auth/devices", get(handle_auth_devices))
        .route(
            "/api/hub/v1/auth/devices/archive-revoked",
            post(handle_auth_archive_revoked),
        )
        .route(
            "/api/hub/v1/auth/devices/{device_id}/archive",
            post(handle_auth_archive_device),
        )
        .route(
            "/api/hub/v1/auth/devices/{device_id}/revoke",
            post(handle_auth_revoke_device),
        )
        .route(
            "/api/hub/v1/auth/devices/{device_id}",
            delete(handle_auth_delete_device),
        )
        .route("/api/hub/v1/auth/logout", post(handle_auth_logout))
        // Pairing, Sessions & WS Tickets
        .route("/api/hub/v1/ws/tickets", post(handle_ws_ticket))
        .route("/api/hub/v1/pairing/challenges", post(handle_pairing_issue))
        .route("/api/hub/v1/pairing/complete", post(handle_pairing_complete))
        .route("/api/hub/v1/sessions/refresh", post(handle_session_refresh))
        .route(
            "/api/hub/v1/devices/{device_id}/revoke",
            post(handle_device_revoke),
        )
        // WebSocket (canonical + compat path)
        .route("/api/hub/v1/ws", get(handle_ws_upgrade))
        .route("/ws/hub/v1", get(handle_ws_upgrade))
        // Conversations, Participants, Messages, Search, Pin, Attachments & Sync
        .route(
            "/api/hub/v1/conversations/previews",
            get(handle_conv_previews),
        )
        .route(
            "/api/hub/v1/conversations/direct",
            post(handle_get_or_create_direct_conversation),
        )
        .route("/api/hub/v1/conversations", post(handle_create_conversation))
        .route(
            "/api/hub/v1/conversations/{conversation_id}",
            patch(handle_patch_conversation).delete(handle_delete_conversation),
        )
        .route(
            "/api/hub/v1/conversations/{conversation_id}/pin",
            post(handle_pin_conversation),
        )
        .route(
            "/api/hub/v1/conversations/{conversation_id}/participants",
            post(handle_add_participant),
        )
        .route(
            "/api/hub/v1/conversations/{conversation_id}/participants/{participant_id}",
            delete(handle_remove_participant),
        )
        .route(
            "/api/hub/v1/conversations/{conversation_id}/dispatch",
            post(handle_dispatch_bots),
        )
        .route(
            "/api/hub/v1/conversations/{conversation_id}/relay-jobs",
            get(handle_list_group_relay_jobs),
        )
        .route(
            "/api/hub/v1/conversations/{conversation_id}/relay-jobs/{job_id}/cancel",
            post(handle_cancel_group_relay_job),
        )
        .route(
            "/api/hub/v1/conversations/{conversation_id}/messages",
            get(handle_list_conversation_messages).post(handle_post_message),
        )
        .route(
            "/api/hub/v1/conversations/{conversation_id}/messages/search",
            get(handle_search_messages),
        )
        .route(
            "/api/hub/v1/conversations/{conversation_id}/messages/{message_id}/context",
            get(handle_get_message_context),
        )
        .route(
            "/api/hub/v1/conversations/{conversation_id}/messages/{message_id}",
            patch(handle_edit_message).delete(handle_delete_message),
        )
        .route(
            "/api/hub/v1/messages/references/resolve",
            post(handle_resolve_message_references),
        )
        .route(
            "/api/hub/v1/conversations/{conversation_id}/attachments",
            post(handle_upload_attachment)
                .layer(DefaultBodyLimit::max(28 * 1024 * 1024)),
        )
        .route(
            "/api/hub/v1/conversations/{conversation_id}/attachments/{attachment_id}",
            get(handle_fetch_attachment),
        )
        .route(
            "/api/hub/v1/conversations/{conversation_id}/workspaces",
            get(handle_list_conversation_workspaces),
        )
        .route(
            "/api/hub/v1/conversations/{conversation_id}/workspaces/{workspace_id}/authorize-op",
            post(handle_authorize_workspace_op),
        )
        .route(
            "/api/hub/v1/conversations/{conversation_id}/{kind}/{resource_id}/authorize",
            post(handle_authorize_resource),
        )
        .route(
            "/api/hub/v1/conversations/{conversation_id}/events",
            get(handle_pull_conv_events),
        )
        .route(
            "/api/hub/v1/conversations/{conversation_id}/snapshot",
            get(handle_conv_snapshot),
        )
        .route(
            "/api/hub/v1/conversations/{conversation_id}/cursor",
            post(handle_ack_cursor),
        )
        .route(
            "/api/hub/v1/conversations/{conversation_id}/context-preview",
            get(handle_conv_context_preview),
        )
        .route(
            "/api/hub/v1/conversations/{conversation_id}/memory",
            get(handle_get_conv_memory).patch(handle_patch_conv_memory),
        )
        .route(
            "/api/hub/v1/conversations/{conversation_id}/offline-replay",
            post(handle_offline_replay),
        )
        .route(
            "/api/hub/v1/conversations/{conversation_id}/relay/continue",
            post(handle_continue_conversation_relay),
        )
        .route(
            "/api/hub/v1/conversations/{conversation_id}/export",
            get(handle_export_conversation),
        )
        .route(
            "/api/hub/v1/prompt-templates",
            get(handle_list_prompt_templates).post(handle_upsert_prompt_template),
        )
        .route(
            "/api/hub/v1/prompt-templates/{template_id}",
            patch(handle_update_prompt_template).delete(handle_delete_prompt_template),
        )
        .route("/api/hub/v1/events", get(handle_pull_global_events))
        .route("/api/hub/v1/messages/search", get(handle_global_search_messages))
        .route("/api/hub/v1/audit", get(handle_list_audit))
        // Multi-Account Policy, Workspace Contacts, Bot Directory & Execution Nodes
        .route(
            "/api/hub/v1/accounts/policy",
            get(handle_get_account_policy).post(handle_set_account_policy),
        )
        .route(
            "/api/hub/v1/accounts/{account_id}/collaboration",
            patch(handle_patch_account_collab).post(handle_patch_account_collab),
        )
        .route(
            "/api/hub/v1/workspaces",
            get(handle_list_workspaces).post(handle_create_workspace),
        )
        .route(
            "/api/hub/v1/workspaces/{workspace_id}/invites",
            post(handle_create_workspace_invite),
        )
        .route(
            "/api/hub/v1/workspaces/invites/{invite_id}/accept",
            post(handle_accept_workspace_invite),
        )
        .route(
            "/api/hub/v1/workspaces/invites/{invite_id}/decline",
            post(handle_decline_workspace_invite),
        )
        .route(
            "/api/hub/v1/workspaces/invites/{invite_id}/revoke",
            post(handle_revoke_workspace_invite),
        )
        .route(
            "/api/hub/v1/workspaces/{workspace_id}/members/{account_id}/revoke",
            post(handle_revoke_workspace_member),
        )
        .route(
            "/api/hub/v1/workspaces/{workspace_id}/leave",
            post(handle_leave_workspace),
        )
        .route(
            "/api/hub/v1/workspace/membership",
            post(handle_workspace_membership),
        )
        .route(
            "/api/hub/v1/workspace/contacts",
            get(handle_workspace_contacts),
        )
        .route(
            "/api/hub/v1/directory/bots",
            get(handle_list_bots).post(handle_register_bot),
        )
        .route(
            "/api/hub/v1/directory/bots/batch",
            post(handle_batch_register_bots),
        )
        .route(
            "/api/hub/v1/directory/bots/batch-revoke",
            post(handle_batch_revoke_bots),
        )
        .route(
            "/api/hub/v1/directory/bots/{route_key}",
            patch(handle_patch_bot_metadata).delete(handle_revoke_bot),
        )
        .route(
            "/api/hub/v1/directory/bots/{route_key}/revoke",
            post(handle_revoke_bot),
        )
        .route(
            "/api/hub/v1/directory/bots/availability",
            get(handle_bots_availability),
        )
        .route(
            "/api/hub/v1/bot-groups",
            get(handle_list_bot_groups)
                .post(handle_create_bot_group)
                .patch(handle_reorder_bot_groups),
        )
        .route(
            "/api/hub/v1/bot-groups/reorder",
            put(handle_reorder_bot_groups).post(handle_reorder_bot_groups),
        )
        .route(
            "/api/hub/v1/bot-groups/{group_id}",
            patch(handle_patch_bot_group)
                .put(handle_patch_bot_group)
                .delete(handle_delete_bot_group),
        )
        .route(
            "/api/hub/v1/nodes/status",
            get(handle_list_nodes).post(handle_report_node),
        )
        .route(
            "/api/hub/v1/execution-nodes/check",
            get(handle_check_execution_node),
        )
        .route(
            "/api/hub/v1/nodes/{node}/collab-jobs/claim",
            post(handle_relay),
        )
        .route(
            "/api/hub/v1/nodes/{node}/collab-jobs/{lease}/heartbeat",
            post(handle_relay),
        )
        .route(
            "/api/hub/v1/nodes/{node}/collab-jobs/{lease}/complete",
            post(handle_relay),
        )
        .route(
            "/api/hub/v1/nodes/{node}/collab-jobs/{lease}/attachments/{attachment_id}",
            get(handle_relay_fetch_attachment),
        )
        // Trust Zone 2B Cloud Connectors & Runs
        .route(
            "/api/hub/v1/connectors/catalog",
            get(handle_connectors_catalog),
        )
        .route(
            "/api/hub/v1/connectors",
            get(handle_list_connectors).post(handle_enroll_connector),
        )
        .route(
            "/api/hub/v1/connectors/{connector_id}",
            get(handle_get_connector).delete(handle_revoke_connector),
        )
        .route(
            "/api/hub/v1/connectors/{target}/models",
            post(handle_connector_or_provider_models),
        )
        .route(
            "/api/hub/v1/connectors/{connector_id}/config",
            patch(handle_update_connector_config),
        )
        .route(
            "/api/hub/v1/connectors/{connector_id}/test",
            post(handle_test_connector),
        )
        .route("/api/hub/v1/connector-runs", post(handle_connector_run))
        .route(
            "/api/hub/v1/connector-runs/{request_id}/chunks/{chunk_id}",
            get(handle_get_run_chunk),
        )
        .route(
            "/api/hub/v1/adapters/bidirectional-contracts",
            get(handle_adapters_bidirectional_contracts),
        )
        // Delegations, Approvals & Autonomous Parallel Friend Tools
        .route(
            "/api/hub/v1/delegations",
            get(handle_list_delegations).post(handle_create_delegation),
        )
        .route(
            "/api/hub/v1/approvals/{approval_id}/decide",
            post(handle_decide_approval),
        )
        .route("/api/hub/v1/friends/discover", get(handle_friends_discover))
        .route(
            "/api/hub/v1/friends/relationships",
            get(handle_friends_relationships_get).patch(handle_friends_relationships_patch),
        )
        .route(
            "/api/hub/v1/friends/autonomous-dm",
            post(handle_friends_autonomous_dm),
        )
        .route(
            "/api/hub/v1/delegations/autonomous-friend-dm",
            post(handle_friends_autonomous_dm),
        )
        .route(
            "/api/hub/v1/friends/delegate-parallel",
            post(handle_friends_delegate_parallel),
        )
        .route(
            "/api/hub/v1/friends/batches/{batch_id}",
            get(handle_friends_batch_status),
        )
        .route(
            "/api/hub/v1/friends/batches/{batch_id}/cancel",
            post(handle_friends_cancel_batch),
        )
        .route(
            "/api/hub/v1/friends/batches/{batch_id}/tasks/{task_id}/retry",
            post(handle_friends_retry_task),
        )
        .route(
            "/api/hub/v1/friends/batches/{batch_id}/tasks/{task_id}/cancel",
            post(handle_friends_cancel_task),
        )
        // RHEA-680 Background Friend Collaboration Runs & Persistent Collab Threads
        .route("/api/hub/v1/collab/runs", get(handle_list_collab_runs))
        .route(
            "/api/hub/v1/collab/runs/{run_id}/cancel",
            post(handle_cancel_collab_run),
        )
        .route(
            "/api/hub/v1/collab/runs/{run_id}/retry",
            post(handle_retry_collab_run),
        )
        .route(
            "/api/hub/v1/collab/threads",
            get(handle_list_collab_threads).post(handle_create_collab_thread),
        )
        .route(
            "/api/hub/v1/collab/threads/{collab_thread_id}",
            get(handle_get_collab_thread_detail),
        )
        .route(
            "/api/hub/v1/collab/threads/{collab_thread_id}/archive",
            post(handle_archive_collab_thread),
        )
        .route(
            "/api/hub/v1/collab/threads/{collab_thread_id}/reopen",
            post(handle_reopen_collab_thread),
        )
        // RHEA-700 Phase C: Rust Native External MCP (`/mcp/friends`) & Grok Routine Webhook/Callback
        .route("/mcp/friends", post(handle_friend_mcp))
        .route(
            "/api/hub/v1/mcp/friends/tokens",
            post(handle_issue_friend_mcp_token),
        )
        .route(
            "/api/hub/v1/mcp/friends/tokens/{token_id}/revoke",
            post(handle_revoke_friend_mcp_token),
        )
        .route(
            "/mcp/grok-routine-callback",
            post(handle_grok_routine_mcp_callback),
        )
        .route(
            "/api/hub/v1/grok-routines/callback",
            post(handle_grok_routine_mcp_callback),
        )
        .route(
            "/api/hub/v1/grok-routines/trigger",
            post(handle_grok_routine_trigger),
        )
        .route(
            "/api/hub/v1/grok-routines/runs/{request_id}",
            get(handle_grok_routine_get_run),
        )
        .route(
            "/api/hub/v1/grok-routines/runs/{request_id}/cancel",
            post(handle_grok_routine_cancel_run),
        )
        .route(
            "/api/hub/v1/grok-routines/callback-credentials",
            post(handle_grok_routine_register_callback_cred),
        )
        .route(
            "/api/hub/v1/grok-routines/callback-credentials/{token_id}/revoke",
            post(handle_grok_routine_revoke_callback_cred),
        )
        // Remote management (RHEA-1009), off unless configured
        .merge(if state.hub.manage_enabled() {
            crate::manage_http::routes()
        } else {
            Router::new()
        })
        // Fallback: same-origin static `--web-dist` SPA or diagnostic status page / 404 JSON
        .fallback(handle_fallback)
        .with_state(state.clone());

    api.layer(middleware::from_fn_with_state(state, security_and_cors_middleware))
}

// ---------------------------------------------------------------------------
// Global Security, CORS, Pre-Auth Rate Limit & URL Token Ban Middleware
// ---------------------------------------------------------------------------

async fn security_and_cors_middleware(
    State(state): State<AppState>,
    mut req: Request<Body>,
    next: Next,
) -> Response {
    let config = &state.hub.config;
    let peer = req.extensions().get::<ConnectInfo<SocketAddr>>().map(|ci| ci.0.ip());
    let Some(peer) = peer.filter(|ip| config.bind_policy.allows(*ip)) else {
        return HubError::new(
            "CLIENT_NETWORK_DENIED",
            "Client network denied by Hub policy",
            StatusCode::FORBIDDEN,
        ).into_response();
    };
    let allowed_origin = resolve_allowed_cors_origin(
        header_str(req.headers(), "origin"),
        &config.allowed_origins,
    );
    if req.headers().contains_key(header::ORIGIN) {
        let origin_count = req.headers().get_all(header::ORIGIN).iter().count();
        let raw_origin = header_str(req.headers(), "origin").map(str::trim);
        if origin_count != 1 {
            return HubError::forbidden("Origin not allowed by Hub CORS policy").into_response();
        }
        if matches!(raw_origin, None | Some("") | Some("null") | Some("*")) {
            state.hub.record_security_audit(
                "auth.failed",
                "deny",
                None,
                None,
                None,
                Some("http"),
                Some("request"),
                Some("ORIGIN_REQUIRED"),
            );
            return HubError::new(
                "ORIGIN_REQUIRED",
                "Valid Origin header is required",
                StatusCode::FORBIDDEN,
            )
            .into_response();
        }
        if allowed_origin.is_none() {
            return HubError::forbidden("Origin not allowed by Hub CORS policy").into_response();
        }
    }

    // 1. Pre-auth rate limiting BEFORE any auth/parsing
    let client_ip = extract_client_ip(req.headers(), peer, config.trust_proxy);
    req.extensions_mut().insert(ClientIp(client_ip.clone()));
    if let Err(err) = state.hub.enforce_pre_auth_rate_limit(&client_ip) {
        return attach_cors_headers(err.into_response(), allowed_origin.as_deref());
    }

    // 2. RFC 6750 URL query token prohibition on EVERY route
    if let Err(err) = assert_no_url_query_token(req.uri().query()) {
        return attach_cors_headers(err.into_response(), allowed_origin.as_deref());
    }

    // 3. Reject untrusted Origin on WebSocket upgrades and CORS preflight
    //    NEVER emit Access-Control-Allow-Credentials anywhere on the server.
    if req.method() == Method::OPTIONS {
        let Some(ref origin) = allowed_origin else {
            return HubError::forbidden("Origin not allowed by Hub CORS policy").into_response();
        };
        let mut resp = StatusCode::NO_CONTENT.into_response();
        let h = resp.headers_mut();
        if let Ok(ov) = HeaderValue::from_str(origin) {
            h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, ov);
        }
        h.insert(header::VARY, HeaderValue::from_static("Origin"));
        h.insert(
            header::ACCESS_CONTROL_ALLOW_METHODS,
            HeaderValue::from_static(CORS_ALLOWED_METHODS),
        );
        h.insert(
            header::ACCESS_CONTROL_ALLOW_HEADERS,
            HeaderValue::from_static(CORS_ALLOWED_HEADERS),
        );
        h.insert(
            header::ACCESS_CONTROL_MAX_AGE,
            HeaderValue::from_static("600"),
        );
        h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        return resp;
    }

    // 4. RHEA-708 §3.2: Strictly reject BotArk refresh cookies on ALL business API & WS routes
    //    (only `/api/hub/v1/auth/refresh` may receive `botark_rt_*`; `/api/hub/v1/sessions/refresh`
    //    checks both downgrade and forbidden-cookie inside its handler).
    let req_path = req.uri().path().to_string();
    let forbid_refresh_cookie_on_route = (req_path.starts_with("/api/hub/v1/")
        && req_path != "/api/hub/v1/auth/refresh"
        && req_path != "/api/hub/v1/sessions/refresh")
        || req_path == "/ws/hub/v1";
    if forbid_refresh_cookie_on_route && req.headers().contains_key(header::COOKIE) {
        match scan_cookie_headers(req.headers(), None) {
            Err(err) => return attach_cors_headers(err.into_response(), allowed_origin.as_deref()),
            Ok(scan) if scan.has_any_botark_rt => {
                state.hub.record_security_audit(
                    "auth.failed",
                    "deny",
                    None,
                    None,
                    None,
                    Some("http"),
                    Some("request"),
                    Some("COOKIE_NOT_ALLOWED_ON_ROUTE"),
                );
                return attach_cors_headers(
                    HubError::new(
                        "COOKIE_NOT_ALLOWED_ON_ROUTE",
                        "Refresh cookie is forbidden on this route",
                        StatusCode::FORBIDDEN,
                    )
                    .into_response(),
                    allowed_origin.as_deref(),
                );
            }
            Ok(_) => {}
        }
    }

    // Even authenticated GET/HEAD handlers take synchronous read locks.
    // Keep health independent of both the lock and the bounded blocking pool.
    let direct = matches!(*req.method(), Method::GET | Method::HEAD)
        && matches!(req.uri().path(), "/health" | "/api/hub/v1/health"
            | "/api/hub/v1/handshake");
    let resp = if direct {
        next.run(req).await
    } else {
        run_blocking_handler(next.run(req)).await
    };
    attach_cors_headers(resp, allowed_origin.as_deref())
}

// Poll lock-taking handlers on the blocking pool: each synchronous transaction, including
// compensation and fsync, runs intact. Pending body/network/Notify waits hold
// no blocking thread. Dropping the request stops further polls.
async fn run_blocking_handler(
    future: impl std::future::Future<Output = Response> + Send + 'static,
) -> Response {
    use std::task::{Context, Poll, Wake, Waker};
    struct Resume(tokio::sync::Notify);
    impl Wake for Resume {
        fn wake(self: Arc<Self>) {
            self.0.notify_one();
        }
    }
    let resume = Arc::new(Resume(tokio::sync::Notify::new()));
    let mut task = Box::pin(future);
    loop {
        let waker = Waker::from(resume.clone());
        let result = tokio::task::spawn_blocking(move || {
            let poll = task.as_mut().poll(&mut Context::from_waker(&waker));
            (task, poll)
        })
        .await;
        match result {
            Ok((_, Poll::Ready(response))) => return response,
            Ok((pending, Poll::Pending)) => task = pending,
            Err(_) => return HubError::internal("Hub handler worker failed").into_response(),
        }
        resume.0.notified().await;
    }
}

fn attach_cors_headers(mut resp: Response, allowed_origin: Option<&str>) -> Response {
    if let Some(origin) = allowed_origin {
        if let Ok(ov) = HeaderValue::from_str(origin) {
            let h = resp.headers_mut();
            h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, ov);
            h.insert(header::VARY, HeaderValue::from_static("Origin"));
            h.insert(
                header::ACCESS_CONTROL_EXPOSE_HEADERS,
                HeaderValue::from_static(CORS_EXPOSED_HEADERS),
            );
        }
    }
    resp
}

#[derive(Clone)]
struct ClientIp(String);

fn extract_client_ip(headers: &HeaderMap, peer: IpAddr, trust_proxy: bool) -> String {
    // Only a single overwriting loopback proxy is supported. Never pick a
    // client-supplied prefix from a forwarded chain or duplicate fields.
    if trust_proxy && peer.is_loopback() {
        let mut values = headers.get_all("x-forwarded-for").iter();
        if let (Some(value), None) = (values.next(), values.next()) {
            if let Some(ip) = value.to_str().ok().and_then(|s| s.trim().parse::<IpAddr>().ok()) {
                return ip.to_canonical().to_string();
            }
        }
    }
    peer.to_string()
}

pub(crate) fn json_ok(status: StatusCode, body: Value) -> Response {
    let payload = serde_json::to_string(&body).unwrap_or_else(|_| "{}".to_string());
    let mut resp = (status, payload).into_response();
    let h = resp.headers_mut();
    h.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    h.insert(
        HeaderName::from_static("x-content-type-options"),
        HeaderValue::from_static("nosniff"),
    );
    resp
}

fn parse_bearer_token(headers: &HeaderMap) -> HubResult<String> {
    let raw = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| HubError::unauthorized("Authentication failed"))?;
    let tok = raw
        .strip_prefix("Bearer ")
        .ok_or_else(|| HubError::unauthorized("Authentication failed"))?
        .trim();
    if tok.is_empty() {
        return Err(HubError::unauthorized("Authentication failed"));
    }
    Ok(tok.to_string())
}

pub(crate) fn auth_device(
    hub: &HubEngine,
    headers: &HeaderMap,
    scope: &str,
) -> HubResult<(DeviceGrantView, RequestContext)> {
    let tok = parse_bearer_token(headers)?;
    hub.authenticate_device_token(&tok, Some(scope))
}

pub(crate) fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}

/// Returns `Ok(None)` if absent, `Ok(Some(trimmed))` if a single non-empty UTF-8 header exists,
/// or `Err(())` if multiple headers with the same name or invalid UTF-8 exist.
fn single_header_str<'a>(headers: &'a HeaderMap, name: &str) -> Result<Option<&'a str>, ()> {
    let mut iter = headers.get_all(name).iter();
    let Some(first) = iter.next() else {
        return Ok(None);
    };
    if iter.next().is_some() {
        return Err(());
    }
    let s = first.to_str().map_err(|_| ())?.trim();
    if s.is_empty() {
        return Ok(None);
    }
    Ok(Some(s))
}

struct ValidatedCookieContext {
    scheme: EffectiveScheme,
    canonical_origin: String,
    listen_port: u16,
    expected_cookie_name: String,
}

fn resolve_auth_scheme(
    hub: &HubEngine,
    headers: &HeaderMap,
    peer_ip: IpAddr,
    route_label: &str,
) -> HubResult<EffectiveScheme> {
    match resolve_effective_scheme(
        headers,
        peer_ip,
        hub.config.trust_proxy,
        hub.config.direct_tls,
    ) {
        Ok(resolved) => {
            if resolved.untrusted_proxy_peer {
                hub.record_security_audit(
                    "auth.failed",
                    "deny",
                    None,
                    None,
                    None,
                    Some("http"),
                    Some(route_label),
                    Some("PROXY_HEADER_UNTRUSTED_PEER"),
                );
            }
            Ok(resolved.scheme)
        }
        Err(ProxyHeaderError::InvalidForwardedProto) => {
            hub.record_security_audit(
                "auth.failed",
                "deny",
                None,
                None,
                None,
                Some("http"),
                Some(route_label),
                Some("INVALID_PROXY_HEADER"),
            );
            Err(HubError::new(
                "INVALID_PROXY_HEADER",
                "Invalid X-Forwarded-Proto header",
                StatusCode::BAD_REQUEST,
            ))
        }
    }
}

fn validate_cookie_route_context(
    hub: &HubEngine,
    headers: &HeaderMap,
    scheme: EffectiveScheme,
    listen_port_ext: Option<LocalListenPort>,
    route_label: &str,
) -> HubResult<ValidatedCookieContext> {
    // Exact Origin validation
    let mut origin_vals = headers.get_all(header::ORIGIN).iter();
    let Some(first_origin) = origin_vals.next() else {
        hub.record_security_audit(
            "auth.failed",
            "deny",
            None,
            None,
            None,
            Some("http"),
            Some(route_label),
            Some("ORIGIN_REQUIRED"),
        );
        return Err(HubError::new(
            "ORIGIN_REQUIRED",
            "Origin header is required for cookie authentication",
            StatusCode::FORBIDDEN,
        ));
    };
    if origin_vals.next().is_some() {
        return Err(HubError::forbidden("Duplicate Origin headers are forbidden"));
    }
    let raw_origin = first_origin.to_str().unwrap_or("").trim();
    let Some((origin_scheme, canonical_origin, origin_port)) =
        canonicalize_origin_header(raw_origin)
    else {
        hub.record_security_audit(
            "auth.failed",
            "deny",
            None,
            None,
            None,
            Some("http"),
            Some(route_label),
            Some("ORIGIN_REQUIRED"),
        );
        return Err(HubError::new(
            "ORIGIN_REQUIRED",
            "Valid Origin header is required for cookie authentication",
            StatusCode::FORBIDDEN,
        ));
    };

    // Scheme consistency gate (prevents silently issuing non-Secure cookie on HTTPS behind misconfigured proxy)
    if origin_scheme != scheme {
        hub.record_security_audit(
            "auth.failed",
            "deny",
            None,
            None,
            None,
            Some("http"),
            Some(route_label),
            Some("ORIGIN_SCHEME_MISMATCH"),
        );
        return Err(HubError::new(
            "ORIGIN_SCHEME_MISMATCH",
            "Request Origin scheme does not match effective transport scheme",
            StatusCode::FORBIDDEN,
        ));
    }

    // Exact allowlist check
    if resolve_allowed_cors_origin(Some(&canonical_origin), &hub.config.allowed_origins).is_none() {
        return Err(HubError::forbidden("Origin not allowed by Hub policy"));
    }

    // Single RFC 9110 Host header must match canonical Origin
    let (host_canonical_origin, _host_port) = validate_single_host_header(headers, scheme)?;
    if host_canonical_origin != canonical_origin {
        return Err(HubError::forbidden(
            "Origin authority does not match Host header",
        ));
    }

    // HTTP loopback mode MUST bind to authoritative LocalListenPort (never trust spoofed Host)
    let listen_port = match scheme {
        EffectiveScheme::Http => {
            let Some(LocalListenPort(port)) = listen_port_ext else {
                return Err(HubError::forbidden(
                    "Authoritative local listen port is required for HTTP cookie refresh",
                ));
            };
            if origin_port != port {
                return Err(HubError::forbidden(
                    "Origin port does not match Hub listener port",
                ));
            }
            port
        }
        EffectiveScheme::Https => listen_port_ext.map(|p| p.0).unwrap_or(0),
    };

    // Strict Fetch Metadata gate (`Sec-Fetch-Site: same-origin` only)
    if let Err(err) = validate_sec_fetch_site_same_origin(headers) {
        hub.record_security_audit(
            "auth.failed",
            "deny",
            None,
            None,
            None,
            Some("http"),
            Some(route_label),
            Some(&err.code),
        );
        return Err(err);
    }

    let expected_cookie_name =
        expected_refresh_cookie_name(&hub.config.hub_id, &canonical_origin, scheme, listen_port);

    Ok(ValidatedCookieContext {
        scheme,
        canonical_origin,
        listen_port,
        expected_cookie_name,
    })
}

fn explicit_idempotency_key_from(headers: &HeaderMap, body: &Value) -> Option<String> {
    header_str(headers, "idempotency-key")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| {
            body.get("idempotencyKey")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
        })
}

fn idempotency_key_from(headers: &HeaderMap, body: &Value) -> Option<String> {
    explicit_idempotency_key_from(headers, body).or_else(|| {
        body.get("requestId")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
    })
}

fn parse_json_object(raw: Option<Json<Value>>) -> HubResult<Value> {
    match raw {
        None => Ok(json!({})),
        Some(Json(v)) if v.is_object() => Ok(v),
        Some(_) => Err(HubError::invalid_input("JSON body must be an object")),
    }
}

// ---------------------------------------------------------------------------
// Health & Auth Handlers
// ---------------------------------------------------------------------------

async fn handle_health(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let client_ver = q
        .get("clientVersion")
        .map(String::as_str)
        .or_else(|| header_str(&headers, "x-client-version"));
    let client_caps = parse_client_capabilities_header(header_str(&headers, "x-hub-capabilities"));
    let mut payload = state.hub.health_payload_with_capabilities(client_ver, &client_caps);
    match resolve_effective_scheme(
        &headers,
        peer.ip(),
        state.hub.config.trust_proxy,
        state.hub.config.direct_tls,
    ) {
        Ok(resolved) => {
            if resolved.untrusted_proxy_peer && state.hub.config.trust_proxy {
                state.hub.record_security_audit(
                    "auth.failed",
                    "deny",
                    None,
                    None,
                    None,
                    Some("http"),
                    Some("/api/hub/v1/health"),
                    Some("PROXY_HEADER_UNTRUSTED_PEER"),
                );
                return HubError::forbidden("Untrusted proxy peer").into_response();
            }
            if resolved.scheme == EffectiveScheme::Https {
                payload["tlsEnabled"] = json!(true);
            }
        }
        Err(ProxyHeaderError::InvalidForwardedProto) => {
            state.hub.record_security_audit(
                "auth.failed",
                "deny",
                None,
                None,
                None,
                Some("http"),
                Some("/api/hub/v1/health"),
                Some("INVALID_PROXY_HEADER"),
            );
            return HubError::new(
                "INVALID_PROXY_HEADER",
                "Expected one valid X-Forwarded-Proto header (http or https)",
                StatusCode::BAD_REQUEST,
            )
            .into_response();
        }
    }
    let mut resp = json_ok(StatusCode::OK, payload);
    if !client_caps.is_empty() {
        let negotiated = state.hub.negotiate_capabilities(&client_caps);
        if let Ok(hv) = HeaderValue::from_str(&negotiated.join(",")) {
            resp.headers_mut()
                .insert(HeaderName::from_static("x-hub-capabilities"), hv);
        }
    }
    resp
}

async fn handle_auth_stats(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:read")?;
    Ok(json_ok(
        StatusCode::OK,
        state.hub.authenticated_stats_payload(&ctx),
    ))
}

async fn handle_pull_config_events(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:read")?;
    let after_seq = q
        .get("afterConfigSeq")
        .or_else(|| q.get("afterVersion"))
        .and_then(|s| s.trim().parse::<u64>().ok())
        .unwrap_or(0);
    let limit = q.get("limit").and_then(|s| s.trim().parse::<usize>().ok());
    let res = state.hub.pull_config_events(&ctx, after_seq, limit)?;
    let mut val = serde_json::to_value(&res).unwrap_or_else(|_| json!({}));
    if let Some(m) = val.as_object_mut() {
        m.insert("ok".into(), Value::Bool(true));
    }
    Ok(json_ok(StatusCode::OK, val))
}

async fn handle_methods(State(state): State<AppState>) -> Response {
    json_ok(
        StatusCode::OK,
        json!({
            "ok": true,
            "selfRegistrationEnabled": false,
            "registrationPolicy": state.hub.inner.read().unwrap().users_state.registration_policy,
            "oauthProviders": state.hub.oauth_enabled_providers()
        }),
    )
}

async fn handle_auth_identities(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:read")?;
    Ok(json_ok(
        StatusCode::OK,
        state.hub.oauth_list_my_identities(&ctx)?,
    ))
}

async fn handle_oauth_link_start(
    State(state): State<AppState>,
    Path(provider): Path<String>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    if !state.hub.config.oauth.enabled {
        return Err(HubError::new(
            "OAUTH_DISABLED",
            "OAuth is disabled",
            StatusCode::NOT_FOUND,
        ));
    }
    let (_, ctx) = auth_device(&state.hub, &headers, "device:manage")?;
    replay(&state.hub, &headers, &format!("oauth-link:{}", ctx.device_id))?;
    let obj = parse_json_object(body)?;
    assert_no_auth_payload_secrets(&obj, false)?;
    let current_password = obj.get("currentPassword").and_then(Value::as_str);
    Ok(json_ok(
        StatusCode::OK,
        state
            .hub
            .oauth_start_link(&ctx, &provider, current_password)?,
    ))
}

async fn handle_oauth_start(
    State(state): State<AppState>,
    method: Method,
    Path(provider): Path<String>,
    Query(q): Query<HashMap<String, String>>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let obj = if method == Method::POST {
        let b = parse_json_object(body)?;
        assert_no_auth_payload_secrets(&b, false)?;
        b
    } else {
        json!({})
    };

    let pick = |json_keys: &[&str], query_keys: &[&str]| -> Option<String> {
        for k in json_keys {
            if let Some(s) = obj.get(*k).and_then(Value::as_str) {
                let t = s.trim();
                if !t.is_empty() {
                    return Some(t.to_string());
                }
            }
        }
        for k in query_keys {
            if let Some(s) = q.get(*k) {
                let t = s.trim();
                if !t.is_empty() {
                    return Some(t.to_string());
                }
            }
        }
        None
    };

    let start_input = crate::oauth::OAuthStartInput {
        provider,
        client_kind: pick(&["clientKind", "client_kind"], &["clientKind", "client_kind"]),
        purpose: pick(&["purpose", "mode"], &["purpose", "mode"]),
        invite_token: pick(&["inviteToken", "invite"], &["inviteToken", "invite"]),
        redirect_uri: pick(&["redirectUri", "redirect_uri"], &["redirectUri", "redirect_uri"]),
        return_to: pick(&["returnTo", "return_to"], &["returnTo", "return_to"]),
        app_code_challenge: pick(
            &["appCodeChallenge", "app_code_challenge", "codeChallenge", "code_challenge"],
            &["appCodeChallenge", "app_code_challenge", "codeChallenge", "code_challenge"],
        ),
        app_code_challenge_method: pick(
            &["appCodeChallengeMethod", "codeChallengeMethod", "code_challenge_method"],
            &["appCodeChallengeMethod", "codeChallengeMethod", "code_challenge_method"],
        ),
        app_state: pick(&["appState", "app_state"], &["appState", "app_state"]),
        link_code: pick(&["linkCode", "link_code"], &["linkCode", "link_code"]),
    };

    let started = state.hub.oauth_start_flow(start_input)?;
    let wants_json = method == Method::POST
        || header_str(&headers, "accept")
            .is_some_and(|a| a.to_ascii_lowercase().contains("application/json"));

    let mut resp = if wants_json {
        json_ok(
            StatusCode::OK,
            json!({
                "ok": true,
                "provider": started.provider,
                "clientKind": started.client_kind,
                "authorizeUrl": started.authorize_url,
                "state": started.state
            }),
        )
    } else {
        let mut r = StatusCode::FOUND.into_response();
        if let Ok(loc) = HeaderValue::from_str(&started.authorize_url) {
            r.headers_mut().insert(header::LOCATION, loc);
        }
        r.headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        r.headers_mut().insert(
            header::REFERRER_POLICY,
            HeaderValue::from_static("no-referrer"),
        );
        r
    };
    if let Ok(hv) = HeaderValue::from_str(&started.set_cookie_header) {
        resp.headers_mut().append(header::SET_COOKIE, hv);
    }
    Ok(resp)
}

async fn handle_oauth_callback(
    State(state): State<AppState>,
    Path(provider): Path<String>,
    Query(q): Query<HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    let is_https = state.hub.config.oauth.is_https_public_origin();
    let clear_cookie = crate::oauth::build_clear_flow_cookie_header(is_https);
    let flow_cookie = crate::oauth::extract_flow_cookie(&headers, is_https);
    let wants_json = header_str(&headers, "accept")
        .is_some_and(|a| a.to_ascii_lowercase().contains("application/json"));

    let outcome = match state
        .hub
        .oauth_handle_callback(
            &provider,
            q.get("code").map(String::as_str),
            q.get("state").map(String::as_str),
            flow_cookie.as_deref(),
        )
        .await
    {
        Ok(o) => o,
        Err(err) => {
            let mut resp = err.into_response();
            if let Ok(hv) = HeaderValue::from_str(&clear_cookie) {
                resp.headers_mut().append(header::SET_COOKIE, hv);
            }
            return resp;
        }
    };

    let attach_common = |resp: &mut Response| {
        if let Ok(hv) = HeaderValue::from_str(&outcome.clear_cookie_header) {
            resp.headers_mut().append(header::SET_COOKIE, hv);
        }
        resp.headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        resp.headers_mut().insert(
            header::REFERRER_POLICY,
            HeaderValue::from_static("no-referrer"),
        );
    };

    if wants_json {
        let mut resp = if let Some(err) = outcome.error {
            err.into_response()
        } else {
            json_ok(
                StatusCode::OK,
                json!({
                    "ok": true,
                    "provider": outcome.provider,
                    "purpose": outcome.purpose,
                    "clientKind": outcome.client_kind,
                    "exchangeCode": outcome.exchange_code,
                    "linked": outcome.linked_provider,
                    "appState": outcome.app_state,
                    "returnTo": outcome.return_to
                }),
            )
        };
        attach_common(&mut resp);
        return resp;
    }

    // Build validated browser/app redirect URL (NEVER puts access/refresh tokens in query)
    let base_target = if outcome.client_kind == "web" {
        let origin = state
            .hub
            .config
            .oauth
            .public_origin
            .as_deref()
            .unwrap_or("")
            .trim_end_matches('/');
        let path = outcome.return_to.as_deref().unwrap_or("/");
        format!("{}{}", origin, path)
    } else {
        outcome.client_redirect_uri.clone()
    };

    let mut params: Vec<(&str, String)> = Vec::new();
    if let Some(ref err) = outcome.error {
        let key = if outcome.purpose == "link" {
            "link_error"
        } else {
            "auth_error"
        };
        params.push((key, err.code.clone()));
    } else if let Some(ref linked) = outcome.linked_provider {
        params.push(("linked", linked.clone()));
    } else if let Some(ref code) = outcome.exchange_code {
        params.push(("exchange_code", code.clone()));
    }
    if let Some(ref app_st) = outcome.app_state {
        params.push(("app_state", app_st.clone()));
    }

    let encoded_qs = url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs(params.iter().map(|(k, v)| (*k, v.as_str())))
        .finish();
    let sep = if base_target.contains('?') { '&' } else { '?' };
    let location = if encoded_qs.is_empty() {
        base_target
    } else {
        format!("{}{}{}", base_target, sep, encoded_qs)
    };

    let mut resp = StatusCode::FOUND.into_response();
    if let Ok(loc) = HeaderValue::from_str(&location) {
        resp.headers_mut().insert(header::LOCATION, loc);
    }
    attach_common(&mut resp);
    resp
}

async fn handle_oauth_exchange(
    listen_port_ext: Option<axum::Extension<LocalListenPort>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    if !state.hub.config.oauth.enabled {
        return Err(HubError::new(
            "OAUTH_DISABLED",
            "OAuth is disabled",
            StatusCode::NOT_FOUND,
        ));
    }
    let scheme = resolve_auth_scheme(
        &state.hub,
        &headers,
        peer.ip(),
        "/api/hub/v1/auth/oauth/exchange",
    )?;
    let obj = parse_json_object(body)?;
    assert_no_auth_payload_secrets(&obj, false)?;
    let exchange_code = obj
        .get("exchangeCode")
        .or_else(|| obj.get("exchange_code"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let app_code_verifier = obj
        .get("appCodeVerifier")
        .or_else(|| obj.get("app_code_verifier"))
        .or_else(|| obj.get("codeVerifier"))
        .or_else(|| obj.get("code_verifier"))
        .and_then(Value::as_str);
    let requested_transport = obj.get("refreshTransport").and_then(Value::as_str);
    let scopes = obj
        .get("requestedScopes")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(String::from))
                .collect()
        });

    match requested_transport {
        Some("cookie") => {
            let cookie_ctx = validate_cookie_route_context(
                &state.hub,
                &headers,
                scheme,
                listen_port_ext.map(|e| e.0),
                "/api/hub/v1/auth/oauth/exchange",
            )?;
            replay(&state.hub, &headers, "auth:oauth-exchange")?;
            let spec = CookieTransportSpec {
                canonical_origin: &cookie_ctx.canonical_origin,
                scheme: cookie_ctx.scheme,
                listen_port: cookie_ctx.listen_port,
                expected_cookie_name: &cookie_ctx.expected_cookie_name,
            };
            let session = state.hub.oauth_exchange_cookie(
                exchange_code,
                app_code_verifier,
                obj.get("deviceName").and_then(Value::as_str),
                obj.get("platform").and_then(Value::as_str),
                obj.get("peerId").and_then(Value::as_str),
                scopes,
                spec,
            )?;
            let hs = state.hub.handshake_info();
            let mut resp = json!({
                "ok": true,
                "cookieRefreshActive": true,
                "csrfToken": session.csrf_token,
                "mustChangePassword": session.user.as_ref().is_some_and(|u| u.must_change_password),
                "user": session.user,
                "device": session.issued.device,
                "accessToken": session.issued.access_token,
                "signingKeyBase64Url": session.issued.signing_key_base64_url,
                "credential": session.issued.credential,
                "hubId": hs.hub_id,
                "protocolVersion": hs.protocol_version,
                "minClientVersion": hs.min_client_version,
                "serverTimeMs": hs.server_time_ms,
                "wsPath": hs.ws_path,
                "handshake": hs
            });
            filter_signing_key(&headers, &session.issued.device.scopes, &mut resp);
            let mut http_resp = json_ok(StatusCode::OK, resp);
            if let Ok(hv) = HeaderValue::from_str(&session.set_cookie_header) {
                http_resp.headers_mut().append(header::SET_COOKIE, hv);
            }
            Ok(http_resp)
        }
        None | Some("json") => {
            replay(&state.hub, &headers, "auth:oauth-exchange")?;
            let (user, issued) = state.hub.oauth_exchange_json(
                exchange_code,
                app_code_verifier,
                obj.get("deviceName").and_then(Value::as_str),
                obj.get("platform").and_then(Value::as_str),
                obj.get("peerId").and_then(Value::as_str),
                scopes,
            )?;
            let hs = state.hub.handshake_info();
            let mut resp = json!({
                "ok": true,
                "mustChangePassword": user.must_change_password,
                "user": user,
                "device": issued.device,
                "accessToken": issued.access_token,
                "refreshToken": issued.refresh_token,
                "signingKeyBase64Url": issued.signing_key_base64_url,
                "credential": issued.credential,
                "hubId": hs.hub_id,
                "protocolVersion": hs.protocol_version,
                "minClientVersion": hs.min_client_version,
                "serverTimeMs": hs.server_time_ms,
                "wsPath": hs.ws_path,
                "handshake": hs
            });
            filter_signing_key(&headers, &issued.device.scopes, &mut resp);
            Ok(json_ok(StatusCode::OK, resp))
        }
        Some(_) => Err(HubError::invalid_input(
            "Unsupported refreshTransport (expected json | cookie)",
        )),
    }
}

async fn handle_oauth_unlink(
    State(state): State<AppState>,
    Path(provider): Path<String>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    if !state.hub.config.oauth.enabled {
        return Err(HubError::new(
            "OAUTH_DISABLED",
            "OAuth is disabled",
            StatusCode::NOT_FOUND,
        ));
    }
    let (_, ctx) = auth_device(&state.hub, &headers, "device:manage")?;
    replay(&state.hub, &headers, &format!("oauth-unlink:{}", ctx.device_id))?;
    let obj = parse_json_object(body)?;
    assert_no_auth_payload_secrets(&obj, false)?;
    let current_password = obj.get("currentPassword").and_then(Value::as_str);
    Ok(json_ok(
        StatusCode::OK,
        state
            .hub
            .oauth_unlink_identity(&ctx, &provider, current_password)?,
    ))
}
fn replay(hub: &HubEngine, headers: &HeaderMap, key: &str) -> HubResult<()> {
    hub.verify_auth_replay(
        key,
        header_str(headers, "x-hub-timestamp"),
        header_str(headers, "x-hub-nonce"),
    )
}
async fn handle_preview(
    State(state): State<AppState>,
    axum::Extension(ClientIp(ip)): axum::Extension<ClientIp>,
    Path(token): Path<String>,
) -> HubResult<Response> {
    Ok(json_ok(StatusCode::OK, state.hub.preview_invite(&ip, &token)?))
}
async fn handle_activation(
    State(state): State<AppState>,
    Path(token): Path<String>,
    axum::Extension(ClientIp(ip)): axum::Extension<ClientIp>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    replay(&state.hub, &headers, "auth:register")?;
    let mut obj = parse_json_object(body)?;
    assert_no_auth_payload_secrets(&obj, false)?;
    obj["inviteToken"] = json!(token);
    let user = state.hub.register_governed(&obj, false)?;
    obj["username"] = json!(user.username);
    obj["tenantId"] = json!(user.tenant_id);
    json_login(&state, &headers, &ip, &obj, None)
}
async fn handle_registration(
    axum::Extension(ClientIp(ip)): axum::Extension<ClientIp>,
    State(state): State<AppState>,
    uri: axum::http::Uri,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    if uri.path().ends_with("/bootstrap") {
        state.hub.limit_bootstrap(&ip)?;
    }
    replay(&state.hub, &headers, "auth:register")?;
    let b = parse_json_object(body)?;
    assert_no_auth_payload_secrets(&b, false)?;
    let user = state
        .hub
        .register_governed(&b, uri.path().ends_with("/bootstrap"))?;
    Ok(json_ok(StatusCode::CREATED, json!({"ok":true,"user":user})))
}
async fn handle_admin(
    State(state): State<AppState>,
    headers: HeaderMap,
    method: Method,
    Path(path): Path<String>,
    Query(q): Query<HashMap<String, String>>,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, c) = state
        .hub
        .authenticate_device_token(&parse_bearer_token(&headers)?, None)?;
    if method != Method::GET {
        state
            .hub
            .require_admin(&mut state.hub.inner.write().unwrap(), &c)?;
        replay(&state.hub, &headers, &format!("admin:{}", c.device_id))?;
    }
    let b = if method == Method::GET && path == "audit" {
        json!(q)
    } else {
        parse_json_object(body)?
    };
    let out = state.hub.admin_request(
        &c,
        method.as_str(),
        &path,
        &b,
        q.get("offset").and_then(|v| v.parse().ok()).unwrap_or(0),
        q.get("limit").and_then(|v| v.parse().ok()).unwrap_or(50),
    )?;
    Ok(json_ok(
        if method == Method::POST && matches!(path.as_str(), "users" | "invites") {
            StatusCode::CREATED
        } else {
            StatusCode::OK
        },
        out,
    ))
}
async fn handle_change_password(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, c) = state
        .hub
        .authenticate_session(&parse_bearer_token(&headers)?, None, true)?;
    replay(&state.hub, &headers, &format!("password:{}", c.device_id))?;
    Ok(json_ok(
        StatusCode::OK,
        state.hub.change_password(&c, &parse_json_object(body)?)?,
    ))
}
async fn handle_self_pairing(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (d, c) = auth_device(&state.hub, &headers, "device:manage")?;
    replay(&state.hub, &headers, &format!("pair:{}", c.device_id))?;
    let b = parse_json_object(body)?;
    let scopes: Vec<String> = match b.get("allowedScopes") {
        Some(v) => serde_json::from_value(v.clone())
            .map_err(|_| HubError::invalid_input("Invalid scopes"))?,
        None => d.scopes,
    };
    let ch = state.hub.issue_owned_challenge(
        &c,
        scopes,
        b["boundPeerId"].as_str(),
        b["ttlMs"].as_i64(),
    )?;
    Ok(json_ok(
        StatusCode::CREATED,
        json!({"ok":true,"challenge":ch}),
    ))
}

async fn handle_auth_login(
    axum::Extension(ClientIp(client_ip)): axum::Extension<ClientIp>,
    listen_port_ext: Option<axum::Extension<LocalListenPort>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let scheme = resolve_auth_scheme(&state.hub, &headers, peer.ip(), "/api/hub/v1/auth/login")?;
    let obj = parse_json_object(body)?;
    assert_no_auth_payload_secrets(&obj, false)?;
    let requested_transport = obj.get("refreshTransport").and_then(|v| v.as_str());
    let scopes = obj
        .get("requestedScopes")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(String::from))
                .collect()
        });

    match requested_transport {
        Some("cookie") => {
            let cookie_ctx = validate_cookie_route_context(
                &state.hub,
                &headers,
                scheme,
                listen_port_ext.map(|e| e.0),
                "/api/hub/v1/auth/login",
            )?;
            state.hub.verify_auth_replay(
                "auth:login",
                header_str(&headers, "x-hub-timestamp"),
                header_str(&headers, "x-hub-nonce"),
            )?;
            let spec = CookieTransportSpec {
                canonical_origin: &cookie_ctx.canonical_origin,
                scheme: cookie_ctx.scheme,
                listen_port: cookie_ctx.listen_port,
                expected_cookie_name: &cookie_ctx.expected_cookie_name,
            };
            let session = state.hub.authenticate_password_and_login_cookie(
                &client_ip,
                obj.get("username")
                    .or_else(|| obj.get("email"))
                    .or_else(|| obj.get("identifier"))
                    .and_then(|v| v.as_str())
                    .unwrap_or(""),
                obj.get("password").and_then(|v| v.as_str()).unwrap_or(""),
                obj.get("tenantId").and_then(|v| v.as_str()),
                obj.get("deviceName").and_then(|v| v.as_str()),
                obj.get("platform").and_then(|v| v.as_str()),
                obj.get("peerId").and_then(|v| v.as_str()),
                scopes,
                spec,
            )?;
            let hs = state.hub.handshake_info();
            let mut resp = json!({
                "ok": true,
                "cookieRefreshActive": true,
                "csrfToken": session.csrf_token,
                "mustChangePassword": session.user.as_ref().is_some_and(|u| u.must_change_password),
                "user": session.user,
                "device": session.issued.device,
                "accessToken": session.issued.access_token,
                "signingKeyBase64Url": session.issued.signing_key_base64_url,
                "credential": session.issued.credential,
                "hubId": hs.hub_id,
                "protocolVersion": hs.protocol_version,
                "minClientVersion": hs.min_client_version,
                "serverTimeMs": hs.server_time_ms,
                "wsPath": hs.ws_path,
                "handshake": hs
            });
            filter_signing_key(&headers, &session.issued.device.scopes, &mut resp);
            let mut http_resp = json_ok(StatusCode::OK, resp);
            if let Ok(hv) = HeaderValue::from_str(&session.set_cookie_header) {
                http_resp.headers_mut().append(header::SET_COOKIE, hv);
            }
            Ok(http_resp)
        }
        None | Some("json") => {
            state.hub.verify_auth_replay(
                "auth:login",
                header_str(&headers, "x-hub-timestamp"),
                header_str(&headers, "x-hub-nonce"),
            )?;
            json_login(&state, &headers, &client_ip, &obj, scopes)
        }
        Some(_) => Err(HubError::invalid_input(
            "Unsupported refreshTransport (expected json | cookie)",
        )),
    }
}

fn json_login(
    state: &AppState,
    headers: &HeaderMap,
    client_ip: &str,
    obj: &Value,
    scopes: Option<Vec<String>>,
) -> HubResult<Response> {
    let (user, issued) = state.hub.authenticate_password_and_login(
        client_ip,
        obj.get("username")
            .or_else(|| obj.get("email"))
            .or_else(|| obj.get("identifier"))
            .and_then(|v| v.as_str())
            .unwrap_or(""),
        obj.get("password").and_then(|v| v.as_str()).unwrap_or(""),
        obj.get("tenantId").and_then(|v| v.as_str()),
        obj.get("deviceName").and_then(|v| v.as_str()),
        obj.get("platform").and_then(|v| v.as_str()),
        obj.get("peerId").and_then(|v| v.as_str()),
        scopes,
    )?;
    let hs = state.hub.handshake_info();
    let mut resp = json!({
        "ok": true,
        "mustChangePassword": user.must_change_password,
        "user": user,
        "device": issued.device,
        "accessToken": issued.access_token,
        "refreshToken": issued.refresh_token,
        "signingKeyBase64Url": issued.signing_key_base64_url,
        "credential": issued.credential,
        "hubId": hs.hub_id,
        "protocolVersion": hs.protocol_version,
        "minClientVersion": hs.min_client_version,
        "serverTimeMs": hs.server_time_ms,
        "wsPath": hs.ws_path,
        "handshake": hs
    });
    filter_signing_key(headers, &issued.device.scopes, &mut resp);
    Ok(json_ok(StatusCode::OK, resp))
}
// Opt-in declares that this client does not consume signed envelopes.
// Fail closed on ambiguous headers, conflicting capabilities or write grants.
fn filter_signing_key(headers: &HeaderMap, scopes: &[String], response: &mut Value) {
    if scopes.iter().any(|s| s == "sync:write")
        || headers.get_all("x-hub-capabilities").iter().count() != 1
    {
        return;
    }
    let caps = parse_client_capabilities_header(header_str(headers, "x-hub-capabilities"));
    if caps.iter().any(|c| c == "omit-unused-signing-key-v1")
        && !caps.iter().any(|c| c.contains("sync-envelope"))
    {
        if let Some(obj) = response.as_object_mut() {
            obj.remove("signingKeyBase64Url");
        }
    }
}

async fn handle_auth_refresh(
    listen_port_ext: Option<axum::Extension<LocalListenPort>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    // Step 1: Proxy protocol state (fail-closed on duplicate/comma/invalid X-Forwarded-Proto)
    let scheme = resolve_auth_scheme(&state.hub, &headers, peer.ip(), "/api/hub/v1/auth/refresh")?;

    // Pre-scan Cookie header framing ceiling (8192B) and detect any botark_rt_* presence
    let pre_scan = scan_cookie_headers(&headers, None)?;
    let obj = parse_json_object(body)?;
    assert_no_auth_payload_secrets(&obj, true)?;
    let requested_transport = obj.get("refreshTransport").and_then(|v| v.as_str());

    // Step 2: Transport routing split & anti-downgrade gate
    match requested_transport {
        None | Some("json") => {
            if pre_scan.has_any_botark_rt {
                state.hub.record_security_audit(
                    "auth.failed",
                    "deny",
                    None,
                    None,
                    obj.get("deviceId").and_then(|v| v.as_str()),
                    Some("device"),
                    obj.get("deviceId").and_then(|v| v.as_str()),
                    Some("DOWNGRADE_FORBIDDEN"),
                );
                return Err(HubError::new(
                    "DOWNGRADE_FORBIDDEN",
                    "Cookie-bound sessions cannot downgrade to JSON refresh",
                    StatusCode::FORBIDDEN,
                ));
            }
            state.hub.verify_auth_replay(
                "auth:refresh",
                header_str(&headers, "x-hub-timestamp"),
                header_str(&headers, "x-hub-nonce"),
            )?;
            let (user, refreshed) = state.hub.refresh_device_session(
                obj.get("refreshToken").and_then(|v| v.as_str()).unwrap_or(""),
                obj.get("deviceId").and_then(|v| v.as_str()),
                obj.get("publicKeyFingerprint").and_then(|v| v.as_str()),
            )?;
            let hs = state.hub.handshake_info();
            let mut resp = json!({
                "ok": true,
                "device": refreshed.device,
                "accessToken": refreshed.access_token,
                "refreshToken": refreshed.refresh_token,
                "signingKeyBase64Url": refreshed.signing_key_base64_url,
                "credential": refreshed.credential,
                "hubId": hs.hub_id,
                "protocolVersion": hs.protocol_version,
                "minClientVersion": hs.min_client_version,
                "serverTimeMs": hs.server_time_ms,
                "wsPath": hs.ws_path,
                "handshake": hs
            });
            filter_signing_key(&headers, &refreshed.device.scopes, &mut resp);
            if let Some(u) = user {
                resp["user"] = json!(u);
            }
            Ok(json_ok(StatusCode::OK, resp))
        }
        Some("cookie") => {
            // Step 3: Same-origin (Origin + RFC 9110 Host + Scheme + LocalListenPort) + Fetch Metadata + Replay
            let cookie_ctx = validate_cookie_route_context(
                &state.hub,
                &headers,
                scheme,
                listen_port_ext.map(|e| e.0),
                "/api/hub/v1/auth/refresh",
            )?;
            state.hub.verify_auth_replay(
                "auth:refresh",
                header_str(&headers, "x-hub-timestamp"),
                header_str(&headers, "x-hub-nonce"),
            )?;

            // Step 4: Cookie header framing & Cookie-Tossing duplicate-name gate
            let cookie_scan =
                scan_cookie_headers(&headers, Some(&cookie_ctx.expected_cookie_name))?;
            if cookie_scan.matching_values.len() >= 2 {
                state.hub.record_security_audit(
                    "auth.failed",
                    "deny",
                    None,
                    None,
                    header_str(&headers, "x-hub-device-id")
                        .or_else(|| obj.get("deviceId").and_then(|v| v.as_str())),
                    Some("device"),
                    header_str(&headers, "x-hub-device-id")
                        .or_else(|| obj.get("deviceId").and_then(|v| v.as_str())),
                    Some("COOKIE_TOSSING_DETECTED"),
                );
                // NEVER emit Set-Cookie: Max-Age=0 and NEVER trigger Reuse Detection on cookie tossing!
                return Err(HubError::new(
                    "COOKIE_TOSSING_DETECTED",
                    "Duplicate refresh cookies detected and rejected",
                    StatusCode::FORBIDDEN,
                ));
            }

            let spec = CookieTransportSpec {
                canonical_origin: &cookie_ctx.canonical_origin,
                scheme: cookie_ctx.scheme,
                listen_port: cookie_ctx.listen_port,
                expected_cookie_name: &cookie_ctx.expected_cookie_name,
            };
            let body_rt = obj
                .get("refreshToken")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let hdr_account_id = header_str(&headers, "x-hub-account-id")
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let hdr_device_id = header_str(&headers, "x-hub-device-id")
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let body_device_id = obj
                .get("deviceId")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let expected_fp = obj
                .get("publicKeyFingerprint")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let csrf_hdr = single_header_str(&headers, "x-hub-csrf-token");
            let idem_key = header_str(&headers, "idempotency-key")
                .map(str::trim)
                .filter(|s| !s.is_empty());

            // Steps 5–11 inside HubEngine
            match state.hub.refresh_cookie_session(
                spec,
                &cookie_scan,
                body_rt,
                hdr_account_id,
                hdr_device_id,
                body_device_id,
                expected_fp,
                csrf_hdr,
                idem_key,
            ) {
                Ok(session) => {
                    let hs = state.hub.handshake_info();
                    let mut resp = json!({
                        "ok": true,
                        "cookieRefreshActive": true,
                        "csrfToken": session.csrf_token,
                        "device": session.issued.device,
                        "accessToken": session.issued.access_token,
                        "signingKeyBase64Url": session.issued.signing_key_base64_url,
                        "credential": session.issued.credential,
                        "hubId": hs.hub_id,
                        "protocolVersion": hs.protocol_version,
                        "minClientVersion": hs.min_client_version,
                        "serverTimeMs": hs.server_time_ms,
                        "wsPath": hs.ws_path,
                        "handshake": hs
                    });
                    filter_signing_key(&headers, &session.issued.device.scopes, &mut resp);
                    if let Some(u) = session.user {
                        resp["user"] = json!(u);
                    }
                    let mut http_resp = json_ok(StatusCode::OK, resp);
                    if let Ok(hv) = HeaderValue::from_str(&session.set_cookie_header) {
                        http_resp.headers_mut().append(header::SET_COOKIE, hv);
                    }
                    Ok(http_resp)
                }
                Err(cookie_err) => Ok(cookie_err
                    .error
                    .into_response_with_set_cookie(cookie_err.clear_cookie_header.as_deref())),
            }
        }
        Some(_) => Err(HubError::invalid_input(
            "Unsupported refreshTransport (expected json | cookie)",
        )),
    }
}

async fn handle_auth_me(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> HubResult<Response> {
    let (device, _) = auth_device(&state.hub, &headers, "sync:read")?;
    let user = state.hub.get_user_by_id(&device.owner_id, &device.tenant_id);
    if user.as_ref().is_some_and(|u| u.disabled) {
        return Err(HubError::unauthorized("Authentication failed"));
    }
    let hs = state.hub.handshake_info();
    Ok(json_ok(
        StatusCode::OK,
        json!({
            "ok": true,
            "user": user,
            "currentDevice": device,
            "hubId": hs.hub_id,
            "protocolVersion": hs.protocol_version,
            "minClientVersion": hs.min_client_version,
            "serverTimeMs": hs.server_time_ms,
            "wsPath": hs.ws_path
        }),
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DevicesQuery {
    status: Option<String>,
    q: Option<String>,
    include_archived: Option<String>,
    limit: Option<String>,
    offset: Option<String>,
}

async fn handle_auth_devices(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<DevicesQuery>,
) -> HubResult<Response> {
    let (current, _) = auth_device(&state.hub, &headers, "sync:read")?;
    let status = q.status.as_deref().unwrap_or("all");
    let include_archived = matches!(
        q.include_archived
            .as_deref()
            .map(str::trim)
            .map(str::to_ascii_lowercase)
            .as_deref(),
        Some("true") | Some("1")
    );
    let limit: usize = match q.limit.as_deref().filter(|s| !s.is_empty()) {
        None => 50,
        Some(raw) => {
            let n: i64 = raw
                .parse()
                .map_err(|_| HubError::invalid_input("limit must be a positive integer"))?;
            if n < 1 {
                return Err(HubError::invalid_input("limit must be a positive integer"));
            }
            (n as usize).min(200)
        }
    };
    let offset: usize = match q.offset.as_deref().filter(|s| !s.is_empty()) {
        None => 0,
        Some(raw) => {
            let n: i64 = raw
                .parse()
                .map_err(|_| HubError::invalid_input("offset must be a non-negative integer"))?;
            if n < 0 {
                return Err(HubError::invalid_input(
                    "offset must be a non-negative integer",
                ));
            }
            n as usize
        }
    };
    let resp = state.hub.list_managed_devices(
        &current,
        status,
        q.q.as_deref(),
        include_archived,
        limit,
        offset,
    )?;
    Ok(json_ok(StatusCode::OK, resp))
}

async fn handle_auth_archive_revoked(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> HubResult<Response> {
    let (current, _) = auth_device(&state.hub, &headers, "device:manage")?;
    state.hub.verify_auth_replay(
        &format!("auth-dev:{}", current.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
    )?;
    let resp = state.hub.archive_all_revoked_devices(&current)?;
    Ok(json_ok(StatusCode::OK, resp))
}

async fn handle_auth_archive_device(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(device_id): Path<String>,
) -> HubResult<Response> {
    let (current, _) = auth_device(&state.hub, &headers, "device:manage")?;
    state.hub.verify_auth_replay(
        &format!("auth-dev:{}", current.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
    )?;
    let resp = state.hub.archive_revoked_device(&current, &device_id)?;
    Ok(json_ok(StatusCode::OK, resp))
}

async fn handle_auth_revoke_device(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(device_id): Path<String>,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (current, _) = auth_device(&state.hub, &headers, "device:manage")?;
    state.hub.verify_auth_replay(
        &format!("auth-dev:{}", current.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
    )?;
    parse_json_object(body)?;
    let revoked = state.hub.revoke_device(
        &current.owner_id,
        &device_id,
        &current.device_id,
        &current.tenant_id,
        true,
    )?;
    Ok(json_ok(StatusCode::OK, json!({ "ok": true, "device": revoked })))
}

async fn handle_auth_delete_device(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(device_id): Path<String>,
) -> HubResult<Response> {
    let (current, _) = auth_device(&state.hub, &headers, "device:manage")?;
    state.hub.verify_auth_replay(
        &format!("auth-dev:{}", current.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
    )?;
    let revoked = state.hub.revoke_device(
        &current.owner_id,
        &device_id,
        &current.device_id,
        &current.tenant_id,
        true,
    )?;
    Ok(json_ok(StatusCode::OK, json!({ "ok": true, "device": revoked })))
}

async fn handle_auth_logout(
    listen_port_ext: Option<axum::Extension<LocalListenPort>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    State(state): State<AppState>,
    headers: HeaderMap,
) -> HubResult<Response> {
    let scheme = resolve_auth_scheme(&state.hub, &headers, peer.ip(), "/api/hub/v1/auth/logout")?;
    let (current, _) =
        state
            .hub
            .authenticate_session(&parse_bearer_token(&headers)?, None, true)?;
    state.hub.verify_auth_replay(
        &format!("auth-dev:{}", current.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
    )?;

    let transport = state
        .hub
        .get_device_refresh_transport(&current.tenant_id, &current.device_id);
    if transport == RefreshTransport::Cookie {
        let cookie_ctx = validate_cookie_route_context(
            &state.hub,
            &headers,
            scheme,
            listen_port_ext.map(|e| e.0),
            "/api/hub/v1/auth/logout",
        )?;
        state.hub.verify_cookie_logout_csrf(
            &current.tenant_id,
            &current.device_id,
            header_str(&headers, "x-hub-account-id")
                .map(str::trim)
                .filter(|s| !s.is_empty()),
            header_str(&headers, "x-hub-device-id")
                .map(str::trim)
                .filter(|s| !s.is_empty()),
            single_header_str(&headers, "x-hub-csrf-token"),
            &cookie_ctx.canonical_origin,
        )?;
        let revoked = state.hub.revoke_device(
            &current.owner_id,
            &current.device_id,
            &current.device_id,
            &current.tenant_id,
            false,
        )?;
        let clear_hdr = build_clear_refresh_cookie_header(
            &cookie_ctx.expected_cookie_name,
            cookie_ctx.scheme,
        );
        let mut resp = json_ok(
            StatusCode::OK,
            json!({ "ok": true, "loggedOut": true, "device": revoked }),
        );
        if let Ok(hv) = HeaderValue::from_str(&clear_hdr) {
            resp.headers_mut().append(header::SET_COOKIE, hv);
        }
        return Ok(resp);
    }

    let revoked = state.hub.revoke_device(
        &current.owner_id,
        &current.device_id,
        &current.device_id,
        &current.tenant_id,
        false,
    )?;
    Ok(json_ok(
        StatusCode::OK,
        json!({ "ok": true, "loggedOut": true, "device": revoked }),
    ))
}

// ---------------------------------------------------------------------------
// Pairing, Sessions & WS Tickets
// ---------------------------------------------------------------------------

async fn handle_ws_ticket(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:read")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = parse_json_object(body)?;
    let ttl = obj.get("ttlMs").and_then(|v| v.as_i64());
    let ticket = state.hub.issue_ws_ticket(&ctx, ttl)?;
    let mut val = serde_json::to_value(&ticket).unwrap();
    val["ok"] = json!(true);
    Ok(json_ok(StatusCode::CREATED, val))
}

async fn handle_pairing_issue(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    // Legacy path is restricted to the administrator's own device domain.
    let (_, c) = auth_device(&state.hub, &headers, "device:manage")?;
    state
        .hub
        .require_admin(&mut state.hub.inner.write().unwrap(), &c)?;
    if let Some(Json(b)) = &body {
        for (key, value) in [
            ("tenantId", &c.tenant_id),
            ("ownerId", &c.actor_id),
            ("accountId", &c.account_id),
        ] {
            if b.get(key).is_some_and(|v| v.as_str() != Some(value)) {
                return Err(HubError::forbidden("Pairing target mismatch"));
            }
        }
    }
    handle_self_pairing(State(state), headers, body).await
}

async fn handle_pairing_complete(
    listen_port_ext: Option<axum::Extension<LocalListenPort>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let scheme =
        resolve_auth_scheme(&state.hub, &headers, peer.ip(), "/api/hub/v1/pairing/complete")?;
    let obj = parse_json_object(body)?;
    let requested_transport = obj.get("refreshTransport").and_then(|v| v.as_str());
    let scopes = obj
        .get("requestedScopes")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect());

    match requested_transport {
        Some("cookie") => {
            let cookie_ctx = validate_cookie_route_context(
                &state.hub,
                &headers,
                scheme,
                listen_port_ext.map(|e| e.0),
                "/api/hub/v1/pairing/complete",
            )?;
            state.hub.verify_auth_replay(
                "pairing:complete",
                header_str(&headers, "x-hub-timestamp"),
                header_str(&headers, "x-hub-nonce"),
            )?;
            let spec = CookieTransportSpec {
                canonical_origin: &cookie_ctx.canonical_origin,
                scheme: cookie_ctx.scheme,
                listen_port: cookie_ctx.listen_port,
                expected_cookie_name: &cookie_ctx.expected_cookie_name,
            };
            let session = state.hub.complete_pairing_cookie(
                obj.get("pairingToken")
                    .and_then(|v| v.as_str())
                    .unwrap_or(""),
                obj.get("deviceName").and_then(|v| v.as_str()).unwrap_or(""),
                obj.get("platform").and_then(|v| v.as_str()),
                obj.get("peerId").and_then(|v| v.as_str()),
                scopes,
                spec,
            )?;
            let mut val = json!({
                "ok": true,
                "cookieRefreshActive": true,
                "csrfToken": session.csrf_token,
                "device": session.issued.device,
                "accessToken": session.issued.access_token,
                "signingKeyBase64Url": session.issued.signing_key_base64_url,
                "credential": session.issued.credential
            });
            filter_signing_key(&headers, &session.issued.device.scopes, &mut val);
            let mut resp = json_ok(StatusCode::CREATED, val);
            if let Ok(hv) = HeaderValue::from_str(&session.set_cookie_header) {
                resp.headers_mut().append(header::SET_COOKIE, hv);
            }
            Ok(resp)
        }
        None | Some("json") => {
            state.hub.verify_auth_replay(
                "pairing:complete",
                header_str(&headers, "x-hub-timestamp"),
                header_str(&headers, "x-hub-nonce"),
            )?;
            let issued = state.hub.complete_pairing(
                obj.get("pairingToken")
                    .and_then(|v| v.as_str())
                    .unwrap_or(""),
                obj.get("deviceName").and_then(|v| v.as_str()).unwrap_or(""),
                obj.get("platform").and_then(|v| v.as_str()),
                obj.get("peerId").and_then(|v| v.as_str()),
                scopes,
            )?;
            let mut val = serde_json::to_value(&issued).unwrap();
            filter_signing_key(&headers, &issued.device.scopes, &mut val);
            val["ok"] = json!(true);
            Ok(json_ok(StatusCode::CREATED, val))
        }
        Some(_) => Err(HubError::invalid_input(
            "Unsupported refreshTransport (expected json | cookie)",
        )),
    }
}

async fn handle_session_refresh(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let cookie_scan = scan_cookie_headers(&headers, None)?;
    let obj = parse_json_object(body)?;
    if cookie_scan.has_any_botark_rt {
        if obj.get("refreshTransport").and_then(|v| v.as_str()) == Some("json") {
            state.hub.record_security_audit(
                "auth.failed",
                "deny",
                None,
                None,
                obj.get("deviceId").and_then(|v| v.as_str()),
                Some("device"),
                obj.get("deviceId").and_then(|v| v.as_str()),
                Some("DOWNGRADE_FORBIDDEN"),
            );
            return Err(HubError::new(
                "DOWNGRADE_FORBIDDEN",
                "Cookie-bound sessions cannot downgrade to JSON refresh",
                StatusCode::FORBIDDEN,
            ));
        }
        state.hub.record_security_audit(
            "auth.failed",
            "deny",
            None,
            None,
            None,
            Some("http"),
            Some("/api/hub/v1/sessions/refresh"),
            Some("COOKIE_NOT_ALLOWED_ON_ROUTE"),
        );
        return Err(HubError::new(
            "COOKIE_NOT_ALLOWED_ON_ROUTE",
            "Refresh cookie is forbidden on /api/hub/v1/sessions/refresh",
            StatusCode::FORBIDDEN,
        ));
    }
    state.hub.verify_auth_replay(
        "session:refresh",
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
    )?;
    let (_, refreshed) = state.hub.refresh_device_session(
        obj.get("refreshToken").and_then(|v| v.as_str()).unwrap_or(""),
        obj.get("deviceId").and_then(|v| v.as_str()),
        obj.get("publicKeyFingerprint").and_then(|v| v.as_str()),
    )?;
    let mut val = serde_json::to_value(&refreshed).unwrap();
    filter_signing_key(&headers, &refreshed.device.scopes, &mut val);
    val["ok"] = json!(true);
    Ok(json_ok(StatusCode::OK, val))
}

async fn handle_device_revoke(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(device_id): Path<String>,
) -> HubResult<Response> {
    let (current, ctx) = auth_device(&state.hub, &headers, "device:manage")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let revoked = state.hub.revoke_device(
        &current.owner_id,
        &device_id,
        &current.device_id,
        &current.tenant_id,
        true,
    )?;
    Ok(json_ok(StatusCode::OK, json!({ "ok": true, "device": revoked })))
}

// ---------------------------------------------------------------------------
// RFC 6455 WebSocket Handler (`/api/hub/v1/ws` & `/ws/hub/v1`)
// ---------------------------------------------------------------------------

async fn handle_ws_upgrade(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
    ws: WebSocketUpgrade,
) -> HubResult<Response> {
    // Belt-and-suspenders: reject any BotArk refresh cookie on WS upgrade (unrelated cookies ignored)
    if headers.contains_key(header::COOKIE) {
        let cookie_scan = scan_cookie_headers(&headers, None)?;
        if cookie_scan.has_any_botark_rt {
            state.hub.record_security_audit(
                "auth.failed",
                "deny",
                None,
                None,
                None,
                Some("stream"),
                Some("/api/hub/v1/ws"),
                Some("COOKIE_NOT_ALLOWED_ON_ROUTE"),
            );
            return Err(HubError::new(
                "COOKIE_NOT_ALLOWED_ON_ROUTE",
                "Refresh cookie is forbidden on WebSocket upgrade",
                StatusCode::FORBIDDEN,
            ));
        }
    }
    let (device, ctx, selected_protocol) = authenticate_ws_headers(&state.hub, &headers)?;
    let initial_conv = q
        .get("conversationId")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let initial_cursor = q
        .get("afterCursor")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let client_caps = parse_client_capabilities_header(header_str(&headers, "x-hub-capabilities"));

    let upgrade = if let Some(proto) = selected_protocol {
        ws.protocols([proto])
    } else {
        ws
    };

    Ok(upgrade.on_upgrade(move |socket| {
        run_ws_connection(
            state,
            socket,
            device,
            ctx,
            initial_conv,
            initial_cursor,
            client_caps,
        )
    }))
}

fn authenticate_ws_headers(
    hub: &HubEngine,
    headers: &HeaderMap,
) -> HubResult<(DeviceGrantView, RequestContext, Option<String>)> {
    if let Ok(tok) = parse_bearer_token(headers) {
        let (dev, ctx) = hub.authenticate_device_token(&tok, Some("sync:read"))?;
        return Ok((dev, ctx, None));
    }
    if let Some(ticket) = header_str(headers, "x-hub-ws-ticket")
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let (dev, ctx) = hub.consume_ws_ticket(ticket, "sync:read")?;
        return Ok((dev, ctx, None));
    }
    if let Some(proto_hdr) = header_str(headers, "sec-websocket-protocol") {
        let protos: Vec<&str> = proto_hdr
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        if let Some(ticket_proto) = protos.iter().find(|p| p.starts_with("botark-ticket.")) {
            let raw_ticket = ticket_proto.trim_start_matches("botark-ticket.").trim();
            let (dev, ctx) = hub.consume_ws_ticket(raw_ticket, "sync:read")?;
            let selected = if protos.contains(&"botark-hub-v1") {
                Some("botark-hub-v1".to_string())
            } else {
                None
            };
            return Ok((dev, ctx, selected));
        }
    }
    Err(HubError::unauthorized("Authentication failed"))
}

async fn run_ws_connection(
    state: AppState,
    socket: WebSocket,
    device: DeviceGrantView,
    ctx: RequestContext,
    initial_conv: Option<String>,
    initial_cursor: Option<String>,
    client_caps: Vec<String>,
) {
    let (mut ws_sink, mut ws_stream) = socket.split();
    let (tx, mut rx) = mpsc::unbounded_channel::<WsOutgoingSignal>();
    let (revoke_tx, mut revoke_rx) = tokio::sync::watch::channel(false);
    let ws_id = state.hub.register_ws_session(&device, tx.clone(), revoke_tx);
    if !client_caps.is_empty() {
        state.hub.set_ws_session_capabilities(&ws_id, &client_caps);
    }

    let hs = state.hub.handshake_info();
    let (latest_cfg_seq, min_retained_cfg_seq) = state.hub.current_config_seq_info();
    let mut ready_obj = json!({
        "type": "ws.ready",
        "hubId": hs.hub_id,
        "protocolVersion": hs.protocol_version,
        "minClientVersion": hs.min_client_version,
        "capabilities": hs.capabilities,
        "deviceId": device.device_id,
        "accountId": device.account_id,
        "latestConfigSeq": latest_cfg_seq,
        "minRetainedConfigSeq": min_retained_cfg_seq,
        "serverTimeMs": hs.server_time_ms
    });
    if !client_caps.is_empty() {
        ready_obj["negotiatedCapabilities"] = json!(state.hub.negotiate_capabilities(&client_caps));
    }
    let ready_frame = ready_obj.to_string();
    let _ = tx.send(WsOutgoingSignal::Text(ready_frame));

    if let Some(conv_id) = initial_conv {
        send_ws_subscribe(&state.hub, &ws_id, &ctx, &conv_id, initial_cursor.as_deref(), &tx);
    }

    let hub = Arc::clone(&state.hub);
    let send_task = tokio::spawn(async move {
        while let Some(sig) = rx.recv().await {
            match sig {
                WsOutgoingSignal::Text(txt) => {
                    if ws_sink.send(WsMessage::Text(txt.into())).await.is_err() {
                        break;
                    }
                }
                WsOutgoingSignal::Manage(notice) => {
                    let hub = Arc::clone(&hub);
                    let checked = tokio::task::spawn_blocking(move || {
                        hub.manage_notice_allowed(&notice).then_some(notice.frame)
                    });
                    if let Ok(Some(frame)) = checked.await {
                        if ws_sink.send(WsMessage::Text(frame.into())).await.is_err() {
                            break;
                        }
                    }
                }
                WsOutgoingSignal::RevokeAndClose {
                    code,
                    reason,
                    frame_json,
                } => {
                    let _ = ws_sink.send(WsMessage::Text(frame_json.into())).await;
                    let _ = ws_sink
                        .send(WsMessage::Close(Some(CloseFrame {
                            code,
                            reason: reason.into(),
                        })))
                        .await;
                    break;
                }
            }
        }
    });

    // P0-RS-3: Immediately terminate WS read loop on revocation even if peer ignores Close frame.
    loop {
        let next_item = tokio::select! {
            biased;
            changed = revoke_rx.changed() => {
                if changed.is_err() || *revoke_rx.borrow() {
                    break;
                }
                continue;
            }
            item = ws_stream.next() => item,
        };
        if *revoke_rx.borrow() {
            break;
        }
        let Some(Ok(msg)) = next_item else {
            break;
        };
        match msg {
            WsMessage::Text(raw) => {
                // Belt-and-suspenders active device check before handling ANY incoming WS command
                if let Err(err) = state
                    .hub
                    .check_device_active(&ctx.tenant_id, &ctx.device_id, true)
                {
                    let frame = json!({
                        "type": "session.revoked",
                        "reason": "device_revoked",
                        "code": err.code,
                        "deviceId": ctx.device_id,
                        "occurredAtMs": now_ms(),
                        "terminateStreams": true
                    })
                    .to_string();
                    let _ = tx.send(WsOutgoingSignal::RevokeAndClose {
                        code: 4401,
                        reason: "device_revoked".to_string(),
                        frame_json: frame,
                    });
                    break;
                }
                let parsed: Value = match serde_json::from_str(&raw) {
                    Ok(v) => v,
                    Err(_) => {
                        let _ = tx.send(WsOutgoingSignal::Text(
                            json!({
                                "type": "error",
                                "code": "INVALID_INPUT",
                                "message": "Malformed WebSocket JSON frame"
                            })
                            .to_string(),
                        ));
                        continue;
                    }
                };
                let msg_type = parsed.get("type").and_then(|v| v.as_str()).unwrap_or("");
                match msg_type {
                    "ping" => {
                        let _ = tx.send(WsOutgoingSignal::Text(
                            json!({
                                "type": "pong",
                                "hubId": state.hub.config.hub_id,
                                "serverTimeMs": now_ms()
                            })
                            .to_string(),
                        ));
                    }
                    "client.capabilities" => {
                        let raw_list: String = parsed
                            .get("capabilities")
                            .and_then(|v| v.as_array())
                            .map(|arr| {
                                arr.iter()
                                    .filter_map(|x| x.as_str())
                                    .collect::<Vec<_>>()
                                    .join(",")
                            })
                            .unwrap_or_default();
                        let parsed_caps = parse_client_capabilities_header(Some(&raw_list));
                        state.hub.set_ws_session_capabilities(&ws_id, &parsed_caps);
                        let hs_now = state.hub.handshake_info();
                        let negotiated = state.hub.negotiate_capabilities(&parsed_caps);
                        let _ = tx.send(WsOutgoingSignal::Text(
                            json!({
                                "type": "capabilities.negotiated",
                                "hubId": hs_now.hub_id,
                                "capabilities": hs_now.capabilities,
                                "negotiatedCapabilities": negotiated,
                                "serverTimeMs": now_ms()
                            })
                            .to_string(),
                        ));
                    }
                    "config.sync" => {
                        let after_seq = parsed
                            .get("afterConfigSeq")
                            .or_else(|| parsed.get("afterVersion"))
                            .and_then(|v| v.as_u64())
                            .unwrap_or(0);
                        let limit = parsed
                            .get("limit")
                            .and_then(|v| v.as_u64())
                            .map(|n| n as usize);
                        match state.hub.pull_config_events(&ctx, after_seq, limit) {
                            Ok(pulled) => {
                                for ev in &pulled.events {
                                    let frame = json!({
                                        "type": "event",
                                        "kind": "event",
                                        "hubId": state.hub.config.hub_id,
                                        "conversationId": ev.conversation_id,
                                        "opaqueCursor": "",
                                        "configSeq": ev.visible_seq,
                                        "event": ev
                                    })
                                    .to_string();
                                    let _ = tx.send(WsOutgoingSignal::Text(frame));
                                }
                                let ack = json!({
                                    "type": "config.synced",
                                    "hubId": state.hub.config.hub_id,
                                    "latestConfigSeq": pulled.latest_config_seq,
                                    "minRetainedConfigSeq": pulled.min_retained_config_seq,
                                    "requiresFullRefresh": pulled.requires_full_refresh,
                                    "hasMore": pulled.has_more,
                                    "replayedCount": pulled.events.len()
                                })
                                .to_string();
                                let _ = tx.send(WsOutgoingSignal::Text(ack));
                            }
                            Err(e) => {
                                let _ = tx.send(WsOutgoingSignal::Text(
                                    json!({
                                        "type": "error",
                                        "code": e.code,
                                        "message": e.message
                                    })
                                    .to_string(),
                                ));
                            }
                        }
                    }
                    "subscribe" => {
                        let conv_id = parsed
                            .get("conversationId")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .unwrap_or("");
                        if conv_id.is_empty() {
                            let _ = tx.send(WsOutgoingSignal::Text(
                                json!({
                                    "type": "error",
                                    "code": "INVALID_INPUT",
                                    "message": "conversationId is required"
                                })
                                .to_string(),
                            ));
                            continue;
                        }
                        let after_cur = parsed
                            .get("afterCursor")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty());
                        send_ws_subscribe(&state.hub, &ws_id, &ctx, conv_id, after_cur, &tx);
                    }
                    "message.send" => {
                        if !device.scopes.iter().any(|s| s == "sync:write") {
                            let _ = tx.send(WsOutgoingSignal::Text(
                                json!({
                                    "type": "error",
                                    "code": "FORBIDDEN",
                                    "message": "Insufficient device scope"
                                })
                                .to_string(),
                            ));
                            continue;
                        }
                        let conv_id = parsed
                            .get("conversationId")
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        let text = parsed.get("text").and_then(|v| v.as_str()).unwrap_or("");
                        let idem = parsed
                            .get("idempotencyKey")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty());
                        let reply_to = parsed
                            .get("replyToMessageId")
                            .and_then(|v| v.as_str())
                            .map(String::from);
                        let mentions: Option<Vec<BotRouteTuple>> = parsed
                            .get("mentions")
                            .and_then(|v| serde_json::from_value(v.clone()).ok());
                        match state.hub.post_message(
                            &ctx,
                            conv_id,
                            text,
                            None,
                            None,
                            reply_to,
                            None,
                            mentions,
                            None,
                            idem,
                        ) {
                            Ok((m, dup, receipts)) => {
                                let mut ack = json!({
                                    "type": "ack",
                                    "idempotencyKey": idem,
                                    "conversationId": conv_id,
                                    "messageId": m.message_id,
                                    "seq": m.seq,
                                    "deduplicated": dup
                                });
                                if let Some(r) = receipts {
                                    ack["routingReceipts"] = json!(r);
                                }
                                let _ = tx.send(WsOutgoingSignal::Text(ack.to_string()));
                            }
                            Err(e) => {
                                let _ = tx.send(WsOutgoingSignal::Text(
                                    json!({
                                        "type": "error",
                                        "code": e.code,
                                        "message": e.message
                                    })
                                    .to_string(),
                                ));
                            }
                        }
                    }
                    other => {
                        let _ = tx.send(WsOutgoingSignal::Text(
                            json!({
                                "type": "error",
                                "code": "INVALID_INPUT",
                                "message": format!("Unsupported WS message type: {}", other)
                            })
                            .to_string(),
                        ));
                    }
                }
            }
            WsMessage::Close(_) => break,
            _ => {}
        }
    }

    // Closing a socket during token rotation can queue behind a durable writer.
    let hub = state.hub;
    let _ = tokio::task::spawn_blocking(move || hub.unregister_ws_session(&ws_id)).await;
    send_task.abort();
}

fn send_ws_subscribe(
    hub: &HubEngine,
    ws_id: &str,
    ctx: &RequestContext,
    conv_id: &str,
    after_cursor: Option<&str>,
    tx: &mpsc::UnboundedSender<WsOutgoingSignal>,
) {
    match hub.subscribe_ws_conversation(ws_id, ctx, conv_id, after_cursor) {
        Ok(pulled) => {
            for ev in &pulled.events {
                let kind = if ev.event_type == "message.edited" || ev.event_type == "message.deleted" {
                    "patch"
                } else {
                    "event"
                };
                let frame = json!({
                    "type": "event",
                    "kind": kind,
                    "hubId": hub.config.hub_id,
                    "conversationId": conv_id,
                    "opaqueCursor": pulled.opaque_cursor,
                    "event": ev
                })
                .to_string();
                let _ = tx.send(WsOutgoingSignal::Text(frame));
            }
            let sub_ack = json!({
                "type": "subscribed",
                "hubId": hub.config.hub_id,
                "conversationId": conv_id,
                "opaqueCursor": pulled.opaque_cursor,
                "requiresSnapshot": pulled.requires_snapshot,
                "replayedCount": pulled.events.len()
            })
            .to_string();
            let _ = tx.send(WsOutgoingSignal::Text(sub_ack));
        }
        Err(e) => {
            let err_frame = json!({
                "type": "error",
                "code": e.code,
                "message": e.message
            })
            .to_string();
            if e.status == StatusCode::FORBIDDEN || e.status == StatusCode::UNAUTHORIZED {
                let _ = tx.send(WsOutgoingSignal::RevokeAndClose {
                    code: if e.status == StatusCode::FORBIDDEN {
                        4403
                    } else {
                        4401
                    },
                    reason: e.code.to_ascii_lowercase(),
                    frame_json: err_frame,
                });
            } else {
                let _ = tx.send(WsOutgoingSignal::Text(err_frame));
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Conversations, Messages, Search, Attachments & Sync Handlers
// ---------------------------------------------------------------------------

async fn handle_conv_previews(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:read")?;
    let surface_param = q.get("surface").map(|s| s.as_str());
    let include_internal_param = q.get("includeInternal").map(|s| s.as_str());
    let (surface_filter, previews) = state.hub.list_conversation_previews_filtered(
        &ctx,
        surface_param,
        include_internal_param,
    )?;
    Ok(json_ok(
        StatusCode::OK,
        json!({
            "ok": true,
            "surfaceFilter": surface_filter,
            "previews": previews
        }),
    ))
}

async fn handle_create_conversation(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.ensure_storage_consistent()?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = parse_json_object(body)?;
    let idem = idempotency_key_from(&headers, &obj);
    let participants = obj
        .get("participants")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let kind = obj.get("kind").and_then(|v| v.as_str()).unwrap_or("group");
    let group_mode_val = obj.get("groupMode").or_else(|| obj.get("collaborationMode"));
    let group_mode_opt = if kind == "group" {
        match group_mode_val {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) => Some(s.as_str()),
            Some(_) => {
                return Err(HubError::invalid_input(
                    "groupMode must be \"auto\" or \"manual\"",
                ));
            }
        }
    } else {
        None
    };
    let max_turns_opt = if kind == "group" {
        match obj.get("maxTurns") {
            None | Some(Value::Null) => None,
            Some(v) => match v.as_i64() {
                Some(n) => Some(n),
                None => {
                    return Err(HubError::invalid_input(
                        "maxTurns must be an integer between 1 and 24",
                    ));
                }
            },
        }
    } else {
        None
    };

    let max_relay_hops_opt = if kind == "group" {
        match obj.get("maxRelayHops") {
            None | Some(Value::Null) => None,
            Some(v) => match v.as_i64() {
                Some(n) => Some(n),
                None => {
                    return Err(HubError::invalid_input(
                        "maxRelayHops must be an integer between 1 and 15",
                    ));
                }
            },
        }
    } else {
        None
    };
    let max_revisits_opt = if kind == "group" {
        match obj.get("maxRevisitsPerMember") {
            None | Some(Value::Null) => None,
            Some(v) => match v.as_i64() {
                Some(n) => Some(n),
                None => {
                    return Err(HubError::invalid_input(
                        "maxRevisitsPerMember must be an integer between 1 and 10",
                    ));
                }
            },
        }
    } else {
        None
    };
    let allow_relay_return_opt = if kind == "group" {
        match obj.get("allowRelayReturn") {
            None | Some(Value::Null) => None,
            Some(Value::Bool(b)) => Some(*b),
            Some(_) => {
                return Err(HubError::invalid_input(
                    "allowRelayReturn must be a boolean",
                ));
            }
        }
    } else {
        None
    };
    let coordinator_id_opt = if kind == "group" {
        match obj.get("coordinatorId") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) => Some(s.as_str()),
            Some(_) => {
                return Err(HubError::invalid_input(
                    "coordinatorId must be a string",
                ));
            }
        }
    } else {
        None
    };
    let (conv, dup) = state.hub.create_conversation_with_options(
        &ctx,
        obj.get("conversationId").and_then(|v| v.as_str()),
        kind,
        obj.get("title").and_then(|v| v.as_str()).unwrap_or(""),
        participants,
        obj.get("parentConversationId")
            .and_then(|v| v.as_str())
            .map(String::from),
        obj.get("parentMessageId")
            .and_then(|v| v.as_str())
            .map(String::from),
        group_mode_opt,
        max_turns_opt,
        coordinator_id_opt,
        max_relay_hops_opt,
        max_revisits_opt,
        allow_relay_return_opt,
        idem.as_deref(),
    )?;
    Ok(json_ok(
        if dup { StatusCode::OK } else { StatusCode::CREATED },
        json!({ "ok": true, "data": conv, "deduplicated": dup }),
    ))
}

async fn handle_pin_conversation(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(conversation_id): Path<String>,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = parse_json_object(body)?;
    let pinned = obj.get("pinned").and_then(|v| v.as_bool()).unwrap_or(true);
    let conv = state
        .hub
        .set_conversation_pinned(&ctx, &conversation_id, pinned)?;
    Ok(json_ok(StatusCode::OK, json!({ "ok": true, "conversation": conv })))
}

async fn handle_patch_conversation(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(conversation_id): Path<String>,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = parse_json_object(body)?;
    let idem = idempotency_key_from(&headers, &obj);

    let title_opt = match obj.get("title") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.as_str()),
        Some(_) => return Err(HubError::invalid_input("title must be a string")),
    };
    let reset_title = obj
        .get("resetTitleToDefault")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let pinned_opt = match obj.get("pinned") {
        None | Some(Value::Null) => None,
        Some(Value::Bool(b)) => Some(*b),
        Some(_) => return Err(HubError::invalid_input("pinned must be a boolean")),
    };
    let group_mode_opt = match obj.get("groupMode").or_else(|| obj.get("collaborationMode")) {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.as_str()),
        Some(_) => return Err(HubError::invalid_input("groupMode must be \"auto\" or \"manual\"")),
    };
    let max_turns_opt = match obj.get("maxTurns") {
        None | Some(Value::Null) => None,
        Some(v) => match v.as_i64() {
            Some(n) => Some(n),
            None => {
                return Err(HubError::invalid_input(
                    "maxTurns must be an integer between 1 and 24",
                ));
            }
        },
    };
    let coordinator_id_opt: Option<Option<&str>> = match obj.get("coordinatorId") {
        None => None,
        Some(Value::Null) => Some(None),
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                Some(None)
            } else {
                Some(Some(trimmed))
            }
        }
        Some(_) => return Err(HubError::invalid_input("coordinatorId must be a string or null")),
    };
    let max_relay_hops_opt = match obj.get("maxRelayHops") {
        None | Some(Value::Null) => None,
        Some(v) => match v.as_i64() {
            Some(n) => Some(n),
            None => {
                return Err(HubError::invalid_input(
                    "maxRelayHops must be an integer between 1 and 15",
                ));
            }
        },
    };
    let max_revisits_opt = match obj.get("maxRevisitsPerMember") {
        None | Some(Value::Null) => None,
        Some(v) => match v.as_i64() {
            Some(n) => Some(n),
            None => {
                return Err(HubError::invalid_input(
                    "maxRevisitsPerMember must be an integer between 1 and 10",
                ));
            }
        },
    };
    let allow_relay_return_opt = match obj.get("allowRelayReturn") {
        None | Some(Value::Null) => None,
        Some(Value::Bool(b)) => Some(*b),
        Some(_) => return Err(HubError::invalid_input("allowRelayReturn must be a boolean")),
    };
    let expected_cfg_ver = obj.get("expectedConfigVersion").and_then(|v| v.as_u64());

    let has_base_patch = title_opt.is_some()
        || reset_title
        || pinned_opt.is_some()
        || group_mode_opt.is_some()
        || max_turns_opt.is_some();
    let has_relay_patch = coordinator_id_opt.is_some()
        || max_relay_hops_opt.is_some()
        || max_revisits_opt.is_some()
        || allow_relay_return_opt.is_some();

    if !has_base_patch && !has_relay_patch {
        return Err(HubError::invalid_input(
            "At least one of title, resetTitleToDefault, pinned, groupMode, maxTurns, coordinatorId, maxRelayHops, maxRevisitsPerMember, or allowRelayReturn is required",
        ));
    }

    let (conv, dup, cfg_seq) = state.hub.update_conversation(
        &ctx,
        &conversation_id,
        title_opt,
        reset_title,
        pinned_opt,
        group_mode_opt,
        max_turns_opt,
        coordinator_id_opt,
        max_relay_hops_opt,
        max_revisits_opt,
        allow_relay_return_opt,
        expected_cfg_ver,
        idem.as_deref(),
    )?;
    Ok(json_ok(
        StatusCode::OK,
        json!({
            "ok": true,
            "conversation": conv,
            "configSeq": cfg_seq,
            "deduplicated": dup
        }),
    ))
}

async fn handle_delete_conversation(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(conversation_id): Path<String>,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = parse_json_object(body)?;
    let reason = obj.get("reason").and_then(|v| v.as_str());
    let cfg_seq = state
        .hub
        .delete_conversation(&ctx, &conversation_id, reason)?;
    Ok(json_ok(
        StatusCode::OK,
        json!({ "ok": true, "deleted": true, "configSeq": cfg_seq }),
    ))
}

async fn handle_add_participant(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(conversation_id): Path<String>,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = parse_json_object(body)?;
    let p = state.hub.add_participant(&ctx, &conversation_id, obj)?;
    Ok(json_ok(
        StatusCode::CREATED,
        json!({ "ok": true, "data": p, "deduplicated": false }),
    ))
}

async fn handle_remove_participant(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((conversation_id, participant_id)): Path<(String, String)>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let p = state
        .hub
        .remove_participant(&ctx, &conversation_id, &participant_id)?;
    Ok(json_ok(
        StatusCode::OK,
        json!({ "ok": true, "data": p, "deduplicated": false }),
    ))
}

async fn handle_dispatch_bots(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(conversation_id): Path<String>,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = parse_json_object(body)?;
    assert_no_local_credential_upload(&obj)?;
    let routes: Vec<BotRouteTuple> = obj
        .get("targetRoutes")
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or_default();
    let fail_all = obj
        .get("failOnAllOffline")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let prompt_opt = obj
        .get("prompt")
        .or_else(|| obj.get("text"))
        .and_then(|v| v.as_str());
    let source_msg_opt = obj
        .get("sourceMessageId")
        .or_else(|| obj.get("messageId"))
        .and_then(|v| v.as_str());
    let enqueue_local_relay = obj.get("enqueueLocalRelay").and_then(|v| v.as_bool());
    let timeout_ms = obj.get("timeoutMs").and_then(|v| v.as_u64());
    let offline_queue_policy =
        OfflineQueuePolicy::parse(obj.get("offlineQueuePolicy").and_then(|v| v.as_str()))?;
    let offline_queue_ttl_ms = obj.get("offlineQueueTtlMs").and_then(|v| v.as_i64());
    let resp = state.hub.dispatch_to_bots_with_relay_options(
        &ctx,
        &conversation_id,
        routes,
        fail_all,
        prompt_opt,
        source_msg_opt,
        enqueue_local_relay,
        timeout_ms,
        offline_queue_policy,
        offline_queue_ttl_ms,
    )?;
    Ok(json_ok(StatusCode::OK, resp))
}

async fn handle_get_or_create_direct_conversation(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.ensure_storage_consistent()?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = parse_json_object(body)?;
    assert_no_local_credential_upload(&obj)?;
    let idem = idempotency_key_from(&headers, &obj);
    let target_route_key = obj
        .get("targetRouteKey")
        .or_else(|| obj.get("routeKey"))
        .and_then(|v| v.as_str());
    let target_route: Option<BotRouteTuple> = match obj.get("targetRoute") {
        None | Some(Value::Null) => None,
        Some(v) => Some(
            serde_json::from_value(v.clone())
                .map_err(|_| HubError::invalid_input("targetRoute must be a valid BotRouteTuple"))?,
        ),
    };
    let title = obj.get("title").and_then(|v| v.as_str());
    let (conv, created, provider_session_id, direct_dm_cap) = state
        .hub
        .get_or_create_direct_conversation(
            &ctx,
            target_route_key,
            target_route.as_ref(),
            title,
            idem.as_deref(),
        )?;
    Ok(json_ok(
        if created {
            StatusCode::CREATED
        } else {
            StatusCode::OK
        },
        json!({
            "ok": true,
            "created": created,
            "deduplicated": !created,
            "conversation": conv,
            "data": conv,
            "directDmCapability": direct_dm_cap,
            "providerSessionId": provider_session_id
        }),
    ))
}

async fn handle_list_group_relay_jobs(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(conversation_id): Path<String>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:read")?;
    let jobs = state.hub.list_group_relay_jobs(&ctx, &conversation_id)?;
    Ok(json_ok(StatusCode::OK, json!({ "ok": true, "jobs": jobs })))
}

async fn handle_cancel_group_relay_job(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((conversation_id, job_id)): Path<(String, String)>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let job = state
        .hub
        .cancel_group_relay_job(&ctx, &conversation_id, &job_id)?;
    Ok(json_ok(StatusCode::OK, json!({ "ok": true, "job": job })))
}

async fn handle_post_message(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(conversation_id): Path<String>,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = parse_json_object(body)?;
    let idem = idempotency_key_from(&headers, &obj);
    let visibility: Option<MessageVisibility> = obj
        .get("visibility")
        .and_then(|v| serde_json::from_value(v.clone()).ok());
    let mentions: Option<Vec<BotRouteTuple>> = obj
        .get("mentions")
        .and_then(|v| serde_json::from_value(v.clone()).ok());
    let attachment_ids: Option<Vec<String>> = match obj.get("attachmentIds") {
        None | Some(Value::Null) => None,
        Some(v) => Some(
            serde_json::from_value::<Vec<String>>(v.clone())
                .map_err(|_| HubError::invalid_input("attachmentIds must be an array of strings"))?,
        ),
    };
    let references: Option<Vec<MessageReference>> = match obj.get("references") {
        None | Some(Value::Null) => None,
        Some(v) => Some(
            serde_json::from_value::<Vec<MessageReference>>(v.clone()).map_err(|_| {
                HubError::invalid_input("references must be an array of MessageReference objects")
            })?,
        ),
    };
    let offline_queue_policy =
        OfflineQueuePolicy::parse(obj.get("offlineQueuePolicy").and_then(|v| v.as_str()))?;
    let offline_queue_ttl_ms = obj.get("offlineQueueTtlMs").and_then(|v| v.as_i64());
    let text = obj.get("text").and_then(|v| v.as_str()).unwrap_or("");
    let picked: Vec<String> = match obj.get("consultTargets") {
        None | Some(Value::Null) => Vec::new(),
        Some(v) => serde_json::from_value(v.clone())
            .map_err(|_| HubError::invalid_input("consultTargets must be an array of routeKeys"))?,
    };
    // A consultation is for the Hub. An empty mention list keeps it away from the chat's own bot.
    // Whatever cannot be one is refused here and stored nowhere, so it never becomes an ordinary message.
    let has_picker = obj.get("consultTargets").is_some_and(|v| !v.is_null());
    let is_command = consult::is_command(text);
    let refuse = |code: &str, why: &str| HubError::new(code, why, StatusCode::BAD_REQUEST);
    if has_picker && is_command {
        return Err(refuse("CONSULT_INPUT_CONFLICT", consult::CONFLICT));
    }
    if has_picker && picked.is_empty() {
        return Err(HubError::invalid_input("consultTargets must name at least one bot"));
    }
    let consult_chat = if has_picker || is_command {
        state.hub.get_conversation_snapshot(&ctx, &conversation_id)?;
        let bot = state.hub.consult_chat_bot(&ctx, &conversation_id);
        Some(bot.ok_or_else(|| refuse("CONSULT_DM_ONLY", consult::DM_ONLY))?)
    } else {
        None
    };
    let consult_intent = consult_chat.is_some().then(|| consult::intent_of(text, &picked));
    let mentions = if consult_chat.is_some() { Some(Vec::new()) } else { mentions };
    let (msg, dup, receipts) = state.hub.post_message_with_relay_options(
        &ctx,
        &conversation_id,
        obj.get("messageId").and_then(|v| v.as_str()),
        text,
        obj.get("threadId").and_then(|v| v.as_str()).map(String::from),
        obj.get("parentMessageId")
            .and_then(|v| v.as_str())
            .map(String::from),
        obj.get("replyToMessageId")
            .and_then(|v| v.as_str())
            .map(String::from),
        visibility,
        mentions,
        attachment_ids,
        references,
        obj.get("metadata"),
        idem.as_deref(),
        offline_queue_policy,
        offline_queue_ttl_ms,
        consult_intent,
    )?;
    let mut resp = json!({ "ok": true, "data": msg, "deduplicated": dup });
    if let Some(chat_route) = consult_chat {
        let friends = state.hub.consult_friends(&state.delegation, &ctx, &chat_route)?;
        let (card, run) = state.hub.begin_consult(
            &ctx,
            &conversation_id,
            consult::NewConsult {
                origin: consult::Origin::Explicit,
                proposed_by: None,
                chat_route,
                source_message_id: Some(msg.message_id.clone()),
                request: consult::read_request(text, &picked, &friends),
                attachments: consult::attachments_of(&msg),
            },
        )?;
        if let Some(run) = run {
            state.hub.spawn_consult(&state.delegation, &ctx, &conversation_id, run);
        }
        resp["hubConsult"] = json!(card);
    }
    if let Some(r) = receipts {
        let relay_jobs: Vec<Value> = r
            .iter()
            .filter_map(|rec| {
                let job_id = rec.relay_job_id.as_ref()?;
                let status = rec.relay_state.as_deref().unwrap_or(rec.delivery_status.as_str());
                let mut item = json!({
                    "jobId": job_id,
                    "status": status,
                    "state": status,
                    "targetRouteKey": rec.route_key
                });
                if let Some(exp) = rec.expires_at_ms {
                    item["expiresAtMs"] = json!(exp);
                }
                if let Some(ref jp) = rec.job_purpose {
                    item["jobPurpose"] = json!(jp);
                }
                if let Some(ref ec) = rec.error_code {
                    item["errorCode"] = json!(ec);
                }
                Some(item)
            })
            .collect();
        resp["routingReceipts"] = json!(r);
        if !relay_jobs.is_empty() {
            resp["relayJobs"] = json!(relay_jobs);
        }
    }
    Ok(json_ok(
        if dup { StatusCode::OK } else { StatusCode::CREATED },
        resp,
    ))
}

async fn handle_get_message_context(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((conversation_id, message_id)): Path<(String, String)>,
    Query(q): Query<HashMap<String, String>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:read")?;
    let before = match q.get("before").map(|s| s.trim()).filter(|s| !s.is_empty()) {
        None => crate::hub_state::message_refs::CONTEXT_DEFAULT_BEFORE,
        Some(raw) => raw
            .parse::<usize>()
            .map_err(|_| HubError::invalid_input("before must be a non-negative integer"))?,
    };
    let after = match q.get("after").map(|s| s.trim()).filter(|s| !s.is_empty()) {
        None => crate::hub_state::message_refs::CONTEXT_DEFAULT_AFTER,
        Some(raw) => raw
            .parse::<usize>()
            .map_err(|_| HubError::invalid_input("after must be a non-negative integer"))?,
    };
    let resp = state
        .hub
        .get_message_context(&ctx, &conversation_id, &message_id, before, after)?;
    Ok(json_ok(
        StatusCode::OK,
        serde_json::to_value(&resp).unwrap_or_else(|_| json!({ "ok": true })),
    ))
}

async fn handle_list_conversation_messages(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(conversation_id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:read")?;
    let before_seq = match q.get("beforeSeq").map(|s| s.trim()).filter(|s| !s.is_empty()) {
        None => None,
        Some(raw) => Some(
            raw.parse::<u64>()
                .map_err(|_| HubError::invalid_input("beforeSeq must be an unsigned integer"))?,
        ),
    };
    let after_seq = match q.get("afterSeq").map(|s| s.trim()).filter(|s| !s.is_empty()) {
        None => None,
        Some(raw) => Some(
            raw.parse::<u64>()
                .map_err(|_| HubError::invalid_input("afterSeq must be an unsigned integer"))?,
        ),
    };
    let limit = match q.get("limit").map(|s| s.trim()).filter(|s| !s.is_empty()) {
        None => crate::hub_state::message_refs::HISTORY_PAGE_LIMIT_DEFAULT,
        Some(raw) => raw
            .parse::<usize>()
            .map_err(|_| HubError::invalid_input("limit must be a positive integer"))?,
    };
    let resp = state.hub.list_conversation_messages_page(
        &ctx,
        &conversation_id,
        before_seq,
        after_seq,
        limit,
    )?;
    Ok(json_ok(
        StatusCode::OK,
        serde_json::to_value(&resp).unwrap_or_else(|_| json!({ "ok": true })),
    ))
}

async fn handle_resolve_message_references(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:read")?;
    let obj = parse_json_object(body)?;
    let refs_val = obj
        .get("references")
        .ok_or_else(|| HubError::invalid_input("references array is required"))?;
    let references: Vec<MessageReference> = serde_json::from_value(refs_val.clone()).map_err(|_| {
        HubError::invalid_input("references must be an array of MessageReference objects")
    })?;
    let max_preview_chars = match obj.get("maxPreviewChars") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let n = v
                .as_u64()
                .ok_or_else(|| HubError::invalid_input("maxPreviewChars must be an integer"))?;
            Some(n as usize)
        }
    };
    let results = state
        .hub
        .resolve_message_references(&ctx, &references, max_preview_chars)?;
    Ok(json_ok(
        StatusCode::OK,
        json!({
            "ok": true,
            "hubId": state.hub.config.hub_id,
            "results": results
        }),
    ))
}

async fn handle_edit_message(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((conversation_id, message_id)): Path<(String, String)>,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = parse_json_object(body)?;
    let idem = idempotency_key_from(&headers, &obj);
    let expected_ver = obj
        .get("expectedVersion")
        .and_then(|v| v.as_u64())
        .unwrap_or(0) as u32;
    let (msg, dup) = state.hub.edit_message(
        &ctx,
        &conversation_id,
        &message_id,
        obj.get("text").and_then(|v| v.as_str()).unwrap_or(""),
        expected_ver,
        idem.as_deref(),
    )?;
    Ok(json_ok(
        StatusCode::OK,
        json!({ "ok": true, "data": msg, "deduplicated": dup }),
    ))
}

async fn handle_delete_message(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((conversation_id, message_id)): Path<(String, String)>,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = parse_json_object(body)?;
    let idem = idempotency_key_from(&headers, &obj);
    let (msg, dup) = state.hub.delete_message(
        &ctx,
        &conversation_id,
        &message_id,
        obj.get("reason").and_then(|v| v.as_str()),
        idem.as_deref(),
    )?;
    Ok(json_ok(
        StatusCode::OK,
        json!({ "ok": true, "data": msg, "deduplicated": dup }),
    ))
}

async fn handle_search_messages(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(conversation_id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:read")?;
    let query = q.get("q").map(String::as_str).unwrap_or("");
    let limit = q
        .get("limit")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(50);
    let msgs = state
        .hub
        .search_messages(&ctx, Some(&conversation_id), query, limit)?;
    Ok(json_ok(StatusCode::OK, json!({ "ok": true, "messages": msgs })))
}

async fn handle_global_search_messages(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:read")?;
    let query = q.get("q").map(String::as_str).unwrap_or("");
    let limit = q
        .get("limit")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(50);
    let msgs = state.hub.search_messages(&ctx, None, query, limit)?;
    Ok(json_ok(StatusCode::OK, json!({ "ok": true, "messages": msgs })))
}

async fn handle_upload_attachment(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(conversation_id): Path<String>,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let _permit = state
        .hub
        .upload_semaphore
        .clone()
        .try_acquire_owned()
        .map_err(|_| {
            HubError::new(
                "UPLOAD_CONCURRENCY_LIMIT",
                "Too many concurrent attachment uploads in flight; retry shortly",
                StatusCode::TOO_MANY_REQUESTS,
            )
        })?;
    let obj = parse_json_object(body)?;
    let idem = idempotency_key_from(&headers, &obj);
    let name = obj
        .get("name")
        .or_else(|| obj.get("filename"))
        .and_then(|v| v.as_str())
        .unwrap_or("attachment");
    let mime_type = obj
        .get("mimeType")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let data_base64 = obj
        .get("dataBase64")
        .or_else(|| obj.get("data"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let width = obj.get("width").and_then(|v| v.as_u64()).map(|n| n as u32);
    let height = obj.get("height").and_then(|v| v.as_u64()).map(|n| n as u32);
    let origin: Option<WorkspaceOriginMetadata> = match obj.get("origin") {
        None | Some(Value::Null) => None,
        Some(v) => Some(
            serde_json::from_value(v.clone())
                .map_err(|_| HubError::invalid_input("Invalid workspace origin metadata"))?,
        ),
    };
    let (att, dup) = state.hub.upload_attachment(
        &ctx,
        &conversation_id,
        name,
        mime_type,
        data_base64,
        width,
        height,
        origin,
        idem.as_deref(),
    )?;
    Ok(json_ok(
        if dup {
            StatusCode::OK
        } else {
            StatusCode::CREATED
        },
        json!({ "ok": true, "deduplicated": dup, "attachment": att }),
    ))
}

fn build_safe_content_disposition(filename: &str) -> String {
    let cleaned_utf8: String = filename
        .chars()
        .filter(|c| !c.is_control() && !matches!(c, '"' | ';' | '\\' | '/'))
        .collect();
    let utf8_name = if cleaned_utf8.trim().is_empty() {
        "attachment".to_string()
    } else {
        cleaned_utf8.trim().to_string()
    };
    let ascii_fallback: String = utf8_name
        .chars()
        .map(|c| {
            if c.is_ascii_graphic() && !matches!(c, '"' | ';' | '\\' | '/') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let ascii = if ascii_fallback.trim_matches('_').is_empty() {
        "attachment".to_string()
    } else {
        ascii_fallback
    };
    let encoded = utf8_percent_encode(&utf8_name, NON_ALPHANUMERIC).to_string();
    format!("attachment; filename=\"{}\"; filename*=UTF-8''{}", ascii, encoded)
}

async fn handle_fetch_attachment(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((conversation_id, attachment_id)): Path<(String, String)>,
    Query(q): Query<HashMap<String, String>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "attachment:read")?;
    let wants_binary = q
        .get("download")
        .is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"))
        || header_str(&headers, "accept")
            .is_some_and(|a| a.to_ascii_lowercase().contains("application/octet-stream"));
    if wants_binary {
        let (summary, bytes) =
            state
                .hub
                .fetch_attachment_binary(&ctx, &conversation_id, &attachment_id)?;
        let mime = summary
            .sniffed_mime_type
            .as_deref()
            .unwrap_or(&summary.mime_type);
        let disposition = build_safe_content_disposition(&summary.name);
        let mut resp = Response::builder()
            .status(StatusCode::OK)
            .body(Body::from(bytes))
            .unwrap();
        let h = resp.headers_mut();
        if let Ok(ct) = HeaderValue::from_str(mime) {
            h.insert(header::CONTENT_TYPE, ct);
        }
        if let Ok(cd) = HeaderValue::from_str(&disposition) {
            h.insert(header::CONTENT_DISPOSITION, cd);
        }
        h.insert(
            HeaderName::from_static("x-content-type-options"),
            HeaderValue::from_static("nosniff"),
        );
        h.insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("private, no-store"),
        );
        h.insert(
            HeaderName::from_static("content-security-policy"),
            HeaderValue::from_static("default-src 'none'; sandbox"),
        );
        return Ok(resp);
    }
    let att = state
        .hub
        .fetch_attachment(&ctx, &conversation_id, &attachment_id)?;
    Ok(json_ok(StatusCode::OK, json!({ "ok": true, "attachment": att })))
}

async fn handle_list_conversation_workspaces(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(conversation_id): Path<String>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:read")?;
    let view = state
        .hub
        .list_conversation_workspaces(&ctx, &conversation_id)?;
    let mut val = serde_json::to_value(&view).unwrap();
    val["ok"] = json!(true);
    Ok(json_ok(StatusCode::OK, val))
}

async fn handle_authorize_workspace_op(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((conversation_id, workspace_id)): Path<(String, String)>,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "tool:invoke")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = parse_json_object(body)?;
    let op = obj.get("op").and_then(|v| v.as_str()).unwrap_or("");
    let relative_path = obj.get("relativePath").and_then(|v| v.as_str());
    let origin: Option<WorkspaceOriginMetadata> = match obj.get("origin") {
        None | Some(Value::Null) => None,
        Some(v) => Some(
            serde_json::from_value(v.clone())
                .map_err(|_| HubError::invalid_input("Invalid workspace origin metadata"))?,
        ),
    };
    let res = state.hub.authorize_workspace_op(
        &ctx,
        &conversation_id,
        &workspace_id,
        op,
        relative_path,
        origin,
    )?;
    let mut val = serde_json::to_value(&res).unwrap();
    val["ok"] = json!(true);
    Ok(json_ok(StatusCode::OK, val))
}

async fn handle_authorize_resource(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((conversation_id, kind, resource_id)): Path<(String, String, String)>,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let scope = if kind == "tools" {
        "tool:invoke"
    } else if kind == "attachments" {
        "attachment:read"
    } else {
        return Err(HubError::not_found("Unknown resource kind"));
    };
    let (_, ctx) = auth_device(&state.hub, &headers, scope)?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = parse_json_object(body)?;
    let grant = state.hub.authorize_resource_access(
        &ctx,
        &conversation_id,
        if kind == "tools" { "tool" } else { "attachment" },
        &resource_id,
        obj.get("agentId").and_then(|v| v.as_str()),
    )?;
    Ok(json_ok(
        StatusCode::OK,
        json!({ "ok": true, "authorized": true, "grant": grant }),
    ))
}

async fn handle_pull_conv_events(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(conversation_id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:read")?;
    let after = q.get("afterCursor").map(String::as_str);
    let limit = q.get("limit").and_then(|v| v.parse::<usize>().ok());
    let res = state
        .hub
        .pull_conversation_events(&ctx, &conversation_id, after, limit)?;
    let mut val = serde_json::to_value(&res).unwrap();
    val["ok"] = json!(true);
    Ok(json_ok(StatusCode::OK, val))
}

async fn handle_conv_snapshot(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(conversation_id): Path<String>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:read")?;
    let snap = state
        .hub
        .get_conversation_snapshot(&ctx, &conversation_id)?;
    let mut val = serde_json::to_value(&snap).unwrap();
    val["ok"] = json!(true);
    Ok(json_ok(StatusCode::OK, val))
}

async fn handle_ack_cursor(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(conversation_id): Path<String>,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = parse_json_object(body)?;
    let acked = obj
        .get("lastAckedSeq")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let read = obj.get("lastReadSeq").and_then(|v| v.as_u64());
    let cur = state.hub.ack_cursor(&ctx, &conversation_id, acked, read)?;
    Ok(json_ok(StatusCode::OK, json!({ "ok": true, "cursor": cur })))
}

async fn handle_pull_global_events(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:read")?;
    let after = q.get("afterCursor").map(String::as_str);
    let limit = q.get("limit").and_then(|v| v.parse::<usize>().ok());
    let res = state.hub.pull_global_events(&ctx, after, limit)?;
    let mut val = serde_json::to_value(&res).unwrap();
    val["ok"] = json!(true);
    Ok(json_ok(StatusCode::OK, val))
}

async fn handle_list_audit(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:read")?;
    let entries: Vec<_> = state
        .hub
        .list_audit_entries(Some(&ctx.tenant_id))
        .into_iter()
        .filter(|e| e.actor_id.as_ref() == Some(&ctx.actor_id))
        .collect();
    Ok(json_ok(
        StatusCode::OK,
        json!({ "ok": true, "entries": entries }),
    ))
}

// ---------------------------------------------------------------------------
// Accounts Policy, Workspace, Directory & Execution Nodes
// ---------------------------------------------------------------------------

async fn handle_get_account_policy(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:read")?;
    let policy = state.hub.get_account_collaboration_policy(&ctx, None)?;
    Ok(json_ok(StatusCode::OK, json!({ "ok": true, "policy": policy })))
}

async fn handle_set_account_policy(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    apply_account_policy(&state, &headers, None, body).await
}

async fn handle_patch_account_collab(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(account_id): Path<String>,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    apply_account_policy(&state, &headers, Some(account_id), body).await
}

async fn handle_workspace_membership(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    apply_account_policy(&state, &headers, None, body).await
}

async fn apply_account_policy(
    state: &AppState,
    headers: &HeaderMap,
    path_account_id: Option<String>,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, headers, "sync:write")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(headers, "x-hub-timestamp"),
        header_str(headers, "x-hub-nonce"),
        header_str(headers, "x-hub-client-seq"),
    )?;
    let obj = parse_json_object(body)?;
    let mode = obj
        .get("workspaceMode")
        .or_else(|| obj.get("collaborationMode"))
        .and_then(|v| v.as_str())
        .unwrap_or("isolated_account");
    let target_acc = path_account_id.as_deref().or_else(|| {
        obj.get("accountId").and_then(|v| v.as_str())
    });
    let denied = obj.get("denied").and_then(|v| v.as_array()).map(|a| {
        a.iter()
            .filter_map(|x| x.as_str().map(String::from))
            .collect()
    });
    let (policy, impact, dup) = state.hub.set_account_collaboration_policy(
        &ctx,
        target_acc,
        obj.get("accountAlias").and_then(|v| v.as_str()),
        obj.get("providerId").and_then(|v| v.as_str()),
        mode,
        obj.get("workspaceId").and_then(|v| v.as_str()),
        denied,
    )?;
    Ok(json_ok(
        StatusCode::OK,
        json!({
            "ok": true,
            "accountId": policy.account_id,
            "workspaceMode": policy.workspace_mode,
            "workspaceId": policy.workspace_id,
            "revision": policy.revision,
            "denied": policy.denied,
            "policy": policy,
            "impact": impact,
            "deduplicated": dup
        }),
    ))
}

async fn handle_list_workspaces(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:read")?;
    let resp = state.hub.list_my_workspaces(&ctx)?;
    Ok(json_ok(StatusCode::OK, resp))
}

async fn handle_create_workspace(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = parse_json_object(body)?;
    assert_directory_minimal_metadata(&obj)?;
    let name = obj.get("name").and_then(|v| v.as_str()).unwrap_or("");
    let description = obj.get("description").and_then(|v| v.as_str());
    let activate = obj.get("activate").and_then(|v| v.as_bool()).unwrap_or(true);
    let alias = obj.get("accountAlias").and_then(|v| v.as_str());
    let resp = state
        .hub
        .create_shared_workspace(&ctx, name, description, activate, alias)?;
    Ok(json_ok(StatusCode::CREATED, resp))
}

async fn handle_create_workspace_invite(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = parse_json_object(body)?;
    assert_directory_minimal_metadata(&obj)?;
    let target_account_id = obj
        .get("targetAccountId")
        .or_else(|| obj.get("accountId"))
        .and_then(|v| v.as_str());
    let target_username = obj
        .get("targetUsername")
        .or_else(|| obj.get("username"))
        .and_then(|v| v.as_str());
    let role = obj.get("role").and_then(|v| v.as_str());
    let single_use_code = obj.get("singleUseCode").and_then(|v| v.as_bool());
    let ttl_ms = obj.get("ttlMs").and_then(|v| v.as_i64());
    let resp = state.hub.create_workspace_invite(
        &ctx,
        &workspace_id,
        target_account_id,
        target_username,
        role,
        single_use_code,
        ttl_ms,
    )?;
    Ok(json_ok(StatusCode::CREATED, resp))
}

async fn handle_accept_workspace_invite(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(invite_id): Path<String>,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = match body {
        Some(Json(v)) if v.is_object() => v,
        None => json!({}),
        _ => return Err(HubError::invalid_input("Request body must be a JSON object")),
    };
    assert_directory_minimal_metadata(&obj)?;
    let invite_code = obj.get("inviteCode").and_then(|v| v.as_str());
    let activate = obj.get("activate").and_then(|v| v.as_bool()).unwrap_or(true);
    let alias = obj.get("accountAlias").and_then(|v| v.as_str());
    let resp = state
        .hub
        .accept_workspace_invite(&ctx, &invite_id, invite_code, activate, alias)?;
    Ok(json_ok(StatusCode::OK, resp))
}

async fn handle_decline_workspace_invite(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(invite_id): Path<String>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let resp = state.hub.decline_workspace_invite(&ctx, &invite_id)?;
    Ok(json_ok(StatusCode::OK, resp))
}

async fn handle_revoke_workspace_invite(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(invite_id): Path<String>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let resp = state.hub.revoke_workspace_invite(&ctx, &invite_id)?;
    Ok(json_ok(StatusCode::OK, resp))
}

async fn handle_revoke_workspace_member(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, account_id)): Path<(String, String)>,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let reason = match body {
        Some(Json(v)) if v.is_object() => {
            assert_directory_minimal_metadata(&v)?;
            v.get("reason").and_then(|r| r.as_str()).map(String::from)
        }
        _ => None,
    };
    let resp = state
        .hub
        .revoke_workspace_member(&ctx, &workspace_id, &account_id, reason.as_deref())?;
    Ok(json_ok(StatusCode::OK, resp))
}

async fn handle_leave_workspace(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let resp = state.hub.leave_workspace(&ctx, &workspace_id)?;
    Ok(json_ok(StatusCode::OK, resp))
}

async fn handle_workspace_contacts(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:read")?;
    let grants = state.hub.list_workspace_contact_grants(&ctx);
    Ok(json_ok(StatusCode::OK, json!({ "ok": true, "grants": grants })))
}

fn client_capabilities(headers: &HeaderMap) -> Vec<String> {
    parse_client_capabilities_header(header_str(headers, "x-hub-capabilities"))
}

/// Whether a `groupId` in this request is a Hub group ID rather than an old client's local one.
fn client_syncs_groups(headers: &HeaderMap) -> bool {
    bot_groups::supports_group_sync(&client_capabilities(headers))
}

async fn handle_list_bots(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:read")?;
    state.hub.ensure_storage_consistent()?;
    let mut bots = state.hub.list_visible_bots_with_scope(
        &ctx,
        q.get("providerId").map(String::as_str),
        q.get("displayName").map(String::as_str),
        q.get("scope").map(String::as_str),
    );
    state
        .hub
        .apply_directory_reader_view(&ctx, &client_capabilities(&headers), &mut bots);
    Ok(json_ok(StatusCode::OK, json!({ "ok": true, "bots": bots })))
}

async fn handle_bots_availability(
    State(state): State<AppState>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:read")?;
    state.hub.ensure_storage_consistent()?;
    let mut bots = state.hub.list_visible_bots_with_scope(
        &ctx,
        None,
        None,
        query.get("scope").map(String::as_str),
    );
    state
        .hub
        .apply_directory_reader_view(&ctx, &client_capabilities(&headers), &mut bots);
    let nodes = state.hub.list_execution_nodes(&ctx);
    let conns = state.hub.list_connectors(&ctx, true);
    let now = now_ms();
    let statuses: Vec<Value> = bots
        .iter()
        .map(|b| {
            // Deterministic connector match: prefer non-revoked, then most recently updated
            let matched_conn = conns
                .iter()
                .filter(|c| {
                    c.provider_id == b.provider_id
                        && c.account_id == b.route.account_id
                        && c.bot_id == b.route.bot_id
                })
                .max_by_key(|c| (!c.revoked, c.updated_at_ms));
            let matched_node = b
                .execution_node_id
                .as_deref()
                .and_then(|nid| {
                    nodes.iter().find(|n| {
                        n.node_id == nid
                            && n.account_id == b.route.account_id
                            && n.exposed_bot_keys.contains(&b.route_key)
                    })
                })
                .or_else(|| {
                    nodes.iter().find(|n| {
                        n.account_id == b.route.account_id
                            && n.exposed_bot_keys.contains(&b.route_key)
                    })
                });
            let av = resolve_hub_bot_availability(b, &nodes, matched_conn, now);
            let pair_isolated = query.get("callerRouteKey").is_some_and(|key| {
                state
                    .hub
                    .is_friend_pair_isolated(&ctx.tenant_id, key, &b.route_key)
            });
            let ready = if av.effective_locality == "desktop_local_node" {
                av.is_available
                    && av.state == "local_online"
                    && state
                        .hub
                        .relay_online(&ctx, &b.route, b.execution_node_id.as_deref())
            } else {
                av.state == "cloud_ready"
            };
            let mut view = json!(av);
            view["closedPlatformCollabCapability"] =
                json!(crate::availability::capability_with_node_media(
                    &b.provider_id,
                    &av.tier,
                    &av.effective_locality,
                    ready,
                    pair_isolated
                        || av.provider_auth_state == "revoked"
                        || !b.enabled
                        || !b.accepts_delegation
                        || b.collaboration_mode == "isolated_account",
                    matched_node,
                    Some(&b.route_key),
                ));
            json!({
                "routeKey": b.route_key,
                "bot": b,
                "availability": view
            })
        })
        .collect();
    Ok(json_ok(StatusCode::OK, json!({ "ok": true, "bots": statuses })))
}

async fn handle_patch_bot_metadata(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(route_key): Path<String>,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.ensure_storage_consistent()?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = parse_json_object(body)?;
    assert_directory_minimal_metadata(&obj)?;
    let decoded_key = percent_encoding::percent_decode_str(&route_key)
        .decode_utf8()
        .map(|s| s.into_owned())
        .unwrap_or(route_key);
    let (bot, cfg_seq) = state
        .hub
        .update_bot_directory_metadata(&ctx, &decoded_key, &obj, client_syncs_groups(&headers))?;
    let name_protected = state.hub.is_bot_name_protected(&ctx, &decoded_key);
    Ok(json_ok(
        StatusCode::OK,
        json!({
            "ok": true,
            "bot": bot,
            "configSeq": cfg_seq,
            "nameProtected": name_protected
        }),
    ))
}

async fn handle_revoke_bot(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(route_key): Path<String>,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let (reason_opt, body_node_id, is_tombstone) = if let Some(Json(v)) = body {
        if v.is_object() {
            assert_directory_minimal_metadata(&v)?;
            let reason = v.get("reason").and_then(|r| r.as_str()).map(String::from);
            let node_id = v
                .get("callerNodeId")
                .or_else(|| v.get("executionNodeId"))
                .and_then(|r| r.as_str())
                .map(String::from);
            let tomb = v.get("tombstone").and_then(|r| r.as_bool()).unwrap_or(false);
            (reason, node_id, tomb)
        } else {
            (None, None, false)
        }
    } else {
        (None, None, false)
    };
    let caller_node_id = body_node_id.or_else(|| {
        header_str(&headers, "x-botark-node-id")
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
    });
    let decoded_key = percent_encoding::percent_decode_str(&route_key)
        .decode_utf8()
        .map(|s| s.into_owned())
        .unwrap_or(route_key);
    let resp = state.hub.revoke_bot_directory_entry_with_options(
        &ctx,
        &decoded_key,
        reason_opt.as_deref(),
        caller_node_id.as_deref(),
        is_tombstone,
    )?;
    Ok(json_ok(StatusCode::OK, resp))
}

async fn handle_list_bot_groups(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:read")?;
    state.hub.ensure_storage_consistent()?;
    let groups = state.hub.list_bot_groups(&ctx);
    Ok(json_ok(StatusCode::OK, json!({ "ok": true, "groups": groups })))
}

async fn handle_create_bot_group(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.ensure_storage_consistent()?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = parse_json_object(body)?;
    let name = obj.get("name").and_then(|v| v.as_str()).unwrap_or("");
    if obj.get("groupId").is_some_and(|v| !v.is_null()) {
        return Err(HubError::invalid_input(
            "groupId is assigned by the Hub and cannot be chosen",
        ));
    }
    let creation_key = match obj.get("creationKey") {
        None | Some(Value::Null) => None,
        Some(Value::String(key)) => Some(key.as_str()),
        Some(_) => return Err(HubError::invalid_input("creationKey must be a string")),
    };
    let sort_order = obj.get("sortOrder").and_then(|v| v.as_i64()).map(|n| n as i32);
    let bot_keys = obj.get("botRouteKeys").and_then(|v| v.as_array()).map(|a| {
        a.iter()
            .filter_map(|x| x.as_str().map(String::from))
            .collect()
    });
    let (group, cfg_seq, created) = state
        .hub
        .create_bot_group(&ctx, name, sort_order, bot_keys, creation_key)?;
    Ok(json_ok(
        if created { StatusCode::CREATED } else { StatusCode::OK },
        json!({ "ok": true, "group": group, "created": created, "configSeq": cfg_seq }),
    ))
}

async fn handle_patch_bot_group(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(group_id): Path<String>,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.ensure_storage_consistent()?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = parse_json_object(body)?;
    let name_opt = obj.get("name").and_then(|v| v.as_str());
    let sort_order = obj.get("sortOrder").and_then(|v| v.as_i64()).map(|n| n as i32);
    let bot_keys = obj.get("botRouteKeys").and_then(|v| v.as_array()).map(|a| {
        a.iter()
            .filter_map(|x| x.as_str().map(String::from))
            .collect()
    });
    let expected_cv = obj
        .get("expectedConfigVersion")
        .or_else(|| obj.get("baseConfigVersion"))
        .and_then(|v| v.as_u64());
    let (group, cfg_seq) = state.hub.update_bot_group(
        &ctx,
        &group_id,
        name_opt,
        sort_order,
        bot_keys,
        expected_cv,
    )?;
    Ok(json_ok(
        StatusCode::OK,
        json!({ "ok": true, "group": group, "configSeq": cfg_seq }),
    ))
}

async fn handle_reorder_bot_groups(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.ensure_storage_consistent()?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = parse_json_object(body)?;
    let arr = obj
        .get("orders")
        .and_then(|v| v.as_array())
        .ok_or_else(|| HubError::invalid_input("orders array is required"))?;
    let mut orders: Vec<(String, i32)> = Vec::with_capacity(arr.len());
    for item in arr {
        let gid = item
            .get("groupId")
            .and_then(|v| v.as_str())
            .ok_or_else(|| HubError::invalid_input("Each order item requires groupId"))?;
        let so = item
            .get("sortOrder")
            .and_then(|v| v.as_i64())
            .ok_or_else(|| HubError::invalid_input("Each order item requires sortOrder"))?;
        orders.push((gid.to_string(), so as i32));
    }
    let (groups, cfg_seq) = state.hub.reorder_bot_groups(&ctx, orders)?;
    Ok(json_ok(
        StatusCode::OK,
        json!({ "ok": true, "groups": groups, "configSeq": cfg_seq }),
    ))
}

async fn handle_delete_bot_group(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(group_id): Path<String>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.ensure_storage_consistent()?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let deletion = state.hub.delete_bot_group(&ctx, &group_id)?;
    Ok(json_ok(
        StatusCode::OK,
        json!({
            "ok": true,
            "deleted": true,
            "configSeq": deletion.config_seq,
            "movedToGroupId": deletion.moved_to_group_id,
            "movedBotRouteKeys": deletion.moved_route_keys
        }),
    ))
}

async fn handle_register_bot(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = parse_json_object(body)?;
    assert_directory_minimal_metadata(&obj)?;
    // P1-1: POST /bots MUST NEVER enable mainSessionDirectDmAuthorized.
    if obj
        .get("mainSessionDirectDmAuthorized")
        .and_then(|v| v.as_bool())
        == Some(true)
    {
        return Err(HubError::new(
            "MAIN_SESSION_NOT_AUTHORIZED",
            "mainSessionDirectDmAuthorized cannot be enabled via POST /bots; use device-bound PATCH",
            StatusCode::FORBIDDEN,
        ));
    }
    let caps = obj.get("capabilities").and_then(|v| v.as_array()).map(|a| {
        a.iter()
            .filter_map(|x| x.as_str().map(String::from))
            .collect()
    });
    let role_patch: Option<Option<&str>> = match obj.get("role") {
        None => None,
        Some(Value::Null) => Some(None),
        Some(v) => Some(Some(
            v.as_str()
                .ok_or_else(|| HubError::invalid_input("role must be a string or null"))?,
        )),
    };
    let group_id_patch: Option<Option<&str>> = match obj.get("groupId") {
        None => None,
        Some(Value::Null) => Some(None),
        Some(v) => Some(Some(
            v.as_str()
                .ok_or_else(|| HubError::invalid_input("groupId must be a string or null"))?,
        )),
    };
    let expected_cv = obj
        .get("expectedConfigVersion")
        .or_else(|| obj.get("baseConfigVersion"))
        .and_then(|v| v.as_u64());
    let (bot, cfg_seq) = state.hub.register_bot_with_metadata(
        &ctx,
        obj.get("providerId").and_then(|v| v.as_str()).unwrap_or(""),
        obj.get("botId").and_then(|v| v.as_str()).unwrap_or(""),
        obj.get("displayName")
            .and_then(|v| v.as_str())
            .unwrap_or(""),
        obj.get("locality").and_then(|v| v.as_str()),
        obj.get("executionNodeId").and_then(|v| v.as_str()),
        obj.get("onlineStatus").and_then(|v| v.as_str()),
        caps,
        obj.get("acceptsDelegation").and_then(|v| v.as_bool()),
        obj.get("enabled").and_then(|v| v.as_bool()),
        obj.get("visibilityScope").and_then(|v| v.as_str()),
        obj.get("workspaceId").and_then(|v| v.as_str()),
        obj.get("connectorState").and_then(|v| v.as_str()),
        obj.get("executionCapability")
            .or_else(|| obj.get("channelMode"))
            .and_then(|v| v.as_str()),
        obj.get("avatar"),
        role_patch,
        group_id_patch,
        client_syncs_groups(&headers),
        expected_cv,
    )?;
    Ok(json_ok(
        StatusCode::CREATED,
        json!({ "ok": true, "bot": bot, "configSeq": cfg_seq }),
    ))
}

async fn handle_batch_register_bots(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = parse_json_object(body)?;
    assert_directory_minimal_metadata(&obj)?;
    let items = obj
        .get("bots")
        .and_then(|v| v.as_array())
        .ok_or_else(|| HubError::invalid_input("bots array is required"))?;
    let atomic = obj.get("atomic").and_then(|v| v.as_bool()).unwrap_or(true);
    let resp = state.hub.batch_register_bots(&ctx, items, atomic, client_syncs_groups(&headers))?;
    Ok(json_ok(StatusCode::CREATED, resp))
}

async fn handle_batch_revoke_bots(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = parse_json_object(body)?;
    assert_directory_minimal_metadata(&obj)?;
    let route_keys: Vec<String> = obj
        .get("routeKeys")
        .and_then(|v| v.as_array())
        .ok_or_else(|| HubError::invalid_input("routeKeys array is required"))?
        .iter()
        .filter_map(|x| x.as_str().map(String::from))
        .collect();
    let reason = obj.get("reason").and_then(|v| v.as_str());
    let caller_node_id = obj
        .get("callerNodeId")
        .or_else(|| obj.get("executionNodeId"))
        .and_then(|v| v.as_str())
        .map(String::from)
        .or_else(|| {
            header_str(&headers, "x-botark-node-id")
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
        });
    let is_tombstone = obj
        .get("tombstone")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let resp = state.hub.batch_revoke_bot_directory_entries_with_options(
        &ctx,
        &route_keys,
        reason,
        caller_node_id.as_deref(),
        is_tombstone,
    )?;
    Ok(json_ok(StatusCode::OK, resp))
}

async fn handle_list_nodes(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:read")?;
    let nodes = state.hub.list_execution_nodes(&ctx);
    Ok(json_ok(StatusCode::OK, json!({ "ok": true, "nodes": nodes })))
}

async fn handle_relay(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(path): Path<std::collections::HashMap<String, String>>,
    uri: axum::http::Uri,
    Json(body): Json<Value>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let node = &path["node"];
    if let Some(lease) = path.get("lease") {
        let result =
            state
                .hub
                .update_job(&ctx, node, lease, &body, uri.path().ends_with("/complete"))?;
        return Ok(json_ok(StatusCode::OK, result));
    }
    let wait = body["waitMs"].as_i64().unwrap_or(20_000).clamp(0, 25_000);
    // Register before inspecting either queue so notify_waiters cannot race the check.
    let signal = state.hub.relay_signal(&ctx.tenant_id);
    let mut changed = Box::pin(signal.notified());
    let ticket = state.hub.relay_claim_ticket();
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(wait as u64);
    let claim = |ctx: &RequestContext, woken: bool| {
        state.hub.relay_claim_step(ctx, node, &body, ticket, woken)
    };
    let (mut leases, _) = claim(&ctx, false)?;
    let mut waiting = leases.is_empty() && wait > 0;
    while waiting {
        let expired = tokio::time::timeout_at(deadline, &mut changed).await.is_err();
        changed = Box::pin(signal.notified());
        // Recheck expiry, token rotation, scope and device binding before issuing a lease.
        let (_, current) = auth_device(&state.hub, &headers, "sync:write")?;
        // Withdrawing one bot must not refuse this request for the others: keep waiting, because
        // the node would only repeat it with the old list until its next heartbeat.
        let keep_waiting;
        (leases, keep_waiting) = claim(&current, true)?;
        waiting = keep_waiting && !expired;
    }
    Ok(json_ok(
        StatusCode::OK,
        json!({"ok":true,"serverTimeMs":now_ms(),"leases":leases}),
    ))
}

async fn handle_relay_fetch_attachment(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((node, lease, attachment_id)): Path<(String, String, String)>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:read")?;
    let grant_id = header_str(&headers, "x-botark-relay-grant")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            HubError::new(
                "RELAY_GRANT_INVALID",
                "Missing X-BotArk-Relay-Grant header",
                StatusCode::FORBIDDEN,
            )
        })?;
    let (bytes, sniffed_mime, sha256) = state.hub.fetch_relay_attachment_with_grant(
        &ctx,
        &node,
        &lease,
        &attachment_id,
        grant_id,
    )?;
    let mut resp = Response::builder()
        .status(StatusCode::OK)
        .body(Body::from(bytes))
        .unwrap();
    let h = resp.headers_mut();
    if let Ok(ct) = HeaderValue::from_str(&sniffed_mime) {
        h.insert(header::CONTENT_TYPE, ct);
    }
    h.insert(
        HeaderName::from_static("x-content-type-options"),
        HeaderValue::from_static("nosniff"),
    );
    h.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    h.insert(
        HeaderName::from_static("content-security-policy"),
        HeaderValue::from_static("default-src 'none'; sandbox"),
    );
    if let Ok(sha_val) = HeaderValue::from_str(&sha256) {
        h.insert(HeaderName::from_static("x-botark-attachment-sha256"), sha_val);
    }
    Ok(resp)
}

async fn handle_report_node(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = parse_json_object(body)?;
    assert_directory_minimal_metadata(&obj)?;
    let keys = obj
        .get("exposedBotKeys")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();
    let direct_dm_keys = obj
        .get("directDmBotKeys")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();
    let main_session_direct_dm_keys = obj
        .get("mainSessionDirectDmBotKeys")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();
    let catalog_keys = obj
        .get("catalogBotKeys")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();
    let authorized_workspaces: Option<Vec<AuthorizedNodeWorkspace>> =
        match obj.get("authorizedWorkspaces") {
            None | Some(Value::Null) => None,
            Some(v) => Some(
                serde_json::from_value(v.clone()).map_err(|_| {
                    HubError::invalid_input("authorizedWorkspaces must be a valid array")
                })?,
            ),
        };
    let relay_media_capabilities: Option<RelayMediaCapabilities> =
        match obj.get("relayMediaCapabilities") {
            None | Some(Value::Null) => None,
            Some(v) => Some(serde_json::from_value(v.clone()).map_err(|_| {
                HubError::invalid_input("relayMediaCapabilities must be a valid object")
            })?),
        };
    let node = state.hub.report_execution_node_status_v4(
        &ctx,
        obj.get("nodeId").and_then(|v| v.as_str()).unwrap_or(""),
        obj.get("displayName")
            .and_then(|v| v.as_str())
            .unwrap_or(""),
        obj.get("platform").and_then(|v| v.as_str()).unwrap_or("mac"),
        obj.get("status").and_then(|v| v.as_str()).unwrap_or("offline"),
        keys,
        direct_dm_keys,
        main_session_direct_dm_keys,
        catalog_keys,
        obj.get("offlineReason")
            .and_then(|v| v.as_str())
            .map(String::from),
        authorized_workspaces,
        relay_media_capabilities,
    )?;
    Ok(json_ok(StatusCode::OK, json!({ "ok": true, "node": node })))
}

async fn handle_check_execution_node(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:read")?;
    let provider_id = q
        .get("providerId")
        .map(String::as_str)
        .unwrap_or("")
        .trim();
    let bot_key = q.get("botKey").map(String::as_str);
    let check = state
        .hub
        .check_desktop_execution_node(&ctx, provider_id, bot_key)?;
    let online = check.get("online").and_then(|v| v.as_bool()).unwrap_or(false);
    Ok(json_ok(
        if online {
            StatusCode::OK
        } else {
            StatusCode::SERVICE_UNAVAILABLE
        },
        check,
    ))
}

// ---------------------------------------------------------------------------
// Cloud Connectors & Connector Runs
// ---------------------------------------------------------------------------

async fn handle_connectors_catalog(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> HubResult<Response> {
    let _ = auth_device(&state.hub, &headers, "sync:read")?;
    Ok(json_ok(
        StatusCode::OK,
        json!({
            "ok": true,
            "hubId": state.hub.config.hub_id,
            "platforms": crate::connectors::catalog_capabilities(list_connector_catalog())
        }),
    ))
}

async fn handle_list_connectors(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:read")?;
    state.hub.ensure_storage_consistent()?;
    let include_revoked = q.get("includeRevoked").map(String::as_str) == Some("true");
    let connectors = state.hub.list_connectors(&ctx, include_revoked);
    Ok(json_ok(
        StatusCode::OK,
        json!({ "ok": true, "connectors": connectors }),
    ))
}

async fn handle_enroll_connector(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.ensure_storage_consistent()?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("conn:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = parse_json_object(body)?;
    assert_no_local_credential_upload(&obj)?;
    let header_idem = idempotency_key_from(&headers, &obj);
    let mut input: EnrollConnectorInput = serde_json::from_value(obj)
        .map_err(|e| HubError::invalid_input(format!("Invalid connector payload: {}", e)))?;
    if input
        .idempotency_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_none()
    {
        input.idempotency_key = header_idem;
    }
    let (connector, conversation_id) = state.hub.enroll_connector_with_conversation(&ctx, &input)?;
    let mut resp = json!({ "ok": true, "connector": connector });
    if let Some(cid) = conversation_id {
        resp["conversationId"] = json!(cid);
    }
    Ok(json_ok(StatusCode::CREATED, resp))
}

async fn handle_connector_or_provider_models(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(target): Path<String>,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.ensure_storage_consistent()?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("conn:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = match body {
        Some(Json(v)) if v.is_object() => v,
        None => json!({}),
        _ => return Err(HubError::invalid_input("Request body must be a JSON object")),
    };
    assert_no_local_credential_upload(&obj)?;
    let mut input: FetchProviderModelsInput = serde_json::from_value(obj)
        .map_err(|e| HubError::invalid_input(format!("Invalid models request payload: {}", e)))?;

    let is_provider_route = matches!(target.as_str(), "gemini" | "qwen" | "doubao");
    if is_provider_route {
        input.provider_id = Some(target);
    } else {
        input.connector_id = Some(target);
    }

    if let Some(Value::Object(ref cfg_map)) = input.config {
        if cfg_map.contains_key("apiKey") || cfg_map.contains_key("token") {
            return Err(HubError::invalid_input(
                "Sensitive credentials (apiKey/token) must be placed in `secret`, never inside `config`",
            ));
        }
    }

    let secret_obj = input.secret.as_ref().and_then(|v| v.as_object());
    let config_obj = input.config.as_ref().and_then(|v| v.as_object());
    let raw_draft_key = secret_obj
        .and_then(|m| m.get("apiKey"))
        .and_then(|v| v.as_str())
        .or(input.api_key.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let raw_base_url = config_obj
        .and_then(|m| m.get("baseUrl"))
        .and_then(|v| v.as_str())
        .or(input.base_url.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let raw_region = config_obj
        .and_then(|m| m.get("region"))
        .and_then(|v| v.as_str())
        .or(input.region.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let raw_model = config_obj
        .and_then(|m| m.get("model"))
        .and_then(|v| v.as_str())
        .or(input.model.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let raw_loopback_override = config_obj
        .and_then(|m| m.get("loopbackEndpointOverride"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    let connector_id_opt = input
        .connector_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    let opened = if let Some(ref cid) = connector_id_opt {
        let inner = state.hub.inner.read().unwrap();
        Some(inner.vault.open_secret_for_execution(
            &ctx.tenant_id,
            cid,
            Some(&ctx.actor_id),
            Some(&ctx.account_id),
            false,
            None,
        )?)
    } else {
        None
    };

    let provider_id = opened
        .as_ref()
        .map(|(v, _, _, _)| v.provider_id.clone())
        .or_else(|| input.provider_id.clone())
        .unwrap_or_else(|| "gemini".to_string());

    let (api_key, using_saved_key) = if let Some(ref dk) = raw_draft_key {
        let valid = {
            let inner = state.hub.inner.read().unwrap();
            inner
                .vault
                .validate_draft_secret(Some(dk), &format!("{} apiKey", provider_id))?
        };
        (valid, false)
    } else if let Some((_, _, ref sec, _)) = opened {
        let saved = sec.api_key.clone().ok_or_else(|| {
            HubError::invalid_input(format!(
                "请提供 {} API Key 或指定已保存的连接器 ID",
                provider_id
            ))
        })?;
        (saved, true)
    } else {
        return Err(HubError::invalid_input(format!(
            "请提供 {} API Key 或指定已保存的连接器 ID",
            provider_id
        )));
    };

    let stored_base_url = opened
        .as_ref()
        .and_then(|(_, cfg, _, _)| cfg.base_url.clone());
    let effective_region = raw_region.or_else(|| {
        opened
            .as_ref()
            .and_then(|(_, cfg, _, _)| cfg.region.clone())
    });
    let effective_model = raw_model.or_else(|| {
        opened
            .as_ref()
            .and_then(|(_, cfg, _, _)| cfg.model.clone())
    });
    let effective_loopback = raw_loopback_override.or_else(|| {
        opened
            .as_ref()
            .and_then(|(_, cfg, _, _)| cfg.loopback_endpoint_override.clone())
    });

    let result = fetch_t1_provider_models(
        &provider_id,
        opened.as_ref().map(|(v, _, _, _)| v.connector_id.as_str()),
        &api_key,
        raw_base_url.as_deref(),
        stored_base_url.as_deref(),
        using_saved_key,
        effective_region.as_deref(),
        effective_model.as_deref(),
        effective_loopback.as_deref(),
        state.hub.config.allow_loopback_connectors,
    )
    .await?;

    if let Some((ref v, _, _, _)) = opened {
        if using_saved_key && !result.models.is_empty() {
            let _ = state
                .hub
                .save_connector_models_cache(&ctx, &v.connector_id, &result.models);
        }
    }

    let mut payload = serde_json::to_value(&result).unwrap_or_else(|_| json!({}));
    if let Some(m) = payload.as_object_mut() {
        m.insert("ok".into(), Value::Bool(true));
    }
    Ok(json_ok(StatusCode::OK, payload))
}

async fn handle_update_connector_config(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(connector_id): Path<String>,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.ensure_storage_consistent()?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("conn:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = parse_json_object(body)?;
    assert_no_local_credential_upload(&obj)?;
    let input: UpdateConnectorConfigInput = serde_json::from_value(obj)
        .map_err(|e| HubError::invalid_input(format!("Invalid connector config update: {}", e)))?;
    let connector = state
        .hub
        .update_connector_config(&ctx, &connector_id, &input)?;
    Ok(json_ok(
        StatusCode::OK,
        json!({ "ok": true, "connector": connector }),
    ))
}

async fn handle_get_connector(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(connector_id): Path<String>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:read")?;
    let connector = state.hub.get_connector(&ctx, &connector_id)?;
    Ok(json_ok(
        StatusCode::OK,
        json!({ "ok": true, "connector": connector }),
    ))
}

async fn handle_revoke_connector(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(connector_id): Path<String>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "device:manage")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("conn:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let connector = state.hub.revoke_connector(&ctx, &connector_id)?;
    Ok(json_ok(
        StatusCode::OK,
        json!({ "ok": true, "revoked": true, "connector": connector }),
    ))
}

async fn handle_test_connector(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(connector_id): Path<String>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.ensure_storage_consistent()?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("conn:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;

    let (view, cfg, secret, _) = {
        let inner = state.hub.inner.read().unwrap();
        inner.vault.open_secret_for_execution(
            &ctx.tenant_id,
            &connector_id,
            Some(&ctx.actor_id),
            Some(&ctx.account_id),
            false,
            None,
        )?
    };
    let start = now_ms();
    let probe = probe_connector_upstream(
        &view.provider_id,
        &cfg,
        &secret,
        state.hub.config.allow_loopback_connectors,
    )
    .await;
    let latency = (now_ms() - start).max(0);

    let result = match probe {
        Ok((model_count, fetched_models)) => {
            let updated = state.hub.update_connector_test_result(
                &ctx,
                &connector_id,
                true,
                None,
                fetched_models.as_deref(),
            )?;
            CloudConnectorTestResult {
                ok: true,
                connector: updated,
                latency_ms: latency,
                error_code: None,
                model_count,
                models: fetched_models,
            }
        }
        Err(err_msg) => {
            let code = sanitize_upstream_error(&err_msg);
            let updated = state.hub.update_connector_test_result(
                &ctx,
                &connector_id,
                false,
                Some(code.clone()),
                None,
            )?;
            CloudConnectorTestResult {
                ok: false,
                connector: updated,
                latency_ms: latency,
                error_code: Some(code),
                model_count: None,
                models: None,
            }
        }
    };

    Ok(json_ok(StatusCode::OK, serde_json::to_value(&result).unwrap()))
}

async fn handle_connector_run(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.ensure_storage_consistent()?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("conn:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = parse_json_object(body)?;
    assert_no_local_credential_upload(&obj)?;
    let action = obj
        .get("action")
        .and_then(|v| v.as_str())
        .unwrap_or("execute");
    if action == "cancel" {
        let req_id = obj
            .get("requestId")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("");
        if req_id.is_empty() {
            return Err(HubError::invalid_input("requestId is required for cancel"));
        }
        let (cancelled, already_finished) = state.hub.cancel_active_run(&ctx, req_id)?;
        return Ok(json_ok(
            StatusCode::ACCEPTED,
            json!({
                "ok": true,
                "accepted": true,
                "requestId": req_id,
                "cancelled": cancelled,
                "alreadyFinished": already_finished
            }),
        ));
    }
    if action != "execute" {
        return Err(HubError::invalid_input(format!(
            "Unsupported run action: {}",
            action
        )));
    }

    let conversation_id = obj
        .get("conversationId")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("");
    let prompt = obj
        .get("prompt")
        .or_else(|| obj.get("text"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("");
    let collab_topic_key: Option<String> = obj
        .get("topicKey")
        .or_else(|| obj.get("collabTopicKey"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let collab_topic_label: Option<String> = obj
        .get("topicLabel")
        .or_else(|| obj.get("collabTopicLabel"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let explicit_attachment_ids: Option<Vec<String>> = match obj.get("attachmentIds") {
        None | Some(Value::Null) => None,
        Some(v) => Some(
            serde_json::from_value::<Vec<String>>(v.clone())
                .map_err(|_| HubError::invalid_input("attachmentIds must be an array of strings"))?,
        ),
    };
    let trigger_msg_for_att = obj
        .get("messageId")
        .or_else(|| obj.get("sourceMessageId"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let isolated_run = obj.get("isolatedRun").and_then(|v| v.as_bool()) == Some(true);

    if conversation_id.is_empty() {
        return Err(HubError::invalid_input("conversationId is required"));
    }
    let conv_snap = state
        .hub
        .get_conversation_snapshot(&ctx, conversation_id)?;
    // Clients that do not know consultations also ask the chat's bot to answer the command.
    let card = trigger_msg_for_att
        .and_then(|id| state.hub.explicit_card(&ctx, conversation_id, id));
    if let Some(card) = card {
        return Ok(json_ok(
            StatusCode::ACCEPTED,
            json!({
                "ok": true,
                "handledBy": "hub_consult",
                "requestId": obj.get("requestId"),
                "state": "completed",
                "deduplicated": true,
                "messageId": card.message_id,
                "finalText": card.text
            }),
        ));
    }
    let sources = ["messageId", "sourceMessageId"].map(|k| obj.get(k).and_then(|v| v.as_str()).map(str::trim));
    if sources.into_iter().flatten().any(|id| state.hub.is_consult_request(&ctx, conversation_id, id)) {
        return Err(consult::not_for_the_bot());
    }
    if consult::is_command(prompt) {
        return Err(HubError::invalid_input(
            "Consultation commands have to be posted as a message in the private chat",
        ));
    }

    let run_attachments = state.hub.resolve_attachments_for_connector_run(
        &ctx,
        conversation_id,
        explicit_attachment_ids.as_deref(),
        trigger_msg_for_att,
    )?;
    if isolated_run && !run_attachments.is_empty() {
        return Err(HubError::new(
            "ISOLATED_RUN_ATTACHMENT_FORBIDDEN",
            "Isolated connector runs cannot read conversation attachments",
            StatusCode::FORBIDDEN,
        ));
    }
    if prompt.is_empty() && run_attachments.is_empty() {
        return Err(HubError::invalid_input(
            "conversationId and either prompt or attachmentIds are required",
        ));
    }

    let provider_id = obj
        .get("providerId")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let catalog = get_catalog_entry(provider_id)
        .ok_or_else(|| HubError::invalid_input(format!("Unknown providerId: {}", provider_id)))?;
    if !catalog.can_enroll_in_hub {
        return Err(HubError::with_details(
            "EXECUTION_NODE_OFFLINE",
            format!("Platform {} requires an online desktop execution node", provider_id),
            StatusCode::SERVICE_UNAVAILABLE,
            json!({
                "providerId": provider_id,
                "nativeWebUrl": catalog.native_web_url
            }),
        ));
    }

    let account_id = obj
        .get("accountId")
        .and_then(|v| v.as_str())
        .unwrap_or(&ctx.account_id);
    let bot_id = obj.get("botId").and_then(|v| v.as_str()).unwrap_or("");
    let conn_id_opt = obj.get("connectorId").and_then(|v| v.as_str());

    // P0-RS-1: Enforce strict tenant/account/shared-workspace/DIRECTORY/DELEGATE/membership ACL
    // and capture immutable startup config snapshot atomically.
    let (view, mut cfg, secret, sensitive, run_config_seq) =
        state.hub.authorize_and_open_connector_for_run(
            &ctx,
            conversation_id,
            provider_id,
            account_id,
            bot_id,
            conn_id_opt,
        )?;
    let startup_sys_sha = cfg
        .system_instruction
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(sha256_hex);
    let applied_config_summary = json!({
        "configSeq": run_config_seq,
        "configVersion": view.config_version,
        "keyVersion": view.key_version,
        "model": cfg.model,
        "temperature": cfg.temperature,
        "thinkingLevel": cfg.thinking_level,
        "showThinking": cfg.show_thinking,
        "enableSearchGrounding": cfg.enable_search_grounding,
        "systemInstructionSha256": startup_sys_sha
    });

    let request_id = obj
        .get("requestId")
        .and_then(|v| v.as_str())
        .map(String::from)
        .unwrap_or_else(|| format!("run_{}", random_hex(8)));

    // Incremental per-Bot context compilation + traceable RoomMemory (RHEA-668 §3 / RHEA-675)
    let bot_route = BotRouteTuple {
        hub_id: view.hub_id.clone(),
        provider_id: view.provider_id.clone(),
        account_id: view.account_id.clone(),
        bot_id: view.bot_id.clone(),
    };
    let bot_route_key = bot_route.route_key();
    let bot_author = InternalBotAuthor {
        author_id: bot_route_key.clone(),
        author_display_name: view.alias.clone(),
        author_route: bot_route.clone(),
    };
    let trigger_message_id = obj
        .get("messageId")
        .or_else(|| obj.get("sourceMessageId"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let reply_to_message_id = obj
        .get("replyToMessageId")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let explicit_retry_key = obj
        .get("retryIdempotencyKey")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    if let Some(ref rk) = explicit_retry_key {
        if !is_valid_idempotency_key(rk) {
            return Err(HubError::invalid_input("Invalid retryIdempotencyKey"));
        }
    }
    let explicit_idem_key = explicit_idempotency_key_from(&headers, &obj);
    if let Some(ref ik) = explicit_idem_key {
        if !is_valid_idempotency_key(ik) {
            return Err(HubError::invalid_input("Invalid idempotencyKey"));
        }
    }
    let explicit_retry_flag = obj.get("retry").and_then(|v| v.as_bool()) == Some(true)
        || obj.get("explicitRetry").and_then(|v| v.as_bool()) == Some(true);

    let relay_meta: Option<crate::relay_caps::RelayRunMetaInput> = match obj.get("relayMeta") {
        None | Some(Value::Null) => None,
        Some(v) => Some(
            serde_json::from_value::<crate::relay_caps::RelayRunMetaInput>(v.clone())
                .map_err(|_| HubError::invalid_input("Invalid relayMeta payload"))?,
        ),
    };
    let is_group_relay_turn = relay_meta.as_ref().is_some_and(|m| m.is_relay);
    let is_group_conv = conv_snap.conversation.kind == "group";
    let is_dm_conv = conv_snap.conversation.kind == "dm";
    let is_auto_relay_group = is_group_conv
        && conv_snap
            .conversation
            .group_mode
            .as_deref()
            .unwrap_or("auto")
            == "auto"
        && !is_group_relay_turn;

    let dedup_mode = if let Some(rk) = explicit_retry_key.clone() {
        ConnectorRunDedupMode::ExplicitRetry {
            retry_key: Some(rk),
        }
    } else if explicit_retry_flag {
        ConnectorRunDedupMode::ExplicitRetry { retry_key: None }
    } else if let Some(ik) = explicit_idem_key.clone() {
        ConnectorRunDedupMode::ExplicitIdempotency { idem_key: ik }
    } else {
        ConnectorRunDedupMode::Default
    };

    // RHEA-714: Entry-level event singleflight & persisted terminal deduplication ledger.
    // Runs strictly AFTER device auth, conversation ACL, and connector authorization so
    // unauthorized/isolated callers always receive 403 and can never probe or share cached runs.
    let leader_ticket: Option<ConnectorRunLeaderTicket> = if !isolated_run {
        if let Some(src_msg_id) = trigger_message_id {
            let slot = ConnectorRunSlotKey::new(
                &ctx.tenant_id,
                &ctx.account_id,
                &ctx.actor_id,
                conversation_id,
                src_msg_id,
                &bot_route_key,
                prompt,
                dedup_mode,
            );
            match state.hub.acquire_connector_run_slot(
                slot,
                &request_id,
                &view.connector_id,
                is_auto_relay_group,
            )? {
                AcquireConnectorRunSlotOutcome::Leader { ticket } => Some(ticket),
                AcquireConnectorRunSlotOutcome::ReplayCompleted { entry } => {
                    let resp = state.hub.build_deduplicated_connector_run_response(
                        &ctx,
                        conversation_id,
                        &view.connector_id,
                        &entry,
                    )?;
                    return Ok(json_ok(StatusCode::ACCEPTED, resp));
                }
                AcquireConnectorRunSlotOutcome::CoalesceFollower {
                    leader_request_id,
                    mut rx,
                } => {
                    let outcome = loop {
                        if let Some(out) = rx.borrow().clone() {
                            break out;
                        }
                        if rx.changed().await.is_err() {
                            break SingleflightOutcome::Failed(HubError::internal(
                                "Coalesced connector run terminated unexpectedly",
                            ));
                        }
                    };
                    return match outcome {
                        SingleflightOutcome::Completed(entry) => {
                            let resp = state.hub.build_deduplicated_connector_run_response(
                                &ctx,
                                conversation_id,
                                &view.connector_id,
                                &entry,
                            )?;
                            Ok(json_ok(StatusCode::ACCEPTED, resp))
                        }
                        SingleflightOutcome::Cancelled { .. } => {
                            state.hub.verify_run_writeback_authorized(
                                &ctx,
                                conversation_id,
                                &view.connector_id,
                            )?;
                            Ok(json_ok(
                                StatusCode::OK,
                                json!({
                                    "ok": true,
                                    "cancelled": true,
                                    "completed": false,
                                    "deduplicated": true,
                                    "requestId": leader_request_id,
                                    "conversationId": conversation_id
                                }),
                            ))
                        }
                        SingleflightOutcome::Revoked(err) => {
                            state.hub.verify_run_writeback_authorized(
                                &ctx,
                                conversation_id,
                                &view.connector_id,
                            )?;
                            Err(err)
                        }
                        SingleflightOutcome::Failed(err) => Err(err),
                    };
                }
                AcquireConnectorRunSlotOutcome::DeferToRelayGuard => None,
            }
        } else {
            None
        }
    } else {
        None
    };

    let run_attachment_ids: Vec<String> = run_attachments
        .iter()
        .map(|a| a.attachment_id.clone())
        .collect();
    let body_request_id_idem = obj
        .get("requestId")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let collab_event_idem = if let Some(ref rk) = explicit_retry_key {
        Some(rk.clone())
    } else if let Some(ref ik) = explicit_idem_key {
        Some(ik.clone())
    } else if let Some(tid) = trigger_message_id {
        let base_idem = compute_effective_collab_idempotency_key(
            None,
            tid,
            &run_attachment_ids,
            &[],
        )?;
        let attempt_no = leader_ticket.as_ref().map(|t| t.attempt_count).unwrap_or(1);
        if attempt_no > 1 {
            Some(format!("{}:retry:{}", base_idem, attempt_no))
        } else {
            Some(base_idem)
        }
    } else {
        body_request_id_idem
    };
    let collab_correlation_id = obj
        .get("correlationId")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let collab_trace: Option<Vec<crate::models::DelegationTraceHop>> = obj
        .get("trace")
        .and_then(|v| serde_json::from_value(v.clone()).ok());

    let (start_tx, start_rx) = tokio::sync::oneshot::channel::<()>();
    let (cancel_tx, _cancel_rx) = tokio::sync::watch::channel(false);
    let abort_reason = Arc::new(AtomicU8::new(ABORT_REASON_NONE));

    let task_state = state.clone();
    let task_ctx = ctx.clone();
    let task_conv_id = conversation_id.to_string();
    let task_prompt = prompt.to_string();
    let task_trigger_msg_id = trigger_message_id.map(String::from);
    let task_reply_to_msg_id = reply_to_message_id.map(String::from);
    let task_view = view.clone();
    let task_request_id = request_id.clone();
    let task_bot_route = bot_route.clone();
    let task_bot_route_key = bot_route_key.clone();
    let task_bot_author = bot_author.clone();
    let task_ticket = leader_ticket.clone();
    let task_abort_reason = abort_reason.clone();

    let join_handle = tokio::spawn(async move {
        let mut flight_guard = LeaderFlightGuard {
            hub: task_state.hub.clone(),
            request_id: task_request_id.clone(),
            ticket: task_ticket.clone(),
            abort_reason: task_abort_reason.clone(),
            disarmed: false,
        };
        let _ = start_rx.await;

        let exec_res: HubResult<Value> = async {
            let mut effective_prompt = task_prompt.clone();
            let mut effective_reply_to_id_owned: Option<String> = None;
            let compiled_turn = if !isolated_run {
                let pkg = task_state
                    .hub
                    .context_governance
                    .compile_turn_for_bot_with_scope(
                        &task_state.hub,
                        &task_ctx,
                        &task_conv_id,
                        &task_bot_route_key,
                        &task_view.alias,
                        &task_view.provider_id,
                        Some(&task_prompt),
                        None,
                        task_trigger_msg_id.as_deref(),
                        task_reply_to_msg_id.as_deref(),
                    )?;
                // Always merge any non-empty compiled system_prefix (RoomMemory constraints, decisions,
                // humanNotes, preserved binding facts, or evicted earlier summaries) into system_instruction.
                if !pkg.system_prefix.trim().is_empty() {
                    let merged = match cfg
                        .system_instruction
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        Some(orig) => format!("{}\n\n{}", orig, pkg.system_prefix),
                        None => pkg.system_prefix.clone(),
                    };
                    cfg.system_instruction = Some(merged);
                }

                // Group speaker role boundary (RHEA-709 P1): clearly identify the executing bot and
                // active peer bots in this group so multi-bot turns never fabricate replies for peers,
                // while preserving quote/reply verification.
                if is_group_conv {
                    let other_active_bots: Vec<(String, String)> = conv_snap
                        .conversation
                        .participants
                        .iter()
                        .filter(|p| {
                            p.kind == "bot"
                                && p.left_at_ms.is_none()
                                && p.participant_id != task_bot_route_key
                                && p.route
                                    .as_ref()
                                    .is_none_or(|r| r.route_key() != task_bot_route_key)
                        })
                        .map(|p| {
                            let bid = p
                                .route
                                .as_ref()
                                .map(|r| r.bot_id.clone())
                                .unwrap_or_default();
                            (p.display_name.clone(), bid)
                        })
                        .collect();
                    let role_boundary_block = build_group_speaker_role_boundary_prompt(
                        &conv_snap.conversation.title,
                        &task_view.alias,
                        &task_view.bot_id,
                        &task_view.provider_id,
                        &other_active_bots,
                    );
                    let merged = match cfg
                        .system_instruction
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        Some(orig) => format!("{}\n\n{}", orig, role_boundary_block),
                        None => role_boundary_block,
                    };
                    cfg.system_instruction = Some(merged);
                }

                // Group reply scoping (G4): when explicitly replying to an earlier message in a group chat,
                // instruct the Bot to address ONLY the current request and its referenced message.
                let trigger_msg_rec = task_trigger_msg_id.as_deref().and_then(|tid| {
                    conv_snap
                        .messages
                        .iter()
                        .find(|m| m.message_id == tid)
                });
                let effective_reply_to_id = task_reply_to_msg_id.as_deref().or_else(|| {
                    trigger_msg_rec.and_then(|m| m.reply_to_message_id.as_deref())
                });
                effective_reply_to_id_owned = effective_reply_to_id.map(String::from);
                if trigger_msg_rec.is_some_and(|m| m.references.iter().any(MessageReference::is_selection)) {
                    // The compiler rechecks current visibility and excludes the full source from history.
                    effective_prompt = pkg.effective_user_prompt.clone();
                } else if is_group_conv {
                    if let Some(quoted) = effective_reply_to_id.and_then(|rid| {
                        conv_snap
                            .messages
                            .iter()
                            .find(|m| m.message_id == rid && m.status == "active" && m.visibility.can_see(&task_bot_route_key))
                    }) {
                        let quoted_author = quoted
                            .author_display_name
                            .as_deref()
                            .unwrap_or(&quoted.author_id);
                        let quoted_excerpt: String = quoted.text.chars().take(400).collect();
                        effective_prompt = format!(
                            "[Reply Scope: The user explicitly replied to message #{} ({}): \"{}\"]\nAnswer ONLY the user's current message below and the referenced message above. Do NOT respond to earlier unrelated or unanswered group messages.\n\n{}",
                            quoted.seq, quoted_author, quoted_excerpt, effective_prompt
                        );
                    }
                }
                Some(pkg)
            } else {
                None
            };

            let history_pairs: Vec<(String, String)> = compiled_turn
                .as_ref()
                .map(|c| {
                    c.history_turns
                        .iter()
                        .map(|t| (t.role.clone(), t.content.clone()))
                        .collect()
                })
                .unwrap_or_default();

            // RHEA-698: Server-authoritative autonomous group-chat relay loop-prevention gate.
            // Atomic reservation under write lock BEFORE friend collaboration or upstream execution
            // prevents forged exemptions, `isolatedRun` bypasses, replays, and concurrent bursts from
            // ever exceeding thresholds or triggering side-effecting friend consultations when paused.
            let mut relay_guard = match task_state.hub.reserve_group_relay_turn(
                &task_ctx,
                &task_conv_id,
                &task_request_id,
                &task_bot_route_key,
                task_trigger_msg_id.as_deref(),
                task_reply_to_msg_id.as_deref(),
                relay_meta.as_ref(),
            )? {
                crate::relay_caps::RelayReservationOutcome::NotApplicable => None,
                crate::relay_caps::RelayReservationOutcome::Reserved(_) => {
                    Some(RelayReservationGuard {
                        hub: task_state.hub.clone(),
                        tenant_id: task_ctx.tenant_id.clone(),
                        conversation_id: task_conv_id.clone(),
                        request_id: task_request_id.clone(),
                        disarmed: false,
                    })
                }
                crate::relay_caps::RelayReservationOutcome::Paused { pause, .. } => {
                    return Err(HubError::with_details(
                        "RELAY_PAUSED",
                        format!(
                            "Autonomous group relay paused by server cap ({})",
                            pause.reason
                        ),
                        StatusCode::CONFLICT,
                        json!({
                            "conversationId": task_conv_id,
                            "pause": pause
                        }),
                    ));
                }
            };

            // Automatic relationship-driven parallel friend-DM hook + controlled friend directory
            // and single-hop `[[BOTARK_FRIEND_DM]]` loopback for normal 1:1 DMs and group chats
            // (RHEA-668 / RHEA-675 / RHEA-709).
            let mut friend_dm_summary: Option<Value> = None;
            let mut collab_output_artifact_att_ids: Vec<String> = Vec::new();
            let base_system_instruction_without_friend_dir = cfg.system_instruction.clone();
            let mut visible_friends_for_loopback: Vec<Value> = Vec::new();
            let mut loopback_directive_enabled = false;
            // Set for private chats: which friends the user's own message allows to consult.
            let mut dm_scope: Option<ConsultScope> = None;
            let caller_can_collab = !isolated_run
                && !is_group_relay_turn
                && (is_dm_conv || is_group_conv)
                && task_bot_route.account_id == task_ctx.account_id;
            if caller_can_collab {
                // Fetch the COMPLETE authorized visible directory (`only_delegatable = false`) so
                // cloud main bots (including Gemini API Key) accurately see all authorized friends
                // across all 4 orthogonal capability layers (auto_collab_capable / direct_dm_capable /
                // owner_catalog_only) with truthful online & unavailability reasons, while strictly
                // excluding unauthorized / isolated cross-account bots (`RHEA-789`).
                if let Ok(discovered_val) = task_state.delegation.discover_friends(
                    &task_state.hub,
                    &task_ctx,
                    &task_bot_route,
                    None,
                    None,
                    None,
                    false,
                    false,
                ) {
                    visible_friends_for_loopback = discovered_val
                        .get("friends")
                        .and_then(|v| v.as_array())
                        .cloned()
                        .unwrap_or_default();
                }
                let cand = task_state
                    .delegation
                    .execute_autonomous_friend_dm_turn(
                        &task_state.hub,
                        &task_ctx,
                        AutonomousFriendDmInput {
                            source_conversation_id: task_conv_id.clone(),
                            source_message_id: task_trigger_msg_id.clone(),
                            caller_route: task_bot_route.clone(),
                            caller_display_name: Some(task_view.alias.clone()),
                            user_prompt: task_prompt.clone(),
                            explicit_target_routes: None,
                            pinned_target_keys: None,
                            trace: collab_trace.clone(),
                            default_timeout_ms: None,
                            max_retries: None,
                            post_raw_batch_summary_message: Some(false),
                            trigger_mode_override: None,
                            topic_key: collab_topic_key.clone(),
                            topic_label: collab_topic_label.clone(),
                            idempotency_key: collab_event_idem.clone(),
                            correlation_id: collab_correlation_id.clone(),
                            excerpts: None,
                            authorized_excerpt_ids: None,
                            authorized_artifact_ids: None,
                            authorized_attachment_ids: (!run_attachment_ids.is_empty())
                                .then_some(run_attachment_ids.clone()),
                            isolated_run: Some(isolated_run),
                            includes_full_history: Some(false),
                            async_mode: Some(false),
                            conversation_kind: Some(conv_snap.conversation.kind.clone()),
                        },
                    )
                    .await?;
                if cand.triggered {
                    for run in &cand.collab_runs {
                        for art in &run.output_artifacts {
                            if let Some(ref aid) = art.attachment_id {
                                if !collab_output_artifact_att_ids.contains(aid) {
                                    collab_output_artifact_att_ids.push(aid.clone());
                                }
                            }
                        }
                    }
                    if let Some(ref synth) = cand.synthesis_prompt_block {
                        effective_prompt = format!("{}\n\n{}", effective_prompt, synth);
                    }
                    if let Some(ref batch) = cand.batch {
                        let first_ex = cand.friend_dm_exchanges.first();
                        friend_dm_summary = Some(json!({
                            "batchId": batch.batch_id,
                            "triggerMode": cand.trigger_mode,
                            "compactSummaryLine": cand.compact_summary_line,
                            "collabThreadId": first_ex.and_then(|e| e.collab_thread_id.clone()),
                            "collabRunId": first_ex.and_then(|e| e.collab_run_id.clone()),
                            "topicKey": first_ex.and_then(|e| e.topic_key.clone()),
                            "turnIndex": first_ex.and_then(|e| e.turn_index),
                            "deduplicated": cand.deduplicated,
                            "forwardedAttachmentCount": first_ex.and_then(|e| e.forwarded_attachment_count),
                            "outputArtifactCount": first_ex.and_then(|e| e.output_artifact_count),
                            "mediaDeliveryStatus": first_ex.and_then(|e| e.media_delivery_status),
                            "friendDmExchanges": cand.friend_dm_exchanges
                        }));
                    }
                } else if !cand.ambiguous_names.is_empty() {
                    effective_prompt = format!(
                        "{}\n\n[好友协作提示] 检测到同名好友歧义（{}），已按安全策略阻断自动协作。请直接提示用户明确目标账号或标识，不要编造任何好友回复。",
                        effective_prompt,
                        cand.ambiguous_names.join("、")
                    );
                } else if !visible_friends_for_loopback.is_empty() {
                    let human_participant_can_collab = conv_snap
                        .conversation
                        .participants
                        .iter()
                        .find(|p| p.participant_id == task_ctx.actor_id && p.left_at_ms.is_none())
                        .is_some_and(|p| p.role != "observer" && p.muted != Some(true));
                    let caller_bot_active_in_group = if is_group_conv
                        && conv_snap
                            .conversation
                            .participants
                            .iter()
                            .any(|p| p.kind == "bot")
                    {
                        conv_snap.conversation.participants.iter().any(|p| {
                            p.kind == "bot"
                                && p.left_at_ms.is_none()
                                && p.muted != Some(true)
                                && (p.participant_id == task_bot_route_key
                                    || p.route
                                        .as_ref()
                                        .is_some_and(|r| r.route_key() == task_bot_route_key))
                        })
                    } else {
                        true
                    };
                    let allow_loopback = human_participant_can_collab
                        && caller_bot_active_in_group
                        && if is_group_conv {
                            !is_negated_friend_delegation(&task_prompt)
                                && !is_parallel_group_peer_mention(
                                    &task_prompt,
                                    &conv_snap.conversation.participants,
                                )
                                && !(effective_reply_to_id_owned.is_some()
                                    && !has_group_delegation_intent(&task_prompt))
                        } else {
                            let scope = consult_scope(
                                &task_prompt,
                                &visible_friends_for_loopback,
                                &[&task_view.alias, &task_bot_route.bot_id],
                            );
                            if let Some(note) = scope.note() {
                                effective_prompt = format!("{effective_prompt}\n\n{note}");
                            }
                            let refused = scope == ConsultScope::Refused;
                            dm_scope = Some(scope);
                            !refused
                        };
                    // Read even where nobody may be asked, so that a stray directive is answered
                    // with a refusal instead of appearing in the chat.
                    loopback_directive_enabled = dm_scope.is_some();
                    if allow_loopback {
                        let friend_dir_block = build_controlled_friend_directory_prompt_for_kind(
                            &visible_friends_for_loopback,
                            is_group_conv,
                        );
                        if !friend_dir_block.is_empty() {
                            let merged = match cfg
                                .system_instruction
                                .as_deref()
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                            {
                                Some(orig) => format!("{}\n\n{}", orig, friend_dir_block),
                                None => friend_dir_block,
                            };
                            cfg.system_instruction = Some(merged);
                            loopback_directive_enabled = true;
                        }
                    }
                }
            }

            // Re-verify before calling Bot A upstream (in case revocation happened during friend collab)
            task_state.hub.verify_run_writeback_authorized(
                &task_ctx,
                &task_conv_id,
                &task_view.connector_id,
            )?;

            let allow_loopback = task_state.hub.config.allow_loopback_connectors;
            let scoped_provider_session_id = if !isolated_run && task_view.provider_id == "hermes" {
                task_state.hub.get_scoped_provider_session_id(
                    &task_ctx,
                    &task_conv_id,
                    &task_view.connector_id,
                    &task_bot_route_key,
                )?
            } else {
                None
            };
            let early_session_cb: Option<Box<dyn FnMut(&str) + Send>> =
                if !isolated_run && task_view.provider_id == "hermes" {
                    let hub_clone = task_state.hub.clone();
                    let ctx_clone = task_ctx.clone();
                    let conv_clone = task_conv_id.clone();
                    let conn_clone = task_view.connector_id.clone();
                    let route_clone = task_bot_route_key.clone();
                    Some(Box::new(move |sid: &str| {
                        let _ = hub_clone.persist_provider_session_id_early(
                            &ctx_clone,
                            &conv_clone,
                            &conn_clone,
                            &route_clone,
                            sid,
                        );
                    }))
                } else {
                    None
                };

            let mut outcome = match invoke_connector_upstream_multimodal_with_session(
                &task_view.provider_id,
                &cfg,
                &secret,
                &effective_prompt,
                &history_pairs,
                &run_attachments,
                isolated_run,
                scoped_provider_session_id.as_deref(),
                early_session_cb,
                allow_loopback,
                30_000,
            )
            .await
            {
                Ok(o) => o,
                Err(err) => {
                    if let Some(ref pkg) = compiled_turn {
                        let _ = task_state.hub.context_governance.record_bot_turn_failure(
                            &task_state.hub,
                            &task_ctx,
                            pkg,
                            &err.code,
                            &err.message,
                        );
                    }
                    return Err(err);
                }
            };

            // P1-3: Re-verify connector/device/membership before second-hop loopback or message writeback
            task_state.hub.verify_run_writeback_authorized(
                &task_ctx,
                &task_conv_id,
                &task_view.connector_id,
            )?;

            let directive = loopback_directive_enabled
                .then(|| parse_structured_friend_dm_directive(&outcome.text))
                .flatten();
            // In a private chat the directive is only a suggestion. It becomes a card, and nothing
            // is sent before the user confirms that card.
            let mut suggestion: Option<consult::NewConsult> = None;
            if let (Some(scope), Some(d)) = (&dm_scope, &directive) {
                let (routes, _, _) = resolve_authorized_directive_targets(
                    &d.targets,
                    &visible_friends_for_loopback,
                );
                let target = routes.iter().filter(|r| scope.allows(r)).find_map(|r| {
                    let key = r.route_key();
                    visible_friends_for_loopback
                        .iter()
                        .find(|f| f["routeKey"] == key.as_str() && f["autoCollabCapable"] == true)
                        .and_then(consult::target_of)
                });
                if let Some(target) = target {
                    let wanted = d.attachment_ids.as_ref().unwrap_or(&run_attachment_ids);
                    if wanted.iter().any(|id| !run_attachment_ids.contains(id)) {
                        return Err(HubError::new(
                            "ATTACHMENT_UNAUTHORIZED",
                            "The suggestion names an attachment outside this turn",
                            StatusCode::FORBIDDEN,
                        ));
                    }
                    suggestion = Some(consult::NewConsult {
                        origin: consult::Origin::Proposal,
                        proposed_by: Some(task_view.alias.clone()),
                        chat_route: task_bot_route.clone(),
                        source_message_id: task_trigger_msg_id.clone(),
                        request: Ok((vec![target], d.question.clone())),
                        attachments: run_attachments
                            .iter()
                            .filter(|a| wanted.contains(&a.attachment_id))
                            .map(|a| consult::Attachment {
                                attachment_id: a.attachment_id.clone(),
                                name: a.name.clone(),
                            })
                            .collect(),
                    });
                }
            }

            // Single-hop structured friend-DM loopback for groups. In a private chat it only
            // answers a directive that cannot become a suggestion.
            if suggestion.is_none() {
                if let Some(directive) = directive {
                    // Fail-closed privilege escalation check (`RHEA-731` §1.2 / neg_20):
                    // Any attachmentIds named in Bot A's directive MUST be a strict subset of this turn's `run_attachment_ids`.
                    let loopback_attachment_ids: Option<Vec<String>> =
                        if let Some(ref req_ids) = directive.attachment_ids {
                            for id in req_ids {
                                if !run_attachment_ids.iter().any(|allowed| allowed == id) {
                                    return Err(HubError::new(
                                        "ATTACHMENT_UNAUTHORIZED",
                                        format!(
                                            "Loopback directive requested attachment \"{}\" outside current turn's authorized set",
                                            id
                                        ),
                                        StatusCode::FORBIDDEN,
                                    ));
                                }
                            }
                            (!req_ids.is_empty()).then_some(req_ids.clone())
                        } else {
                            (!run_attachment_ids.is_empty()).then_some(run_attachment_ids.clone())
                        };

                    let (mut matched_routes, ambiguous_names, _unmatched) =
                        resolve_authorized_directive_targets(
                            &directive.targets,
                            &visible_friends_for_loopback,
                        );
                    if let Some(scope) = &dm_scope {
                        matched_routes.retain(|r| scope.allows(r));
                    }
                    // Fail-closed orthogonal guard (`RHEA-789`): partition resolved visible targets
                    // into genuinely auto-collab-capable routes vs visible-but-non-auto-collab bots
                    // so Direct-DM-only / catalog-only bots NEVER receive autonomous relay jobs.
                    let mut delegatable_routes: Vec<BotRouteTuple> = Vec::new();
                    let mut blocked_visible_notes: Vec<String> = Vec::new();
                    for route in matched_routes {
                        let rk = route.route_key();
                        let entry_opt = visible_friends_for_loopback
                            .iter()
                            .find(|f| f["routeKey"].as_str() == Some(rk.as_str()));
                        let can_auto = entry_opt
                            .and_then(|f| f["autoCollabCapable"].as_bool())
                            .unwrap_or_else(|| {
                                entry_opt
                                    .and_then(|f| f["acceptsDelegation"].as_bool())
                                    .unwrap_or(false)
                            });
                        if can_auto {
                            delegatable_routes.push(route);
                        } else if let Some(entry) = entry_opt {
                            let dname = entry["displayName"]
                                .as_str()
                                .unwrap_or(&route.bot_id);
                            let reason = entry["autoCollabUnavailableReason"]
                                .as_str()
                                .unwrap_or("暂不支持自动协作");
                            let code = entry["autoCollabUnavailableCode"]
                                .as_str()
                                .unwrap_or("AUTO_COLLAB_UNAVAILABLE");
                            blocked_visible_notes.push(format!(
                                "{} ({}): {}",
                                dname, code, reason
                            ));
                        }
                    }

                    if dm_scope.is_some() {
                        delegatable_routes.clear();
                    }
                    let had_delegatable = !delegatable_routes.is_empty();
                    let mut loopback_output_artifacts: Vec<CollabMediaRefSummary> = Vec::new();
                    let mut loopback_prompt = if had_delegatable {
                        let loopback_res = task_state
                            .delegation
                            .execute_autonomous_friend_dm_turn(
                                &task_state.hub,
                                &task_ctx,
                                AutonomousFriendDmInput {
                                    source_conversation_id: task_conv_id.clone(),
                                    source_message_id: task_trigger_msg_id.clone(),
                                    caller_route: task_bot_route.clone(),
                                    caller_display_name: Some(task_view.alias.clone()),
                                    user_prompt: directive.question,
                                    explicit_target_routes: Some(delegatable_routes),
                                    pinned_target_keys: None,
                                    trace: collab_trace.clone(),
                                    default_timeout_ms: None,
                                    max_retries: None,
                                    post_raw_batch_summary_message: Some(false),
                                    trigger_mode_override: Some("natural_language".to_string()),
                                    topic_key: collab_topic_key.clone(),
                                    topic_label: collab_topic_label.clone(),
                                    idempotency_key: collab_event_idem.clone(),
                                    correlation_id: collab_correlation_id.clone(),
                                    excerpts: None,
                                    authorized_excerpt_ids: None,
                                    authorized_artifact_ids: None,
                                    authorized_attachment_ids: loopback_attachment_ids,
                                    isolated_run: Some(isolated_run),
                                    includes_full_history: Some(false),
                                    async_mode: Some(false),
                                    conversation_kind: Some(conv_snap.conversation.kind.clone()),
                                },
                            )
                            .await?;
                        if loopback_res.triggered {
                            for run in &loopback_res.collab_runs {
                                for art in &run.output_artifacts {
                                    loopback_output_artifacts.push(art.clone());
                                    if let Some(ref aid) = art.attachment_id {
                                        if !collab_output_artifact_att_ids.contains(aid) {
                                            collab_output_artifact_att_ids.push(aid.clone());
                                        }
                                    }
                                }
                            }
                            if let Some(ref batch) = loopback_res.batch {
                                let first_ex = loopback_res.friend_dm_exchanges.first();
                                friend_dm_summary = Some(json!({
                                    "batchId": batch.batch_id,
                                    "triggerMode": loopback_res.trigger_mode,
                                    "compactSummaryLine": loopback_res.compact_summary_line,
                                    "collabThreadId": first_ex.and_then(|e| e.collab_thread_id.clone()),
                                    "collabRunId": first_ex.and_then(|e| e.collab_run_id.clone()),
                                    "topicKey": first_ex.and_then(|e| e.topic_key.clone()),
                                    "turnIndex": first_ex.and_then(|e| e.turn_index),
                                    "deduplicated": loopback_res.deduplicated,
                                    "forwardedAttachmentCount": first_ex.and_then(|e| e.forwarded_attachment_count),
                                    "outputArtifactCount": first_ex.and_then(|e| e.output_artifact_count),
                                    "mediaDeliveryStatus": first_ex.and_then(|e| e.media_delivery_status),
                                    "friendDmExchanges": loopback_res.friend_dm_exchanges
                                }));
                            }
                            if let Some(ref synth) = loopback_res.synthesis_prompt_block {
                                format!("{}\n\n{}", effective_prompt, synth)
                            } else {
                                format!(
                                    "{}\n\n[好友协作提示] 未能找到可调用的已授权好友，请如实回复用户，不要编造好友回复。",
                                    effective_prompt
                                )
                            }
                        } else {
                            format!(
                                "{}\n\n[好友协作提示] 未能找到可调用的已授权好友，请如实回复用户，不要编造好友回复。",
                                effective_prompt
                            )
                        }
                    } else if !blocked_visible_notes.is_empty() {
                        format!(
                            "{}\n\n[好友协作受限说明] 以下已授权可见目标当前不可自动协作，Hub 已按安全与能力边界 fail-closed 拦截（未发送后台消息）：{}。请直接如实向用户说明原因，不要输出指令块，也不要编造任何好友回复。",
                            effective_prompt,
                            blocked_visible_notes.join("；")
                        )
                    } else {
                        let ambiguity_note = if !ambiguous_names.is_empty() {
                            format!(
                                "检测到同名好友歧义（{}），请提示用户明确账号/标识。",
                                ambiguous_names.join("、")
                            )
                        } else {
                            "所请求的目标不是用户点名的好友，或不在当前已授权可见好友目录中（严禁泄露或猜测隔离账号是否存在）。"
                                .to_string()
                        };
                        format!(
                            "{}\n\n[好友协作提示] {} 请直接如实回复用户，不要输出指令块，也不要编造任何好友回复。",
                            effective_prompt, ambiguity_note
                        )
                    };
                    if had_delegatable && !blocked_visible_notes.is_empty() {
                        loopback_prompt = format!(
                            "{}\n\n[好友协作受限说明] 以下已授权可见目标当前不可自动协作（已 fail-closed 拦截，请如实告知用户原因，严禁虚构回复）：{}",
                            loopback_prompt,
                            blocked_visible_notes.join("；")
                        );
                    }

                    // Build Bot A loopback synthesis multimodal attachment list:
                    // preserve current turn's `run_attachments` + any Bot B returned artifacts
                    // supported by Bot A's provider (respecting `isolatedRun` and 32 MiB budget).
                    let mut synthesis_attachments: Vec<ConnectorAttachmentInput> = if isolated_run {
                        Vec::new()
                    } else {
                        run_attachments.clone()
                    };
                    if !isolated_run && !loopback_output_artifacts.is_empty() {
                        let mut synth_bytes: usize =
                            synthesis_attachments.iter().map(|a| a.size_bytes).sum();
                        let mut unsupported_for_bot_a: Vec<String> = Vec::new();
                        for art in &loopback_output_artifacts {
                            let Some(ref aid) = art.attachment_id else {
                                continue;
                            };
                            if let Ok(att_in) = task_state
                                .hub
                                .read_collab_artifact_for_synthesis(&task_ctx, &task_conv_id, aid)
                            {
                                let within_budget = synth_bytes.saturating_add(att_in.size_bytes)
                                    <= crate::hub_state::MAX_COLLAB_AGGREGATE_BYTES;
                                let supported_by_a = crate::connectors::validate_provider_collab_attachments(
                                    &task_view.provider_id,
                                    std::slice::from_ref(&att_in),
                                )
                                .is_ok();
                                if within_budget && supported_by_a {
                                    synth_bytes = synth_bytes.saturating_add(att_in.size_bytes);
                                    synthesis_attachments.push(att_in);
                                } else {
                                    unsupported_for_bot_a.push(format!(
                                        "{} ({}, {} bytes)",
                                        art.name, art.mime_type, art.size_bytes
                                    ));
                                }
                            }
                        }
                        if !unsupported_for_bot_a.is_empty() {
                            loopback_prompt = format!(
                                "{}\n\n[回传产物引用元数据] 好友已生成以下产物并安全附着至本会话供用户查看（当前综合模型未直接读取其字节，请勿编造内容）：{}",
                                loopback_prompt,
                                unsupported_for_bot_a.join("、")
                            );
                        }
                    }

                    // Strictly single-hop: strip friend directory instructions on synthesis pass,
                    // and use multimodal invocation so Bot A retains authorized attachments & artifacts.
                    cfg.system_instruction = base_system_instruction_without_friend_dir;
                    outcome = match invoke_connector_upstream_multimodal_with_session(
                        &task_view.provider_id,
                        &cfg,
                        &secret,
                        &loopback_prompt,
                        &history_pairs,
                        &synthesis_attachments,
                        isolated_run,
                        None,
                        None,
                        task_state.hub.config.allow_loopback_connectors,
                        30_000,
                    )
                    .await
                    {
                        Ok(o) => o,
                        Err(err) => {
                            if let Some(ref pkg) = compiled_turn {
                                let _ = task_state.hub.context_governance.record_bot_turn_failure(
                                    &task_state.hub,
                                    &task_ctx,
                                    pkg,
                                    &err.code,
                                    &err.message,
                                );
                            }
                            return Err(err);
                        }
                    };
                }
            }

            let mut final_text = match &suggestion {
                Some(s) => s.request.as_ref().map(|(_, q)| q.clone()).unwrap_or_default(),
                None => outcome.text,
            };
            if sensitive.iter().any(|s| !s.is_empty() && final_text.contains(s)) {
                return Err(HubError::new(
                    "SECRET_LEAK_BLOCKED",
                    "Blocked outbound content containing protected connector secret material",
                    StatusCode::INTERNAL_SERVER_ERROR,
                ));
            }
            let safe_thought = outcome.thought.filter(|t| {
                !sensitive.iter().any(|s| !s.is_empty() && t.contains(s))
            });

            // The card is this turn's answer, so it is written at the point where the reply would be.
            let suggestion_card = match suggestion {
                Some(new) => {
                    task_state.hub.verify_run_writeback_authorized(
                        &task_ctx,
                        &task_conv_id,
                        &task_view.connector_id,
                    )?;
                    let (card, _) = task_state.hub.begin_consult(&task_ctx, &task_conv_id, new)?;
                    final_text = card.text.clone();
                    Some(card)
                }
                None => None,
            };

            let chunk_id = format!("chk_1_{}", random_hex(3));
            {
                let mut inner = task_state.hub.inner.write().unwrap();
                let card_id = suggestion_card.as_ref().map(|c| c.message_id.clone());
                // The user may have deleted the card already.
                let gone = card_id.as_deref().is_some_and(|id| {
                    HubEngine::is_deleted_card_locked(&inner, &task_ctx.tenant_id, &task_conv_id, id)
                });
                if !gone {
                    inner.run_chunks.insert(
                        format!("{}:{}", task_request_id, chunk_id),
                        ConnectorRunChunk {
                            request_id: task_request_id.clone(),
                            chunk_id: chunk_id.clone(),
                            sequence: 1,
                            text: final_text.clone(),
                            owner_id: task_ctx.actor_id.clone(),
                            tenant_id: task_ctx.tenant_id.clone(),
                            conversation_id: task_conv_id.clone(),
                            card_id,
                        },
                    );
                }
            }

            let mut completion_meta = json!({
                "sourceConnectorId": task_view.connector_id,
                "providerId": task_view.provider_id,
                "botId": task_view.bot_id,
                "requestId": task_request_id,
                "streaming": false,
                "completed": true
            });
            if let Some(ref m) = outcome.model {
                completion_meta["model"] = json!(m);
            }
            if let Some(ref t) = safe_thought {
                completion_meta["thought"] = json!(t);
            }
            if let Some(ref u) = outcome.usage {
                completion_meta["usage"] = u.clone();
            }
            if let Some(ref fdm) = friend_dm_summary {
                completion_meta["autonomousFriendCollaboration"] = fdm.clone();
            }

            // P1-3: Final pre-writeback authorization check (after any loopback pass) so revoked
            // connectors/devices/memberships NEVER write assistant messages back into the conversation.
            task_state.hub.verify_run_writeback_authorized(
                &task_ctx,
                &task_conv_id,
                &task_view.connector_id,
            )?;

            let msg = match suggestion_card {
                Some(card) => card,
                None => {
                    task_state
                        .hub
                        .post_bot_message_with_attachments(
                            &task_ctx,
                            &task_conv_id,
                            &final_text,
                            (!collab_output_artifact_att_ids.is_empty())
                                .then_some(collab_output_artifact_att_ids.clone()),
                            Some(&completion_meta),
                            None,
                            &task_bot_author,
                        )?
                        .0
                }
            };
            if let Some(ref mut guard) = relay_guard {
                guard.disarmed = true;
                let _ = task_state.hub.complete_group_relay_turn(
                    &task_ctx.tenant_id,
                    &task_conv_id,
                    &task_request_id,
                    &msg.message_id,
                    &final_text,
                );
            }
            task_state
                .hub
                .context_governance
                .mark_bot_reply_message(&msg.message_id);

            // Ensure final Hermes session ID is bound to the real authorization scope even if
            // it arrived only in the final non-streaming JSON body.
            if !isolated_run && task_view.provider_id == "hermes" {
                if let Some(ref psid) = outcome.provider_session_id {
                    let _ = task_state.hub.persist_provider_session_id_early(
                        &task_ctx,
                        &task_conv_id,
                        &task_view.connector_id,
                        &task_bot_route_key,
                        psid,
                    );
                }
            }

            // Commit per-Bot incremental cursor ONLY after verified delivery success!
            let context_metrics = if let Some(ref pkg) = compiled_turn {
                let committed = task_state.hub.context_governance.commit_bot_turn_success(
                    &task_state.hub,
                    &task_ctx,
                    pkg,
                    outcome.provider_session_id.as_deref(),
                )?;
                Some(json!({
                    "modeUsed": pkg.report.mode_used,
                    "cursorSeqAfter": committed.last_processed_seq,
                    "estimatedTokens": pkg.report.estimated_tokens,
                    "duplicateBytes": pkg.report.duplicate_bytes,
                    "preservedConstraintCount": pkg.report.preserved_constraint_ids.len(),
                    "roomMemoryVersion": pkg.room_memory.version
                }))
            } else {
                None
            };

            let mut resp_json = json!({
                "ok": true,
                "requestId": task_request_id,
                "connectorId": task_view.connector_id,
                "deduplicated": false,
                "status": {
                    "hubId": task_view.hub_id,
                    "providerId": task_view.provider_id,
                    "accountId": task_view.account_id,
                    "botId": task_view.bot_id,
                    "connectorId": task_view.connector_id,
                    "locality": task_view.locality,
                    "state": "ready"
                },
                "events": [
                    { "requestId": task_request_id, "sequence": 1, "kind": "delta", "chunkId": chunk_id },
                    { "requestId": task_request_id, "sequence": 2, "kind": "completed" }
                ],
                "messageId": msg.message_id,
                "finalText": final_text,
                "state": "completed",
                "appliedConfig": applied_config_summary
            });
            if let Some(ref m) = outcome.model {
                resp_json["model"] = json!(m);
            }
            if let Some(ref t) = safe_thought {
                resp_json["thought"] = json!(t);
            }
            if let Some(ref u) = outcome.usage {
                resp_json["usage"] = u.clone();
            }
            if let Some(cm) = context_metrics {
                resp_json["contextMetrics"] = cm;
            }
            if let Some(fdm) = friend_dm_summary {
                resp_json["autonomousFriendCollaboration"] = fdm;
            }

            if let Some(ref ticket) = task_ticket {
                let _ = task_state.hub.complete_connector_run_slot(
                    ticket,
                    &msg.message_id,
                    &chunk_id,
                    &final_text,
                    &resp_json,
                );
            }
            task_state.hub.clean_answer(&task_ctx.tenant_id, &task_conv_id, &msg.message_id, &mut resp_json);

            Ok(resp_json)
        }
        .await;

        match exec_res {
            Ok(resp_json) => {
                flight_guard.disarmed = true;
                Ok(resp_json)
            }
            Err(err) => {
                if let Some(ref ticket) = task_ticket {
                    let is_revoked = err.code == "REVOKED"
                        || err.code == "DEVICE_REVOKED"
                        || task_abort_reason.load(Ordering::SeqCst) == ABORT_REASON_REVOKED;
                    let (dedup_state, outcome) = if is_revoked {
                        (
                            ConnectorRunDedupState::Revoked,
                            SingleflightOutcome::Revoked(err.clone()),
                        )
                    } else if err.code == "UPSTREAM_TIMEOUT"
                        || err.status == StatusCode::GATEWAY_TIMEOUT
                    {
                        (
                            ConnectorRunDedupState::TimedOut,
                            SingleflightOutcome::Failed(err.clone()),
                        )
                    } else {
                        (
                            ConnectorRunDedupState::Failed,
                            SingleflightOutcome::Failed(err.clone()),
                        )
                    };
                    task_state.hub.fail_connector_run_slot(
                        ticket,
                        dedup_state,
                        Some(&err.code),
                        Some(&err.message),
                        Some(err.status.as_u16()),
                        outcome,
                    );
                }
                flight_guard.disarmed = true;
                Err(err)
            }
        }
    });

    state.hub.register_active_run_with_meta(
        request_id.clone(),
        &ctx,
        conversation_id,
        &view.connector_id,
        trigger_message_id.map(String::from),
        Some(bot_route_key),
        abort_reason.clone(),
        cancel_tx,
        join_handle.abort_handle(),
    );
    let _ = start_tx.send(());

    match join_handle.await {
        Ok(Ok(resp_json)) => Ok(json_ok(StatusCode::ACCEPTED, resp_json)),
        Ok(Err(err)) => Err(err),
        Err(join_err) if join_err.is_cancelled() => {
            // If aborted due to in-flight revocation, surface 403 REVOKED (never write back)
            state.hub.verify_run_writeback_authorized(
                &ctx,
                conversation_id,
                &view.connector_id,
            )?;
            if abort_reason.load(Ordering::SeqCst) == ABORT_REASON_REVOKED {
                return Err(HubError::new(
                    "REVOKED",
                    "Connector, device, or membership was revoked while request was in flight",
                    StatusCode::FORBIDDEN,
                ));
            }
            Ok(json_ok(
                StatusCode::OK,
                json!({
                    "ok": true,
                    "cancelled": true,
                    "completed": false,
                    "requestId": request_id,
                    "conversationId": conversation_id
                }),
            ))
        }
        Err(_) => Err(HubError::internal(
            "Connector run task terminated unexpectedly",
        )),
    }
}

async fn handle_adapters_bidirectional_contracts(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> HubResult<Response> {
    let _ = auth_device(&state.hub, &headers, "sync:read")?;
    Ok(json_ok(
        StatusCode::OK,
        build_bidirectional_contracts_payload(),
    ))
}

async fn handle_conv_context_preview(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(conversation_id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:read")?;
    let bot_key = q.get("botKey").map(|s| s.trim()).unwrap_or("");
    let provider_id = q
        .get("providerId")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .unwrap_or("gemini");
    if bot_key.is_empty() || get_catalog_entry(provider_id).is_none() {
        return Err(HubError::invalid_input(
            "Valid botKey and providerId query params are required",
        ));
    }
    let bot_display_name = q
        .get("botDisplayName")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .unwrap_or(bot_key);
    let compiled = state
        .hub
        .context_governance
        .compile_turn_for_bot_with_scope(
            &state.hub,
            &ctx,
            &conversation_id,
            bot_key,
            bot_display_name,
            provider_id,
            None,
            q.get("providerSessionId").map(String::as_str),
            q.get("triggerMessageId").map(String::as_str),
            q.get("replyToMessageId").map(String::as_str),
        )?;
    let mut payload = json!({
        "ok": true,
        "conversationId": conversation_id,
        "botRouteKey": bot_key,
        "providerId": provider_id,
        "report": compiled.report,
        "roomMemory": compiled.room_memory
    });
    if let Some(rec) = compiled.pending_recovery {
        payload["pendingRecovery"] = serde_json::to_value(rec).unwrap_or(Value::Null);
    }
    Ok(json_ok(StatusCode::OK, payload))
}

async fn handle_get_conv_memory(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(conversation_id): Path<String>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:read")?;
    let memory = state
        .hub
        .context_governance
        .sync_room_memory(&state.hub, &ctx, &conversation_id)?;
    Ok(json_ok(
        StatusCode::OK,
        json!({ "ok": true, "memory": memory }),
    ))
}

async fn handle_patch_conv_memory(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(conversation_id): Path<String>,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = parse_json_object(body)?;
    let input: CorrectRoomMemoryInput = serde_json::from_value(obj)
        .map_err(|e| HubError::invalid_input(format!("Invalid room memory update: {}", e)))?;
    let memory = state.hub.context_governance.correct_room_memory(
        &state.hub,
        &ctx,
        &conversation_id,
        input,
    )?;
    Ok(json_ok(
        StatusCode::OK,
        json!({ "ok": true, "memory": memory }),
    ))
}

async fn handle_offline_replay(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(conversation_id): Path<String>,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = parse_json_object(body)?;
    let items_val = obj
        .get("items")
        .filter(|v| v.is_array())
        .ok_or_else(|| HubError::invalid_input("items array is required for offline replay"))?;
    let items: Vec<OfflineQueueReplayItem> = serde_json::from_value(items_val.clone())
        .map_err(|e| HubError::invalid_input(format!("Invalid offline replay item: {}", e)))?;
    let res = state
        .hub
        .replay_offline_queue(&ctx, &conversation_id, &items)?;
    let mut payload = serde_json::to_value(&res).unwrap_or_else(|_| json!({}));
    if let Some(m) = payload.as_object_mut() {
        m.insert("ok".into(), Value::Bool(true));
    }
    Ok(json_ok(StatusCode::OK, payload))
}

async fn handle_friends_relationships_get(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:read")?;
    let caller_provider = q
        .get("callerProviderId")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .unwrap_or("gemini");
    if get_catalog_entry(caller_provider).is_none() {
        return Err(HubError::invalid_input(format!(
            "Unsupported callerProviderId: {}",
            caller_provider
        )));
    }
    let caller_bot_id = q
        .get("callerBotId")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| ctx.actor_id.clone());
    let caller_route = BotRouteTuple {
        hub_id: state.hub.config.hub_id.clone(),
        provider_id: caller_provider.to_string(),
        account_id: ctx.account_id.clone(),
        bot_id: caller_bot_id,
    };
    let relationships = state
        .delegation
        .list_friend_relationships(&state.hub, &ctx, &caller_route)?;
    Ok(json_ok(
        StatusCode::OK,
        json!({
            "ok": true,
            "callerRoute": caller_route,
            "relationships": relationships
        }),
    ))
}

async fn handle_friends_relationships_patch(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.ensure_storage_consistent()?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("conn:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = parse_json_object(body)?;
    let caller_route: BotRouteTuple = obj
        .get("callerRoute")
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .ok_or_else(|| {
            HubError::invalid_input("callerRoute, targetRoute, and boolean isolated are required")
        })?;
    let target_route: BotRouteTuple = obj
        .get("targetRoute")
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .ok_or_else(|| {
            HubError::invalid_input("callerRoute, targetRoute, and boolean isolated are required")
        })?;
    let isolated = obj.get("isolated").and_then(|v| v.as_bool()).ok_or_else(|| {
        HubError::invalid_input("callerRoute, targetRoute, and boolean isolated are required")
    })?;
    let updated =
        state
            .hub
            .set_friend_pair_isolation(&ctx, &caller_route, &target_route, isolated)?;
    // Keep DelegationEngine in-memory cache synchronized for backward compatibility
    let _ = state
        .delegation
        .set_friend_pair_isolation(&ctx, &caller_route, &target_route, isolated);
    let mut payload = updated;
    if let Some(m) = payload.as_object_mut() {
        m.insert("ok".into(), Value::Bool(true));
    }
    Ok(json_ok(StatusCode::OK, payload))
}

async fn handle_friends_autonomous_dm(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.ensure_storage_consistent()?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("conn:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = parse_json_object(body)?;
    assert_no_local_credential_upload(&obj)?;
    let caller_route: BotRouteTuple = obj
        .get("callerRoute")
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .ok_or_else(|| {
            HubError::invalid_input("callerRoute, sourceConversationId, and userPrompt are required")
        })?;
    let source_conversation_id = obj
        .get("sourceConversationId")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            HubError::invalid_input("callerRoute, sourceConversationId, and userPrompt are required")
        })?
        .to_string();
    let authorized_attachment_ids: Option<Vec<String>> = match obj.get("authorizedAttachmentIds") {
        None | Some(Value::Null) => None,
        Some(v) => Some(
            serde_json::from_value::<Vec<String>>(v.clone()).map_err(|_| {
                HubError::new(
                    "INVALID_ATTACHMENT_ID",
                    "authorizedAttachmentIds must be an array of attachment ID strings",
                    StatusCode::BAD_REQUEST,
                )
            })?,
        ),
    };
    let explicit_target_routes: Option<Vec<BotRouteTuple>> = obj
        .get("explicitTargetRoutes")
        .and_then(|v| serde_json::from_value(v.clone()).ok());
    let user_prompt_raw = obj
        .get("userPrompt")
        .or_else(|| obj.get("prompt"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("");
    let user_prompt = if !user_prompt_raw.is_empty() {
        user_prompt_raw.to_string()
    } else if authorized_attachment_ids
        .as_ref()
        .is_some_and(|v| !v.is_empty())
        && explicit_target_routes
            .as_ref()
            .is_some_and(|v| !v.is_empty())
    {
        "Please inspect the authorized attachment(s).".to_string()
    } else {
        return Err(HubError::invalid_input(
            "callerRoute, sourceConversationId, and userPrompt are required",
        ));
    };

    let trace = obj
        .get("trace")
        .and_then(|v| serde_json::from_value(v.clone()).ok());

    let excerpts = obj
        .get("excerpts")
        .and_then(|v| serde_json::from_value(v.clone()).ok());
    let authorized_excerpt_ids = obj
        .get("authorizedExcerptIds")
        .and_then(|v| serde_json::from_value(v.clone()).ok());
    let authorized_artifact_ids = obj
        .get("authorizedArtifactIds")
        .and_then(|v| serde_json::from_value(v.clone()).ok());
    let idem_opt = idempotency_key_from(&headers, &obj);

    let input = AutonomousFriendDmInput {
        source_conversation_id,
        source_message_id: obj
            .get("sourceMessageId")
            .and_then(|v| v.as_str())
            .map(String::from),
        caller_route,
        caller_display_name: obj
            .get("callerDisplayName")
            .and_then(|v| v.as_str())
            .map(String::from),
        user_prompt,
        explicit_target_routes,
        pinned_target_keys: None,
        trace,
        default_timeout_ms: obj.get("defaultTimeoutMs").and_then(|v| v.as_u64()),
        max_retries: obj
            .get("maxRetries")
            .and_then(|v| v.as_u64())
            .map(|n| n as usize),
        post_raw_batch_summary_message: Some(
            obj.get("postRawBatchSummaryMessage")
                .and_then(|v| v.as_bool())
                .unwrap_or(true),
        ),
        trigger_mode_override: None,
        topic_key: obj
            .get("topicKey")
            .and_then(|v| v.as_str())
            .map(String::from),
        topic_label: obj
            .get("topicLabel")
            .and_then(|v| v.as_str())
            .map(String::from),
        idempotency_key: idem_opt,
        correlation_id: obj
            .get("correlationId")
            .and_then(|v| v.as_str())
            .map(String::from),
        excerpts,
        authorized_excerpt_ids,
        authorized_artifact_ids,
        authorized_attachment_ids,
        isolated_run: obj.get("isolatedRun").and_then(|v| v.as_bool()),
        includes_full_history: obj.get("includesFullHistory").and_then(|v| v.as_bool()),
        async_mode: obj.get("asyncMode").and_then(|v| v.as_bool()),
        conversation_kind: None,
    };

    let result = state
        .delegation
        .execute_autonomous_friend_dm_turn(&state.hub, &ctx, input)
        .await?;
    let status = if result.triggered && result.deduplicated != Some(true) {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    let mut payload = serde_json::to_value(&result).unwrap_or_else(|_| json!({}));
    if let Some(m) = payload.as_object_mut() {
        m.insert("ok".into(), Value::Bool(true));
        if let Some(first_ex) = result.friend_dm_exchanges.first() {
            if let Some(ref tid) = first_ex.collab_thread_id {
                m.insert("collabThreadId".into(), json!(tid));
            }
            if let Some(ref rid) = first_ex.collab_run_id {
                m.insert("collabRunId".into(), json!(rid));
            }
            if let Some(ref tk) = first_ex.topic_key {
                m.insert("topicKey".into(), json!(tk));
            }
            if let Some(ti) = first_ex.turn_index {
                m.insert("turnIndex".into(), json!(ti));
            }
        }
    }
    Ok(json_ok(status, payload))
}

async fn handle_get_run_chunk(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((request_id, chunk_id)): Path<(String, String)>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:read")?;
    let chunk = {
        let inner = state.hub.inner.read().unwrap();
        inner
            .run_chunks
            .get(&format!("{}:{}", request_id, chunk_id))
            .filter(|c| c.tenant_id == ctx.tenant_id)
            .cloned()
            .ok_or_else(|| HubError::not_found("Run chunk not found"))?
    };
    let _ = state
        .hub
        .get_conversation_snapshot(&ctx, &chunk.conversation_id)?;
    Ok(json_ok(StatusCode::OK, json!({ "ok": true, "chunk": chunk })))
}

// ---------------------------------------------------------------------------
// Delegations, Approvals & Autonomous Friend Routes
// ---------------------------------------------------------------------------

async fn handle_list_delegations(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:read")?;
    let delegations = state.hub.list_delegations(&ctx);
    Ok(json_ok(
        StatusCode::OK,
        json!({ "ok": true, "delegations": delegations }),
    ))
}

async fn handle_create_delegation(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.ensure_storage_consistent()?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("conn:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = parse_json_object(body)?;
    let idem = idempotency_key_from(&headers, &obj);
    let mut input: ControlledDelegationInput = serde_json::from_value(obj)
        .map_err(|e| HubError::invalid_input(format!("Invalid delegation payload: {}", e)))?;
    if input.idempotency_key.is_none() {
        input.idempotency_key = idem;
    }
    let result = state
        .delegation
        .execute_controlled_delegation(&state.hub, &ctx, input)
        .await?;
    let dup = result
        .get("deduplicated")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    Ok(json_ok(
        if dup { StatusCode::OK } else { StatusCode::CREATED },
        result,
    ))
}

async fn handle_decide_approval(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(approval_id): Path<String>,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.ensure_storage_consistent()?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("conn:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = parse_json_object(body)?;
    let decision = obj.get("decision").and_then(|v| v.as_str()).unwrap_or("");
    let shown = obj.get("binding").and_then(|v| v.as_str());
    if let Some((approval, card, run)) =
        state.hub.decide_consult(&ctx, &approval_id, decision, shown)?
    {
        if let Some(run) = run {
            state.hub.spawn_consult(&state.delegation, &ctx, &approval.source_conversation_id, run);
        }
        return Ok(json_ok(
            StatusCode::OK,
            json!({ "ok": true, "approval": approval, "message": card }),
        ));
    }
    let approval = state
        .hub
        .decide_delegation_approval_ticket(&ctx, &approval_id, decision)?;
    Ok(json_ok(
        StatusCode::OK,
        json!({ "ok": true, "approval": approval }),
    ))
}

async fn handle_friends_discover(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:read")?;
    let caller_provider = q
        .get("callerProviderId")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .unwrap_or("dot");
    if get_catalog_entry(caller_provider).is_none() {
        return Err(HubError::invalid_input(format!(
            "Unsupported callerProviderId: {}",
            caller_provider
        )));
    }
    let filter_provider = q
        .get("providerId")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty());
    if let Some(fp) = filter_provider {
        if get_catalog_entry(fp).is_none() {
            return Err(HubError::invalid_input(format!(
                "Unsupported providerId filter: {}",
                fp
            )));
        }
    }
    let caller_bot_id = q
        .get("callerBotId")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| ctx.actor_id.clone());
    let caller_route = BotRouteTuple {
        hub_id: state.hub.config.hub_id.clone(),
        provider_id: caller_provider.to_string(),
        account_id: ctx.account_id.clone(),
        bot_id: caller_bot_id,
    };
    let resp = state.delegation.discover_friends(
        &state.hub,
        &ctx,
        &caller_route,
        q.get("query").map(String::as_str),
        filter_provider,
        q.get("capability").map(String::as_str),
        q.get("onlyOnline").map(String::as_str) == Some("true"),
        q.get("onlyDelegatable").map(String::as_str) == Some("true"),
    )?;
    Ok(json_ok(StatusCode::OK, resp))
}

async fn handle_friends_delegate_parallel(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.ensure_storage_consistent()?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("conn:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = parse_json_object(body)?;
    let input: DelegateParallelInput = serde_json::from_value(obj)
        .map_err(|e| HubError::invalid_input(format!("Invalid parallel delegation input: {}", e)))?;
    let batch = state
        .delegation
        .delegate_parallel(&state.hub, &ctx, input)
        .await?;
    Ok(json_ok(
        StatusCode::CREATED,
        json!({ "ok": true, "batch": batch }),
    ))
}

async fn handle_friends_batch_status(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(batch_id): Path<String>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:read")?;
    let batch = state
        .delegation
        .get_batch_status_live(&state.hub, &ctx, &batch_id)?;
    Ok(json_ok(StatusCode::OK, json!({ "ok": true, "batch": batch })))
}

async fn handle_friends_retry_task(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((batch_id, task_id)): Path<(String, String)>,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.ensure_storage_consistent()?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("conn:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = parse_json_object(body)?;
    let batch = state
        .delegation
        .retry_task(
            &state.hub,
            &ctx,
            &batch_id,
            &task_id,
            obj.get("retryIdempotencyKey").and_then(|v| v.as_str()),
            obj.get("approvalId")
                .and_then(|v| v.as_str())
                .map(String::from),
            obj.get("timeoutMs").and_then(|v| v.as_u64()),
        )
        .await?;
    Ok(json_ok(StatusCode::OK, json!({ "ok": true, "batch": batch })))
}

async fn handle_friends_cancel_task(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((batch_id, task_id)): Path<(String, String)>,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.ensure_storage_consistent()?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("conn:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = parse_json_object(body)?;
    let batch = state.delegation.cancel_task_with_hub(
        &state.hub,
        &ctx,
        &batch_id,
        &task_id,
        obj.get("reason").and_then(|v| v.as_str()),
    )?;
    Ok(json_ok(StatusCode::OK, json!({ "ok": true, "batch": batch })))
}

async fn handle_friends_cancel_batch(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(batch_id): Path<String>,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.ensure_storage_consistent()?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("conn:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = parse_json_object(body)?;
    let batch = state.delegation.cancel_batch_with_hub(
        &state.hub,
        &ctx,
        &batch_id,
        obj.get("reason").and_then(|v| v.as_str()),
    )?;
    Ok(json_ok(StatusCode::OK, json!({ "ok": true, "batch": batch })))
}

// ---------------------------------------------------------------------------
// Same-Origin Static `--web-dist` SPA Fallback & Security Headers
// ---------------------------------------------------------------------------

async fn handle_fallback(
    State(state): State<AppState>,
    method: Method,
    uri: axum::http::Uri,
) -> Response {
    let pathname = uri.path();
    if pathname.starts_with("/api/") {
        return json_ok(
            StatusCode::NOT_FOUND,
            json!({
                "ok": false,
                "code": "NOT_FOUND",
                "message": format!("Unknown route: {} {}", method, pathname)
            }),
        );
    }
    if method != Method::GET && method != Method::HEAD {
        return json_ok(
            StatusCode::METHOD_NOT_ALLOWED,
            json!({
                "ok": false,
                "code": "METHOD_NOT_ALLOWED",
                "message": "Method not allowed"
            }),
        );
    }

    if let Some(ref dist_dir) = state.hub.config.web_dist_dir {
        if dist_dir.join("index.html").is_file() {
            if let Some(file_path) = resolve_safe_static_file(dist_dir, pathname) {
                if let Ok(bytes) = std::fs::read(&file_path) {
                    let mime = mime_guess::from_path(&file_path)
                        .first_or_octet_stream()
                        .to_string();
                    let is_no_store_asset = file_path
                        .extension()
                        .and_then(|e| e.to_str())
                        .is_some_and(|e| e.eq_ignore_ascii_case("html"))
                        || file_path
                            .file_name()
                            .and_then(|n| n.to_str())
                            .is_some_and(|n| n.eq_ignore_ascii_case("build-info.json"));
                    let mut resp = if method == Method::HEAD {
                        Response::builder()
                            .status(StatusCode::OK)
                            .body(Body::empty())
                            .unwrap()
                    } else {
                        Response::builder()
                            .status(StatusCode::OK)
                            .body(Body::from(bytes))
                            .unwrap()
                    };
                    let h = resp.headers_mut();
                    if let Ok(ct) = HeaderValue::from_str(&mime) {
                        h.insert(header::CONTENT_TYPE, ct);
                    }
                    h.insert(
                        header::CACHE_CONTROL,
                        HeaderValue::from_static(if is_no_store_asset {
                            "no-store"
                        } else {
                            "public, max-age=300"
                        }),
                    );
                    h.insert(
                        HeaderName::from_static("x-content-type-options"),
                        HeaderValue::from_static("nosniff"),
                    );
                    h.insert(
                        HeaderName::from_static("x-frame-options"),
                        HeaderValue::from_static("DENY"),
                    );
                    h.insert(
                        HeaderName::from_static("referrer-policy"),
                        HeaderValue::from_static("no-referrer"),
                    );
                    if mime.starts_with("text/html") {
                        h.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static(
                            "frame-ancestors 'none'; base-uri 'self'; object-src 'none'",
                        ));
                    }
                    return resp;
                }
            }
            return json_ok(
                StatusCode::NOT_FOUND,
                json!({ "ok": false, "code": "NOT_FOUND", "message": "Static asset not found" }),
            );
        }
    }

    if pathname == "/" || pathname == "/index.html" {
        let html = format!(
            "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"/><title>BotArk Rust Hub</title></head><body><h1>BotArk Rust Hub ({})</h1><p>Status: online (web-dist not mounted). Check <code>/health</code>.</p></body></html>",
            state.hub.config.hub_id
        );
        let mut resp = (StatusCode::OK, html).into_response();
        let h = resp.headers_mut();
        h.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("text/html; charset=utf-8"),
        );
        h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        h.insert(
            HeaderName::from_static("x-content-type-options"),
            HeaderValue::from_static("nosniff"),
        );
        h.insert(
            HeaderName::from_static("x-frame-options"),
            HeaderValue::from_static("DENY"),
        );
        h.insert(
            HeaderName::from_static("referrer-policy"),
            HeaderValue::from_static("no-referrer"),
        );
        return resp;
    }

    json_ok(
        StatusCode::NOT_FOUND,
        json!({ "ok": false, "code": "NOT_FOUND", "message": "Route not found" }),
    )
}

fn resolve_safe_static_file(root: &StdPath, url_pathname: &str) -> Option<PathBuf> {
    if url_pathname.contains('\0')
        || url_pathname.contains('\\')
        || url_pathname.bytes().any(|b| b < 0x20 || b == 0x7F)
    {
        return None;
    }
    // RHEA-736 §4.6: Canonical message permalink routes (`/c/<convId>/m/<msgId>`, including dotted
    // IDs such as `conv.v1.synth.dot` / `msg.2026.001`) ALWAYS fall back directly to `index.html`
    // without touching hub state or probing filesystem paths (zero existence oracle).
    if crate::security::is_valid_canonical_permalink_path(url_pathname) {
        let fallback = root.join("index.html");
        return fallback.is_file().then_some(fallback);
    }
    let lower_raw = url_pathname.to_ascii_lowercase();
    if lower_raw.contains("%2f") || lower_raw.contains("%5c") || lower_raw.contains("%00") {
        return None;
    }
    let decoded = percent_encoding::percent_decode_str(url_pathname)
        .decode_utf8()
        .ok()?;
    if decoded.contains('\0')
        || decoded.contains('\\')
        || decoded.bytes().any(|b| b < 0x20 || b == 0x7F)
    {
        return None;
    }
    let normalized = if decoded == "/" {
        "/index.html"
    } else {
        decoded.as_ref()
    };
    let mut candidate = root.to_path_buf();
    for seg in normalized.split('/').filter(|s| !s.is_empty()) {
        if seg == "." || seg == ".." || seg.starts_with('.') || seg.contains("..") {
            return None;
        }
        candidate.push(seg);
    }
    if candidate.components().any(|c| matches!(c, Component::ParentDir)) {
        return None;
    }
    if candidate.is_file() {
        let canon_root = std::fs::canonicalize(root).ok()?;
        let canon_file = std::fs::canonicalize(&candidate).ok()?;
        if canon_file.starts_with(&canon_root) {
            return Some(canon_file);
        }
        return None;
    }
    // SPA fallback for extensionless routes (excluding `/c/...` malformed permalink shapes)
    if !normalized.starts_with("/c/") && StdPath::new(normalized).extension().is_none() {
        let fallback = root.join("index.html");
        if fallback.is_file() {
            return Some(fallback);
        }
    }
    None
}

// ---------------------------------------------------------------------------
// RHEA-680 Background Friend Collaboration Runs & Persistent Collab Threads
// ---------------------------------------------------------------------------

fn parse_bool_query(q: &HashMap<String, String>, key: &str, default: bool) -> HubResult<bool> {
    match q.get(key).map(|s| s.trim()).filter(|s| !s.is_empty()) {
        None => Ok(default),
        Some("true") => Ok(true),
        Some("false") => Ok(false),
        Some(other) => Err(HubError::invalid_input(format!(
            "Invalid boolean query parameter {}={}",
            key, other
        ))),
    }
}

fn parse_limit_query(q: &HashMap<String, String>, key: &str) -> HubResult<Option<usize>> {
    match q.get(key).map(|s| s.trim()).filter(|s| !s.is_empty()) {
        None => Ok(None),
        Some(raw) => {
            let n = raw.parse::<usize>().map_err(|_| {
                HubError::invalid_input(format!("Invalid integer query parameter {}={}", key, raw))
            })?;
            if n == 0 {
                return Err(HubError::invalid_input(format!(
                    "{} must be a positive integer",
                    key
                )));
            }
            Ok(Some(n))
        }
    }
}

async fn handle_list_collab_runs(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:read")?;
    let _ = state.hub.sync_grok_routine_timeouts();
    let active_only = parse_bool_query(&q, "activeOnly", false)?;
    let limit = parse_limit_query(&q, "limit")?;
    let (active_count, runs) = state.hub.list_collab_runs(
        &ctx,
        active_only,
        q.get("sourceConversationId").map(|s| s.as_str()),
        q.get("collabThreadId").map(|s| s.as_str()),
        limit,
    )?;
    Ok(json_ok(
        StatusCode::OK,
        json!({
            "ok": true,
            "activeCount": active_count,
            "runs": runs,
            "serverTimeMs": now_ms()
        }),
    ))
}

async fn handle_cancel_collab_run(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(run_id): Path<String>,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = body
        .and_then(|Json(v)| v.as_object().cloned())
        .unwrap_or_default();
    let reason = obj.get("reason").and_then(|v| v.as_str());
    let (run, already_terminal, aborted_upstream) =
        state.hub.cancel_collab_run(&ctx, &run_id, reason)?;
    Ok(json_ok(
        StatusCode::OK,
        json!({
            "ok": true,
            "run": run,
            "alreadyTerminal": already_terminal,
            "abortedUpstream": aborted_upstream
        }),
    ))
}

async fn handle_retry_collab_run(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(run_id): Path<String>,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = parse_json_object(body)?;
    let retry_idem = obj
        .get("retryIdempotencyKey")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| HubError::invalid_input("retryIdempotencyKey is required"))?;
    let topic_override = obj.get("topicKey").and_then(|v| v.as_str());
    let (run, deduplicated) = state
        .delegation
        .retry_collab_run(&state.hub, &ctx, &run_id, retry_idem, topic_override)
        .await?;
    let status = if deduplicated {
        StatusCode::OK
    } else {
        StatusCode::CREATED
    };
    Ok(json_ok(
        status,
        json!({
            "ok": true,
            "deduplicated": deduplicated,
            "run": run,
            "retriedFromRunId": run_id
        }),
    ))
}

async fn handle_list_collab_threads(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:read")?;
    let include_legacy = parse_bool_query(&q, "includeLegacy", true)?;
    let limit = parse_limit_query(&q, "limit")?;
    let threads = state.hub.list_collab_threads(
        &ctx,
        q.get("sourceConversationId").map(|s| s.as_str()),
        q.get("status").map(|s| s.as_str()),
        include_legacy,
        limit,
    )?;
    Ok(json_ok(
        StatusCode::OK,
        json!({
            "ok": true,
            "threads": threads
        }),
    ))
}

async fn handle_get_collab_thread_detail(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(collab_thread_id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:read")?;
    let include_turns = parse_bool_query(&q, "includeTurns", true)?;
    let runs_limit = parse_limit_query(&q, "runsLimit")?;
    let (thread, memory, runs, messages) = state.hub.get_collab_thread_detail(
        &ctx,
        &collab_thread_id,
        include_turns,
        runs_limit,
    )?;
    let mut payload = json!({
        "ok": true,
        "thread": thread,
        "memory": memory,
        "runs": runs
    });
    if let Some(msgs) = messages {
        payload["messages"] = json!(msgs);
    }
    Ok(json_ok(StatusCode::OK, payload))
}

async fn handle_create_collab_thread(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = parse_json_object(body)?;
    assert_no_local_credential_upload(&obj)?;
    let source_conversation_id = obj
        .get("sourceConversationId")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            HubError::invalid_input("sourceConversationId, callerRoute, and targetRoute are required")
        })?;
    let caller_route: BotRouteTuple = obj
        .get("callerRoute")
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .ok_or_else(|| {
            HubError::invalid_input("sourceConversationId, callerRoute, and targetRoute are required")
        })?;
    let target_route: BotRouteTuple = obj
        .get("targetRoute")
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .ok_or_else(|| {
            HubError::invalid_input("sourceConversationId, callerRoute, and targetRoute are required")
        })?;
    let idem = idempotency_key_from(&headers, &obj);
    let (thread, created) = state.hub.create_collab_thread(
        &ctx,
        source_conversation_id,
        &caller_route,
        &target_route,
        obj.get("topicKey").and_then(|v| v.as_str()),
        obj.get("topicLabel").and_then(|v| v.as_str()),
        idem.as_deref(),
    )?;
    let status = if created {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    Ok(json_ok(
        status,
        json!({
            "ok": true,
            "created": created,
            "thread": thread
        }),
    ))
}

async fn handle_archive_collab_thread(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(collab_thread_id): Path<String>,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = body
        .and_then(|Json(v)| v.as_object().cloned())
        .unwrap_or_default();
    let reason = obj.get("reason").and_then(|v| v.as_str());
    let (thread, changed) = state
        .hub
        .archive_collab_thread(&ctx, &collab_thread_id, reason)?;
    Ok(json_ok(
        StatusCode::OK,
        json!({
            "ok": true,
            "thread": thread,
            "changed": changed
        }),
    ))
}

async fn handle_reopen_collab_thread(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(collab_thread_id): Path<String>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let (thread, changed) = state.hub.reopen_collab_thread(&ctx, &collab_thread_id)?;
    Ok(json_ok(
        StatusCode::OK,
        json!({
            "ok": true,
            "thread": thread,
            "changed": changed
        }),
    ))
}

struct RelayReservationGuard {
    hub: Arc<HubEngine>,
    tenant_id: String,
    conversation_id: String,
    request_id: String,
    disarmed: bool,
}

impl Drop for RelayReservationGuard {
    fn drop(&mut self) {
        if !self.disarmed {
            self.hub.release_group_relay_reservation(
                &self.tenant_id,
                &self.conversation_id,
                &self.request_id,
            );
        }
    }
}

// ---------------------------------------------------------------------------
// RHEA-698 Handlers: Relay Continue, Prompt Templates Sync & Whitelisted Export
// ---------------------------------------------------------------------------

async fn handle_continue_conversation_relay(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(conversation_id): Path<String>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let relay_state = state
        .hub
        .continue_conversation_relay(&ctx, &conversation_id)?;
    Ok(json_ok(
        StatusCode::OK,
        json!({
            "ok": true,
            "conversationId": conversation_id,
            "relayState": relay_state
        }),
    ))
}

async fn handle_export_conversation(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(conversation_id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:read")?;
    let format = crate::export::ExportFormat::parse(q.get("format").map(String::as_str))?;
    let rendered = state
        .hub
        .export_conversation(&ctx, &conversation_id, format)?;
    let mut resp = (StatusCode::OK, rendered.body).into_response();
    let h = resp.headers_mut();
    h.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static(rendered.content_type),
    );
    if let Ok(cd) = HeaderValue::from_str(&rendered.content_disposition) {
        h.insert(header::CONTENT_DISPOSITION, cd);
    }
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    h.insert(
        HeaderName::from_static("x-content-type-options"),
        HeaderValue::from_static("nosniff"),
    );
    h.insert(
        HeaderName::from_static("x-export-truncated"),
        HeaderValue::from_static(if rendered.truncated { "true" } else { "false" }),
    );
    h.insert(
        HeaderName::from_static("x-export-limit-bytes"),
        HeaderValue::from_static("2097152"),
    );
    Ok(resp)
}

async fn handle_list_prompt_templates(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:read")?;
    let (templates, seeded, config_seq) = state.hub.list_prompt_templates(&ctx)?;
    Ok(json_ok(
        StatusCode::OK,
        json!({
            "ok": true,
            "seeded": seeded,
            "templates": templates,
            "configSeq": config_seq
        }),
    ))
}

async fn handle_upsert_prompt_template(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = parse_json_object(body)?;
    let (template, templates, created, config_seq) =
        state.hub.upsert_prompt_template(&ctx, &obj)?;
    Ok(json_ok(
        if created {
            StatusCode::CREATED
        } else {
            StatusCode::OK
        },
        json!({
            "ok": true,
            "template": template,
            "templates": templates,
            "seeded": true,
            "configSeq": config_seq
        }),
    ))
}

async fn handle_update_prompt_template(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(template_id): Path<String>,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = parse_json_object(body)?;
    let (template, templates, config_seq) =
        state.hub.update_prompt_template(&ctx, &template_id, &obj)?;
    Ok(json_ok(
        StatusCode::OK,
        json!({
            "ok": true,
            "template": template,
            "templates": templates,
            "seeded": true,
            "configSeq": config_seq
        }),
    ))
}

async fn handle_delete_prompt_template(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(template_id): Path<String>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let (templates, config_seq) = state.hub.delete_prompt_template(&ctx, &template_id)?;
    Ok(json_ok(
        StatusCode::OK,
        json!({
            "ok": true,
            "deleted": true,
            "templateId": template_id,
            "templates": templates,
            "seeded": true,
            "configSeq": config_seq
        }),
    ))
}

// ---------------------------------------------------------------------------
// RHEA-700 Phase C: Rust Native External MCP (`/mcp/friends`) & Grok Routine Bridge
// ---------------------------------------------------------------------------

async fn handle_friend_mcp(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    crate::friend_mcp::handle_friend_mcp_http(&state.hub, &state.delegation, &headers, body).await
}

async fn handle_issue_friend_mcp_token(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = parse_json_object(body)?;
    let mut caller_route: BotRouteTuple = obj
        .get("callerRoute")
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .ok_or_else(|| HubError::invalid_input("callerRoute is required"))?;
    if caller_route.hub_id.trim().is_empty() {
        caller_route.hub_id = state.hub.config.hub_id.clone();
    }
    if caller_route.hub_id != state.hub.config.hub_id {
        return Err(HubError::forbidden("callerRoute.hubId does not match this Hub"));
    }
    let caller_display_name = obj
        .get("callerDisplayName")
        .and_then(|v| v.as_str())
        .map(String::from);
    let default_source_conversation_id = obj
        .get("defaultSourceConversationId")
        .and_then(|v| v.as_str())
        .map(String::from);
    let allowed_tools: Option<Vec<String>> = obj
        .get("allowedTools")
        .map(|v| serde_json::from_value(v.clone()))
        .transpose()
        .map_err(|e| HubError::invalid_input(format!("Invalid allowedTools: {}", e)))?;
    let allowed_target_route_keys: Option<Vec<String>> = obj
        .get("allowedTargetRouteKeys")
        .map(|v| serde_json::from_value(v.clone()))
        .transpose()
        .map_err(|e| HubError::invalid_input(format!("Invalid allowedTargetRouteKeys: {}", e)))?;
    let ttl_ms = obj.get("ttlMs").and_then(|v| v.as_i64());

    let principals = state.hub.inner.read().unwrap();
    HubEngine::ensure_device_active_locked(&principals, &ctx.tenant_id, &ctx.device_id, true)?;
    let issued = state.hub.friend_mcp_tokens.issue_token(
        ctx,
        caller_route,
        caller_display_name,
        default_source_conversation_id,
        allowed_tools,
        allowed_target_route_keys,
        ttl_ms,
    )?;
    Ok(json_ok(
        StatusCode::CREATED,
        json!({ "ok": true, "token": issued }),
    ))
}

async fn handle_revoke_friend_mcp_token(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(token_id): Path<String>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    state
        .hub
        .friend_mcp_tokens
        .revoke_token_owned(&ctx, &token_id)?;
    Ok(json_ok(
        StatusCode::OK,
        json!({ "ok": true, "tokenId": token_id, "revoked": true }),
    ))
}

async fn handle_grok_routine_register_callback_cred(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = parse_json_object(body)?;
    let token_id = obj
        .get("tokenId")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| HubError::invalid_input("tokenId is required"))?
        .to_string();
    let bearer_token = obj
        .get("bearerToken")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| HubError::invalid_input("bearerToken is required"))?
        .to_string();
    let allowed_account_ids: Option<Vec<String>> = obj
        .get("allowedAccountIds")
        .map(|v| serde_json::from_value(v.clone()))
        .transpose()
        .map_err(|e| HubError::invalid_input(format!("Invalid allowedAccountIds: {}", e)))?;
    // Enforce account isolation: caller cannot authorize another account unless explicitly same account
    let scoped_accounts = match allowed_account_ids {
        Some(list) => {
            if list.iter().any(|a| a != &ctx.account_id) {
                return Err(HubError::forbidden(
                    "Cannot register Grok routine callback credentials for another account",
                ));
            }
            Some(list)
        }
        None => Some(vec![ctx.account_id.clone()]),
    };
    let allowed_routine_ids: Option<Vec<String>> = obj
        .get("allowedRoutineIds")
        .map(|v| serde_json::from_value(v.clone()))
        .transpose()
        .map_err(|e| HubError::invalid_input(format!("Invalid allowedRoutineIds: {}", e)))?;

    let signing_secret = obj
        .get("signingSecret")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let principals = state.hub.inner.read().unwrap();
    HubEngine::ensure_device_active_locked(&principals, &ctx.tenant_id, &ctx.device_id, true)?;
    state.hub.grok_routine.register_callback_credential_owned(
        crate::grok_routine::McpCallbackCredentialInput {
            token_id: token_id.clone(),
            tenant_id: ctx.tenant_id.clone(),
            bearer_token,
            allowed_account_ids: scoped_accounts,
            allowed_routine_ids,
        },
        &ctx.account_id,
        signing_secret,
    )?;
    Ok(json_ok(
        StatusCode::CREATED,
        json!({ "ok": true, "tokenId": token_id }),
    ))
}

async fn handle_grok_routine_revoke_callback_cred(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(token_id): Path<String>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let revoked = state.hub.grok_routine.revoke_callback_credential_owned(
        &ctx.tenant_id,
        &ctx.account_id,
        &token_id,
    )?;
    Ok(json_ok(
        StatusCode::OK,
        json!({ "ok": true, "tokenId": token_id, "revoked": revoked }),
    ))
}

async fn handle_grok_routine_trigger(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = parse_json_object(body)?;
    let header_idem = idempotency_key_from(&headers, &obj);
    let mut input: crate::hub_state::grok_collab::TriggerGrokRoutineCollabInput =
        serde_json::from_value(obj).map_err(|e| {
            HubError::invalid_input(format!("Invalid Grok routine trigger input: {}", e))
        })?;
    if input.caller_route.hub_id.trim().is_empty() {
        input.caller_route.hub_id = state.hub.config.hub_id.clone();
    }
    if input.target_route.hub_id.trim().is_empty() {
        input.target_route.hub_id = state.hub.config.hub_id.clone();
    }
    let (collab_run, trig) = state
        .hub
        .trigger_grok_routine_collab_run(&ctx, input, header_idem)
        .await?;
    let status = if trig.deduplicated {
        StatusCode::OK
    } else {
        StatusCode::ACCEPTED
    };
    Ok(json_ok(
        status,
        json!({
            "ok": true,
            "deduplicated": trig.deduplicated,
            "webhookHttpStatus": trig.webhook_http_status,
            "awaitingMcpCallback": trig.run.awaiting_mcp_callback,
            "cursorAdvanced": false,
            "requestId": trig.run.request_id,
            "correlationId": trig.run.correlation_id,
            "runId": collab_run.run_id,
            "collabThreadId": collab_run.collab_thread_id,
            "run": collab_run,
            "routineRun": trig.run
        }),
    ))
}

async fn handle_grok_routine_get_run(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(request_id): Path<String>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:read")?;
    let _ = state.hub.sync_grok_routine_timeouts();
    let routine_run = state
        .hub
        .grok_routine
        .get_run(&request_id)
        .ok_or_else(|| HubError::not_found("Unknown Grok routine requestId"))?;
    if routine_run.tenant_id != ctx.tenant_id || routine_run.account_id != ctx.account_id {
        return Err(HubError::forbidden(
            "Cannot inspect a Grok routine run belonging to another principal",
        ));
    }
    let linked_run = {
        let link = state
            .hub
            .grok_routine_collab_links
            .read()
            .unwrap()
            .get(&request_id)
            .cloned();
        link.and_then(|l| state.hub.get_collab_run_for_ctx(&ctx, &l.run_id).ok())
    };
    Ok(json_ok(
        StatusCode::OK,
        json!({
            "ok": true,
            "routineRun": routine_run,
            "run": linked_run
        }),
    ))
}

async fn handle_grok_routine_cancel_run(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(request_id): Path<String>,
    body: Option<Json<Value>>,
) -> HubResult<Response> {
    let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(&headers, "x-hub-timestamp"),
        header_str(&headers, "x-hub-nonce"),
        header_str(&headers, "x-hub-client-seq"),
    )?;
    let obj = body
        .and_then(|Json(v)| v.as_object().cloned())
        .unwrap_or_default();
    let reason = obj.get("reason").and_then(|v| v.as_str());
    let (collab_run, routine_run) = state
        .hub
        .cancel_grok_routine_collab_run(&ctx, &request_id, reason)?;
    Ok(json_ok(
        StatusCode::OK,
        json!({
            "ok": true,
            "cancellationOutcome": "local_wait_aborted",
            "cursorAdvanced": false,
            "run": collab_run,
            "routineRun": routine_run
        }),
    ))
}

fn is_strict_loopback_host_header(raw_host: Option<&str>) -> bool {
    let Some(raw) = raw_host.map(str::trim).filter(|s| !s.is_empty()) else {
        return true;
    };
    let host = if let Some(rest) = raw.strip_prefix('[') {
        rest.split(']').next().unwrap_or("")
    } else {
        raw.split(':').next().unwrap_or("")
    };
    matches!(host, "127.0.0.1" | "::1")
}

fn has_single_https_forwarded_proto(headers: &HeaderMap) -> bool {
    let mut values = headers.get_all("x-forwarded-proto").iter();
    match (values.next(), values.next()) {
        (Some(value), None) => value
            .to_str()
            .ok()
            .map(str::trim)
            .is_some_and(|s| !s.contains(',') && s.eq_ignore_ascii_case("https")),
        _ => false,
    }
}

async fn handle_grok_routine_mcp_callback(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    uri: axum::http::Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    // Aligned with RHEA-697 proxy trust invariant: only trust a single overwriting
    // X-Forwarded-Proto=https header from an explicit loopback proxy when trust_proxy=true.
    let peer_is_loopback = peer.ip().is_loopback();
    let is_tls = state.hub.config.trust_proxy
        && peer_is_loopback
        && has_single_https_forwarded_proto(&headers);
    let host_loopback = is_strict_loopback_host_header(header_str(&headers, "host"));
    if (!peer_is_loopback || !host_loopback) && !is_tls {
        return HubError::with_details(
            "TLS_REQUIRED",
            "Grok routine callback endpoint requires loopback (127.0.0.1 / ::1) or trusted loopback TLS proxy",
            StatusCode::FORBIDDEN,
            json!({ "bridgeCode": "TLS_REQUIRED" }),
        )
        .into_response();
    }

    if body.len() > crate::grok_routine::GROK_ROUTINE_MAX_WEBHOOK_BODY_BYTES {
        return HubError::with_details(
            "INVALID_INPUT",
            "MCP callback request body exceeds 1 MiB limit",
            StatusCode::PAYLOAD_TOO_LARGE,
            json!({ "bridgeCode": "PAYLOAD_TOO_LARGE" }),
        )
        .into_response();
    }

    let raw_body = match std::str::from_utf8(&body) {
        Ok(s) => s.to_string(),
        Err(_) => {
            return HubError::invalid_input("MCP callback request body must be valid UTF-8")
                .into_response();
        }
    };
    let rpc: Value = match serde_json::from_str::<Value>(&raw_body) {
        Ok(v) if v.is_object() => v,
        _ => {
            return HubError::invalid_input("Malformed JSON-RPC 2.0 body").into_response();
        }
    };
    let rpc_id = rpc.get("id").cloned().unwrap_or(Value::Null);
    let method = rpc.get("method").and_then(|v| v.as_str()).unwrap_or("");

    match method {
        "initialize" => json_ok(
            StatusCode::OK,
            json!({
                "jsonrpc": "2.0",
                "id": rpc_id,
                "result": {
                    "protocolVersion": "2025-03-26",
                    "serverInfo": { "name": "botark-grok-routine-mcp", "version": "1.0.0" },
                    "capabilities": { "tools": {} }
                }
            }),
        ),
        "tools/list" => json_ok(
            StatusCode::OK,
            json!({
                "jsonrpc": "2.0",
                "id": rpc_id,
                "result": {
                    "tools": [crate::grok_routine::grok_routine_callback_mcp_tool_schema()]
                }
            }),
        ),
        "tools/call" => {
            let params = rpc.get("params").cloned().unwrap_or(Value::Null);
            let tool_name = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
            if tool_name != crate::grok_routine::GROK_ROUTINE_MCP_CALLBACK_TOOL_NAME {
                return HubError::with_details(
                    "NOT_FOUND",
                    format!("Unknown MCP callback tool: {}", tool_name),
                    StatusCode::NOT_FOUND,
                    json!({ "bridgeCode": "REQUEST_NOT_FOUND" }),
                )
                .into_response();
            }
            let args = params.get("arguments").cloned().unwrap_or(Value::Null);
            let parsed_input: crate::grok_routine::GrokRoutineMcpCallbackInput =
                match serde_json::from_value(args) {
                    Ok(i) => i,
                    Err(e) => {
                        return HubError::with_details(
                            "INVALID_INPUT",
                            format!("Invalid callback arguments: {}", e),
                            StatusCode::BAD_REQUEST,
                            json!({ "bridgeCode": "INVALID_INPUT" }),
                        )
                        .into_response();
                    }
                };
            let auth = crate::grok_routine::McpCallbackAuthContext {
                authorization_header: header_str(&headers, "authorization").map(String::from),
                url_query: uri.query().map(String::from),
                webhook_id: header_str(&headers, "webhook-id").map(String::from),
                webhook_timestamp: header_str(&headers, "webhook-timestamp").map(String::from),
                webhook_signature: header_str(&headers, "webhook-signature").map(String::from),
                raw_body: Some(raw_body),
            };
            match state
                .hub
                .handle_grok_routine_collab_callback(parsed_input, &auth)
            {
                Ok(res) => json_ok(
                    StatusCode::OK,
                    json!({
                        "jsonrpc": "2.0",
                        "id": rpc_id,
                        "result": {
                            "content": [{
                                "type": "text",
                                "text": serde_json::to_string(&res).unwrap_or_default()
                            }],
                            "structuredContent": res
                        }
                    }),
                ),
                Err(err) => err.into_response(),
            }
        }
        _ => HubError::invalid_input(format!("Unsupported MCP method: {}", method)).into_response(),
    }
}

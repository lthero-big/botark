//! `/api/hub/v1/manage/*`. Only mounted when management is configured.
//!
//! Bodies are parsed here instead of with axum's `Json`, whose rejection quotes the input: titles,
//! prompts and memories pass through, and no error may repeat a part of them.

use crate::error::{HubError, HubResult};
use crate::hub_state::manage::{DisableRequest, SetGrants};
use crate::manage::*;
use crate::models::RequestContext;
use crate::server::{auth_device, header_str, json_ok, AppState};
use axum::body::Bytes;
use axum::extract::rejection::BytesRejection;
use axum::extract::{DefaultBodyLimit, Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use axum::routing::{get, post};
use axum::Router;
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value};
use std::time::Duration;

const MAX_JSON_BYTES: usize = 256 * 1024;
const MAX_WAIT_MS: u64 = 25_000;

type Body = Result<Bytes, BytesRejection>;

pub(crate) fn routes() -> Router<AppState> {
    let p = |path: &str| format!("/api/hub/v1/manage/{path}");
    Router::new()
        .route(&p("status"), get(status))
        .route(&p("grants"), get(list_grants).post(set_grants))
        .route(&p("disable"), post(disable))
        .route(&p("withdraw-ticket"), post(withdraw_ticket))
        .route(&p("withdraw"), post(withdraw))
        .route(&p("uploads"), post(begin_upload))
        .route(
            &p("uploads/{upload}/chunks/{n}"),
            post(put_chunk).layer(DefaultBodyLimit::max(CHUNK_BYTES)),
        )
        .route(&p("uploads/{upload}/commit"), post(commit_upload))
        .route(&p("digests"), post(digests))
        .route(&p("copies"), get(list_copies))
        .route(&p("copies/read"), post(read_copy))
        .route(&p("refresh"), post(ask_refresh))
        .route(&p("refresh/claim"), post(claim_refreshes))
        .route(&p("refresh/failed"), post(refresh_failed))
        .route(&p("ops"), get(list_ops).post(submit_op))
        .route(&p("ops/claim"), post(claim_op))
        .route(&p("ops/{op}"), get(get_op))
        .route(&p("ops/{op}/permit"), post(permit_op))
        .route(&p("ops/{op}/complete"), post(complete_op))
        .route(&p("ops/{op}/reconcile"), post(reconcile_op))
        .route(&p("ops/{op}/forbid"), post(forbid_op))
        .route(&p("ops/{op}/release"), post(release_op))
        .layer(DefaultBodyLimit::max(MAX_JSON_BYTES))
}

fn refuse(code: ManageCode) -> HubError {
    code.into()
}

fn bytes(body: Body) -> HubResult<Bytes> {
    body.map_err(|e| {
        refuse(if e.status() == StatusCode::PAYLOAD_TOO_LARGE {
            ManageCode::TooLarge
        } else {
            ManageCode::InvalidRequest
        })
    })
}

fn parse<T: DeserializeOwned>(body: Body) -> HubResult<T> {
    serde_json::from_slice(&bytes(body)?).map_err(|_| refuse(ManageCode::InvalidRequest))
}

fn reader(state: &AppState, headers: &HeaderMap) -> HubResult<RequestContext> {
    auth_device(&state.hub, headers, "sync:read").map(|(_, ctx)| ctx)
}

fn writer(state: &AppState, headers: &HeaderMap) -> HubResult<RequestContext> {
    let (_, ctx) = auth_device(&state.hub, headers, "sync:write")?;
    state.hub.verify_http_replay(
        &ctx,
        &format!("dev:{}", ctx.device_id),
        header_str(headers, "x-hub-timestamp"),
        header_str(headers, "x-hub-nonce"),
        header_str(headers, "x-hub-client-seq"),
    )?;
    Ok(ctx)
}

fn ok(body: Value) -> HubResult<Response> {
    Ok(json_ok(StatusCode::OK, body))
}

async fn status(State(state): State<AppState>, headers: HeaderMap) -> HubResult<Response> {
    let ctx = reader(&state, &headers)?;
    ok(state.hub.manage_status(&ctx)?)
}

async fn list_grants(State(state): State<AppState>, headers: HeaderMap) -> HubResult<Response> {
    let ctx = reader(&state, &headers)?;
    ok(state.hub.manage_list_grants(&ctx)?)
}

async fn set_grants(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Body,
) -> HubResult<Response> {
    let ctx = writer(&state, &headers)?;
    ok(state
        .hub
        .manage_set_grants(&ctx, &parse::<SetGrants>(body)?)?)
}

async fn disable(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Body,
) -> HubResult<Response> {
    let ctx = writer(&state, &headers)?;
    ok(state
        .hub
        .manage_disable(&ctx, &parse::<DisableRequest>(body)?)?)
}

async fn withdraw_ticket(State(state): State<AppState>, headers: HeaderMap) -> HubResult<Response> {
    let ctx = writer(&state, &headers)?;
    ok(json!({ "ok": true, "ticket": state.hub.manage_withdraw_ticket(&ctx)? }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Withdraw {
    hub_id: String,
    ticket: String,
}

/// Without a login: the login is what is gone. The ticket can only end the one it was made for,
/// and doing that twice changes nothing, so there is no replay check either.
async fn withdraw(State(state): State<AppState>, body: Body) -> HubResult<Response> {
    let w: Withdraw = parse(body)?;
    state.hub.manage_withdraw(&w.hub_id, &w.ticket)?;
    ok(json!({ "ok": true, "withdrawn": true }))
}

async fn begin_upload(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Body,
) -> HubResult<Response> {
    let ctx = writer(&state, &headers)?;
    let upload = state.hub.manage_begin_upload(&ctx, parse(body)?)?;
    ok(json!({ "ok": true, "upload": upload }))
}

async fn put_chunk(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((upload, n)): Path<(String, String)>,
    body: Body,
) -> HubResult<Response> {
    let ctx = writer(&state, &headers)?;
    let n = n.parse().map_err(|_| refuse(ManageCode::InvalidRequest))?;
    let upload = state
        .hub
        .manage_put_chunk(&ctx, &upload, n, &bytes(body)?)?;
    ok(json!({ "ok": true, "upload": upload }))
}

async fn commit_upload(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(upload): Path<String>,
) -> HubResult<Response> {
    let ctx = writer(&state, &headers)?;
    ok(match state.hub.manage_commit_upload(&ctx, &upload)? {
        Committed::Published(copy) => json!({ "ok": true, "copy": copy }),
        Committed::Secrets(items) => json!({ "ok": true, "copy": null, "secretItems": items }),
    })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Digests {
    items: Vec<DigestItem>,
}

async fn digests(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Body,
) -> HubResult<Response> {
    let ctx = writer(&state, &headers)?;
    let results = state
        .hub
        .manage_compare_digests(&ctx, &parse::<Digests>(body)?.items)?;
    ok(json!({ "ok": true, "results": results }))
}

async fn list_copies(State(state): State<AppState>, headers: HeaderMap) -> HubResult<Response> {
    let ctx = reader(&state, &headers)?;
    ok(state.hub.manage_list_copies(&ctx)?)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReadCopy {
    scope: ScopeRef,
}

/// A POST because bot ids do not fit into a path. It changes nothing, so no replay check.
async fn read_copy(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Body,
) -> HubResult<Response> {
    let ctx = reader(&state, &headers)?;
    let scope = parse::<ReadCopy>(body)?.scope;
    let (copy, content) = state.hub.manage_read_copy(&ctx, &scope)?;
    ok(json!({ "ok": true, "copy": copy, "contentBase64": STANDARD.encode(content) }))
}

async fn ask_refresh(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Body,
) -> HubResult<Response> {
    let ctx = writer(&state, &headers)?;
    let scope = parse::<ReadCopy>(body)?.scope;
    ok(json!({ "ok": true, "state": state.hub.manage_ask_refresh(&ctx, &scope)? }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ClaimRefreshes {
    node_id: String,
}

async fn claim_refreshes(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Body,
) -> HubResult<Response> {
    let ctx = writer(&state, &headers)?;
    let node = parse::<ClaimRefreshes>(body)?.node_id;
    ok(json!({ "ok": true, "refreshes": state.hub.manage_take_refreshes(&ctx, &node)? }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RefreshFailed {
    scope: ScopeRef,
    epoch: String,
    failure: ReadFailure,
}

async fn refresh_failed(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Body,
) -> HubResult<Response> {
    let ctx = writer(&state, &headers)?;
    let f: RefreshFailed = parse(body)?;
    state
        .hub
        .manage_refresh_failed(&ctx, &f.scope, &f.epoch, f.failure)?;
    ok(json!({ "ok": true }))
}

async fn list_ops(State(state): State<AppState>, headers: HeaderMap) -> HubResult<Response> {
    let ctx = reader(&state, &headers)?;
    ok(json!({ "ok": true, "ops": state.hub.manage_list_ops(&ctx)? }))
}

async fn submit_op(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Body,
) -> HubResult<Response> {
    let ctx = writer(&state, &headers)?;
    let op = state.hub.manage_submit_op(&ctx, &parse(body)?)?;
    ok(json!({ "ok": true, "op": op }))
}

async fn get_op(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(op): Path<String>,
) -> HubResult<Response> {
    let ctx = reader(&state, &headers)?;
    ok(json!({ "ok": true, "op": state.hub.manage_op(&ctx, &op, "get")? }))
}

async fn forbid_op(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(op): Path<String>,
) -> HubResult<Response> {
    let ctx = writer(&state, &headers)?;
    ok(json!({ "ok": true, "op": state.hub.manage_op(&ctx, &op, "forbid")? }))
}

async fn release_op(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(op): Path<String>,
) -> HubResult<Response> {
    let ctx = writer(&state, &headers)?;
    ok(json!({ "ok": true, "op": state.hub.manage_op(&ctx, &op, "release")? }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Claim {
    node_id: String,
    #[serde(default)]
    wait_ms: u64,
}

async fn claim_op(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Body,
) -> HubResult<Response> {
    let ctx = writer(&state, &headers)?;
    let request: Claim = parse(body)?;
    let wait = Duration::from_millis(request.wait_ms.min(MAX_WAIT_MS));
    let deadline = tokio::time::Instant::now() + wait;
    // Registered before the first look, so that nothing submitted in between is missed.
    let mut changed = Box::pin(state.hub.manage_signal.notified());
    changed.as_mut().enable();
    let mut claimed = state.hub.manage_claim_op(&ctx, &request.node_id)?;
    let mut expired = request.wait_ms == 0;
    while claimed.is_none() && !expired {
        expired = tokio::time::timeout_at(deadline, &mut changed)
            .await
            .is_err();
        changed = Box::pin(state.hub.manage_signal.notified());
        changed.as_mut().enable();
        // Login and grants may be gone since the wait began. The nonce was used up at the start.
        let (_, ctx) = auth_device(&state.hub, &headers, "sync:write")?;
        claimed = state.hub.manage_claim_op(&ctx, &request.node_id)?;
    }
    ok(json!({ "ok": true, "op": claimed }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AskPermit {
    lease_id: String,
    request_digest: String,
}

async fn permit_op(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(op): Path<String>,
    body: Body,
) -> HubResult<Response> {
    let ctx = writer(&state, &headers)?;
    let ask: AskPermit = parse(body)?;
    let permit = state
        .hub
        .manage_permit_op(&ctx, &op, &ask.lease_id, &ask.request_digest)?;
    ok(json!({ "ok": true, "permit": permit }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Complete {
    node_id: String,
    lease_id: String,
    epoch: String,
    outcome: OpOutcome,
}

async fn complete_op(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(op): Path<String>,
    body: Body,
) -> HubResult<Response> {
    let ctx = writer(&state, &headers)?;
    let c: Complete = parse(body)?;
    let op =
        state
            .hub
            .manage_complete_op(&ctx, &c.node_id, &op, &c.lease_id, &c.epoch, c.outcome)?;
    ok(json!({ "ok": true, "op": op }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Reconcile {
    target_reached: bool,
}

async fn reconcile_op(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(op): Path<String>,
    body: Body,
) -> HubResult<Response> {
    let ctx = writer(&state, &headers)?;
    let reached = parse::<Reconcile>(body)?.target_reached;
    let op = state.hub.manage_reconcile_op(&ctx, &op, reached)?;
    ok(json!({ "ok": true, "op": op }))
}

use super::*;
use botark_hub::availability::{capability, require_isolation};

fn vectors() -> Value {
    serde_json::from_str(include_str!(
        "../../../../docs/architecture/rhea-689-closed-platform-test-vectors.json"
    ))
    .unwrap()
}

#[test]
fn s1_s8_s10_matrix_and_secret_rules() {
    let v = vectors();
    let cases = &v["s1CapabilityGatingVectors"]["cases"];
    let mut providers = HashSet::new();
    for case in cases.as_array().unwrap() {
        let i = &case["input"];
        let p = i["providerId"].as_str().unwrap();
        providers.insert(p);
        let c = capability(
            p,
            i["tier"].as_str().unwrap(),
            i["effectiveLocality"].as_str().unwrap(),
            i["availabilityState"] != "waiting_local_node",
            i["isIsolated"] == true,
        );
        assert_eq!(json!(c), case["expectedCapability"], "{p}");
    }
    assert_eq!(providers.len(), 14);
    for p in ["orca", "today", "dot", "cue", "ds-bot"] {
        let e = require_isolation(p).unwrap_err();
        assert_eq!(e.status, 403);
        assert_eq!(e.code, "TARGET_NO_ISOLATED_SESSION");
    }
    for case in v["s9ToS12SecurityMcpRoutineVectors"]["s10SecretRejectionAndCrossChannelCycleGuard"]
        ["syntheticSecretCases"]
        .as_array()
        .unwrap()
    {
        assert!(botark_hub::security::scan_text_for_secrets(
            case["syntheticPayload"].as_str().unwrap(),
            "body"
        )
        .iter()
        .any(|f| f.rule == case["expectedRule"]));
    }
}

#[tokio::test]
async fn s2_to_s10_pull_only_relay() {
    let v = vectors();
    let s2 = &v["s2ToS5LocalNodeRelayVectors"]["s2LeaseMinimalRedactedE2E"];
    let dir = temp_dir("relay");
    let master = generate_master_key_base64url();
    let hub_id = "hub-152-lab";
    let (base, hub, _) = start_hub_server(&dir, &master, hub_id, false).await;
    hub.create_user(
        "alice",
        "AlicePass123!",
        Some("Alice"),
        Some("default"),
        Some("acct-owner"),
        None,
        Some("owner"),
    )
    .unwrap();
    let c = reqwest::Client::new();
    let (tok, _) = login_device(&c, &base, "alice", "AlicePass123!", "Node").await;
    let (other, _) = login_device(&c, &base, "alice", "AlicePass123!", "Other").await;
    let api = format!("{base}/api/hub/v1");
    let mut target_val = s2["expectedLease"]["targetRoute"].clone();
    // RHEA-760: `gemini-web` is the verified isolated local relay provider (`meta-muse` is catalog_only_manual_bridge)
    target_val["providerId"] = json!("gemini-web");
    let target = &target_val;
    let caller = &s2["expectedLease"]["callerRoute"];
    let keys_val = json!([format!(
        "{}::{}::{}::{}",
        target["hubId"].as_str().unwrap(),
        target["providerId"].as_str().unwrap(),
        target["accountId"].as_str().unwrap(),
        target["botId"].as_str().unwrap()
    )]);
    let keys = &keys_val;
    let jobs = format!("{api}/nodes/test-node/collab-jobs");
    let claim = json!({"waitMs":2500,"exposedBotKeys":keys});
    for route in [caller, target] {
        let (st,b)=post_json(&c,&format!("{api}/directory/bots"),&tok,json!({"providerId":route["providerId"],"botId":route["botId"],"displayName":route["botId"],"executionNodeId":"test-node","locality":"desktop_local_node","onlineStatus":"online"})).await;
        assert_eq!(st, 201, "{b}");
    }
    let (_,dm)=post_json(&c,&format!("{api}/conversations"),&tok,json!({"kind":"dm","title":"private","participants":[{"participantId":"hub-152-lab::dot::acct-owner::dot-main-a","kind":"bot","role":"bot","displayName":"Dot","route":caller}]})).await;
    let conv = dm["data"]["conversationId"].as_str().unwrap();
    post_json(
        &c,
        &format!("{api}/conversations/{conv}/messages"),
        &tok,
        json!({"text":"DO_NOT_FORWARD"}),
    )
    .await;
    let submit = format!("{api}/delegations");
    let request = |turn: usize| json!({"sourceConversationId":conv,"requestId":format!("request_test_{turn}"),"targetRoute":target,"instruction":s2["expectedLease"]["coreQuestion"]});
    let (st, b) = post_json(&c, &submit, &tok, request(0)).await;
    assert_eq!(st, 503, "{b}");
    let status = |state: &str| json!({"nodeId":"test-node","displayName":"Test","platform":"linux","status":state,"exposedBotKeys":keys});
    let (st, b) = post_json(&c, &format!("{api}/nodes/status"), &tok, status("online")).await;
    assert_eq!(st, 200, "{b}");
    assert_eq!(
        post_json(&c, &format!("{jobs}/claim"), &other, claim.clone())
            .await
            .0,
        403
    );
    let (_, catalog) = get_json(&c, &format!("{api}/connectors/catalog"), &tok).await;
    let platforms = catalog["platforms"].as_array().unwrap();
    assert_eq!(platforms.len(), 14);
    assert!(platforms
        .iter()
        .all(|p| p["closedPlatformCollabCapability"]["providerId"] == p["providerId"]));
    let mut blocked = request(10);
    blocked["targetRoute"] = caller.clone();
    let (st, b) = post_json(&c, &submit, &tok, blocked).await;
    assert_eq!(st, 403);
    assert_eq!(b["code"], "TARGET_NO_ISOLATED_SESSION");
    let mut secret = request(11);
    secret["instruction"] = v["s9ToS12SecurityMcpRoutineVectors"]
        ["s10SecretRejectionAndCrossChannelCycleGuard"]["syntheticSecretCases"][1]
        ["syntheticPayload"]
        .clone();
    let (st, b) = post_json(&c, &submit, &tok, secret).await;
    assert_eq!(st, 403);
    assert_eq!(b["code"], "SECRET_REJECTED");
    let mut thread = Value::Null;
    for turn in 1..=8 {
        let mut parallel = None;
        if turn == 2 {
            let body = json!({"sourceConversationId":conv,"callerRoute":caller,"instruction":"second","targets":[{"targetRoute":target}],"writeBackToOrigin":false});
            let (c, tok, url) = (
                c.clone(),
                tok.clone(),
                format!("{api}/friends/delegate-parallel"),
            );
            parallel = Some(tokio::spawn(async move {
                post_json(&c, &url, &tok, body).await
            }));
        } else {
            let (st, b) = post_json(&c, &submit, &tok, request(turn)).await;
            assert_eq!(st, 201, "{b}");
            if turn == 1 {
                thread = b["collabThreadId"].clone();
                let reverse = json!({"sourceConversationId":conv,"callerRoute":target,"instruction":"reverse","correlationId":b["correlationId"],"targets":[{"targetRoute":caller}]});
                let (st, guard) = post_json(
                    &c,
                    &format!("{api}/friends/delegate-parallel"),
                    &tok,
                    reverse,
                )
                .await;
                assert_eq!(st, 403);
                assert_eq!(guard["code"], "DELEGATION_GUARD_BLOCKED", "{guard}");
                assert_eq!(
                    post_json(&c, &submit, &tok, request(turn)).await.1["deduplicated"],
                    true
                )
            }
            if turn == 4 {
                let cancel = format!("{api}/collab/runs/{}/cancel", b["runId"].as_str().unwrap());
                let (_, result) = post_json(&c, &cancel, &tok, json!({})).await;
                assert_eq!(
                    result["run"]["cancellationOutcome"], "queued_cancelled",
                    "{result}"
                );
                continue;
            }
        }
        let (_, b) = post_json(&c, &format!("{jobs}/claim"), &tok, claim.clone()).await;
        let l = &b["leases"][0];
        assert_eq!(l["includesFullHistory"], false, "turn {turn}: {b}");
        if turn == 8 {
            assert_ne!(l["collabThreadId"], thread)
        } else {
            assert_eq!(l["collabThreadId"], thread, "turn {turn}")
        }
        assert!(!l.to_string().contains("DO_NOT_FORWARD"));
        for k in s2["forbiddenKeysInLease"].as_array().unwrap() {
            assert!(l.get(k.as_str().unwrap()).is_none())
        }
        if turn == 1 || turn == 8 {
            assert!(l["collabProviderSessionId"].is_null())
        } else {
            assert_eq!(
                l["collabProviderSessionId"],
                s2["nodeCompleteInput"]["providerSessionId"]
            )
        }
        let url = format!("{jobs}/{}", l["leaseId"].as_str().unwrap());
        let beat = format!("{url}/heartbeat");
        let done = format!("{url}/complete");
        let result = s2["nodeCompleteInput"].clone();
        assert_eq!(post_json(&c, &done, &other, result.clone()).await.0, 403);
        let accepted = json!({"phase":"accepted_by_platform","acceptedAtMs":now_ms()});
        let (_, b) = post_json(&c, &beat, &tok, accepted.clone()).await;
        assert_eq!(b["runState"], "waiting_reply", "{b}");
        if turn == 1 {
            let (_, b) = post_json(
                &c,
                &beat,
                &tok,
                json!({"phase":"waiting_platform_approval","platformApprovalRef":"muse-test"}),
            )
            .await;
            assert_eq!(b["runState"], "waiting_approval");
            assert_eq!(post_json(&c, &done, &tok, result.clone()).await.0, 409);
            assert_eq!(
                post_json(&c, &beat, &tok, accepted.clone()).await.1["runState"],
                "waiting_reply"
            );
            for case in v["s9ToS12SecurityMcpRoutineVectors"]
                ["s10SecretRejectionAndCrossChannelCycleGuard"]["syntheticSecretCases"]
                .as_array()
                .unwrap()
            {
                let (st, b) = post_json(
                    &c,
                    &done,
                    &tok,
                    json!({"outcome":"completed","replyText":case["syntheticPayload"]}),
                )
                .await;
                assert_eq!(st, 403);
                assert_eq!(b["code"], "SECRET_REJECTED");
            }
        }
        if turn == 3 {
            let node_url = format!("{api}/nodes/status");
            assert_eq!(
                post_json(&c, &node_url, &tok, status("offline")).await.0,
                200
            );
            tokio::time::timeout(Duration::from_secs(3), async {
                loop {
                    let run = hub
                        .inner
                        .read()
                        .unwrap()
                        .event_log
                        .collab_runs
                        .last()
                        .unwrap()
                        .clone();
                    if run.state.is_terminal() {
                        assert_eq!(
                            run.error_code.as_deref(),
                            Some("NODE_DISCONNECTED_AFTER_ACCEPT")
                        );
                        assert!(run.retryable);
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
            })
            .await
            .unwrap();
            assert_eq!(
                post_json(&c, &node_url, &tok, status("online")).await.0,
                200
            );
            assert_eq!(post_json(&c, &done, &tok, result.clone()).await.0, 409);
            let retry_url = format!("{api}/collab/runs/{}/retry", l["runId"].as_str().unwrap());
            let retry = post_json(
                &c,
                &retry_url,
                &tok,
                json!({"retryIdempotencyKey":"retry_turn_three"}),
            );
            let worker = async {
                let (_, jobs) = post_json(&c, &format!("{jobs}/claim"), &tok, claim.clone()).await;
                let fresh = &jobs["leases"][0];
                assert_ne!(fresh["dedupKey"], l["dedupKey"]);
                assert_eq!(
                    fresh["collabProviderSessionId"],
                    l["collabProviderSessionId"]
                );
                let complete = format!(
                    "{api}/nodes/test-node/collab-jobs/{}/complete",
                    fresh["leaseId"].as_str().unwrap()
                );
                assert_eq!(post_json(&c, &complete, &tok, result.clone()).await.0, 200);
            };
            let ((st, b), _) = tokio::join!(retry, worker);
            assert_eq!(st, 201, "{b}");
            assert_eq!(b["run"]["state"], "completed");
            continue;
        }
        if turn == 7 {
            hub.revoke_collab_runs_matching(
                "default",
                "test",
                |r, _| r.run_id == l["runId"],
                |_| false,
            )
            .unwrap();
            tokio::time::sleep(Duration::from_millis(150)).await;
            let (_, revoked) = post_json(&c, &beat, &tok, accepted).await;
            assert_eq!(revoked["revoked"], true);
            let (st, b) = post_json(&c, &done, &tok, result).await;
            assert_eq!(st, 403);
            assert_eq!(b["code"], "COLLAB_PERMISSION_REVOKED");
            continue;
        }
        if turn == 8 {
            let (new_base, restarted, _) = start_hub_server(&dir, &master, hub_id, false).await;
            let after = jobs.replace(&base, &new_base);
            let (_, empty) = post_json(
                &c,
                &format!("{after}/claim"),
                &tok,
                json!({"exposedBotKeys":keys,"waitMs":0}),
            )
            .await;
            assert_eq!(empty["leases"], json!([]));
            assert_eq!(
                post_json(&c, &done.replace(&base, &new_base), &tok, result)
                    .await
                    .0,
                409
            );
            let log = &restarted.inner.read().unwrap().event_log;
            let run = log.collab_runs.last().unwrap();
            assert_eq!(run.error_code.as_deref(), Some("HUB_RESTART_INTERRUPTED"));
            assert!(run.retryable);
            assert!(log.collab_run_internals[&run.run_id]
                .accepted_at_ms
                .is_some());
            break;
        }
        if matches!(turn, 5 | 6) {
            post_json(
                &c,
                &format!("{api}/collab/runs/{}/cancel", l["runId"].as_str().unwrap()),
                &tok,
                json!({}),
            )
            .await;
            assert_eq!(
                post_json(&c, &beat, &tok, accepted).await.1["cancelRequested"],
                true
            );
            assert_eq!(post_json(&c, &done, &tok, result.clone()).await.0, 409);
            if turn == 5 {
                // gemini-web has no remote cancel RPC: spoofing `remote_interrupted` must fail closed 400
                assert_eq!(
                    post_json(
                        &c,
                        &done,
                        &tok,
                        json!({"outcome":"cancelled","cancellationOutcome":"remote_interrupted"})
                    )
                    .await
                    .0,
                    400
                );
            }
            let outcome = "local_wait_aborted";
            assert_eq!(
                post_json(
                    &c,
                    &done,
                    &tok,
                    json!({"outcome":"cancelled","cancellationOutcome":outcome})
                )
                .await
                .1["cancellationOutcome"],
                outcome
            );
        } else {
            let (st, b) = post_json(&c, &done, &tok, result.clone()).await;
            assert_eq!(st, 200, "{b}");
            assert_eq!(b["cursorAdvanced"], true);
            if let Some(task) = parallel {
                let (_, batch) = task.await.unwrap();
                assert_eq!(batch["batch"]["tasks"][0]["status"], "completed", "{batch}")
            }
        }
        assert_eq!(post_json(&c, &done, &tok, result).await.0, 409);
    }
}

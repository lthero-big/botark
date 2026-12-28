//! Synthetic in-memory tests, exercising the real Hub ACL, compiler and mutation paths.
use botark_hub::crypto::generate_master_key_base64url;
use botark_hub::hub_state::{HubConfig, HubEngine};
use botark_hub::models::{MessageReference, MessageVisibility, RequestContext};
use botark_hub::storage::InMemoryStorageBackend;
use serde_json::{json, Value};
use std::sync::Arc;

fn actor(hub: &HubEngine, tenant: &str, account: &str, id: &str) -> RequestContext {
    hub.ensure_user(
        id,
        "Synth#Pass12345",
        Some(id),
        Some(tenant),
        Some(account),
        Some(id),
        Some("member"),
    )
    .unwrap();
    let challenge = hub
        .issue_pairing_challenge(Some(tenant), Some(account), id, None, None, None)
        .unwrap();
    let token = hub
        .complete_pairing(
            &challenge.pairing_token,
            "quote-device",
            Some("web"),
            None,
            None,
        )
        .unwrap();
    hub.authenticate_device_token(&token.access_token, None)
        .unwrap()
        .1
}

fn setup() -> (Arc<HubEngine>, RequestContext) {
    let hub = HubEngine::new(
        HubConfig {
            hub_id: "hub-alpha".into(),
            master_key_base64url: generate_master_key_base64url(),
            allow_self_registration: true,
            ..Default::default()
        },
        Arc::new(InMemoryStorageBackend::new()),
    )
    .unwrap();
    let owner = actor(&hub, "tenant_one", "acct_alpha", "user_alice");
    (hub, owner)
}

fn reference(exact: &str) -> MessageReference {
    serde_json::from_value(json!({
        "sourceHubId":"hub-alpha","sourceConversationId":"conv_source","sourceMessageId":"msg_source",
        "selection":{"version":1,"start":0,"end":exact.encode_utf16().count(),"exact":exact,"sourceVersion":999},
        "resolvedSelection":{"version":1,"start":0,"end":6,"exact":"FORGED"}
    })).unwrap()
}

#[test]
fn markdown_edit_delete_replay_and_cloud_scope() {
    let (hub, ctx) = setup();
    let room = "conv_source";
    hub.create_conversation(
        &ctx,
        Some(room),
        "dm",
        "Quote room",
        vec![],
        None,
        None,
        None,
    )
    .unwrap();
    let text = format!(
        "OUTSIDE {}\n\n- **中文😀** [链接](https://example.test)\n- `inline`\n\n```rs\ncode\n```",
        "x".repeat(500)
    );
    hub.post_message_with_attachments_and_references(
        &ctx,
        room,
        Some("msg_source"),
        &text,
        None,
        None,
        None,
        None,
        None,
        None,
        None,
        None,
        None,
    )
    .unwrap();
    let post = |r: MessageReference| {
        hub.post_message_with_attachments_and_references(
            &ctx,
            room,
            Some("msg_trigger"),
            "question",
            None,
            None,
            Some("msg_source".into()),
            None,
            None,
            None,
            Some(vec![r]),
            None,
            Some("quote_request_781"),
        )
    };
    let err = post(reference("invented")).unwrap_err();
    assert_eq!(
        (err.status.as_u16(), err.code.as_str()),
        (400, "INVALID_QUOTE_SELECTION")
    );
    let exact = "中文😀 链接 inline code";
    let (msg, _, _) = post(reference(exact)).unwrap();
    let r = &msg.references[0];
    assert_eq!(r.selection_status.as_deref(), Some("exact"));
    assert_eq!(
        r.resolved_selection.as_ref().unwrap().source_version,
        Some(1)
    );
    let compile = || {
        hub.context_governance
            .compile_turn_for_bot_with_scope(
                &hub,
                &ctx,
                room,
                "hub-alpha::grok::acct_alpha::bot",
                "Assistant",
                "grok",
                Some("question"),
                None,
                Some("msg_trigger"),
                Some("msg_source"),
            )
            .unwrap()
    };
    let pkg = compile();
    assert!(pkg.effective_user_prompt.contains(exact));
    assert!(!serde_json::to_string(&pkg.history_turns)
        .unwrap()
        .contains("OUTSIDE"));
    let current = || {
        hub.get_message_context(&ctx, room, "msg_trigger", 0, 0)
            .unwrap()
            .messages
            .into_iter()
            .find(|m| m.message_id == "msg_trigger")
            .unwrap()
            .references
            .remove(0)
    };
    hub.edit_message(&ctx, room, "msg_source", &format!("new {exact}"), 1, None)
        .unwrap();
    assert_eq!(
        current().selection_status.as_deref(),
        Some("exact_after_edit")
    );
    assert_eq!(current().resolved_selection.unwrap().prefix, "new ");
    hub.edit_message(&ctx, room, "msg_source", "replacement", 2, None)
        .unwrap();
    assert_eq!(
        current().selection_status.as_deref(),
        Some("source_edited_unmatched")
    );
    assert!(!compile().effective_user_prompt.contains(exact));
    assert!(!json!(post(reference(exact)).unwrap().0)
        .to_string()
        .contains(exact));
    hub.delete_message(&ctx, room, "msg_source", None, None)
        .unwrap();
    assert_eq!(
        current().selection_status.as_deref(),
        Some("source_deleted")
    );
    assert!(current().selection.is_none());
    assert_eq!(
        json!(current())["selection"],
        json!({"exact":null, "prefix":null, "suffix":null})
    );
    assert!(!json!(hub
        .resolve_message_references(&ctx, &[r.clone()], None)
        .unwrap())
    .to_string()
    .contains(exact));
}

#[test]
fn restricted_revoked_isolated_cross_hub_and_repeated_occurrences() {
    let (hub, alice) = setup();
    let bob = actor(&hub, "tenant_one", "acct_bob", "user_bobby");
    let ws = hub
        .create_shared_workspace(&alice, "Quotes", None, true, Some("alice"))
        .unwrap();
    let invite = hub
        .create_workspace_invite(
            &alice,
            ws["workspace"]["workspaceId"].as_str().unwrap(),
            None,
            None,
            None,
            Some(true),
            None,
        )
        .unwrap();
    hub.accept_workspace_invite(
        &bob,
        invite["invite"]["inviteId"].as_str().unwrap(),
        invite["inviteCode"].as_str(),
        true,
        Some("bob"),
    )
    .unwrap();
    let other = actor(&hub, "tenant_one", "acct_other", "user_other");
    let foreign = actor(&hub, "tenant_two", "acct_foreign", "user_foreign");
    for room in ["conv_source", "conv_target"] {
        hub.create_conversation(&alice,Some(room),"group","Room",vec![json!({"participantId":bob.actor_id,"kind":"human","displayName":"Bob","role":"member"})],None,None,None).unwrap();
    }
    let post = |ctx: &RequestContext, room: &str, id: &str, text: &str, vis, refs| {
        hub.post_message_with_attachments_and_references(
            ctx,
            room,
            Some(id),
            text,
            None,
            None,
            None,
            vis,
            None,
            None,
            refs,
            None,
            None,
        )
    };
    let text = "a".repeat(160);
    post(&alice, "conv_source", "msg_source", &text, None, None).unwrap();
    let mut r = reference("aaa");
    let q = r.selection.as_mut().unwrap();
    q.source_version = Some(1);
    q.occurrence_index = Some(80);
    let (msg, _, _) = post(
        &alice,
        "conv_target",
        "msg_quote",
        "question",
        None,
        Some(vec![r.clone()]),
    )
    .unwrap();
    assert_eq!(
        msg.references[0].resolved_selection.as_ref().unwrap().start,
        80
    );
    let resolve = |ctx: &RequestContext, r: &MessageReference| -> Value {
        json!(hub
            .resolve_message_references(ctx, std::slice::from_ref(r), None)
            .unwrap())[0]
            .clone()
    };
    assert_eq!(resolve(&bob, &r)["ref"]["selectionStatus"], "exact");
    post(
        &alice,
        "conv_source",
        "msg_hidden",
        "aaa",
        Some(MessageVisibility::Restricted {
            allowed_participant_ids: vec![alice.actor_id.clone()],
        }),
        None,
    )
    .unwrap();
    let mut hidden = r.clone();
    hidden.source_message_id = "msg_hidden".into();
    // A human can quote this source. The group bot cannot see the human-only selection.
    post(
        &alice,
        "conv_source",
        "msg_private_quote",
        "question",
        None,
        Some(vec![hidden.clone()]),
    )
    .unwrap();
    let pkg = hub
        .context_governance
        .compile_turn_for_bot_with_scope(
            &hub,
            &alice,
            "conv_source",
            "hub-alpha::grok::acct_alpha::bot",
            "Assistant",
            "grok",
            Some("question"),
            None,
            Some("msg_private_quote"),
            Some("msg_hidden"),
        )
        .unwrap();
    assert!(!pkg.effective_user_prompt.contains("[Selected text]"));
    let deny = |ctx: &RequestContext, r: &MessageReference| {
        let v = resolve(ctx, r);
        assert_eq!(v["ref"]["selectionStatus"], "unavailable");
        assert!(v["preview"].is_null() && !v.to_string().contains("aaa"));
        assert!(!v.to_string().contains("FORGED"));
    };
    deny(&bob, &hidden);
    deny(&other, &r);
    deny(&foreign, &r);
    let denied = |r: MessageReference| {
        post(
            &bob,
            "conv_target",
            "msg_bad",
            "question",
            None,
            Some(vec![r]),
        )
        .unwrap_err()
    };
    let err = denied(hidden);
    assert_eq!(
        (err.status.as_u16(), err.code.as_str()),
        (404, "MESSAGE_UNAVAILABLE")
    );
    let retry = |sender: &RequestContext| {
        post(
            sender,
            "conv_target",
            "msg_bob",
            "question",
            None,
            Some(vec![r.clone()]),
        )
    };
    assert!(!retry(&bob).unwrap().1);
    assert_eq!(retry(&alice).unwrap_err().code, "IDEMPOTENCY_CONFLICT");
    hub.remove_participant(&alice, "conv_source", &bob.actor_id)
        .unwrap();
    deny(&bob, &r);
    let (redacted, duplicate, _) = retry(&bob).unwrap();
    assert!(duplicate);
    let projected = &redacted.references[0];
    assert_eq!(projected.selection_status.as_deref(), Some("unavailable"));
    assert!(projected.selection.is_none() && projected.resolved_selection.is_none());
    assert_eq!(err.message, denied(r.clone()).message);
    let snapshot = hub.get_conversation_snapshot(&bob, "conv_target").unwrap();
    assert_eq!(
        snapshot.messages[0].references[0]
            .selection_status
            .as_deref(),
        Some("unavailable")
    );
    hub.edit_message(
        &alice,
        "conv_source",
        "msg_source",
        &format!("x{text}"),
        1,
        None,
    )
    .unwrap();
    assert_eq!(
        resolve(&alice, &r)["ref"]["selectionStatus"],
        "source_edited_unmatched"
    );
    r.source_hub_id = "hub-remote".into();
    let remote = post(
        &alice,
        "conv_target",
        "msg_remote",
        "remote",
        None,
        Some(vec![r.clone()]),
    )
    .unwrap()
    .0;
    let (again, duplicate, _) = post(
        &alice,
        "conv_target",
        "msg_remote",
        "remote",
        None,
        Some(vec![r]),
    )
    .unwrap();
    assert!(duplicate);
    assert_eq!(again.references, remote.references);
    assert_eq!(
        remote.references[0].selection_status.as_deref(),
        Some("cross_hub")
    );
    assert!(!json!(remote).to_string().contains("FORGED"));
}

#[test]
fn gfm_rendered_quotes_and_client_id_only_replay() {
    let (hub, ctx) = setup();
    let room = "conv_source";
    hub.create_conversation(&ctx, Some(room), "dm", "GFM", vec![], None, None, None)
        .unwrap();
    let document =
        "| A | B |\n|---|---|\n| 中文😀 | 目标 |\n\n~~old~~ new\n\n- [x] first\n- [ ] second";
    hub.post_message_with_attachments_and_references(
        &ctx,
        room,
        Some("msg_source"),
        document,
        None,
        None,
        None,
        None,
        None,
        None,
        None,
        None,
        None,
    )
    .unwrap();
    // Deliberately omit Idempotency-Key, as in an offline queue retry.
    let send = |id: &str, r: MessageReference| {
        hub.post_message_with_attachments_and_references(
            &ctx,
            room,
            Some(id),
            "question",
            None,
            None,
            Some("msg_source".into()),
            None,
            None,
            None,
            Some(vec![r]),
            None,
            None,
        )
    };
    let exact = "中文😀 目标";
    for (id, excerpt) in [
        ("msg_table", exact),
        ("msg_row", "A B 中文😀"),
        ("msg_strike", "old new"),
        ("msg_tasks", "first second"),
    ] {
        let (msg, duplicate, _) = send(id, reference(excerpt)).unwrap();
        assert!(!duplicate);
        assert_eq!(
            msg.references[0].resolved_selection.as_ref().unwrap().exact,
            excerpt
        );
    }
    let err = send("msg_forged", reference("中文😀 伪造")).unwrap_err();
    assert_eq!(
        (err.status.as_u16(), err.code.as_str()),
        (400, "INVALID_QUOTE_SELECTION")
    );
    let retry = || {
        let (msg, duplicate, _) = send("msg_table", reference(exact)).unwrap();
        assert!(duplicate);
        msg.references.into_iter().next().unwrap()
    };
    assert_eq!(retry().selection_status.as_deref(), Some("exact"));
    hub.edit_message(&ctx, room, "msg_source", &format!("移动 {exact}"), 1, None)
        .unwrap();
    let updated = retry();
    assert_eq!(
        updated.selection_status.as_deref(),
        Some("exact_after_edit")
    );
    let q = updated.resolved_selection.unwrap();
    assert_eq!((q.source_version, q.start, q.end), (Some(2), 3, 10));
    assert_eq!(
        send("msg_table", reference("移动")).unwrap_err().code,
        "IDEMPOTENCY_CONFLICT"
    );
    let mut changed = reference(exact);
    changed.source_message_id = "msg_tasks".into();
    assert_eq!(
        send("msg_table", changed).unwrap_err().code,
        "IDEMPOTENCY_CONFLICT"
    );
    let mut whole = reference(exact);
    whole.selection = None;
    assert_eq!(
        send("msg_table", whole).unwrap_err().code,
        "IDEMPOTENCY_CONFLICT"
    );

    let verify_redaction = |status: &str| {
        let r = retry();
        assert_eq!(r.selection_status.as_deref(), Some(status));
        assert!(r.selection.is_none() && r.resolved_selection.is_none());
        assert!(!json!(r).to_string().contains(exact));
    };
    hub.edit_message(&ctx, room, "msg_source", "replacement", 2, None)
        .unwrap();
    verify_redaction("source_edited_unmatched");
    assert_eq!(
        send("msg_new", reference(exact)).unwrap_err().code,
        "INVALID_QUOTE_SELECTION"
    );
    hub.delete_message(&ctx, room, "msg_source", None, None)
        .unwrap();
    verify_redaction("source_deleted");
    assert_eq!(
        send("msg_new", reference(exact)).unwrap_err().code,
        "MESSAGE_UNAVAILABLE"
    );
    let snapshot = hub.get_conversation_snapshot(&ctx, room).unwrap();
    assert_eq!(
        snapshot
            .messages
            .iter()
            .filter(|m| m.message_id == "msg_table")
            .count(),
        1
    );
}

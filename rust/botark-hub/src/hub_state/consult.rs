//! RHEA-885: consultations that the Hub runs for the user from a private chat.
//!
//! Something is only sent to another bot after the user said exactly what to send and to whom:
//! - explicit: the user picked bots in the composer, or wrote `/ask Name: question` or
//!   `/compare A, B: question`. The Hub handles such a message itself. The chat's own bot, such as a
//!   Grok main session, neither receives it nor sees the result.
//! - proposal: a cloud bot suggested it. The user sees the target and the full question on a card,
//!   and nothing is sent until they confirm that card.
//!
//! One consultation is one message by "BotArk Hub" in the original chat, updated in place. Its
//! content lives in content slots only, one per revision; the log keeps the id and the stage. So
//! deleting the card erases the content everywhere, including from events that are replayed later.
//! Right before every send, `consult_may_send_locked` checks that state again under the state lock.
//!
//! The user's message that asked is marked in the same save that stores it (`consult_intent`). The
//! mark outlives the card and keeps the message away from the chat's own bot for good.
use super::*;
use crate::delegation::{
    exact_friend_matches, friend_names, name_list_end, refuses_friend_consultation,
    AutonomousFriendDmInput, DelegationEngine, FriendDmExchangeRecord,
};
use std::time::Duration;

/// Metadata key of a card. Clients cannot write it.
pub(crate) const META: &str = "hubConsult";
pub(crate) const CAPABILITY: &str = "hub-consult-v1";
const AUTHOR_ID: &str = "hub:consult";
const AUTHOR_NAME: &str = "BotArk Hub";
const DEVICE_ID: &str = "hub-consult";
const RUN_KEY_PREFIX: &str = "hub-consult:";

pub(crate) fn is_consult_run(run: &FriendCollabRun) -> bool {
    run.idempotency_key.starts_with(RUN_KEY_PREFIX)
}

/// Threads of consultations are not open to other collaborations.
pub(super) fn topic_is_reserved(topic: &str, run_key: &str) -> bool {
    topic.starts_with(TOPIC) && !run_key.starts_with(RUN_KEY_PREFIX)
}

/// Where the content of a card's revision is stored, next to its text.
pub(super) fn card_slot(text_slot: &str) -> String {
    format!("{text_slot}#card")
}

/// All that the log itself says about a card.
fn marker(c: &HubConsult) -> Value {
    json!({ META: { "consultId": c.consult_id, "stage": c.stage } })
}

/// The metadata that clients get for a card's revision, or `stored` when its content is erased.
pub(super) fn shown_metadata(slots: &HashMap<String, String>, text_slot: &str, stored: Option<Value>) -> Option<Value> {
    slots.get(&card_slot(text_slot)).and_then(|s| serde_json::from_str(s).ok()).or(stored)
}

/// What a message asked the Hub to do, with its first text. Repeating its id with something else is
/// a conflict, also after the message was edited.
pub(crate) fn intent_of(text: &str, picked: &[String]) -> String {
    let mut keys = picked.to_vec();
    keys.sort();
    sha256_hex(&json!([META, if picked.is_empty() { "command" } else { "picked" }, keys, text]).to_string())
}

pub(crate) fn not_for_the_bot() -> HubError {
    HubError::conflict(
        "HUB_CONSULT_MESSAGE",
        "This message was a consultation for the Hub and is not sent to the chat's bot",
    )
}

/// What is about to be sent, as opposed to what the user approved.
pub(super) struct Outgoing<'a> {
    pub target_route_key: &'a str,
    pub question: &'a str,
    pub attachment_ids: Vec<&'a str>,
    /// Excerpts and artifacts. A consultation never has any.
    pub extras: usize,
}
const TICKET_REASON: &str = "HUB_CONSULT_PROPOSAL";
const RESULT_UNKNOWN: &str = "CONSULT_RESULT_UNKNOWN";
/// Every consultation has its own thread, named after this and its id.
const TOPIC: &str = "hub-consult";
const MAX_TARGETS: usize = crate::delegation::HARD_MAX_PARALLEL_CONCURRENCY;
const MAX_QUESTION_CHARS: usize = 8_000;
const MAX_REPLY_CHARS: usize = 12_000;
const REFUSED: &str =
    "这条消息里有“不要问、不要外发”一类的限制。如果确实要咨询，请换个说法再发一次。";
pub(crate) const CONFLICT: &str =
    "已经选择了要咨询的 Bot，就不要再写 /ask 或 /compare。请去掉其中一种后再发送。";
pub(crate) const DM_ONLY: &str = "/ask 和 /compare 只能在你和 Bot 的私聊里使用，这条消息没有发送。";
const USAGE: &str =
    "请发送“/ask 名称：问题”咨询一个 Bot，或“/compare 名称1, 名称2：问题”同时咨询几个（最多 4 个）。";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Stage {
    AwaitingConfirmation,
    Running,
    Completed,
    /// Asked, but nobody answered.
    Failed,
    Declined,
    Expired,
    /// Refused before anything was sent. `reason` says why.
    NotSent,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Origin {
    Explicit,
    Proposal,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    pub route: BotRouteTuple,
    pub route_key: String,
    pub display_name: String,
    pub provider_id: String,
    pub account_alias: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Attachment {
    pub attachment_id: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubConsult {
    pub consult_id: String,
    pub stage: Stage,
    pub origin: Origin,
    /// The bot that suggested it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proposed_by: Option<String>,
    /// The bot of this chat. It decides whose friends may be asked; it does not ask them.
    pub chat_route: BotRouteTuple,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_message_id: Option<String>,
    pub requested_by: String,
    pub targets: Vec<Target>,
    pub question: String,
    #[serde(default)]
    pub attachments: Vec<Attachment>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at_ms: Option<i64>,
    /// Signature over everything above except `stage`. A confirmation has to repeat it, so it
    /// always applies to exactly the content that was on screen.
    #[serde(default)]
    pub binding: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// What the user asked for, or why it cannot be done as written.
pub(crate) type Request = Result<(Vec<Target>, String), String>;

pub(crate) struct NewConsult {
    pub origin: Origin,
    pub proposed_by: Option<String>,
    pub chat_route: BotRouteTuple,
    pub source_message_id: Option<String>,
    pub request: Request,
    pub attachments: Vec<Attachment>,
}

fn command(text: &str) -> Option<(&'static str, &str)> {
    ["/ask", "/compare"].into_iter().find_map(|name| {
        let head = text.get(..name.len())?;
        let rest = &text[name.len()..];
        let ends = !rest.starts_with(|c: char| c.is_alphanumeric() || matches!(c, '_' | '-' | '/'));
        (head.eq_ignore_ascii_case(name) && ends).then_some((name, rest))
    })
}

/// The message starts with a consultation command, whether or not it is complete. Only its very
/// beginning counts, so a command inside a quote or further down is ordinary text.
pub(crate) fn is_command(text: &str) -> bool {
    command(text.trim_start()).is_some()
}

fn short(text: &str, max: usize) -> String {
    let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.chars().count() <= max {
        return line;
    }
    line.chars().take(max - 1).chain(['…']).collect()
}

pub(crate) fn target_of(friend: &Value) -> Option<Target> {
    let text = |k: &str| friend[k].as_str().unwrap_or("").to_string();
    Some(Target {
        route: serde_json::from_value(friend["route"].clone()).ok()?,
        route_key: friend["routeKey"].as_str()?.to_string(),
        display_name: short(friend["displayName"].as_str().unwrap_or("Bot"), 40),
        provider_id: text("providerId"),
        account_alias: short(&text("accountAlias"), 40),
    })
}

/// Files are only forwarded when they belong to the very message that asks.
pub(crate) fn attachments_of(msg: &HubMessage) -> Vec<Attachment> {
    msg.attachments
        .iter()
        .map(|a| Attachment { attachment_id: a.attachment_id.clone(), name: short(&a.name, 80) })
        .collect()
}

/// Reads an explicit request. `picked` are routeKeys chosen in the composer; without them the text
/// has to be a complete command. Names must be exact, because nobody checks the choice again.
pub(crate) fn read_request(text: &str, picked: &[String], friends: &[Value]) -> Request {
    if refuses_friend_consultation(text, friend_names(friends)) {
        return Err(REFUSED.into());
    }
    if !picked.is_empty() && is_command(text) {
        return Err(CONFLICT.into());
    }
    let (names, question, wanted) = if !picked.is_empty() {
        (picked.to_vec(), text, 1..=MAX_TARGETS)
    } else {
        let text = text.trim_start();
        let (name, rest) = command(text).ok_or_else(|| USAGE.to_string())?;
        let colon = name_list_end(text, friends).ok_or_else(|| USAGE.to_string())?;
        let list = &rest[..colon - name.len()];
        let question = text[colon..].trim_start_matches([':', '：']);
        if name == "/ask" {
            (vec![list.trim().to_string()], question, 1..=1)
        } else {
            let names = list.split([',', '，', '、']).map(|n| n.trim().to_string()).collect();
            (names, question, 2..=MAX_TARGETS)
        }
    };
    let question = question.trim();
    // On its own the question may say more clearly that it is private.
    if refuses_friend_consultation(question, friend_names(friends)) {
        return Err(REFUSED.into());
    }
    if !question.contains(char::is_alphanumeric) || names.iter().any(|n| n.is_empty()) {
        return Err(USAGE.into());
    }
    if question.chars().count() > MAX_QUESTION_CHARS {
        return Err(format!("问题太长，最多 {MAX_QUESTION_CHARS} 个字。"));
    }
    let mut targets: Vec<Target> = Vec::new();
    for name in &names {
        // A picked bot is one routeKey, byte for byte. It is never read as a name.
        let found = if picked.is_empty() {
            exact_friend_matches(name, friends)
        } else {
            friends.iter().filter(|f| f["routeKey"].as_str() == Some(name)).collect()
        };
        let friend = match found[..] {
            [f] => f,
            [] => {
                let known: Vec<String> = friends
                    .iter()
                    .filter(|f| f["autoCollabCapable"] == true)
                    .take(8)
                    .map(|f| short(f["displayName"].as_str().unwrap_or("Bot"), 40))
                    .collect();
                let hint = if known.is_empty() {
                    "目前没有可以咨询的 Bot。".to_string()
                } else {
                    format!("现在可以咨询：{}。名称要写完整。", known.join("、"))
                };
                return Err(format!("没有找到可以咨询的“{}”。{hint}", short(name, 40)));
            }
            _ => {
                return Err(format!(
                    "有几个 Bot 都叫“{}”，请用输入框里的“咨询其他 Bot”选择具体的一个。",
                    short(name, 40)
                ))
            }
        };
        if friend["autoCollabCapable"] != true {
            let why = friend["autoCollabUnavailableReason"].as_str().unwrap_or("暂不支持代为咨询");
            return Err(format!(
                "不能咨询 {}：{why}",
                short(friend["displayName"].as_str().unwrap_or("Bot"), 40)
            ));
        }
        targets.extend(target_of(friend).filter(|t| targets.iter().all(|o| o.route_key != t.route_key)));
    }
    if targets.len() != names.len() || !wanted.contains(&targets.len()) {
        return Err(USAGE.into());
    }
    Ok((targets, question.to_string()))
}

fn names(consult: &HubConsult) -> String {
    consult.targets.iter().map(|t| t.display_name.as_str()).collect::<Vec<_>>().join("、")
}

impl HubConsult {
    /// The same content for clients that do not know the card.
    pub(crate) fn text(&self) -> String {
        let q = &self.question;
        let files = if self.attachments.is_empty() {
            String::new()
        } else {
            let list: Vec<&str> = self.attachments.iter().map(|a| a.name.as_str()).collect();
            format!("\n\n附件：{}", list.join("、"))
        };
        match self.stage {
            Stage::AwaitingConfirmation => format!(
                "{} 建议咨询 {}，还没有发送。\n\n问题：{q}{files}\n\n请在 BotArk 桌面端或网页端确认，确认后才会发送。",
                self.proposed_by.as_deref().unwrap_or("当前 Bot"),
                names(self),
            ),
            Stage::Running => format!("正在咨询 {}…\n\n问题：{q}{files}", names(self)),
            Stage::Declined => format!("已选择不发送，没有咨询 {}。", names(self)),
            Stage::Expired => format!("确认已过期，没有咨询 {}。", names(self)),
            Stage::NotSent => format!("没有咨询任何 Bot。{}", self.reason.as_deref().unwrap_or("")),
            Stage::Completed | Stage::Failed => format!(
                "咨询 {} 没有得到明确结果。{}",
                names(self),
                self.reason.as_deref().unwrap_or("")
            ),
        }
    }
}

pub(super) fn is_card(rec: &HubMessageRecord) -> bool {
    rec.author_id == AUTHOR_ID && rec.author_kind == "bot"
}

fn read_card(rec: &HubMessageRecord, slots: &HashMap<String, String>) -> Option<HubConsult> {
    if !is_card(rec) || rec.status != "active" {
        return None;
    }
    let meta: Value = serde_json::from_str(slots.get(&card_slot(&rec.current_content_slot_id))?).ok()?;
    serde_json::from_value(meta.get(META)?.clone()).ok()
}

/// The consultation of a card, also after its content was erased.
pub(super) fn consult_id_of(rec: &HubMessageRecord) -> Option<&str> {
    is_card(rec).then(|| rec.metadata.as_ref()?[META]["consultId"].as_str()).flatten()
}

/// Erases what was asked and answered in a consultation whose card is gone: runs, thread, memory and
/// result files. Ids, states and times stay for the audit and so that nothing is asked twice.
/// Slots and files are only listed in `left`: they go once this log is saved.
pub(super) fn erase_runs(
    log: &mut EventLogSnapshot,
    tenant: &str,
    consult_id: &str,
    now: i64,
    left: &mut PendingDelete,
) {
    let key = format!("{RUN_KEY_PREFIX}{consult_id}");
    let mut runs = HashSet::new();
    let mut threads = HashSet::new();
    for r in log.collab_runs.iter_mut().filter(|r| r.tenant_id == tenant && r.idempotency_key == key) {
        r.core_question.clear();
        r.reply_summary = None;
        r.error_message = None;
        r.unsupported_media_reason = None;
        r.forwarded_attachments.clear();
        r.output_artifacts.clear();
        if let Some(m) = log.collab_run_internals.get_mut(&r.run_id) {
            m.prompt_for_friend = None;
            m.excerpts.clear();
        }
        runs.insert(r.run_id.clone());
        threads.insert(r.collab_thread_id.clone());
    }
    for t in log.collab_threads.iter_mut().filter(|t| t.tenant_id == tenant && threads.contains(&t.collab_thread_id)) {
        t.collab_provider_session_id = None;
        log.collab_thread_memories.remove(&format!("{tenant}::{}", t.collab_thread_id));
        let backing = conv_composite_key(tenant, &t.backing_conversation_id);
        for m in log.messages_by_conversation.get_mut(&backing).into_iter().flatten() {
            for r in &m.revisions {
                left.slot_ids.push(r.content_slot_id.clone());
            }
            left.slot_ids.push(m.current_content_slot_id.clone());
            m.attachments.clear();
            m.status = "deleted".into();
            m.deleted_at_ms.get_or_insert(now);
        }
    }
    for a in log.attachments.iter_mut().filter(|a| {
        a.tenant_id == tenant && !is_shredded(a) && a.collab_run_id.as_ref().is_some_and(|id| runs.contains(id))
    }) {
        left.slot_ids.push(a.content_slot_id.clone());
        a.status = Some("shredded".into());
        a.name = "已删除".into();
        left.attachment_ids.push(a.attachment_id.clone());
    }
    for e in log.events.iter_mut().filter(|e| e.tenant_id == tenant) {
        let is = |k: &str| e.payload.get(k).and_then(Value::as_str);
        if is("runId").is_some_and(|id| runs.contains(id)) {
            e.payload.remove("unsupportedMediaReason");
        } else if is("attachmentId").is_some_and(|id| left.attachment_ids.iter().any(|f| f == id)) {
            e.payload.remove("name");
        }
    }
}

/// Whether anything that `erase_runs` erases is there.
fn has_content(log: &EventLogSnapshot, tenant: &str, consult_id: &str) -> bool {
    let key = format!("{RUN_KEY_PREFIX}{consult_id}");
    log.collab_runs.iter().filter(|r| r.tenant_id == tenant && r.idempotency_key == key).any(|r| {
        let thread = log
            .collab_threads
            .iter()
            .find(|t| t.tenant_id == tenant && t.collab_thread_id == r.collab_thread_id);
        !r.core_question.is_empty()
            || r.reply_summary.is_some()
            || r.error_message.is_some()
            || r.unsupported_media_reason.is_some()
            || !r.forwarded_attachments.is_empty()
            || !r.output_artifacts.is_empty()
            || log.attachments.iter().any(|a| !is_shredded(a) && a.collab_run_id.as_ref() == Some(&r.run_id))
            || thread.is_some_and(|t| {
                t.collab_provider_session_id.is_some()
                    || log.collab_thread_memories.contains_key(&format!("{tenant}::{}", t.collab_thread_id))
                    || log
                        .messages_by_conversation
                        .get(&conv_composite_key(tenant, &t.backing_conversation_id))
                        .is_some_and(|list| list.iter().any(|m| m.status != "deleted"))
            })
    })
}

/// What a deletion of this consultation is registered under: its card, or its own id when the
/// whole chat with the card is gone.
fn delete_id(log: &EventLogSnapshot, tenant: &str, consult_id: &str) -> String {
    log.messages_by_conversation
        .values()
        .flatten()
        .find(|m| m.tenant_id == tenant && consult_id_of(m) == Some(consult_id))
        .map_or_else(|| consult_id.to_string(), |m| m.message_id.clone())
}

/// The change of the log for `commit_deletion_locked` when the card itself is deleted already.
fn erase_late_content(log: &mut EventLogSnapshot, tenant: &str, consult_id: &str, now: i64) -> PendingDelete {
    let id = delete_id(log, tenant, consult_id);
    let mut left = PendingDelete { tenant_id: tenant.into(), id, ..Default::default() };
    erase_runs(log, tenant, consult_id, now, &mut left);
    left
}

pub(super) fn is_shredded(a: &HubAttachmentRecord) -> bool {
    a.status.as_deref() == Some("shredded")
}

/// True when the run was never accepted by the target.
fn definitely_not_accepted(run: &FriendCollabRun) -> bool {
    // The request message is stored before the upstream call or the desktop lease goes out.
    run.outbound_message_id.is_none()
        || (run.state == FriendCollabRunState::Failed
            && matches!(
                run.error_code.as_deref(),
                Some(
                    "UPSTREAM_HTTP_401"
                        | "UPSTREAM_HTTP_403"
                        | "UPSTREAM_HTTP_404"
                        | "UPSTREAM_HTTP_429"
                        | "CONNECTOR_NOT_ENROLLED"
                        | "PROVIDER_UNSUPPORTED_ATTACHMENT"
                        | "DISPATCH_NOT_SENT"
                )
            ))
}

fn failure_text(ex: &FriendDmExchangeRecord) -> &'static str {
    if ex.error_code.as_deref() == Some(RESULT_UNKNOWN) {
        return "请求可能已送达，但没有收到明确结果。Hub 不会自动重发。";
    }
    match ex.status.as_str() {
        "node_offline" => "执行设备离线，没有回复。",
        "timeout" => "等待回复超时。",
        "cancelled" => "已取消。",
        "revoked_cancelled" => "授权已撤销，没有回复。",
        _ => "没有完成这次咨询。",
    }
}

fn result_text(exchanges: &[FriendDmExchangeRecord], rejected: &[Value]) -> String {
    let mut parts: Vec<String> = exchanges
        .iter()
        .map(|ex| match ex.raw_response.as_deref().filter(|_| ex.status == "completed") {
            Some(reply) => {
                let cut: String = reply.chars().take(MAX_REPLY_CHARS).collect();
                let more = if cut.len() < reply.len() { "\n\n（回复较长，这里只显示前面的部分）" } else { "" };
                format!("**{} 的回复**（由 BotArk Hub 代为咨询）\n\n{cut}{more}", ex.target_display_name)
            }
            None => format!("**{}**：{}", ex.target_display_name, failure_text(ex)),
        })
        .collect();
    parts.extend(rejected.iter().map(|r| {
        format!("**{}**：没有发送请求。", r["target"].as_str().unwrap_or("目标 Bot"))
    }));
    parts.join("\n\n---\n\n")
}

/// A Hub that stopped while asking cannot know what arrived, so it says so and never asks again.
pub(super) fn reconcile_on_startup(
    log: &mut EventLogSnapshot,
    slots: &mut HashMap<String, String>,
    now: i64,
) -> usize {
    let mut count = 0;
    let mut events = Vec::new();
    for list in log.messages_by_conversation.values_mut() {
        for rec in list.iter_mut() {
            let Some(mut consult) = read_card(rec, slots).filter(|c| c.stage == Stage::Running) else { continue };
            consult.stage = Stage::Failed;
            consult.reason = Some(
                "咨询时 Hub 重启，结果未知。Hub 没有重新发送，需要时请再问一次。".to_string(),
            );
            let text = consult.text();
            let slot = format!("slot_msg_{}", generate_uuid_v7(now));
            rec.current_content_slot_id = slot.clone();
            rec.audit.content_sha256 = sha256_hex(&text);
            slots.insert(card_slot(&slot), json!({ META: consult }).to_string());
            slots.insert(slot, text);
            rec.metadata = Some(marker(&consult));
            rec.version += 1;
            rec.updated_at_ms = now;
            rec.revisions.push(MessageRevisionMeta {
                version: rec.version,
                content_slot_id: rec.current_content_slot_id.clone(),
                edited_by: AUTHOR_ID.into(),
                edited_at_ms: now,
                device_id: DEVICE_ID.into(),
            });
            count += 1;
            events.push(rec.clone());
        }
    }
    for rec in events {
        log.latest_log_seq += 1;
        let conv = log
            .conversations
            .iter_mut()
            .find(|c| c.tenant_id == rec.tenant_id && c.conversation_id == rec.conversation_id);
        let conversation_seq = conv.map_or(rec.seq, |c| {
            c.latest_seq += 1;
            c.latest_seq
        });
        log.events.push(HubEvent {
            event_id: format!("evt_{}", generate_uuid_v7(now)),
            tenant_id: rec.tenant_id.clone(),
            log_seq: log.latest_log_seq,
            conversation_id: rec.conversation_id.clone(),
            conversation_seq,
            event_type: "message.edited".into(),
            actor_id: AUTHOR_ID.into(),
            device_id: "hub-startup-recovery".into(),
            occurred_at_ms: now,
            idempotency_key: None,
            visibility: rec.visibility.clone(),
            content_slot_id: Some(rec.current_content_slot_id.clone()),
            payload: edit_payload(&rec),
        });
    }
    // The Hub stopped between the deletion of a card and the end of its consultation.
    let kept: HashSet<&str> = log
        .messages_by_conversation
        .values()
        .flatten()
        .filter(|m| m.status == "active")
        .filter_map(consult_id_of)
        .collect();
    let gone: HashSet<(String, String)> = log
        .collab_runs
        .iter()
        .filter_map(|r| Some((r.tenant_id.clone(), r.idempotency_key.strip_prefix(RUN_KEY_PREFIX)?)))
        .filter(|(tenant, id)| !kept.contains(id) && has_content(log, tenant, id))
        .map(|(tenant, id)| (tenant, id.to_string()))
        .collect();
    let erased = gone.len();
    for (tenant, id) in gone {
        let left = erase_late_content(log, &tenant, &id, now);
        log.pending_deletes.push(left);
    }
    count + erased
}

fn edit_payload(rec: &HubMessageRecord) -> serde_json::Map<String, Value> {
    let mut p = serde_json::Map::new();
    p.insert("messageId".into(), json!(rec.message_id));
    p.insert("previousVersion".into(), json!(rec.version - 1));
    p.insert("version".into(), json!(rec.version));
    p.insert("contentSha256".into(), json!(rec.audit.content_sha256));
    p.insert("metadata".into(), json!(rec.metadata));
    p
}

impl HubEngine {
    /// Hub secret, chat, owner, targets, question, attachments, ticket and deadline in one value.
    fn consult_binding(&self, inner: &HubInner, ctx: &RequestContext, conv: &str, c: &HubConsult) -> HubResult<String> {
        let unsigned = HubConsult {
            stage: Stage::Running,
            binding: String::new(),
            reason: None,
            ..c.clone()
        };
        let body = json!([META, ctx.tenant_id, ctx.account_id, conv, unsigned]).to_string();
        let key = inner.security_state.cursor_secret_base64_url.as_bytes();
        Ok(hex::encode(crate::crypto::hmac_sha256_bytes(key, body.as_bytes())?))
    }

    /// The private chat's bot, if it belongs to the caller. Nothing else can start a consultation.
    pub(crate) fn consult_chat_bot(&self, ctx: &RequestContext, conversation_id: &str) -> Option<BotRouteTuple> {
        let inner = self.inner.read().unwrap();
        let conv = inner.event_log.conversations.iter().find(|c| {
            c.tenant_id == ctx.tenant_id
                && c.conversation_id == conversation_id
                && c.account_id == ctx.account_id
                && c.kind == "dm"
        })?;
        Self::derive_primary_bot_route(conv).filter(|r| r.account_id == ctx.account_id)
    }

    /// The user's own bots that can be asked from this chat now. Bots that others share in a
    /// workspace are left out here and in `consult_targets_allowed_locked`.
    pub(crate) fn consult_friends(
        self: &Arc<Self>,
        delegation: &DelegationEngine,
        ctx: &RequestContext,
        chat_route: &BotRouteTuple,
    ) -> HubResult<Vec<Value>> {
        let found = delegation.discover_friends(self, ctx, chat_route, None, None, None, false, false)?;
        let mut friends = found["friends"].as_array().cloned().unwrap_or_default();
        friends.retain(|f| f["route"]["accountId"].as_str() == Some(ctx.account_id.as_str()));
        Ok(friends)
    }

    fn cards<'a>(
        inner: &'a HubInner,
        tenant: &str,
        conv: &str,
    ) -> impl Iterator<Item = (usize, HubConsult)> + 'a {
        inner
            .event_log
            .messages_by_conversation
            .get(&conv_composite_key(tenant, conv))
            .into_iter()
            .flat_map(|list| list.iter().enumerate().rev())
            .filter_map(|(i, m)| Some((i, read_card(m, &inner.content_slots.slots)?)))
    }

    /// The card of a message that the Hub already handled instead of the chat's bot.
    pub(crate) fn explicit_card_locked(
        inner: &HubInner,
        tenant: &str,
        conv: &str,
        source: &str,
    ) -> Option<HubMessage> {
        let (i, _) = Self::cards(inner, tenant, conv)
            .find(|(_, c)| c.origin == Origin::Explicit && c.source_message_id.as_deref() == Some(source))?;
        let rec = &inner.event_log.messages_by_conversation[&conv_composite_key(tenant, conv)][i];
        Some(Self::hydrate_message(inner, rec))
    }

    pub(crate) fn explicit_card(&self, ctx: &RequestContext, conv: &str, source: &str) -> Option<HubMessage> {
        Self::explicit_card_locked(&self.inner.read().unwrap(), &ctx.tenant_id, conv, source)
    }

    pub(crate) fn is_deleted_card_locked(inner: &HubInner, tenant: &str, conv: &str, id: &str) -> bool {
        inner
            .event_log
            .messages_by_conversation
            .get(&conv_composite_key(tenant, conv))
            .is_some_and(|list| list.iter().any(|m| m.message_id == id && is_card(m) && m.status != "active"))
    }

    /// The message was for the Hub, even if its card was deleted or never written.
    pub(crate) fn is_consult_request_locked(inner: &HubInner, tenant: &str, conv: &str, id: &str) -> bool {
        inner
            .event_log
            .messages_by_conversation
            .get(&conv_composite_key(tenant, conv))
            .is_some_and(|list| list.iter().any(|m| m.message_id == id && m.consult_intent.is_some()))
    }

    pub(crate) fn is_consult_request(&self, ctx: &RequestContext, conv: &str, id: &str) -> bool {
        Self::is_consult_request_locked(&self.inner.read().unwrap(), &ctx.tenant_id, conv, id)
    }

    fn own_message_locked(inner: &HubInner, ctx: &RequestContext, conv: &str, id: &str) -> bool {
        inner
            .event_log
            .messages_by_conversation
            .get(&conv_composite_key(&ctx.tenant_id, conv))
            .and_then(|list| list.iter().find(|m| m.message_id == id))
            .is_some_and(|m| m.status == "active" && m.author_kind != "bot" && m.author_id == ctx.actor_id)
    }

    /// Who may start or confirm: the human owner of the chat, on a device that is still valid.
    fn consult_actor_locked(inner: &HubInner, ctx: &RequestContext, conv: &str) -> HubResult<()> {
        if ctx.actor_id.starts_with("bot:") || ctx.actor_id.starts_with("service:") {
            return Err(HubError::forbidden("Only a signed-in person can start a consultation"));
        }
        Self::ensure_device_active_locked(inner, &ctx.tenant_id, &ctx.device_id, false)?;
        let (c, p) = Self::require_active_participant(inner, &ctx.tenant_id, conv, &ctx.actor_id, &ctx.account_id)?;
        if c.kind != "dm" || p.kind == "bot" || p.role == "observer" || p.muted == Some(true) {
            return Err(HubError::forbidden("Consultations need an active person in a private chat"));
        }
        Ok(())
    }

    fn consult_targets_allowed_locked(&self, inner: &HubInner, ctx: &RequestContext, c: &HubConsult) -> Result<(), String> {
        for t in &c.targets {
            if t.route.account_id != ctx.account_id {
                return Err(format!("{} 属于其他账号，不能代为咨询。", t.display_name));
            }
            self.evaluate_collab_permission_with_channel_locked(
                inner, ctx, &c.chat_route, &t.route, Some(AUTHOR_NAME), false,
            )
            .map_err(|_| format!("现在不能咨询 {}，它可能已停用或撤权。", t.display_name))?;
        }
        Ok(())
    }

    /// Puts the card into the chat. The returned state is `Some` only when it has to be run now.
    /// Repeating the same explicit message returns its first card and never runs it again.
    pub(crate) fn begin_consult(
        &self,
        ctx: &RequestContext,
        conv: &str,
        new: NewConsult,
    ) -> HubResult<(HubMessage, Option<HubConsult>)> {
        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        self.reconcile_pending_compensation_locked(&mut inner)?;
        Self::consult_actor_locked(&inner, ctx, conv)?;
        if let (Origin::Explicit, Some(id)) = (new.origin, new.source_message_id.as_deref()) {
            if let Some(card) = Self::explicit_card_locked(&inner, &ctx.tenant_id, conv, id) {
                return Ok((card, None));
            }
            let deleted = inner
                .event_log
                .messages_by_conversation
                .get(&conv_composite_key(&ctx.tenant_id, conv))
                .is_some_and(|l| l.iter().any(|m| is_card(m) && m.reply_to_message_id.as_deref() == Some(id)));
            if deleted {
                return Err(HubError::conflict("CONSULT_DELETED", "This consultation was already handled and deleted"));
            }
        }
        // A run needs the user's own message behind it. A suggestion may lack one, never a wrong one.
        let source_message_id =
            new.source_message_id.filter(|id| Self::own_message_locked(&inner, ctx, conv, id));
        let (targets, question, mut reason) = match new.request {
            Ok((t, q)) => (t, q, None),
            Err(why) => (Vec::new(), String::new(), Some(why)),
        };
        let mut consult = HubConsult {
            consult_id: format!("hcs_{}", generate_uuid_v7(now)),
            stage: Stage::Running,
            origin: new.origin,
            proposed_by: new.proposed_by.map(|n| short(&n, 40)),
            chat_route: new.chat_route,
            source_message_id,
            requested_by: ctx.actor_id.clone(),
            targets,
            question,
            attachments: new.attachments,
            approval_id: None,
            expires_at_ms: None,
            binding: String::new(),
            reason: None,
        };
        if reason.is_none() && assert_no_secrets(&consult.question, None).is_err() {
            reason = Some("问题里有疑似密钥或口令的内容。".into());
        }
        if reason.is_none() {
            reason = self.consult_targets_allowed_locked(&inner, ctx, &consult).err();
        }
        if let Some(why) = reason {
            consult.stage = Stage::NotSent;
            consult.question = String::new();
            consult.attachments.clear();
            consult.reason = Some(redact_secrets_in_text(&why).0);
            return Ok((self.append_card_locked(&mut inner, ctx, conv, &consult, now)?, None));
        }
        if consult.origin == Origin::Explicit {
            consult.binding = self.consult_binding(&inner, ctx, conv, &consult)?;
            let card = self.append_card_locked(&mut inner, ctx, conv, &consult, now)?;
            return Ok((card, Some(consult)));
        }

        // A retried turn asks again, and its older suggestion must not stay open beside the new one.
        let older: Vec<(usize, HubConsult)> = Self::cards(&inner, &ctx.tenant_id, conv)
            .filter(|(_, c)| {
                c.stage == Stage::AwaitingConfirmation
                    && consult.source_message_id.is_some()
                    && c.source_message_id == consult.source_message_id
            })
            .collect();
        for (at, mut c) in older {
            c.stage = Stage::Expired;
            self.save_card_locked(&mut inner, ctx, conv, at, &c, c.text(), None, now)?;
        }
        let approval_id = format!("appr_{}", generate_uuid_v7(now));
        consult.stage = Stage::AwaitingConfirmation;
        consult.approval_id = Some(approval_id.clone());
        consult.expires_at_ms = Some(now + DEFAULT_APPROVAL_TTL_MS);
        consult.binding = self.consult_binding(&inner, ctx, conv, &consult)?;
        inner.security_state.delegation_approvals.push(PersistedDelegationApproval {
            approval_id: approval_id.clone(),
            tenant_id: ctx.tenant_id.clone(),
            account_id: ctx.account_id.clone(),
            requested_by_actor_id: ctx.actor_id.clone(),
            source_conversation_id: conv.to_string(),
            target_route_key: consult.targets.iter().map(|t| t.route_key.as_str()).collect::<Vec<_>>().join(","),
            caller_route_key: Some(consult.chat_route.route_key()),
            instruction_hash: consult.binding.clone(),
            reasons: vec![TICKET_REASON.to_string()],
            status: "pending".into(),
            created_at_ms: now,
            expires_at_ms: now + DEFAULT_APPROVAL_TTL_MS,
            decided_at_ms: None,
            decided_by_actor_id: None,
            consumed_at_ms: None,
        });
        let saved = self
            .persist_security_state(&mut inner)
            .and_then(|_| self.append_card_locked(&mut inner, ctx, conv, &consult, now));
        if saved.is_err() {
            inner.security_state.delegation_approvals.retain(|t| t.approval_id != approval_id);
            let _ = self.persist_security_state(&mut inner);
        }
        Ok((saved?, None))
    }

    /// The user's answer to a card. `None` when the ticket does not belong to a consultation.
    ///
    /// Everything is checked and changed under one lock: the ticket is used up in the same step that
    /// allows the send, so a second click, another device or a replay finds it already decided.
    pub(crate) fn decide_consult(
        &self,
        ctx: &RequestContext,
        approval_id: &str,
        decision: &str,
        shown_binding: Option<&str>,
    ) -> HubResult<Option<(PersistedDelegationApproval, HubMessage, Option<HubConsult>)>> {
        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        let Some(idx) = inner.security_state.delegation_approvals.iter().position(|t| {
            t.tenant_id == ctx.tenant_id
                && t.approval_id == approval_id
                && t.reasons.iter().any(|r| r == TICKET_REASON)
        }) else {
            return Ok(None);
        };
        let old = inner.security_state.delegation_approvals[idx].clone();
        let conv = old.source_conversation_id.clone();
        // Another account learns nothing, not even that the ticket exists.
        if old.account_id != ctx.account_id || old.requested_by_actor_id != ctx.actor_id {
            return Err(HubError::not_found("Approval ticket not found"));
        }
        if !matches!(decision, "approved" | "rejected") {
            return Err(HubError::invalid_input("decision must be \"approved\" or \"rejected\""));
        }
        Self::consult_actor_locked(&inner, ctx, &conv)?;
        if old.status != "pending" {
            return Err(HubError::conflict("CONFLICT", format!("Approval ticket is already {}", old.status)));
        }
        let (at, mut consult) = Self::cards(&inner, &ctx.tenant_id, &conv)
            .find(|(_, c)| c.approval_id.as_deref() == Some(approval_id) && c.stage == Stage::AwaitingConfirmation)
            .ok_or_else(|| HubError::conflict("CONFLICT", "This suggestion is no longer open"))?;
        if decision == "approved" && shown_binding != Some(old.instruction_hash.as_str()) {
            return Err(HubError::conflict(
                "CONSULT_CONTENT_CHANGED",
                "The confirmation does not match the content of this suggestion",
            ));
        }
        let intact = consult.binding == old.instruction_hash
            && self.consult_binding(&inner, ctx, &conv, &consult)? == old.instruction_hash;
        let (status, stage, reason) = if old.expires_at_ms <= now {
            ("rejected", Stage::Expired, None)
        } else if decision == "rejected" {
            ("rejected", Stage::Declined, None)
        } else if !intact {
            ("rejected", Stage::NotSent, Some("建议的内容已改变。".to_string()))
        } else {
            match self.consult_targets_allowed_locked(&inner, ctx, &consult) {
                Ok(()) => ("consumed", Stage::Running, None),
                Err(why) => ("rejected", Stage::NotSent, Some(why)),
            }
        };
        let approved = stage == Stage::Running;
        let ticket = {
            let t = &mut inner.security_state.delegation_approvals[idx];
            t.status = status.to_string();
            t.decided_at_ms = Some(now);
            t.decided_by_actor_id = Some(ctx.actor_id.clone());
            t.consumed_at_ms = approved.then_some(now);
            t.clone()
        };
        let action = if approved { "allow" } else { "deny" };
        Self::push_audit(
            &mut inner,
            if approved { "acl.allowed" } else { "acl.denied" },
            action,
            Some(&ctx.tenant_id),
            Some(&ctx.actor_id),
            Some(&ctx.device_id),
            Some(&conv),
            Some("consult"),
            Some(approval_id),
            Some(if approved { "APPROVAL_GRANTED" } else { "APPROVAL_REJECTED" }),
        );
        consult.stage = stage;
        consult.reason = reason;
        let text = consult.text();
        // Used up on disk first: after a crash in between, nothing can be sent with it any more.
        let saved = self
            .persist_security_state(&mut inner)
            .and_then(|_| self.save_card_locked(&mut inner, ctx, &conv, at, &consult, text, None, now));
        match saved {
            Ok(card) => Ok(Some((ticket, card, approved.then_some(consult)))),
            Err(e) => {
                inner.security_state.delegation_approvals[idx] = old;
                let _ = self.persist_security_state(&mut inner);
                Err(e)
            }
        }
    }

    /// The last check, under the same lock that creates a run or hands it to its target. Runs that
    /// do not belong to a consultation are not concerned.
    pub(super) fn consult_may_send_locked(
        &self,
        inner: &HubInner,
        ctx: &RequestContext,
        conv: &str,
        run_key: &str,
        out: Outgoing<'_>,
    ) -> bool {
        let Some(id) = run_key.strip_prefix(RUN_KEY_PREFIX) else { return true };
        let Some((_, c)) = Self::cards(inner, &ctx.tenant_id, conv).find(|(_, c)| c.consult_id == id) else {
            return false;
        };
        let source_ok = c
            .source_message_id
            .as_deref()
            .is_none_or(|id| Self::own_message_locked(inner, ctx, conv, id));
        // An explicit request needs the user's own message, a suggestion its used-up ticket.
        let authorised = match (c.origin, &c.approval_id) {
            (Origin::Explicit, _) => c.source_message_id.is_some(),
            (Origin::Proposal, Some(a)) => inner.security_state.delegation_approvals.iter().any(|t| {
                t.approval_id == *a && t.status == "consumed" && t.instruction_hash == c.binding
            }),
            (Origin::Proposal, None) => false,
        };
        c.stage == Stage::Running
            && c.requested_by == ctx.actor_id
            && source_ok
            && authorised
            && c.question == out.question
            && c.targets.iter().any(|t| t.route_key == out.target_route_key)
            && out.extras == 0
            && out.attachment_ids.len() == c.attachments.len()
            && c.attachments.iter().all(|a| out.attachment_ids.contains(&a.attachment_id.as_str()))
            && Self::consult_actor_locked(inner, ctx, conv).is_ok()
            && self.consult_binding(inner, ctx, conv, &c).is_ok_and(|b| safe_equal_str(&b, &c.binding))
    }

    fn append_card_locked(
        &self,
        inner: &mut HubInner,
        ctx: &RequestContext,
        conv: &str,
        consult: &HubConsult,
        now: i64,
    ) -> HubResult<HubMessage> {
        let mut undo = relay::RelayUndo::begin(inner);
        undo.conversation(inner, &ctx.tenant_id, conv);
        let author = InternalBotAuthor {
            author_id: AUTHOR_ID.into(),
            author_display_name: AUTHOR_NAME.into(),
            author_route: consult.chat_route.clone(),
        };
        let text = consult.text();
        let metadata = marker(consult);
        let (id, seq) = Self::append_internal_backing_bot_message_locked(
            inner, &ctx.tenant_id, conv, &author, &text, consult.source_message_id.clone(), metadata.clone(), now,
        );
        let mut payload = serde_json::Map::new();
        payload.insert("messageId".into(), json!(id));
        if let Some(source) = &consult.source_message_id {
            payload.insert("replyToMessageId".into(), json!(source));
        }
        payload.insert("authorId".into(), json!(AUTHOR_ID));
        payload.insert("authorKind".into(), json!("bot"));
        payload.insert("authorDisplayName".into(), json!(AUTHOR_NAME));
        payload.insert("version".into(), json!(1));
        payload.insert("contentSha256".into(), json!(sha256_hex(&text)));
        payload.insert("metadata".into(), metadata);
        let key = conv_composite_key(&ctx.tenant_id, conv);
        let at = inner.event_log.messages_by_conversation[&key].len() - 1;
        let slot = inner.event_log.messages_by_conversation[&key][at].current_content_slot_id.clone();
        inner.content_slots.slots.insert(card_slot(&slot), json!({ META: consult }).to_string());
        let event = Self::append_event_locked(
            inner, &ctx.tenant_id, conv, seq, "message.created", AUTHOR_ID, DEVICE_ID, now, None,
            MessageVisibility::All, Some(slot), payload,
        );
        let rec = &mut inner.event_log.messages_by_conversation.get_mut(&key).unwrap()[at];
        // The Hub speaks here, not the bot of this chat.
        rec.author_route = None;
        rec.author_device_id = DEVICE_ID.into();
        rec.audit.created_event_id = event.event_id.clone();
        rec.audit.last_event_id = event.event_id.clone();
        rec.audit.created_by = ctx.actor_id.clone();
        rec.audit.created_device_id = ctx.device_id.clone();
        let rec = rec.clone();
        self.commit_relay_locked(inner, undo, &[event])?;
        Ok(Self::hydrate_message(inner, &rec))
    }

    /// Updates a card in place. A failed save leaves everything as it was.
    #[allow(clippy::too_many_arguments)]
    fn save_card_locked(
        &self,
        inner: &mut HubInner,
        ctx: &RequestContext,
        conv: &str,
        at: usize,
        consult: &HubConsult,
        text: String,
        summary: Option<(Value, Vec<String>)>,
        now: i64,
    ) -> HubResult<HubMessage> {
        let key = conv_composite_key(&ctx.tenant_id, conv);
        let mut undo = relay::RelayUndo::begin(inner);
        undo.conversation(inner, &ctx.tenant_id, conv);
        let old = inner.event_log.messages_by_conversation[&key][at].clone();
        let mut rec = old.clone();
        let mut metadata = json!({ META: consult });
        let mut bound = Vec::new();
        if let Some((summary, files)) = summary {
            metadata["autonomousFriendCollaboration"] = summary;
            for id in files {
                let found = inner.event_log.attachments.iter_mut().enumerate().find(|(_, a)| {
                    a.attachment_id == id
                        && a.tenant_id == ctx.tenant_id
                        && a.conversation_id == conv
                        && a.collab_run_id.is_some()
                        && a.parent_message_id.is_empty()
                });
                if let Some((i, a)) = found {
                    a.parent_message_id = rec.message_id.clone();
                    rec.attachments.push(HubAttachmentSummary::from(&*a));
                    bound.push(i);
                }
            }
        }
        let slot = format!("slot_msg_{}", generate_uuid_v7(now));
        inner.content_slots.slots.insert(slot.clone(), text.clone());
        inner.content_slots.slots.insert(card_slot(&slot), metadata.to_string());
        rec.current_content_slot_id = slot.clone();
        rec.version += 1;
        rec.updated_at_ms = now;
        rec.metadata = Some(marker(consult));
        rec.audit.content_sha256 = sha256_hex(&text);
        rec.revisions.push(MessageRevisionMeta {
            version: rec.version,
            content_slot_id: slot.clone(),
            edited_by: AUTHOR_ID.into(),
            edited_at_ms: now,
            device_id: DEVICE_ID.into(),
        });
        let seq = {
            let c = inner
                .event_log
                .conversations
                .iter_mut()
                .find(|c| c.tenant_id == ctx.tenant_id && c.conversation_id == conv)
                .ok_or_else(|| HubError::not_found("Conversation not found"))?;
            c.latest_seq += 1;
            c.updated_at_ms = now;
            c.latest_seq
        };
        let event = Self::append_event_locked(
            inner, &ctx.tenant_id, conv, seq, "message.edited", AUTHOR_ID, DEVICE_ID, now, None,
            rec.visibility.clone(), Some(slot.clone()), edit_payload(&rec),
        );
        rec.audit.last_event_id = event.event_id.clone();
        inner.event_log.messages_by_conversation.get_mut(&key).unwrap()[at] = rec.clone();
        if let Err(e) = self.commit_relay_locked(inner, undo, &[event]) {
            inner.event_log.messages_by_conversation.get_mut(&key).unwrap()[at] = old;
            inner.content_slots.slots.remove(&slot);
            inner.content_slots.slots.remove(&card_slot(&slot));
            for i in bound {
                inner.event_log.attachments[i].parent_message_id.clear();
            }
            return Err(e);
        }
        Ok(Self::hydrate_message(inner, &rec))
    }

    /// Runs a consultation that the user just asked for or confirmed, in the background.
    pub(crate) fn spawn_consult(
        self: &Arc<Self>,
        delegation: &Arc<DelegationEngine>,
        ctx: &RequestContext,
        conv: &str,
        consult: HubConsult,
    ) {
        let (hub, delegation, ctx, conv) = (Arc::clone(self), Arc::clone(delegation), ctx.clone(), conv.to_string());
        tokio::spawn(async move {
            let (h, x, c, k) = (Arc::clone(&hub), ctx.clone(), conv.clone(), consult.clone());
            // On its own task, so that even a panic ends in a card that says what happened.
            let error = tokio::spawn(async move { ask_all(&h, &delegation, &x, &c, &k).await })
                .await
                .unwrap_or_else(|_| Some(HubError::internal("Consultation stopped unexpectedly")));
            // An unsaved result would leave the card running forever.
            let mut wait = Duration::from_millis(200);
            while let Err(e) = hub.finish_consult(&ctx, &conv, &consult, error.as_ref()) {
                tracing::error!(code = %e.code, "failed to save a consultation result");
                tokio::time::sleep(wait).await;
                wait = (wait * 2).min(Duration::from_secs(5));
            }
        });
    }

    fn consult_run_list(&self, ctx: &RequestContext, conv: &str, consult: &HubConsult) -> Vec<FriendCollabRun> {
        let key = format!("{RUN_KEY_PREFIX}{}", consult.consult_id);
        let inner = self.inner.read().unwrap();
        let mine = |r: &&FriendCollabRun| {
            r.tenant_id == ctx.tenant_id && r.source_conversation_id == conv && r.idempotency_key == key
        };
        inner.event_log.collab_runs.iter().filter(mine).cloned().collect()
    }

    /// The stored runs, not the return value of the call, say what happened to each target.
    fn finish_consult(
        &self,
        ctx: &RequestContext,
        conv: &str,
        consult: &HubConsult,
        error: Option<&HubError>,
    ) -> HubResult<()> {
        let mut runs = self.consult_run_list(ctx, conv, consult);
        // An executor that is gone without a result, for example after a failed save.
        for run in runs.iter_mut().filter(|r| r.state.is_active()) {
            if let Some(closed) = self.transition_collab_run_state(
                &ctx.tenant_id, &run.run_id, DEVICE_ID, FriendCollabRunState::Failed, "咨询执行中断",
                Some("HUB_ORCHESTRATION_FAILED".to_string()), None, Some(false), None, None, None,
            )? {
                *run = closed;
            }
        }
        let mut exchanges = Vec::new();
        let mut rejected = Vec::new();
        for t in &consult.targets {
            match runs.iter().find(|r| r.target_route_key == t.route_key) {
                Some(run) => exchanges.push(self.consult_exchange(run)),
                None => rejected.push(json!({
                    "target": t.display_name,
                    "targetAccountAlias": t.account_alias,
                    "statusCode": error.map_or(502, |e| e.status.as_u16()),
                    "errorCode": error.map_or("CONSULT_NOT_SENT", |e| e.code.as_str()),
                })),
            }
        }
        let answered: Vec<&str> = exchanges
            .iter()
            .filter(|e| e.status == "completed")
            .map(|e| e.target_display_name.as_str())
            .collect();
        let files: Vec<String> = exchanges
            .iter()
            .flat_map(|e| e.output_artifacts.iter().filter_map(|a| a.attachment_id.clone()))
            .collect();
        let summary = json!({
            "orchestratedBy": "botark_hub",
            "nativeMcpToolCall": false,
            "triggerMode": match consult.origin {
                Origin::Explicit => "user_command",
                Origin::Proposal => "user_confirmed",
            },
            "attributionLabel": (!answered.is_empty())
                .then(|| format!("由 BotArk Hub 代为咨询 · 来源：{}", answered.join("、"))),
            "friendDmExchanges": exchanges,
            "rejectedTargets": rejected,
        });
        let mut done = consult.clone();
        done.stage = if answered.is_empty() { Stage::Failed } else { Stage::Completed };
        let text = redact_secrets_in_text(&result_text(&exchanges, &rejected)).0;
        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        let card = Self::cards(&inner, &ctx.tenant_id, conv).find(|(_, c)| c.consult_id == consult.consult_id);
        let at = match card {
            Some((at, c)) if c.stage == Stage::Running => at,
            Some(_) => return Ok(()),
            // Deleted by the user meanwhile, so an answer that still came in goes as well.
            None => return self.erase_consult_locked(&mut inner, &ctx.tenant_id, &consult.consult_id),
        };
        self.save_card_locked(&mut inner, ctx, conv, at, &done, text, Some((summary, files)), now)?;
        Ok(())
    }

    /// Fails while anything of this consultation is left. Its card is deleted already.
    pub(super) fn erase_consult_locked(&self, inner: &mut HubInner, tenant: &str, consult_id: &str) -> HubResult<()> {
        if has_content(&inner.event_log, tenant, consult_id) {
            self.commit_deletion_locked(inner, |log| (erase_late_content(log, tenant, consult_id, now_ms()), None))?;
        }
        let id = delete_id(&inner.event_log, tenant, consult_id);
        self.finish_deletes_locked(inner, tenant, &id)
    }

    /// Every answer of a turn passes here last, whether or not the turn has a stored answer.
    pub(crate) fn clean_answer(&self, tenant: &str, conv: &str, message_id: &str, payload: &mut Value) {
        let inner = self.inner.read().unwrap();
        if Self::is_deleted_card_locked(&inner, tenant, conv, message_id) {
            erase_answer_payload(payload);
        }
    }

    fn consult_exchange(&self, run: &FriendCollabRun) -> FriendDmExchangeRecord {
        let completed = run.state == FriendCollabRunState::Completed;
        let unknown = !completed && !definitely_not_accepted(run);
        let inner = self.inner.read().unwrap();
        let backing = inner
            .event_log
            .collab_threads
            .iter()
            .find(|t| t.tenant_id == run.tenant_id && t.collab_thread_id == run.collab_thread_id)
            .map(|t| t.backing_conversation_id.clone());
        let full_reply = backing.as_deref().and_then(|cid| {
            let rec = inner
                .event_log
                .messages_by_conversation
                .get(&conv_composite_key(&run.tenant_id, cid))?
                .iter()
                .find(|m| {
                    Some(m.message_id.as_str()) == run.inbound_message_id.as_deref()
                        && m.status == "active"
                })?;
            Some(Self::hydrate_message(&inner, rec).text)
        });
        FriendDmExchangeRecord {
            task_id: run.run_id.clone(),
            target_route: run.target_route.clone(),
            target_route_key: run.target_route_key.clone(),
            target_display_name: run.target_display_name.clone(),
            target_account_alias: run.target_account_alias.clone().unwrap_or_default(),
            friend_dm_conversation_id: backing,
            collab_thread_id: Some(run.collab_thread_id.clone()),
            collab_run_id: Some(run.run_id.clone()),
            topic_key: Some(run.topic_key.clone()),
            turn_index: Some(run.turn_index),
            deduplicated: Some(false),
            outbound_message_id: run.outbound_message_id.clone(),
            inbound_message_id: run.inbound_message_id.clone(),
            status: run.state.as_str().to_string(),
            status_code: Some(match run.state {
                FriendCollabRunState::Completed | FriendCollabRunState::Cancelled => 200,
                FriendCollabRunState::NodeOffline => 503,
                FriendCollabRunState::Timeout => 504,
                FriendCollabRunState::RevokedCancelled => 403,
                _ => 502,
            }),
            error_code: if unknown { Some(RESULT_UNKNOWN.to_string()) } else { run.error_code.clone() },
            raw_response: full_reply
                .or_else(|| run.reply_summary.clone())
                .filter(|_| completed)
                .map(|t| redact_secrets_in_text(&t).0),
            forwarded_attachment_count: run.forwarded_attachment_count,
            forwarded_attachments: run.forwarded_attachments.clone(),
            output_artifact_count: run.output_artifact_count,
            output_artifacts: run.output_artifacts.clone(),
            media_delivery_status: run.media_delivery_status,
            unsupported_media_reason: run.unsupported_media_reason.clone(),
        }
    }
}

/// Asks every target and waits for all of them. Returns why some may not have been asked.
async fn ask_all(
    hub: &Arc<HubEngine>,
    delegation: &Arc<DelegationEngine>,
    ctx: &RequestContext,
    conv: &str,
    consult: &HubConsult,
) -> Option<HubError> {
    // First come, first served, so that a burst waits instead of failing.
    let slots = {
        let mut all = hub.consult_slots.lock().unwrap();
        // Permits and waiters hold their semaphore, so an unshared one is idle.
        all.retain(|_, s| Arc::strong_count(s) > 1);
        Arc::clone(
            all.entry(ctx.tenant_id.clone())
                .or_insert_with(|| Arc::new(tokio::sync::Semaphore::new(MAX_TARGETS))),
        )
    };
    let _slots = slots.acquire_many_owned(consult.targets.len() as u32).await.ok();
    let key = format!("{RUN_KEY_PREFIX}{}", consult.consult_id);
    let files: Vec<String> = consult.attachments.iter().map(|a| a.attachment_id.clone()).collect();
    let input = AutonomousFriendDmInput {
        source_conversation_id: conv.to_string(),
        source_message_id: consult.source_message_id.clone(),
        caller_route: consult.chat_route.clone(),
        // The friend, and the record of what it was asked, name the Hub and not the chat's bot.
        caller_display_name: Some(AUTHOR_NAME.to_string()),
        user_prompt: consult.question.clone(),
        explicit_target_routes: Some(consult.targets.iter().map(|t| t.route.clone()).collect()),
        pinned_target_keys: Some(consult.targets.iter().map(|t| (t.route_key.clone(), key.clone())).collect()),
        trace: None,
        default_timeout_ms: None,
        max_retries: None,
        post_raw_batch_summary_message: Some(false),
        trigger_mode_override: Some(TOPIC.to_string()),
        topic_key: Some(format!("{TOPIC}:{}", consult.consult_id)),
        topic_label: None,
        idempotency_key: None,
        correlation_id: Some(format!("corr_{}", consult.consult_id)),
        excerpts: None,
        authorized_excerpt_ids: None,
        authorized_artifact_ids: None,
        authorized_attachment_ids: (!files.is_empty()).then_some(files),
        isolated_run: Some(false),
        includes_full_history: Some(false),
        async_mode: Some(false),
        conversation_kind: Some("dm".to_string()),
    };
    let error = delegation.execute_autonomous_friend_dm_turn(hub, ctx, input).await.err();
    // An early error returns while other targets are still being asked.
    while hub.consult_run_list(ctx, conv, consult).iter().any(|r| {
        r.state.is_active() && hub.collab_cancel_tokens.read().unwrap().contains_key(&r.run_id)
    }) {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    error
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bot(name: &str, provider: &str, id: &str) -> Value {
        json!({
            "displayName": name, "providerId": provider, "accountAlias": "a", "autoCollabCapable": provider != "dot",
            "routeKey": format!("h::{provider}::a::{id}"),
            "route": {"hubId":"h","providerId":provider,"accountId":"a","botId":id}
        })
    }

    fn friends() -> Vec<Value> {
        vec![bot("Gemini Main", "gemini", "g1"), bot("术语库", "qwen", "q1"), bot("小青", "meta-muse", "m1"), bot("Dot", "dot", "d1")]
    }

    fn read(text: &str, picked: &[&str], list: &[Value]) -> Option<(Vec<String>, String)> {
        let picked: Vec<String> = picked.iter().map(|p| p.to_string()).collect();
        let (t, q) = read_request(text, &picked, list).ok()?;
        Some((t.into_iter().map(|t| t.route.bot_id).collect(), q))
    }

    #[test]
    fn a_command_is_the_very_beginning_of_a_message() {
        for text in ["/ask", "/ASK Gemini Main：1", "  /compare a, b: x", "/ask：1", "/ask@Gemini Main：1"] {
            assert!(is_command(text), "{text}");
        }
        for text in ["", "/asking a: b", "/ask-me", "/ask/x", "/compared", "请 /ask Gemini Main：1", "> /ask Gemini Main：1", "“/ask Gemini Main：1”", "/问", "ask Gemini Main: 1"] {
            assert!(!is_command(text), "{text}");
        }
    }

    #[test]
    fn a_complete_command_names_exact_bots_and_one_question() {
        let f = friends();
        let is = |text: &str, ids: &[&str], q: &str| {
            let ids = ids.iter().map(|i| i.to_string()).collect();
            assert_eq!(read(text, &[], &f), Some((ids, q.to_string())), "{text}");
        };
        is("/ask Gemini Main：1+1", &["g1"], "1+1");
        is("/ask @gemini main: 小青和 Dot：哪个好？", &["g1"], "小青和 Dot：哪个好？");
        is("  /Ask h::qwen::a::q1：第一行\n第二行 ", &["q1"], "第一行\n第二行");
        is("/compare Gemini Main, 术语库：浏览器私密模式是什么", &["g1", "q1"], "浏览器私密模式是什么");
        is("/compare Gemini Main、术语库，小青: x", &["g1", "q1", "m1"], "x");
        for text in [
            "/ask", "/ask Gemini Main", "/ask Gemini Main 1+1", "/ask：1+1", "/ask Gemini Main：", "/ask Gemini Main：？",
            // Not exact: part of a name, a provider, a list, a longer phrase, an unknown or unusable bot.
            "/ask Main：1", "/ask gemini：1", "/ask Gemini Main, 术语库：1", "/ask 一下 Gemini Main：1", "/ask 没有的：1", "/ask Dot：1",
            "/compare Gemini Main：1", "/compare Gemini Main, Gemini Main：1", "/compare Gemini Main, h::gemini::a::g1：1",
            "/compare Gemini Main 术语库：1", "/compare Gemini Main 或 术语库：1", "/compare Gemini Main, 没有的：1", "/compare Gemini Main,：1",
            // A limit anywhere in the message wins.
            "/ask Gemini Main：1+1，不要问其他模型", "/compare Gemini Main, 术语库：1，但不要让它们知道",
        ] {
            assert_eq!(read(text, &[], &f), None, "{text}");
        }
        let five: Vec<Value> = (1..=5).map(|i| bot(&format!("助理{i}号"), "gemini", &format!("b{i}"))).collect();
        assert_eq!(read("/compare b1, b2, b3, b4：x", &[], &five).unwrap().0.len(), 4);
        assert_eq!(read("/compare b1, b2, b3, b4, b5：x", &[], &five), None);
        assert_eq!(read(&format!("/ask b1：{}", "长".repeat(MAX_QUESTION_CHARS + 1)), &[], &five), None);
    }

    /// Nobody checks an explicit choice again, so one name for two bots is no choice.
    #[test]
    fn a_name_that_fits_two_bots_is_refused() {
        let twins = [bot("小吉", "gemini", "x1"), bot("小吉", "gemini", "x2"), bot("Atlas", "gemini", "y"), bot("乙", "gemini", "Atlas")];
        assert_eq!(read("/ask 小吉：1", &[], &twins), None);
        assert_eq!(read("/ask Atlas：1", &[], &twins), None);
        assert_eq!(read("/ask x2：1", &[], &twins).unwrap().0, ["x2"]);
        assert_eq!(read("1", &["h::gemini::a::x2"], &twins).unwrap().0, ["x2"]);
    }

    #[test]
    fn picked_bots_get_the_whole_text() {
        let f = friends();
        let (g, q) = ("h::gemini::a::g1", "h::qwen::a::q1");
        for text in ["/ask 小青：1", "/ask Gemini Main：1", " /compare Gemini Main, 术语库：1", "/ask"] {
            assert_eq!(read(text, &[g], &f), None, "two ways to choose at once: {text}");
        }
        assert_eq!(read("1+1", &[g, q], &f).unwrap().0, ["g1", "q1"]);
        for (text, picked) in [("1", vec![g, g]), ("1", vec!["h::x::a::none"]), ("1", vec![""]), (" ", vec![g]), ("不要外发：1+1", vec![g]), ("1", vec!["h::dot::a::d1"]),
            // Only the exact key, never a name, an id or a key that is almost right.
            ("1", vec!["Gemini Main"]), ("1", vec!["g1"]), ("1", vec!["h::gemini::a::G1"]), ("1", vec![" h::gemini::a::g1"]), ("1", vec!["@h::gemini::a::g1"])] {
            assert_eq!(read(text, &picked, &f), None, "{text} {picked:?}");
        }
    }
}

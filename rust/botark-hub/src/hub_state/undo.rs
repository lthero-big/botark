//! #121 rollback. Only record changed fields and indices under the exclusive lock.
//! Variable fan-out is proportional to affected records, never to message history.
use super::*;

pub(super) struct CreateUndo {
    key: Option<String>,
    seq: u64,
    events: usize,
    conversations: usize,
}
impl CreateUndo {
    pub fn capture(log: &EventLogSnapshot, key: String) -> Self {
        Self {
            key: (!log.messages_by_conversation.contains_key(&key)).then_some(key),
            seq: log.latest_log_seq,
            events: log.events.len(),
            conversations: log.conversations.len(),
        }
    }
    pub fn restore(self, log: &mut EventLogSnapshot) {
        log.latest_log_seq = self.seq;
        log.events.truncate(self.events);
        log.conversations.truncate(self.conversations);
        if let Some(key) = self.key {
            log.messages_by_conversation.remove(&key);
        }
    }
}

struct Projection {
    index: usize,
    version: u64,
    updated: i64,
    title: String,
    primary: Option<BotRouteTuple>,
    participants: Vec<(usize, String, Option<BotRouteTuple>)>,
}
struct JobChange {
    index: usize,
    state: GroupRelayJobState,
    outcome: Option<String>,
    code: Option<String>,
    message: Option<String>,
    completed: Option<i64>,
    updated: i64,
}

pub(super) struct BotUndo {
    pos: usize,
    bot: HubBotDirectoryItem,
    name: Option<user_fields::ProtectedBotName>,
    group: Option<bot_groups::ReportedBotGroup>,
    config: u64,
    minimum: u64,
    seq: u64,
    events: usize,
    projections: Vec<Projection>,
    jobs: Vec<JobChange>,
    pub nodes: Vec<(usize, usize)>,
    pub main_session_nodes: Vec<(usize, usize)>,
    pub grants: Vec<usize>,
}
const _: () = assert!(std::mem::size_of::<BotUndo>() < 4096);
impl BotUndo {
    pub fn capture(log: &EventLogSnapshot, pos: usize, ctx: &RequestContext) -> Self {
        let b = &log.bots[pos];
        let mut projections = vec![];
        for (index, c) in log.conversations.iter().enumerate() {
            if c.tenant_id != ctx.tenant_id {
                continue;
            }
            let participants: Vec<_> = c
                .participants
                .iter()
                .enumerate()
                .filter(|(_, p)| {
                    p.kind == "bot"
                        && p.left_at_ms.is_none()
                        && (p.route.as_ref() == Some(&b.route) || p.participant_id == b.route_key)
                })
                .map(|(i, p)| (i, p.display_name.clone(), p.route.clone()))
                .collect();
            if !participants.is_empty()
                || (c.kind == "dm"
                    && HubEngine::derive_primary_bot_route(c).as_ref() == Some(&b.route))
            {
                projections.push(Projection {
                    index,
                    version: c.config_version,
                    updated: c.updated_at_ms,
                    title: c.title.clone(),
                    primary: c.primary_bot_route.clone(),
                    participants,
                });
            }
        }
        let jobs = log
            .group_relay_jobs
            .iter()
            .enumerate()
            .filter(|(_, j)| {
                j.tenant_id == ctx.tenant_id
                    && j.target_route_key == b.route_key
                    && j.state.is_active()
            })
            .map(|(index, j)| JobChange {
                index,
                state: j.state.clone(),
                outcome: j.cancellation_outcome.clone(),
                code: j.error_code.clone(),
                message: j.error_message.clone(),
                completed: j.completed_at_ms,
                updated: j.updated_at_ms,
            })
            .collect();
        Self {
            pos,
            bot: b.clone(),
            name: log
                .protected_bot_names
                .find(HubEngine::bot_name_key(b))
                .cloned(),
            group: log.reported_bot_groups.find(ctx, &b.route_key).cloned(),
            config: log.config_seq,
            minimum: log.min_retained_config_seq,
            seq: log.latest_log_seq,
            events: log.events.len(),
            projections,
            jobs,
            nodes: vec![],
            main_session_nodes: vec![],
            grants: vec![],
        }
    }
    pub fn restore(self, inner: &mut HubInner, ctx: &RequestContext) {
        let log = &mut inner.event_log;
        log.config_seq = self.config;
        log.min_retained_config_seq = self.minimum;
        log.config_events.retain(|e| e.config_seq <= self.config);
        if let Some(evicted) = inner.evicted_config.take() {
            log.config_events.splice(
                ..0,
                evicted.into_iter().filter(|e| e.config_seq <= self.config),
            );
        }
        log.latest_log_seq = self.seq;
        log.events.truncate(self.events);
        for p in self.projections {
            let c = &mut log.conversations[p.index];
            c.config_version = p.version;
            c.updated_at_ms = p.updated;
            c.title = p.title;
            c.primary_bot_route = p.primary;
            for (idx, name, route) in p.participants {
                c.participants[idx].display_name = name;
                c.participants[idx].route = route;
            }
        }
        for j in self.jobs {
            let target = &mut log.group_relay_jobs[j.index];
            target.state = j.state;
            target.cancellation_outcome = j.outcome;
            target.error_code = j.code;
            target.error_message = j.message;
            target.completed_at_ms = j.completed;
            target.updated_at_ms = j.updated;
        }
        for i in self.grants {
            log.workspace_grants[i].revoked_at_ms = None;
        }
        for (i, k) in self.nodes {
            log.execution_nodes[i]
                .exposed_bot_keys
                .insert(k, self.bot.route_key.clone());
        }
        for (i, k) in self.main_session_nodes {
            log.execution_nodes[i]
                .main_session_direct_dm_bot_keys
                .insert(k, self.bot.route_key.clone());
        }
        log.protected_bot_names
            .restore(HubEngine::bot_name_key(&self.bot), self.name);
        log.reported_bot_groups
            .restore(ctx, &self.bot.route_key, self.group);
        log.bots[self.pos] = self.bot;
    }
}

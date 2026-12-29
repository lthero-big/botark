//! RHEA-791: keeps a Bot name the user chose from being overwritten by automatic name pushes.
//!
//! Desktop clients released before `bot-user-fields-v1` push their local Bot name whenever it
//! differs from the directory. Ignoring that push is not enough: the client re-reads the directory,
//! still sees a difference and pushes again right away. So the Hub also remembers the name that
//! device pushed and shows it back to that device only.
//!
//! Pure rules and one persisted record type. Callers do the authentication, ownership,
//! version-conflict and name validation checks before using it.

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Advertised by the Hub, and sent by clients in `X-Hub-Capabilities`. From a client it only
/// selects which name a directory read returns. It never permits a write.
pub const BOT_USER_FIELDS_CAPABILITY: &str = "bot-user-fields-v1";

/// True when a parsed `X-Hub-Capabilities` list contains [`BOT_USER_FIELDS_CAPABILITY`].
pub fn supports_user_fields(client_capabilities: &[String]) -> bool {
    client_capabilities
        .iter()
        .any(|c| c == BOT_USER_FIELDS_CAPABILITY)
}

/// True only for a literal `"userEdit": true`. Any other value counts as an automatic write.
pub fn is_user_edit(patch_body: &Value) -> bool {
    patch_body.get("userEdit") == Some(&Value::Bool(true))
}

/// Identifies one Bot. `account_id` is the account that owns it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BotKey<'a> {
    pub tenant_id: &'a str,
    pub account_id: &'a str,
    pub route_key: &'a str,
}

/// Who is reading the directory.
#[derive(Debug, Clone, Copy)]
pub struct DirectoryReader<'a> {
    pub tenant_id: &'a str,
    pub account_id: &'a str,
    pub device_id: &'a str,
    pub supports_user_fields: bool,
}

/// The name one device believes the Bot has.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceBotName {
    pub device_id: String,
    /// Exactly as sent, including surrounding whitespace: old clients compare it verbatim.
    pub name: String,
}

/// The existence of this record means the Bot's name is protected.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProtectedBotName {
    pub tenant_id: String,
    pub account_id: String,
    pub route_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_name: Option<DeviceBotName>,
}

impl ProtectedBotName {
    fn is_for(&self, bot: BotKey<'_>) -> bool {
        self.tenant_id == bot.tenant_id
            && self.account_id == bot.account_id
            && self.route_key == bot.route_key
    }
}

/// What to do with a name that arrived without a user edit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AutomaticName {
    /// The name is not protected: store it as before.
    Apply,
    /// Keep the directory name. Persist only when `record_changed`. If nothing else in the request
    /// changed, do not raise the config version or broadcast, or the old client pushes again.
    Ignore { record_changed: bool },
}

/// A user edit that is about to be stored.
#[derive(Debug, Clone, Copy)]
pub struct UserNameEdit<'a> {
    pub editor_device_id: &'a str,
    /// Device that runs the Bot, when known.
    pub host_device_id: Option<&'a str>,
    /// Directory name before this edit.
    pub previous_name: &'a str,
}

/// All protected names. Persisted as a plain list.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct ProtectedBotNames(Vec<ProtectedBotName>);

impl ProtectedBotNames {
    pub(super) fn restore(&mut self, bot: BotKey<'_>, old: Option<ProtectedBotName>) {
        if let Some(i) = self.0.iter().position(|r| r.is_for(bot)) {
            if let Some(value) = old {
                self.0[i] = value;
            } else {
                self.0.remove(i);
            }
        }
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub(super) fn find(&self, bot: BotKey<'_>) -> Option<&ProtectedBotName> {
        self.0.iter().find(|r| r.is_for(bot))
    }

    pub fn is_protected(&self, bot: BotKey<'_>) -> bool {
        self.find(bot).is_some()
    }

    /// Protects the name after a user edit. Call it together with storing the new name.
    pub fn record_user_edit(&mut self, bot: BotKey<'_>, edit: UserNameEdit<'_>) {
        let pos = match self.0.iter().position(|r| r.is_for(bot)) {
            Some(pos) => pos,
            None => {
                self.0.push(ProtectedBotName {
                    tenant_id: bot.tenant_id.to_string(),
                    account_id: bot.account_id.to_string(),
                    route_key: bot.route_key.to_string(),
                    device_name: None,
                });
                self.0.len() - 1
            }
        };
        let device_name = &mut self.0[pos].device_name;

        // The editing device already shows the new name, so what it reported before is outdated.
        if device_name
            .as_ref()
            .is_some_and(|d| d.device_id == edit.editor_device_id)
        {
            *device_name = None;
        }
        // Most likely the host still has the previous name. Assuming so usually saves it one push.
        if device_name.is_none() {
            *device_name = edit
                .host_device_id
                .filter(|host| *host != edit.editor_device_id)
                .map(|host| DeviceBotName {
                    device_id: host.to_string(),
                    name: edit.previous_name.to_string(),
                });
        }
    }

    /// Handles a name sent without a user edit: a PATCH without `userEdit`, a registration or a
    /// batch publish, from any client version. `raw_name` must not be trimmed.
    pub fn receive_automatic_name(
        &mut self,
        bot: BotKey<'_>,
        device_id: &str,
        raw_name: &str,
    ) -> AutomaticName {
        let Some(record) = self.0.iter_mut().find(|r| r.is_for(bot)) else {
            return AutomaticName::Apply;
        };
        // Recorded even when it equals the directory name, otherwise the device would keep reading
        // its older name and push forever.
        let record_changed = !record
            .device_name
            .as_ref()
            .is_some_and(|d| d.device_id == device_id && d.name == raw_name);
        if record_changed {
            record.device_name = Some(DeviceBotName {
                device_id: device_id.to_string(),
                name: raw_name.to_string(),
            });
        }
        AutomaticName::Ignore { record_changed }
    }

    /// Name to return from a directory read. Everyone gets `directory_name`, except the old client
    /// on the one device whose own name was ignored.
    pub fn name_for_reader<'a>(
        &'a self,
        bot: BotKey<'_>,
        directory_name: &'a str,
        reader: DirectoryReader<'_>,
    ) -> &'a str {
        if reader.supports_user_fields
            || reader.tenant_id != bot.tenant_id
            || reader.account_id != bot.account_id
        {
            return directory_name;
        }
        self.find(bot)
            .and_then(|r| r.device_name.as_ref())
            .filter(|d| d.device_id == reader.device_id)
            .map_or(directory_name, |d| d.name.as_str())
    }

    /// Whether the title sent when opening a direct chat is just the Bot's name, current or as
    /// `device_id` still sees it, rather than a title the user chose.
    pub fn is_default_dm_title(
        &self,
        bot: BotKey<'_>,
        directory_name: &str,
        device_id: &str,
        title: &str,
    ) -> bool {
        let title = title.trim();
        title == directory_name.trim()
            || self
                .find(bot)
                .and_then(|r| r.device_name.as_ref())
                .is_some_and(|d| d.device_id == device_id && d.name.trim() == title)
    }

    /// Drops names reported by a revoked device. The Bot names stay protected.
    /// Returns whether anything changed.
    pub fn forget_device(&mut self, tenant_id: &str, device_id: &str) -> bool {
        let mut changed = false;
        for record in self.0.iter_mut().filter(|r| r.tenant_id == tenant_id) {
            if record
                .device_name
                .as_ref()
                .is_some_and(|d| d.device_id == device_id)
            {
                record.device_name = None;
                changed = true;
            }
        }
        changed
    }
}

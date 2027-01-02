//! Copying a chat: the whole of it (a fork), or up to one of the person's
//! messages (a rewind). Both make a new chat and leave the source as it is.
//!
//! The provider keeps the conversation, so a copy of ours has to start its
//! agent on a copy of the provider's. That happens with the copy's first
//! message, not before: until then the copy is an ended chat that can be
//! resumed, and [`Lineage::start`] says from which point of which
//! conversation. The point is fixed when the copy is made, so what is said in
//! the source afterwards never gets into it.

use std::collections::BTreeMap;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use workspace_protocol::agents::{
    ChatForkedFrom, ChatItem, ChatItemBody, ChatSession, ChatStatus, NoticeLevel,
};

use super::shell::untold_in_copy;
use super::store::Saved;
use super::{
    adopted_note, make_worktree_note, now_ms, plain_id, restore, revive, same_place, Entry,
    Service, State, NOTE_PREFIX,
};
use crate::agents::MAX_TITLE_CHARS;
use crate::{Error, Result};

/// A place in a provider's conversation: right after one of its messages.
/// Without a `session` it is the start of an empty conversation.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Point {
    /// The provider's id for the conversation.
    #[serde(default)]
    pub session: Option<String>,
    /// The provider's id for the message. `None` with a `session`: its end,
    /// wherever that is when the copy starts (nothing better is known of a
    /// chat that was saved before points were kept).
    #[serde(default)]
    pub at: Option<String>,
}

/// What a chat needs to be copied, and to be a copy.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub(super) struct Lineage {
    /// Where the conversation is now. `None`: not known, in a chat saved
    /// before this was kept, until its agent says something.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tip: Option<Point>,
    /// Where the conversation was just before each user message, by the
    /// message's item number. Once there is one, every later user message
    /// has one. Only for items that are still kept.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub points: BTreeMap<u64, Point>,
    /// For a copy whose agent has not told its own conversation yet: where
    /// that conversation begins. Once it has, the copy is a chat like any
    /// other and is resumed by its own id.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start: Option<Point>,
    /// The first cost the provider reports for a copy may have the source's
    /// in it, and has not been reported yet.
    pub cost_unknown: bool,
    /// How much of the reported cost is the source's.
    pub cost_base: f64,
}

impl Lineage {
    /// For a chat that starts with nothing said.
    pub fn empty() -> Self {
        Self {
            tip: Some(Point::default()),
            ..Self::default()
        }
    }

    /// True for a copy that begins at the end of another conversation,
    /// wherever that is: its agent took the copy when it started. Started
    /// again it would also take what was said there since.
    pub fn copies_an_open_end(&self) -> bool {
        let start = self.start.as_ref();
        start.is_some_and(|start| start.session.is_some() && start.at.is_none())
    }

    /// The agent says its conversation is `id`; so far the chat knew
    /// `known`. False if this is not the chat's own conversation: a copy
    /// that still names its source's.
    pub fn in_session(&mut self, id: &str, known: bool) -> bool {
        match &self.start {
            Some(start) if start.session.as_deref() == Some(id) => return false,
            // The copy has a conversation of its own now, and it begins
            // where `tip` says.
            Some(_) => self.start = None,
            // Another conversation than before (`/clear`): an empty one.
            None if known => self.tip = Some(Point::default()),
            None => {}
        }
        true
    }

    /// The conversation `session` now ends with the message `at`.
    pub fn moved_to(&mut self, session: Option<&str>, at: String) {
        if let (Some(session), true) = (session, plain_id(&at)) {
            self.tip = Some(Point {
                session: Some(session.to_string()),
                at: Some(at),
            });
        }
    }

    /// The person says something: item `number`. Items before `first` are
    /// no longer kept.
    pub fn said(&mut self, number: u64, first: u64) {
        if let Some(tip) = &self.tip {
            self.points.insert(number, tip.clone());
        }
        self.points = self.points.split_off(&first);
    }

    /// What this chat alone has cost, from the provider's `total` and what
    /// it says the turn that just ended cost.
    pub fn own_cost(&mut self, total: f64, turn: Option<f64>) -> f64 {
        if std::mem::take(&mut self.cost_unknown) {
            self.cost_base = turn.map_or(0.0, |turn| (total - turn).max(0.0));
        }
        if total < self.cost_base {
            // The provider began to count anew.
            self.cost_base = 0.0;
        }
        total - self.cost_base
    }
}

/// What goes into a copy.
struct Cut {
    /// Items from this number on stay out.
    before: u64,
    start: Point,
    /// A turn that never ended is left out, though the source shows it.
    lost: bool,
}

impl State {
    /// See [`ChatSession::rewindable_from`].
    pub(super) fn note_rewindable(&mut self) {
        self.session.rewindable_from = match self.session.can_fork {
            true => self
                .lineage
                .points
                .keys()
                .next()
                .map(|number| format!("i{number}")),
            false => None,
        };
    }

    /// A turn begins, with the item that is added next, unless one runs.
    pub(super) fn turn_begins(&mut self) {
        if !self.turn_active {
            self.turn_from = Some((self.next_item, self.lineage.tip.clone()));
        }
    }

    /// Where a copy of this chat ends, or why there cannot be one.
    fn cut(&self, before_item: Option<&str>) -> Result<Cut> {
        if !self.session.can_fork {
            return Err(Error::Invalid(format!(
                "{} cannot copy a conversation",
                self.provider_name
            )));
        }
        let cut = match before_item {
            Some(id) => self.cut_before(id)?,
            None => self.cut_settled()?,
        };
        if self.resume_refused && cut.start.session.is_some() {
            return Err(Error::Invalid(format!(
                "{} would not pick this conversation up again, so it cannot be copied",
                self.provider_name
            )));
        }
        Ok(self.without_lost_turns(cut))
    }

    /// Some providers copy only turns that have ended. One that was cut off
    /// (the agent was stopped, or crashed) did not move the conversation on:
    /// the message that began it and what came after it have the same point.
    /// The copy then ends before that message, so that it does not show what
    /// its agent does not know.
    fn without_lost_turns(&self, mut cut: Cut) -> Cut {
        if self.codec.copies_ended_turns_only() {
            let points = &mut self.lineage.points.iter();
            let first = points.find(|(_, point)| **point == cut.start);
            if let Some((number, _)) = first.filter(|(number, _)| **number < cut.before) {
                cut.before = *number;
                cut.lost = true;
            }
        }
        cut
    }

    fn cut_before(&self, id: &str) -> Result<Cut> {
        let number = id.strip_prefix('i').and_then(|number| number.parse().ok());
        let Some((number, index)) =
            number.and_then(|number| self.index_of(number).map(|index| (number, index)))
        else {
            return Err(Error::NotFound(format!("message \"{id}\" in this chat")));
        };
        if !matches!(self.items[index].body, ChatItemBody::User { .. }) {
            return Err(Error::Invalid(
                "a chat can only be rewound to a message of yours".into(),
            ));
        }
        let Some(start) = self.lineage.points.get(&number) else {
            return Err(Error::Invalid(
                "this message was sent before the app kept what it takes to go back to it; \
                 fork the whole chat instead"
                    .into(),
            ));
        };
        Ok(Cut {
            before: number,
            start: start.clone(),
            lost: false,
        })
    }

    /// Everything, or while a turn runs what came before that turn.
    fn cut_settled(&self) -> Result<Cut> {
        let (before, tip) = if self.turn_active {
            match &self.turn_from {
                Some((before, Some(tip))) => (*before, Some(tip.clone())),
                _ => {
                    return Err(Error::Invalid(
                        "the agent is still working; fork the chat when it is done".into(),
                    ))
                }
            }
        } else {
            (self.next_item, self.lineage.tip.clone())
        };
        let start = tip
            .or_else(|| self.lineage.start.clone())
            .or_else(|| {
                Some(Point {
                    session: Some(self.provider_session.clone()?),
                    at: None,
                })
            })
            .ok_or_else(|| {
                Error::Invalid(format!(
                    "{} never said which conversation this is, so it cannot be copied",
                    self.provider_name
                ))
            })?;
        let cut = self.without_lost_turns(Cut {
            before,
            start,
            lost: false,
        });
        let said_something = self
            .items
            .iter()
            .take(cut.before.saturating_sub(self.first_item) as usize)
            .any(|item| matches!(item.body, ChatItemBody::User { .. }));
        if !said_something {
            return Err(Error::Invalid(if self.turn_active || cut.lost {
                "there is nothing to copy before the agent has ended its first turn".into()
            } else {
                "there is nothing to copy yet".to_string()
            }));
        }
        Ok(cut)
    }

    /// The copy of this chat that ends at `cut`, as a chat on disk.
    fn copy(&self, cut: Cut, rewound: bool, title: String) -> Saved {
        let source = &self.session;
        let id = uuid::Uuid::new_v4().to_string();
        let kept = cut.before.saturating_sub(self.first_item) as usize;
        let mut items: Vec<ChatItem> = self.items.iter().take(kept).cloned().collect();
        let mut next_item = cut.before;
        if self.turn_active && !rewound {
            items.push(ChatItem {
                id: format!("i{next_item}"),
                at_ms: now_ms(),
                body: ChatItemBody::Notice {
                    text: format!(
                        "\"{}\" was in the middle of a turn. That turn is not in this copy.",
                        self.session.title
                    ),
                    level: NoticeLevel::Info,
                },
            });
            next_item += 1;
        } else if cut.lost {
            items.push(ChatItem {
                id: format!("i{next_item}"),
                at_ms: now_ms(),
                body: ChatItemBody::Notice {
                    text: format!(
                        "A turn that was cut off before its end is not in this copy, nor is \
                         what came after it: {} cannot copy it.",
                        self.provider_name
                    ),
                    level: NoticeLevel::Info,
                },
            });
            next_item += 1;
        }
        let fresh = cut.start.session.is_none();
        let now = now_ms();
        let subagents = source
            .subagents
            .iter()
            .filter(|one| number_of(&one.item_id).is_none_or(|number| number < cut.before))
            .cloned()
            .collect();
        let left_running = items.iter().any(still_runs);
        let untold = untold_in_copy(&mut items);
        let session = ChatSession {
            id,
            title,
            // Its agent is not started before something is said to it.
            running: false,
            asleep: false,
            still_working: false,
            pull_step: None,
            unseen: false,
            status: ChatStatus::Idle,
            resumable: true,
            cost_usd: None,
            // A worktree is listed with the chat that made it.
            spawned: Vec::new(),
            subagents,
            activity: None,
            turn_tokens: None,
            // Only the source waits for a limit, and only it was told to.
            limit_stop: None,
            limit_stops: 0,
            holds: false,
            continue_at_reset: false,
            // They are of the source's process.
            mcp_servers: Vec::new(),
            context: source.context.clone().filter(|_| !rewound),
            started_at_ms: now,
            updated_at_ms: now,
            seq: 0,
            forked_from: Some(ChatForkedFrom {
                id: source.id.clone(),
                title: source.title.clone(),
                rewound,
            }),
            // The rest is as in the source: the worktree and where it
            // belongs, the mode, the model and other choices.
            ..source.clone()
        };
        let mut notes = Vec::new();
        if rewound && !same_place(&source.home, source.worktree.as_ref()) {
            // It may have been told, or made it, after this point.
            notes.push(adopted_note(&source.home, &source.worktree));
        } else if fresh && source.awaiting_worktree {
            notes.push(make_worktree_note());
        } else {
            notes.extend(self.note.clone());
        }
        if left_running && !fresh {
            notes.push(left_running_note());
        }
        let mut saved = Saved::new(
            self.provider_name.clone(),
            None,
            session,
            ChatStatus::Idle,
            self.first_item,
            next_item,
            items,
        );
        saved.note = (!notes.is_empty()).then(|| notes.join("\n\n"));
        saved.untold = untold;
        saved.workflow_dirs = self.workflow_dirs.clone();
        saved
            .workflow_dirs
            .retain(|item, _| number_of(item).is_some_and(|number| number < cut.before));
        let mut points = self.lineage.points.clone();
        points.split_off(&cut.before);
        saved.lineage = Lineage {
            // Without a message to name, where it ends is not known.
            tip: Some(cut.start.clone()).filter(|tip| tip.session.is_none() || tip.at.is_some()),
            points,
            cost_unknown: !fresh,
            cost_base: 0.0,
            start: Some(cut.start),
        };
        saved
    }
}

impl Service {
    /// Makes a new chat that is a copy of chat `id`: of all that is settled
    /// in it, or with `before_item` (one of the person's messages) of what
    /// came before that message. The source is left as it is. The copy's
    /// agent starts with its first message.
    pub fn fork(&self, id: &str, before_item: Option<&str>) -> Result<ChatSession> {
        let source = self.entry(id)?;
        let rewound = before_item.is_some();
        let titles: Vec<String> = self
            .sessions()
            .into_iter()
            .map(|session| session.title)
            .collect();
        let saved = {
            let state = source.state.lock().unwrap();
            let cut = state.cut(before_item)?;
            let title = title_of_copy(&state.session.title, rewound, &titles);
            state.copy(cut, rewound, title)
        };
        // The end of the source's conversation is not known: the copy is
        // taken now, before the source goes on.
        let take_now = saved
            .lineage
            .start
            .as_ref()
            .is_some_and(|start| start.session.is_some() && start.at.is_none());
        let (entry, _) = restore(
            saved,
            &self.ctx.events,
            &self.store,
            &self.commands,
            &self.launcher,
        );
        let copy = self.list_copy(entry, take_now)?;
        if rewound {
            // The person goes on in the copy.
            source.state.lock().unwrap().stop_waiting();
        }
        Ok(copy)
    }

    fn list_copy(&self, entry: Arc<Entry>, take_now: bool) -> Result<ChatSession> {
        let mut sessions = self.sessions.lock().unwrap();
        let mut state = entry.state.lock().unwrap();
        if let Err(why) = self.launcher.revivable(&state) {
            return Err(Error::Invalid(format!(
                "this chat cannot be copied ({})",
                why.unwrap_or_else(|| "it cannot be started again".into())
            )));
        }
        state.published = None;
        state.publish_session();
        state.store.mark_now(&entry.id);
        if take_now {
            revive(&self.launcher, &entry, &mut state, false)?;
        }
        sessions.push(entry.clone());
        Ok(state.session.clone())
    }
}

fn number_of(item_id: &str) -> Option<u64> {
    item_id.strip_prefix('i')?.parse().ok()
}

/// A sub-agent or a command that outlived its turn.
fn still_runs(item: &ChatItem) -> bool {
    use workspace_protocol::agents::ToolStatus::Running;
    match &item.body {
        ChatItemBody::Subagent { status, .. } | ChatItemBody::Workflow { status, .. } => {
            *status == Running
        }
        ChatItemBody::Tool {
            status, background, ..
        } => *background && *status == Running,
        _ => false,
    }
}

/// Told to a copy's agent when the source had work running beside it.
fn left_running_note() -> String {
    format!(
        "{NOTE_PREFIX} This conversation is a copy of another one. Sub-agents and background \
         commands that were started in it before now report to the other one, not to you: do not \
         wait for them."
    )
}

/// The source's title with a mark that no other chat of that title has:
/// "Fix it (copy)", then "Fix it (copy 2)".
pub(super) fn title_of_copy(source: &str, rewound: bool, taken: &[String]) -> String {
    let word = if rewound { "rewound" } else { "copy" };
    let plain = without_mark(source);
    let mut number = 1;
    loop {
        let mark = match number {
            1 => format!(" ({word})"),
            _ => format!(" ({word} {number})"),
        };
        let room = MAX_TITLE_CHARS - mark.chars().count();
        let title = if plain.chars().count() > room {
            let short: String = plain.chars().take(room - 1).collect();
            format!("{}…{mark}", short.trim_end())
        } else {
            format!("{plain}{mark}")
        };
        if !taken.contains(&title) {
            return title;
        }
        number += 1;
    }
}

/// A title without the mark [`title_of_copy`] put on it.
fn without_mark(title: &str) -> &str {
    let Some((plain, mark)) = title
        .strip_suffix(')')
        .and_then(|title| title.rsplit_once(" ("))
    else {
        return title;
    };
    let (word, number) = mark.split_once(' ').unwrap_or((mark, "2"));
    let is_mark = matches!(word, "copy" | "rewound")
        && !number.is_empty()
        && number.chars().all(|ch| ch.is_ascii_digit());
    if is_mark && !plain.is_empty() {
        plain
    } else {
        title
    }
}

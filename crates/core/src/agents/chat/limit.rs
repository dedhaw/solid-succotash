//! What a chat does when one of the account's usage limits stops its turn:
//! nothing, or, if a person switched it on for this chat, it is sent a
//! message to go on once the limit has reset (ADR-016).
//!
//! The time is only ever the one the provider named for the limit that
//! refused the turn. Without one the chat does not wait. The wait is part of
//! the saved chat, by the clock on the wall: a restart, a computer that slept
//! and a changed clock make no difference to when it is over, only to how
//! soon that is noticed. Before the message goes out it is written down that
//! the wait is over, so it is sent once or, if the daemon dies right then, not
//! at all.
//!
//! The message is an ordinary one: the agent has the model, the mode and the
//! account it would have if a person had written it, and asks as ever.
//! Whatever a person does with the chat meanwhile (writes, stops it) ends the
//! wait.

use std::sync::Arc;

use workspace_protocol::agents::{ChatItemBody, ChatSession, ChatStatus, LimitStop, NoticeLevel};

use super::housekeeping::Housekeeper;
use super::{revive, Entry, Launcher, Service, State};
use crate::Result;

/// Sent to an agent whose turn a usage limit stopped, once it has reset.
pub const LIMIT_RESET_MESSAGE: &str =
    "The usage limit has reset. Continue from where you left off.";

/// How long after the reset the message goes out: this computer's clock and
/// the provider's are not the same.
pub(super) const AFTER_RESET_MS: u64 = 60 * 1000;
/// A chat goes on by itself this many times. Then a person has to say
/// something first.
pub(super) const MAX_TRIES: u32 = 3;
/// A computer that slept, or an app that was closed, for longer than this
/// after the reset: who switched it on may have moved on since.
pub(super) const MAX_LATE_MS: u64 = 12 * 60 * 60 * 1000;

impl State {
    /// The turn that just ended was refused by a usage limit, which resets at
    /// `resets_at_ms` if the provider said so.
    pub(super) fn limit_reached(&mut self, resets_at_ms: Option<u64>, now: u64) {
        // Not one a person stopped, nor while a message still waits its turn.
        let failed = self.resting == ChatStatus::Failed;
        if self.turn_active || !failed || self.stopping || !self.session.running {
            return;
        }
        if self.session.limit_stop.is_none() {
            // Not the time of the one that is known, said only now.
            self.session.limit_stops = self.session.limit_stops.saturating_add(1);
            self.limit_declined = false;
        }
        self.session.limit_stop = Some(LimitStop {
            resets_at_ms: resets_at_ms.filter(|at| *at > now),
            continues_at_ms: None,
        });
        if self.session.continue_at_reset && !self.limit_declined {
            self.wait_for_reset();
        }
    }

    /// Goes on by itself when the limit has reset, if it is known when, and
    /// if it has not done so too often.
    fn wait_for_reset(&mut self) {
        let Some(stop) = &mut self.session.limit_stop else {
            return;
        };
        let Some(resets) = stop.resets_at_ms else {
            return;
        };
        if self.limit_tries >= MAX_TRIES {
            self.push(ChatItemBody::Notice {
                text: format!(
                    "This chat went on by itself {MAX_TRIES} times and reached a usage limit \
                     again. It does not do so again until you write to it."
                ),
                level: NoticeLevel::Warning,
            });
            return;
        }
        stop.continues_at_ms = Some(resets.saturating_add(AFTER_RESET_MS));
        tracing::info!(
            kind = "Chat",
            agent = %self.session.id,
            tries = self.limit_tries,
            "a usage limit stopped the chat; it goes on when the limit has reset"
        );
    }

    /// Whether the chat will go on by itself.
    pub(super) fn waits_for_reset(&self) -> bool {
        let stop = self.session.limit_stop.as_ref();
        stop.is_some_and(|stop| stop.continues_at_ms.is_some())
    }

    /// A person stopped the agent: this wait is over, also one that would
    /// begin once the provider says when the limit resets. That the limit was
    /// reached still holds.
    pub(super) fn stop_waiting(&mut self) {
        self.limit_declined = true;
        if let Some(stop) = &mut self.session.limit_stop {
            if stop.continues_at_ms.take().is_some() {
                self.publish_session();
                self.store.mark_now(&self.session.id);
            }
        }
    }

    /// A person writes to the agent. What the daemon sends by itself does not
    /// come through here: it never gives the chat its tries back.
    pub(super) fn person_writes(&mut self) {
        self.session.limit_stop = None;
        self.session.limit_stops = 0;
        self.limit_tries = 0;
    }

    /// Sends the message to go on. The wait is over and written down as such.
    fn go_on(&mut self, launcher: &Arc<Launcher>, entry: &Arc<Entry>) {
        if !self.session.running {
            if let Err(error) = revive(launcher, entry, self, true) {
                self.push(ChatItemBody::Notice {
                    text: format!(
                        "The usage limit has reset, but this chat could not go on by itself: \
                         {error}"
                    ),
                    level: NoticeLevel::Warning,
                });
                return;
            }
        }
        self.say(LIMIT_RESET_MESSAGE);
    }
}

impl Housekeeper {
    /// Has every chat go on whose wait for a usage limit is over at `now`
    /// (milliseconds since the Unix epoch). Returns how many did.
    pub(super) fn continue_after_limits(&self, now: u64) -> usize {
        self.entries()
            .iter()
            .filter(|entry| self.continue_after_limit(entry, now))
            .count()
    }

    fn continue_after_limit(&self, entry: &Arc<Entry>, now: u64) -> bool {
        let is_due = |state: &State| {
            let stop = state.session.limit_stop.as_ref();
            stop.and_then(|stop| stop.continues_at_ms)
                .is_some_and(|at| at <= now)
        };
        if !is_due(&entry.state.lock().unwrap()) {
            return false;
        }
        // In this order, as whatever writes chats takes them.
        let writing = self.store.writing();
        let mut state = entry.state.lock().unwrap();
        // The daemon is leaving: the next one does it.
        if self.store.frozen() || state.removed || !is_due(&state) {
            return false;
        }
        // It has something else to do or to wait for, or is on its way out:
        // looked at again later. A request is a person's to answer.
        let busy = state.turn_active
            || !state.session.pending.is_empty()
            || !state.session.questions.is_empty()
            || (state.session.running && state.stdin.is_none());
        if busy {
            return false;
        }
        let stop = state.session.limit_stop.take();
        let due = stop.as_ref().and_then(|stop| stop.continues_at_ms);
        let late = now.saturating_sub(due.unwrap_or(now)) > MAX_LATE_MS;
        if !late {
            state.limit_tries += 1;
        }
        // On disk before anything is sent: a restart does not send it again.
        if let Err(error) = self.store.write(&state.snapshot()) {
            tracing::warn!(%error, chat = %entry.id, "could not save that a chat goes on; it waits");
            if !late {
                state.limit_tries -= 1;
            }
            state.session.limit_stop = stop;
            return false;
        }
        drop(writing);
        if late {
            state.push(ChatItemBody::Notice {
                text: "The usage limit has reset. This chat did not go on by itself: the app was \
                       not running, or this computer slept, for more than 12 hours after that."
                    .into(),
                level: NoticeLevel::Info,
            });
        } else {
            tracing::info!(kind = "Chat", agent = %entry.id, "the usage limit has reset; the chat goes on");
            state.go_on(&self.launcher, entry);
        }
        state.publish_session();
        !late
    }
}

impl Service {
    /// Whether a chat goes on by itself when a usage limit that stopped it
    /// has reset. Switched on while one has, that counts for this limit too;
    /// switched off, the chat waits no longer.
    pub fn set_continue_at_reset(&self, id: &str, on: bool, now: u64) -> Result<ChatSession> {
        let entry = self.entry(id)?;
        let mut state = entry.state.lock().unwrap();
        state.session.continue_at_reset = on;
        let stop = state.session.limit_stop.as_mut();
        let over = stop.is_some_and(|stop| {
            stop.continues_at_ms = None;
            stop.resets_at_ms.is_some_and(|at| at <= now)
        });
        if over {
            // Nothing holds it back now: the person can simply write.
            state.session.limit_stop = None;
        }
        if on {
            state.limit_tries = 0;
            state.limit_declined = false;
            state.wait_for_reset();
        }
        state.publish_session();
        state.store.mark_now(&entry.id);
        Ok(state.session.clone())
    }

    /// Has every chat go on whose usage limit has reset at `now`, as the
    /// service does by itself now and then. Returns how many did.
    pub fn continue_after_limits(&self, now: u64) -> usize {
        self.keeper.continue_after_limits(now)
    }
}

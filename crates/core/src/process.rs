//! Starting other programs, one at a time.
//!
//! macOS cannot make a pipe that other programs do not inherit in one step:
//! for a moment after it is made, any program started by another thread gets
//! a copy. The pipe then stays open for as long as that other program runs,
//! and whoever reads it to its end waits as long: a `gh` that answered at once
//! "did not answer in time" because an agent was started in the same instant.
//!
//! So everything the daemon starts goes through here, terminals included, and
//! nothing else is being started meanwhile. `scripts/starts-guard.sh` fails
//! when something is started another way.
//!
//! A start can hang for good, for example in a folder on a network drive that
//! is gone. It must not take the others with it: it loses its turn after
//! [`TURN`], and nobody waits longer than [`PATIENCE`]. The worst is then
//! what happened before there were turns: rarely, a pipe that stays open.

use std::sync::{Condvar, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use tokio::process::{Child, Command};

use crate::blocking::blocking;

/// How long a start may keep the others waiting. Most take milliseconds.
const TURN: Duration = Duration::from_secs(1);
/// How long a start waits when one after the other hangs before it.
const PATIENCE: Duration = Duration::from_secs(2);

static TURNS: Turns = Turns {
    now: Mutex::new(Now {
        turn: None,
        last: 0,
    }),
    over: Condvar::new(),
};

struct Turns {
    now: Mutex<Now>,
    over: Condvar,
}

struct Now {
    /// Whose turn it is, and since when.
    turn: Option<(u64, Instant)>,
    last: u64,
}

/// Ends its turn when dropped, unless somebody else has the turn by then.
struct Turn<'a>(&'a Turns, u64);

impl Turns {
    fn lock(&self) -> MutexGuard<'_, Now> {
        self.now.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Waits for a turn. None after `patience`: go on without.
    fn take(&self, turn: Duration, patience: Duration) -> Option<Turn<'_>> {
        let asked = Instant::now();
        let mut now = self.lock();
        loop {
            let left = match now.turn {
                Some((_, since)) => turn.saturating_sub(since.elapsed()),
                None => Duration::ZERO,
            };
            if left.is_zero() {
                if now.turn.is_some() {
                    tracing::warn!("a program takes long to start: others no longer wait for it");
                }
                now.last += 1;
                now.turn = Some((now.last, Instant::now()));
                return Some(Turn(self, now.last));
            }
            let patience = patience.saturating_sub(asked.elapsed());
            if patience.is_zero() {
                return None;
            }
            let waited = self.over.wait_timeout(now, left.min(patience));
            now = waited.unwrap_or_else(PoisonError::into_inner).0;
        }
    }
}

impl Drop for Turn<'_> {
    fn drop(&mut self) {
        let mut now = self.0.lock();
        if now.turn.is_some_and(|(id, _)| id == self.1) {
            now.turn = None;
            self.0.over.notify_one();
        }
    }
}

/// Runs `start`, which makes a pipe or a pty and starts a program on it, while
/// nothing else is being started. `what` is for the log. For what [`spawn`]
/// cannot do by itself.
pub(crate) fn start<T>(what: &str, start: impl FnOnce() -> T) -> T {
    blocking(what, || {
        let _turn = TURNS.take(TURN, PATIENCE);
        start()
    })
}

/// `command.spawn()`, while nothing else is being started. Use it instead of
/// `spawn`, `output` and `status`.
pub(crate) fn spawn(command: &mut Command) -> std::io::Result<Child> {
    start("start a program", || command.spawn())
}

#[cfg(all(test, unix))]
mod tests {
    use std::sync::mpsc;
    use std::time::Duration;

    use super::*;

    #[test]
    fn whatever_is_started_has_its_turn() {
        assert!(start("a test", || TURNS.lock().turn.is_some()));
    }

    fn turns() -> Turns {
        Turns {
            now: Mutex::new(Now {
                turn: None,
                last: 0,
            }),
            over: Condvar::new(),
        }
    }

    const LONG: Duration = Duration::from_secs(600);

    #[test]
    fn a_turn_comes_when_the_one_before_it_is_over() {
        let turns = turns();
        let first = turns.take(LONG, LONG).unwrap();
        std::thread::scope(|scope| {
            let second = scope.spawn(|| turns.take(LONG, LONG).is_some());
            std::thread::sleep(Duration::from_millis(50));
            assert!(!second.is_finished());
            drop(first);
            assert!(second.join().unwrap());
        });
    }

    #[test]
    fn one_that_hangs_loses_its_turn_and_cannot_end_the_next_one() {
        let turns = turns();
        let short = Duration::from_millis(20);
        let hangs = turns.take(LONG, LONG).unwrap();
        let next = turns.take(short, LONG).expect("the turn of the first");
        drop(hangs);
        assert!(
            turns.take(LONG, short).is_none(),
            "it is still the turn of the second"
        );
        drop(next);
        assert!(turns.take(LONG, Duration::ZERO).is_some());
    }

    /// Even with a single thread.
    #[test]
    fn a_start_that_hangs_stops_neither_the_others_nor_the_runtime() {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .unwrap();
        let (release, released) = mpsc::channel::<()>();
        let (hanging, hangs) = mpsc::channel();
        runtime.spawn(async move {
            start("a test", || {
                hanging.send(()).unwrap();
                let _ = released.recv();
            });
        });
        hangs.recv().unwrap();
        let (done, others) = mpsc::channel();
        for _ in 0..6 {
            let done = done.clone();
            runtime.spawn(async move {
                let mut child = spawn(&mut Command::new("true")).unwrap();
                done.send(child.wait().await.unwrap().success()).unwrap();
            });
        }
        let (answer, answered) = mpsc::channel();
        runtime.spawn(async move { answer.send(()).unwrap() });
        let patient = Duration::from_secs(60);
        let runtime_goes_on = answered.recv_timeout(patient).is_ok();
        let started = (0..6).all(|_| others.recv_timeout(patient) == Ok(true));
        drop(release);
        assert!(runtime_goes_on, "the runtime answers");
        assert!(started, "the others start");
    }
}

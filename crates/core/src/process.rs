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
//!
//! What a person waits for (a terminal, an agent) does not queue behind work
//! that comes in crowds, one `git status` per worktree: see [`spawn_later`].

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
        first: 0,
    }),
    over: Condvar::new(),
};

struct Turns {
    now: Mutex<Now>,
    over: Condvar,
}

#[derive(Clone, Copy, PartialEq)]
enum Order {
    /// At the next turn.
    First,
    /// When nobody who comes first is waiting.
    Later,
}

struct Now {
    /// Whose turn it is, and since when.
    turn: Option<(u64, Instant)>,
    last: u64,
    /// How many who come first are waiting.
    first: usize,
}

/// Ends its turn when dropped, unless somebody else has the turn by then.
struct Turn<'a>(&'a Turns, u64);

impl Turns {
    fn lock(&self) -> MutexGuard<'_, Now> {
        self.now.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Waits for a turn. None after `patience`: go on without.
    fn take(&self, order: Order, turn: Duration, patience: Duration) -> Option<Turn<'_>> {
        let first = usize::from(order == Order::First);
        let mut now = self.lock();
        now.first += first;
        let (mut now, taken) = self.wait(now, order, turn, patience);
        now.first -= first;
        if now.first == 0 {
            // Those who come later may have waited for this one only.
            self.over.notify_all();
        }
        taken
    }

    fn wait<'a>(
        &'a self,
        mut now: MutexGuard<'a, Now>,
        order: Order,
        turn: Duration,
        patience: Duration,
    ) -> (MutexGuard<'a, Now>, Option<Turn<'a>>) {
        let asked = Instant::now();
        loop {
            let left = match now.turn {
                Some((_, since)) => turn.saturating_sub(since.elapsed()),
                None => Duration::ZERO,
            };
            let mine = order == Order::First || now.first == 0;
            if left.is_zero() && mine {
                if now.turn.is_some() {
                    tracing::warn!("a program takes long to start: others no longer wait for it");
                }
                now.last += 1;
                now.turn = Some((now.last, Instant::now()));
                let id = now.last;
                return (now, Some(Turn(self, id)));
            }
            let patience = patience.saturating_sub(asked.elapsed());
            if patience.is_zero() {
                return (now, None);
            }
            let longest = if left.is_zero() {
                patience
            } else {
                left.min(patience)
            };
            let waited = self.over.wait_timeout(now, longest);
            now = waited.unwrap_or_else(PoisonError::into_inner).0;
        }
    }
}

impl Drop for Turn<'_> {
    fn drop(&mut self) {
        let mut now = self.0.lock();
        if now.turn.is_some_and(|(id, _)| id == self.1) {
            now.turn = None;
            // All: who comes later must not be the only one woken.
            self.0.over.notify_all();
        }
    }
}

/// Runs `start`, which makes a pipe or a pty and starts a program on it, while
/// nothing else is being started. `what` is for the log. For what [`spawn`]
/// cannot do by itself.
pub(crate) fn start<T>(what: &str, start: impl FnOnce() -> T) -> T {
    in_turn(what, Order::First, start)
}

fn in_turn<T>(what: &str, order: Order, start: impl FnOnce() -> T) -> T {
    blocking(what, || {
        let _turn = TURNS.take(order, TURN, PATIENCE);
        start()
    })
}

/// `command.spawn()`, while nothing else is being started. Use it instead of
/// `spawn`, `output` and `status`.
pub(crate) fn spawn(command: &mut Command) -> std::io::Result<Child> {
    start("start a program", || command.spawn())
}

/// [`spawn`] for one of many programs that nobody waits for by itself: it lets
/// everything else that wants to start go first.
pub(crate) fn spawn_later(command: &mut Command) -> std::io::Result<Child> {
    in_turn("start a program", Order::Later, || command.spawn())
}

#[cfg(all(test, unix))]
mod tests {
    use std::sync::mpsc;
    use std::time::Duration;

    use super::Order::{First, Later};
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
                first: 0,
            }),
            over: Condvar::new(),
        }
    }

    const LONG: Duration = Duration::from_secs(600);

    #[test]
    fn a_turn_comes_when_the_one_before_it_is_over() {
        let turns = turns();
        let first = turns.take(First, LONG, LONG).unwrap();
        std::thread::scope(|scope| {
            let second = scope.spawn(|| turns.take(First, LONG, LONG).is_some());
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
        let hangs = turns.take(First, LONG, LONG).unwrap();
        let next = turns
            .take(First, short, LONG)
            .expect("the turn of the first");
        drop(hangs);
        assert!(
            turns.take(First, LONG, short).is_none(),
            "it is still the turn of the second"
        );
        drop(next);
        assert!(turns.take(First, LONG, Duration::ZERO).is_some());
    }

    #[test]
    fn who_comes_first_does_not_queue_behind_who_comes_later() {
        let turns = turns();
        let busy = turns.take(First, LONG, LONG).unwrap();
        let order = Mutex::new(Vec::new());
        let queued = |more: usize| {
            while turns.lock().first < more {
                std::thread::sleep(Duration::from_millis(1));
            }
        };
        std::thread::scope(|scope| {
            for _ in 0..5 {
                scope.spawn(|| {
                    let _turn = turns.take(Later, LONG, LONG).unwrap();
                    order.lock().unwrap().push(Later);
                });
            }
            std::thread::sleep(Duration::from_millis(50));
            scope.spawn(|| {
                let _turn = turns.take(First, LONG, LONG).unwrap();
                order.lock().unwrap().push(First);
            });
            queued(1);
            drop(busy);
        });
        let order = order.into_inner().unwrap();
        assert_eq!(order.len(), 6);
        assert!(order[0] == First, "it queued");
    }

    /// Those who come later get their turn also when the one before them gave
    /// up instead of starting something.
    #[test]
    fn who_comes_later_is_not_forgotten() {
        const SHORT: Duration = Duration::from_millis(50);
        let turns = turns();
        let busy = turns.take(First, LONG, LONG).unwrap();
        std::thread::scope(|scope| {
            let later = scope.spawn(|| turns.take(Later, LONG, LONG).is_some());
            let gave_up = scope.spawn(|| turns.take(First, LONG, SHORT).is_none());
            assert!(gave_up.join().unwrap());
            drop(busy);
            assert!(later.join().unwrap());
        });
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

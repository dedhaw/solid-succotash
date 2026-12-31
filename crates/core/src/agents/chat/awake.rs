//! Keeping the machine from going to sleep by itself while agents work.
//!
//! On macOS that is the system's own `caffeinate`, running for as long as the
//! machine is kept awake. It is told to watch the daemon's process (`-w`), so
//! it ends with it however that ends: a crash or a `kill -9` never leaves a
//! Mac that does not sleep. Only sleep for want of use is held off (`-i`): the
//! display still turns off, and closing the lid still puts a Mac to sleep.
//!
//! Elsewhere it is not possible, and the setting is not there.

use std::process::{Child, Command, Stdio};
use std::sync::Mutex;

#[cfg(target_os = "macos")]
const CAFFEINATE: &str = "/usr/bin/caffeinate";

/// What keeps the machine awake until it is killed or the process `pid` is
/// gone. `None`: not possible here.
#[cfg(all(target_os = "macos", not(test)))]
fn keeper_of(pid: u32) -> Option<Command> {
    caffeinate(pid)
}

/// In tests, on every platform, a process that keeps nothing awake.
#[cfg(test)]
fn keeper_of(_pid: u32) -> Option<Command> {
    let mut command = Command::new("/bin/sleep");
    command.arg("60");
    Some(command)
}

#[cfg(all(not(target_os = "macos"), not(test)))]
fn keeper_of(_pid: u32) -> Option<Command> {
    None
}

#[cfg(target_os = "macos")]
fn caffeinate(pid: u32) -> Option<Command> {
    std::path::Path::new(CAFFEINATE).is_file().then(|| {
        let mut command = Command::new(CAFFEINATE);
        command.args(["-i", "-w", &pid.to_string()]);
        command
    })
}

#[derive(Default)]
struct Held {
    process: Option<Child>,
    /// The daemon is going away: nothing is held any more.
    over: bool,
}

impl Held {
    /// True if the process is there and has not ended.
    fn alive(&mut self) -> bool {
        self.process
            .as_mut()
            .is_some_and(|process| matches!(process.try_wait(), Ok(None)))
    }

    fn release(&mut self) {
        if let Some(mut process) = self.process.take() {
            let _ = process.kill();
            // Killed, so this is at once. It leaves no zombie.
            let _ = process.wait();
        }
    }
}

/// Holds the machine awake, or does not.
#[derive(Default)]
pub(super) struct Awake(Mutex<Held>);

impl Awake {
    /// Whether this machine can be kept awake at all.
    pub fn possible() -> bool {
        keeper_of(std::process::id()).is_some()
    }

    pub fn holds(&self) -> bool {
        self.0.lock().unwrap().alive()
    }

    /// Keeps the machine awake from now on if `wanted`, else lets it sleep.
    /// `wanted` is asked with the lock held, so the latest answer counts.
    /// Returns whether that is a change.
    pub fn hold_if(&self, wanted: impl FnOnce() -> bool) -> bool {
        let mut held = self.0.lock().unwrap();
        let wanted = wanted() && !held.over;
        if wanted == held.alive() {
            return false;
        }
        held.release();
        if !wanted {
            tracing::info!("no agent works: the machine may sleep");
            return true;
        }
        let Some(mut command) = keeper_of(std::process::id()) else {
            return false;
        };
        command
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        match command.spawn() {
            Ok(process) => {
                held.process = Some(process);
                tracing::info!("an agent works: the machine is kept awake");
                true
            }
            Err(error) => {
                tracing::warn!(%error, "the machine could not be kept awake");
                false
            }
        }
    }

    /// Lets the machine sleep, and never keeps it awake again.
    pub fn release_for_good(&self) {
        let mut held = self.0.lock().unwrap();
        held.over = true;
        held.release();
    }

    /// The process that holds it, for tests to end.
    #[cfg(test)]
    pub fn pid(&self) -> Option<u32> {
        let held = self.0.lock().unwrap();
        held.process.as_ref().map(Child::id)
    }
}

impl Drop for Awake {
    fn drop(&mut self) {
        self.release_for_good();
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;

    /// The daemon crashed: nobody is left to end `caffeinate`.
    #[test]
    fn caffeinate_ends_with_the_process_it_watches() {
        let mut daemon = Command::new("/bin/sleep").arg("60").spawn().unwrap();
        let mut keeper = caffeinate(daemon.id()).unwrap().spawn().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(100));
        assert!(keeper.try_wait().unwrap().is_none(), "it holds until then");
        daemon.kill().unwrap();
        daemon.wait().unwrap();
        for _ in 0..500 {
            if keeper.try_wait().unwrap().is_some() {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        keeper.kill().unwrap();
        keeper.wait().unwrap();
        panic!("caffeinate outlived the process it was told to watch");
    }
}

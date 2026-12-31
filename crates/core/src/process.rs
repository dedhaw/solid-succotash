//! Starting other programs, one at a time.
//!
//! macOS cannot make a pipe that other programs do not inherit in one step:
//! for a moment after it is made, any program started by another thread gets
//! a copy. The pipe then stays open for as long as that other program runs,
//! and whoever reads it to its end waits as long: a `gh` that answered at once
//! "did not answer in time" because an agent was started in the same instant.
//!
//! So everything the daemon starts goes through here, terminals included, and
//! nothing else is being started meanwhile.

use std::sync::{Mutex, MutexGuard, PoisonError};

use tokio::process::{Child, Command};

static STARTING: Mutex<()> = Mutex::new(());

/// Held from making a pipe or a pty for a program until the program started.
/// For what [`spawn`] cannot do by itself; do not call that while holding it.
pub(crate) fn one_at_a_time() -> MutexGuard<'static, ()> {
    STARTING.lock().unwrap_or_else(PoisonError::into_inner)
}

/// `command.spawn()`, while nothing else is being started. Use it instead of
/// `spawn`, `output` and `status`.
pub(crate) fn spawn(command: &mut Command) -> std::io::Result<Child> {
    let _one_at_a_time = one_at_a_time();
    command.spawn()
}

#[cfg(all(test, unix))]
mod tests {
    use std::io::{Read, Write};
    use std::os::fd::AsRawFd;
    use std::sync::mpsc;
    use std::time::Duration;

    use super::*;

    #[tokio::test(flavor = "multi_thread")]
    async fn a_program_starts_only_when_the_one_before_it_has_started() {
        let (mut reached, reach) = std::io::pipe().unwrap();
        let (hold, mut release) = std::io::pipe().unwrap();
        let mut slow = Command::new("true");
        // SAFETY: only `write` and `read`, on descriptors that are open.
        unsafe {
            slow.pre_exec(move || {
                let mut byte = [0u8];
                libc::write(reach.as_raw_fd(), byte.as_ptr().cast(), 1);
                libc::read(hold.as_raw_fd(), byte.as_mut_ptr().cast(), 1);
                Ok(())
            });
        }
        let runtime = tokio::runtime::Handle::current();
        let entered = runtime.clone();
        let first = std::thread::spawn(move || {
            let _runtime = entered.enter();
            spawn(&mut slow).unwrap()
        });
        // The first is under way, and stays so until it is let go.
        reached.read_exact(&mut [0]).unwrap();

        let (started, second) = mpsc::channel();
        std::thread::spawn(move || {
            let _runtime = runtime.enter();
            let child = spawn(&mut Command::new("true")).unwrap();
            let _ = started.send(child);
        });
        let early = second.recv_timeout(Duration::from_millis(300)).is_ok();
        release.write_all(b"x").unwrap();
        assert!(!early, "both were being started at once");
        assert!(first.join().unwrap().wait().await.unwrap().success());
        let mut second = second.recv_timeout(Duration::from_secs(60)).unwrap();
        assert!(second.wait().await.unwrap().success());
    }
}

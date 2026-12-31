//! Signals for a whole process group.
//!
//! The standard library can only signal a single child, and neither `libc`
//! nor `nix` is a dependency of this crate, so the one C function needed is
//! declared here. It is in the C library every Unix program already links.

use std::ffi::c_int;

/// The signals a terminal sends. The numbers are the same on every Unix.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Signal {
    /// `SIGHUP`: the terminal went away. Programs may handle or ignore it.
    HangUp = 1,
    /// `SIGKILL`: cannot be handled or ignored.
    Kill = 9,
}

extern "C" {
    /// `int killpg(pid_t pgrp, int sig)`; `pid_t` is a C `int` on every
    /// platform Rust supports.
    fn killpg(group: c_int, signal: c_int) -> c_int;
    /// `pid_t setsid(void)`.
    fn setsid() -> c_int;
}

/// Makes the calling process the leader of a new session and process group,
/// with no terminal. For `pre_exec`: between fork and exec only calls like
/// this one are allowed.
pub(crate) fn new_session() -> std::io::Result<()> {
    // SAFETY: `setsid` takes nothing and touches no memory of ours. The
    // declaration above matches the POSIX prototype.
    match unsafe { setsid() } {
        -1 => Err(std::io::Error::last_os_error()),
        _ => Ok(()),
    }
}

/// Sends `signal` to every process in `group`. A group that no longer exists
/// is not an error worth reporting: there is nothing left to signal.
pub(crate) fn send_to_group(group: i32, signal: Signal) {
    // `killpg(0 or 1, ..)` would address our own group or everything we may
    // signal. A real child never has such an id; refuse rather than trust that.
    if group <= 1 {
        return;
    }
    // SAFETY: `killpg` takes two integers by value and touches no memory of
    // ours. The declaration above matches the POSIX prototype.
    unsafe {
        killpg(group, signal as c_int);
    }
}

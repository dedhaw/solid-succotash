//! The processes a process started, and theirs: what has to end when an
//! agent is stopped.
//!
//! A process group does not cover them. Codex, for one, runs every shell
//! command in a group of its own, so a command would go on after its agent
//! was killed. macOS and Linux can tell who started what; elsewhere nothing
//! is found, and only the process itself is ended.

use std::collections::HashMap;
use std::time::{Duration, Instant};

/// A process, with when it started: an id alone can be another process's by
/// the time it is used.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Member {
    pid: i32,
    started: u64,
}

impl Member {
    /// Whether this very process is still there.
    fn is_alive(&self) -> bool {
        platform::look(self.pid).is_some_and(|(_, started)| started == self.started)
    }

    /// What it started, if it is still there. See [`descendants`].
    pub(crate) fn descendants(&self) -> Vec<Member> {
        match self.is_alive() {
            true => descendants(self.pid),
            false => Vec::new(),
        }
    }

    fn send(&self, signal: libc::c_int) {
        if self.pid > 1 && self.is_alive() {
            // SAFETY: `kill` takes two integers and touches no memory of ours.
            unsafe {
                libc::kill(self.pid, signal);
            }
        }
    }
}

/// The process `pid` itself. `None` when it is gone.
pub(crate) fn member(pid: i32) -> Option<Member> {
    let (_, started) = platform::look(pid)?;
    Some(Member { pid, started })
}

/// Everything `pid` started that is still running, and what those started,
/// without `pid` itself. Something whose parent has ended is no longer
/// anyone's child and is not found.
pub(crate) fn descendants(pid: i32) -> Vec<Member> {
    if pid <= 1 {
        return Vec::new();
    }
    let mut children: HashMap<i32, Vec<Member>> = HashMap::new();
    for pid in platform::all() {
        if let Some((parent, started)) = platform::look(pid) {
            let member = Member { pid, started };
            children.entry(parent).or_default().push(member);
        }
    }
    let mut found = Vec::new();
    let mut parents = vec![pid];
    while let Some(parent) = parents.pop() {
        // Removed, so that no loop in what the system said can go on for ever.
        for member in children.remove(&parent).unwrap_or_default() {
            parents.push(member.pid);
            found.push(member);
        }
    }
    found
}

/// Asks each of `members` to leave, and kills what is still there after
/// `grace`.
pub(crate) fn end(members: &[Member], grace: Duration) {
    hang_up(members);
    wait_until_gone(members, Instant::now() + grace);
    kill(members);
}

/// Asks each of `members` to leave.
fn hang_up(members: &[Member]) {
    members.iter().for_each(|member| member.send(libc::SIGHUP));
}

/// Ends each of `members` that is still there.
pub(crate) fn kill(members: &[Member]) {
    members.iter().for_each(|member| member.send(libc::SIGKILL));
}

/// Waits until none of `members` is left, at most until `deadline`.
pub(crate) fn wait_until_gone(members: &[Member], deadline: Instant) {
    while members.iter().any(Member::is_alive) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use std::ffi::{c_int, c_void};

    pub(super) fn all() -> Vec<i32> {
        // SAFETY: with no buffer the call only answers how many there are.
        let count = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
        // Room for those that start meanwhile.
        let mut pids = vec![0i32; usize::try_from(count).unwrap_or(0) + 256];
        let bytes = std::mem::size_of_val(pids.as_slice());
        let Ok(bytes) = c_int::try_from(bytes) else {
            return Vec::new();
        };
        // SAFETY: `pids` is `bytes` writable bytes of the type it fills in.
        let filled = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast::<c_void>(), bytes) };
        pids.truncate(usize::try_from(filled).unwrap_or(0));
        pids.retain(|pid| *pid > 0);
        pids
    }

    /// The parent of `pid` and when `pid` started. `None` when it is gone
    /// (also when it has ended and only waits to be collected) or another
    /// user's.
    pub(super) fn look(pid: i32) -> Option<(i32, u64)> {
        // SAFETY: the struct is plain integers and byte arrays, for which
        // all-zero is a valid value.
        let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
        let size = c_int::try_from(std::mem::size_of::<libc::proc_bsdinfo>()).ok()?;
        // SAFETY: `info` is `size` writable bytes of the type this flavour
        // of `proc_pidinfo` fills in.
        let filled = unsafe {
            libc::proc_pidinfo(
                pid,
                libc::PROC_PIDTBSDINFO,
                0,
                (&mut info as *mut libc::proc_bsdinfo).cast::<c_void>(),
                size,
            )
        };
        if filled != size || info.pbi_status == libc::SZOMB {
            return None;
        }
        let started = info.pbi_start_tvsec * 1_000_000 + info.pbi_start_tvusec;
        Some((i32::try_from(info.pbi_ppid).ok()?, started))
    }
}

#[cfg(target_os = "linux")]
mod platform {
    pub(super) fn all() -> Vec<i32> {
        let Ok(entries) = std::fs::read_dir("/proc") else {
            return Vec::new();
        };
        entries
            .filter_map(|entry| entry.ok()?.file_name().to_str()?.parse().ok())
            .collect()
    }

    /// The parent of `pid` and when `pid` started. `None` when it is gone,
    /// also when it has ended and only waits to be collected.
    pub(super) fn look(pid: i32) -> Option<(i32, u64)> {
        parse(&std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?)
    }

    /// `12 (a name) S 1 …`: the name can hold blanks and brackets, so the
    /// fields are counted from its last bracket. State is field 3, the
    /// parent 4 and the start time 22.
    pub(super) fn parse(stat: &str) -> Option<(i32, u64)> {
        let mut fields = stat.rsplit_once(')')?.1.split_whitespace();
        let state = fields.next()?;
        let parent = fields.next()?.parse().ok()?;
        let started = fields.nth(17)?.parse().ok()?;
        (state != "Z" && state != "X").then_some((parent, started))
    }

    #[test]
    fn a_stat_line_gives_the_parent_and_the_start() {
        let line = "42 (odd) name) S 7 42 42 0 -1 4194560 1 2 3 4 5 6 7 8 20 0 1 0 98765 0 0";
        assert_eq!(parse(line), Some((7, 98765)));
        assert_eq!(parse(&line.replace(") S ", ") Z ")), None);
        assert_eq!(parse("42 (cut"), None);
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
mod platform {
    pub(super) fn all() -> Vec<i32> {
        Vec::new()
    }

    pub(super) fn look(_pid: i32) -> Option<(i32, u64)> {
        None
    }
}

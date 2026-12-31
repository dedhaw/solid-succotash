//! What runs in a terminal right now: the command in the foreground and the
//! folder it is in, asked of the operating system.
//!
//! macOS and Linux can tell. Everywhere else both answers are `None`, which
//! callers treat as "unknown".

/// Longest command line reported, in characters.
pub(crate) const MAX_COMMAND_CHARS: usize = 120;

/// A process's command as one line of text, reduced by [`format_command`]:
/// the program's name and the plain words after it, never its options. `None`
/// when the process is gone, is not ours to look at, or the platform cannot
/// tell.
///
/// Also `None` while it is still a copy of `shell`, the process that started
/// it: a shell makes a copy of itself, which then becomes the program. Until
/// that happened its command line is the shell's, not the job's.
pub(crate) fn command_line(pid: i32, shell: Option<i32>) -> Option<String> {
    let job = arguments(pid)?;
    if shell.and_then(arguments).as_ref() == Some(&job) {
        return None;
    }
    format_command(&job)
}

/// A process's current working directory. `None` when it cannot be told.
pub(crate) fn working_dir(pid: i32) -> Option<String> {
    if pid <= 0 {
        return None;
    }
    platform::working_dir(pid).filter(|path| !path.is_empty())
}

fn arguments(pid: i32) -> Option<Vec<String>> {
    if pid <= 0 {
        return None;
    }
    platform::arguments(pid).filter(|arguments| !arguments.is_empty())
}

/// Most words reported of a command: the program and two more.
pub(crate) const MAX_COMMAND_WORDS: usize = 3;

/// A command line reduced to what is safe and useful to show: the program's
/// name without its folder, then the plain words that follow it, at most
/// [`MAX_COMMAND_WORDS`] words in all (`npm run dev`, `cargo test`,
/// `vim notes.md`).
///
/// The result is broadcast to every client, shown as a tab's name and saved
/// by the window, so it must not carry what people pass to commands:
/// passwords, tokens, addresses. The words stop at the first argument that
/// starts with `-` (options and their values: `mysql -pS3cret`,
/// `curl -H "Authorization: …"`), or contains `=`, `://` or `@` (assignments,
/// URLs, `user@host`), or contains white space or a control character (a
/// quoted sentence, a script). An argument that is a path is shown by its
/// last part. A login shell's leading dash (`-zsh`) is dropped, and the line
/// is cut at [`MAX_COMMAND_CHARS`].
pub(crate) fn format_command(arguments: &[String]) -> Option<String> {
    let (program, rest) = arguments.split_first()?;
    let name = last_part(program);
    let name = name.strip_prefix('-').unwrap_or(name);
    if name.is_empty() || !plain(name) {
        return None;
    }
    let mut words = vec![name];
    for argument in rest {
        if words.len() >= MAX_COMMAND_WORDS || argument.starts_with('-') || !plain(argument) {
            break;
        }
        let word = last_part(argument);
        if word.is_empty() {
            break;
        }
        words.push(word);
    }
    let line = words.join(" ");
    if line.chars().count() <= MAX_COMMAND_CHARS {
        return Some(line);
    }
    let mut cut: String = line.chars().take(MAX_COMMAND_CHARS - 1).collect();
    cut.push('…');
    Some(cut)
}

/// A word that says nothing it should not: no assignment, URL or address,
/// and nothing with spaces in it.
fn plain(word: &str) -> bool {
    !word.is_empty()
        && !word.contains('=')
        && !word.contains('@')
        && !word.contains("://")
        && !word
            .chars()
            .any(|character| character.is_whitespace() || character.is_control())
}

/// `/usr/bin/sleep` as `sleep`; a trailing slash is not a name.
fn last_part(path: &str) -> &str {
    path.trim_end_matches('/')
        .rsplit('/')
        .next()
        .unwrap_or(path)
}

#[cfg(target_os = "macos")]
mod platform {
    use std::ffi::{c_int, c_void};

    /// Splits what `KERN_PROCARGS2` returns: the argument count, the path of
    /// the executable, padding, then that many NUL-terminated arguments (the
    /// environment follows and is ignored).
    pub(super) fn parse_procargs(bytes: &[u8]) -> Option<Vec<String>> {
        let count = i32::from_ne_bytes(bytes.get(..4)?.try_into().ok()?);
        let count = usize::try_from(count).ok()?;
        let rest = &bytes[4..];
        let path_end = rest.iter().position(|byte| *byte == 0)?;
        let mut rest = &rest[path_end..];
        while let [0, tail @ ..] = rest {
            rest = tail;
        }
        let mut arguments = Vec::with_capacity(count.min(64));
        for piece in rest.split(|byte| *byte == 0).take(count) {
            arguments.push(String::from_utf8_lossy(piece).into_owned());
        }
        (arguments.len() == count).then_some(arguments)
    }

    pub(super) fn arguments(pid: i32) -> Option<Vec<String>> {
        let mut max: c_int = 0;
        let mut size = std::mem::size_of::<c_int>();
        let mut name = [libc::CTL_KERN, libc::KERN_ARGMAX];
        // SAFETY: `name` holds two valid ids, and `max`/`size` describe a
        // buffer of exactly one C int for the kernel to fill.
        let asked = unsafe {
            libc::sysctl(
                name.as_mut_ptr(),
                2,
                (&mut max as *mut c_int).cast::<c_void>(),
                &mut size,
                std::ptr::null_mut(),
                0,
            )
        };
        let max = usize::try_from(max).ok().filter(|max| *max > 0)?;
        if asked != 0 {
            return None;
        }
        let mut buffer = vec![0u8; max];
        let mut length = buffer.len();
        let mut name = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid];
        // SAFETY: `buffer` is `length` writable bytes; the kernel writes at
        // most that many and stores how many it wrote in `length`.
        let read = unsafe {
            libc::sysctl(
                name.as_mut_ptr(),
                3,
                buffer.as_mut_ptr().cast::<c_void>(),
                &mut length,
                std::ptr::null_mut(),
                0,
            )
        };
        if read != 0 || length > buffer.len() {
            return None;
        }
        parse_procargs(&buffer[..length])
    }

    pub(super) fn working_dir(pid: i32) -> Option<String> {
        // SAFETY: the struct is plain integers and byte arrays, for which
        // all-zero is a valid value.
        let mut info: libc::proc_vnodepathinfo = unsafe { std::mem::zeroed() };
        let size = c_int::try_from(std::mem::size_of::<libc::proc_vnodepathinfo>()).ok()?;
        // SAFETY: `info` is `size` writable bytes of the type this flavour
        // of `proc_pidinfo` fills in.
        let filled = unsafe {
            libc::proc_pidinfo(
                pid,
                libc::PROC_PIDVNODEPATHINFO,
                0,
                (&mut info as *mut libc::proc_vnodepathinfo).cast::<c_void>(),
                size,
            )
        };
        if filled != size {
            return None;
        }
        let path = &info.pvi_cdir.vip_path;
        // SAFETY: the path is a contiguous array of C chars inside `info`;
        // reading its bytes for its own length stays inside it.
        let bytes: &[u8] = unsafe {
            std::slice::from_raw_parts(path as *const _ as *const u8, std::mem::size_of_val(path))
        };
        let end = bytes.iter().position(|byte| *byte == 0)?;
        Some(String::from_utf8_lossy(&bytes[..end]).into_owned())
    }
}

#[cfg(target_os = "linux")]
mod platform {
    pub(super) fn arguments(pid: i32) -> Option<Vec<String>> {
        let bytes = std::fs::read(format!("/proc/{pid}/cmdline")).ok()?;
        let bytes = bytes.strip_suffix(&[0]).unwrap_or(&bytes);
        if bytes.is_empty() {
            return None;
        }
        Some(
            bytes
                .split(|byte| *byte == 0)
                .map(|piece| String::from_utf8_lossy(piece).into_owned())
                .collect(),
        )
    }

    pub(super) fn working_dir(pid: i32) -> Option<String> {
        let path = std::fs::read_link(format!("/proc/{pid}/cwd")).ok()?;
        Some(path.to_string_lossy().into_owned())
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
mod platform {
    pub(super) fn arguments(_pid: i32) -> Option<Vec<String>> {
        None
    }

    pub(super) fn working_dir(_pid: i32) -> Option<String> {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(arguments: &[&str]) -> Option<String> {
        format_command(
            &arguments
                .iter()
                .map(|text| text.to_string())
                .collect::<Vec<_>>(),
        )
    }

    #[test]
    fn a_command_is_its_program_name_and_plain_words() {
        assert_eq!(line(&["/bin/sleep", "30"]).as_deref(), Some("sleep 30"));
        assert_eq!(line(&["-zsh"]).as_deref(), Some("zsh"));
        assert_eq!(line(&["npm", "run", "dev"]).as_deref(), Some("npm run dev"));
        assert_eq!(line(&["cargo", "test"]).as_deref(), Some("cargo test"));
        assert_eq!(
            line(&["vim", "/Users/me/notes.md"]).as_deref(),
            Some("vim notes.md")
        );
        assert_eq!(
            line(&["node", "/usr/local/bin/npm", "run", "dev"]).as_deref(),
            Some("node npm run")
        );
        assert_eq!(line(&[]), None);
        assert_eq!(line(&[""]), None);
    }

    #[test]
    fn a_command_never_carries_what_was_passed_to_it() {
        assert_eq!(
            line(&["mysql", "-pS3cret", "shop"]).as_deref(),
            Some("mysql")
        );
        assert_eq!(
            line(&[
                "curl",
                "-H",
                "Authorization: Bearer x",
                "https://api.example"
            ])
            .as_deref(),
            Some("curl")
        );
        assert_eq!(
            line(&["curl", "https://user:pw@example.com/x"]).as_deref(),
            Some("curl")
        );
        assert_eq!(
            line(&["python", "manage.py", "runserver", "0.0.0.0:8000"]).as_deref(),
            Some("python manage.py runserver")
        );
        assert_eq!(line(&["ssh", "user@host"]).as_deref(), Some("ssh"));
        assert_eq!(
            line(&["env", "TOKEN=abc", "deploy"]).as_deref(),
            Some("env")
        );
        assert_eq!(
            line(&["git", "commit", "the password is hunter2"]).as_deref(),
            Some("git commit")
        );
        assert_eq!(line(&["sh", "-c", "echo secret"]).as_deref(), Some("sh"));
        // Nothing after the first word that is held back, however plain.
        assert_eq!(
            line(&["tool", "--key", "abc", "run"]).as_deref(),
            Some("tool")
        );
        assert_eq!(line(&["a", "b\nc", "d"]).as_deref(), Some("a"));
    }

    #[test]
    fn a_long_command_is_cut() {
        let long = "x".repeat(500);
        let cut = line(&["echo", &long]).unwrap();
        assert_eq!(cut.chars().count(), MAX_COMMAND_CHARS);
        assert!(cut.ends_with('…'));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn procargs_are_split_into_the_arguments() {
        let mut bytes = 2i32.to_ne_bytes().to_vec();
        bytes.extend_from_slice(b"/bin/sleep\0\0\0\0sleep\x0030\0HOME=/x\0");
        assert_eq!(
            platform::parse_procargs(&bytes),
            Some(vec!["sleep".to_string(), "30".to_string()])
        );
        assert_eq!(platform::parse_procargs(&[1, 0]), None);
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn this_process_has_a_command_and_a_folder() {
        let pid = i32::try_from(std::process::id()).unwrap();
        assert!(command_line(pid, None).is_some());
        let here = std::env::current_dir().unwrap().canonicalize().unwrap();
        let told = std::path::PathBuf::from(working_dir(pid).unwrap());
        assert_eq!(told.canonicalize().unwrap(), here);
    }

    #[test]
    fn nothing_is_said_after_an_argument_that_names_nothing() {
        assert_eq!(line(&["ls", "/", "src"]).as_deref(), Some("ls"));
    }

    #[test]
    fn a_process_that_cannot_exist_has_no_command_and_no_folder() {
        for pid in [0, -1, i32::MAX] {
            assert_eq!(command_line(pid, None), None, "{pid}");
            assert_eq!(working_dir(pid), None, "{pid}");
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn procargs_that_make_no_sense_are_not_arguments() {
        let with_count = |count: i32, rest: &[u8]| {
            let mut bytes = count.to_ne_bytes().to_vec();
            bytes.extend_from_slice(rest);
            platform::parse_procargs(&bytes)
        };
        assert_eq!(with_count(-1, b"/bin/sleep\0sleep\0"), None);
        assert_eq!(with_count(1, b"/bin/sleep"), None, "the path never ends");
    }
}

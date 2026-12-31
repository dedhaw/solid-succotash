//! Calls that wait for the system, made from async code.

use std::time::{Duration, Instant};

use tokio::runtime::{Handle, RuntimeFlavor};

/// A call that takes longer is worth a line in the log.
const SLOW: Duration = Duration::from_secs(1);

/// Runs a call that can wait for the kernel or another process for as long as
/// that takes: opening a terminal, changing a file watch. `what` says which,
/// for the log.
///
/// Made directly on one of the runtime's threads, such a call can stop the
/// whole daemon and not only its own request, because that thread may be the
/// one that waits for the network for all others. This hands the thread's
/// duties to another one first. For work that does not need borrowed data
/// `tokio::task::spawn_blocking` does as well.
pub(crate) fn blocking<T>(what: &str, call: impl FnOnce() -> T) -> T {
    let started = Instant::now();
    let on_runtime = Handle::try_current()
        .is_ok_and(|runtime| runtime.runtime_flavor() == RuntimeFlavor::MultiThread);
    let result = if on_runtime {
        tokio::task::block_in_place(call)
    } else {
        // A plain thread, or a test's runtime with a single one.
        call()
    };
    let took = started.elapsed();
    if took > SLOW {
        tracing::warn!(what, ms = took.as_millis() as u64, "a system call was slow");
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    /// With one thread the call can only end if someone else takes over what
    /// that thread does: the task that ends it runs on the same runtime.
    #[test]
    fn the_runtime_goes_on_while_a_call_waits() {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .unwrap();
        let (release, released) = mpsc::channel();
        let waiting = runtime.spawn(async move {
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(20)).await;
                let _ = release.send(());
            });
            blocking("a test", || released.recv_timeout(Duration::from_secs(10)))
        });
        assert_eq!(runtime.block_on(waiting).unwrap(), Ok(()));
    }

    #[tokio::test]
    async fn it_also_runs_where_there_is_only_one_thread() {
        assert_eq!(blocking("a test", || 1), 1);
    }
}

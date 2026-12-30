//! Fakes for tests of this service, here and in the daemon's route tests.
//! With them a test never runs a real agent CLI or touches a real login.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex as StdMutex;

use async_trait::async_trait;

use super::CommandRunner;
use crate::{Error, EventBus, Result, SpawnRequest, Spawner};

/// Pretends some programs are installed under `/fake/bin`.
#[derive(Default)]
pub struct FakeRunner {
    /// program name -> (version line, exit code of any status command)
    installed: HashMap<String, (Option<String>, Option<i32>)>,
    calls: StdMutex<Vec<String>>,
}

impl FakeRunner {
    /// Marks `program` as installed. `version` is what its version command
    /// prints; `status` is the exit code of its sign-in status command.
    pub fn with(mut self, program: &str, version: Option<&str>, status: Option<i32>) -> Self {
        self.installed
            .insert(program.to_string(), (version.map(str::to_string), status));
        self
    }

    fn entry(&self, program: &Path) -> &(Option<String>, Option<i32>) {
        let name = program.file_name().unwrap().to_str().unwrap();
        &self.installed[name]
    }

    fn record(&self, program: &Path, args: &[String]) {
        self.calls
            .lock()
            .unwrap()
            .push(format!("{} {}", program.display(), args.join(" ")));
    }

    /// Every command run so far, as `"<program path> <args>"`.
    pub fn calls(&self) -> Vec<String> {
        self.calls.lock().unwrap().clone()
    }
}

#[async_trait]
impl CommandRunner for FakeRunner {
    fn locate(&self, program: &str) -> Option<PathBuf> {
        self.installed
            .contains_key(program)
            .then(|| PathBuf::from("/fake/bin").join(program))
    }

    async fn first_line(&self, program: &Path, args: &[String]) -> Option<String> {
        self.record(program, args);
        self.entry(program).0.clone()
    }

    async fn exit_code(&self, program: &Path, args: &[String]) -> Option<i32> {
        self.record(program, args);
        self.entry(program).1
    }

    fn env(&self) -> Vec<(String, String)> {
        vec![("PATH".into(), "/fake/bin".into())]
    }
}

/// Records spawn requests and hands out terminal ids `t1`, `t2`, ...
#[derive(Default)]
pub struct FakeSpawner {
    requests: StdMutex<Vec<SpawnRequest>>,
    fail: bool,
    /// When set, the "process" exits with this code before `spawn` returns.
    exits_at_once: Option<(EventBus, i32)>,
}

impl FakeSpawner {
    /// A spawner whose every spawn fails.
    pub fn failing() -> Self {
        Self {
            fail: true,
            ..Self::default()
        }
    }

    /// A spawner whose processes exit with `exit_code` before `spawn`
    /// returns, reported on `events` like the terminal feature would.
    pub fn exiting_at_once(events: &EventBus, exit_code: i32) -> Self {
        Self {
            exits_at_once: Some((events.clone(), exit_code)),
            ..Self::default()
        }
    }

    pub fn requests(&self) -> Vec<SpawnRequest> {
        self.requests.lock().unwrap().clone()
    }
}

#[async_trait]
impl Spawner for FakeSpawner {
    async fn spawn(&self, request: SpawnRequest) -> Result<String> {
        if self.fail {
            return Err(Error::other("no pty available"));
        }
        let id = {
            let mut requests = self.requests.lock().unwrap();
            requests.push(request);
            format!("t{}", requests.len())
        };
        if let Some((events, exit_code)) = &self.exits_at_once {
            events.publish(
                "terminal",
                "exited",
                serde_json::json!({ "id": id, "exit_code": exit_code }),
            );
            tokio::task::yield_now().await;
        }
        Ok(id)
    }
}

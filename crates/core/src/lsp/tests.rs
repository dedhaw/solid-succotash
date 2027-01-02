//! Service tests with a stand-in for a language server: a script under the
//! name of a real one, in a folder that is all of the search path.

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use super::*;
use crate::EventBus;

/// Runs git for test setup, ignoring the user's and the system's git config.
fn git(dir: &Path, args: &[&str]) {
    let output = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .output()
        .expect("git runs");
    assert!(
        output.status.success(),
        "git {args:?} failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

/// Sends back every message it is sent: what reaches it is already framed.
const ECHO: &str = "#!/bin/sh\nexec cat\n";

struct Fixture {
    _tmp: tempfile::TempDir,
    root: PathBuf,
    ctx: Context,
    worktrees: Arc<worktrees::Service>,
    service: Service,
}

impl Fixture {
    fn new() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        // Canonical, because git reports canonical paths.
        let root = tmp.path().canonicalize().unwrap();
        let ctx = Context {
            events: EventBus::new(),
            data_dir: root.join("data"),
        };
        std::fs::create_dir_all(root.join("bin")).unwrap();
        let worktrees = Arc::new(worktrees::Service::new(ctx.clone()));
        Self {
            service: Self::service(&ctx, &worktrees, &root),
            worktrees,
            ctx,
            root,
            _tmp: tmp,
        }
    }

    /// `/bin` is on the path for `cat`, not for a language server.
    fn service(ctx: &Context, worktrees: &Arc<worktrees::Service>, root: &Path) -> Service {
        let path = std::env::join_paths([root.join("bin"), "/bin".into(), "/usr/bin".into()]);
        Service::with_search_path(ctx.clone(), worktrees.clone(), path.unwrap())
    }

    /// The service as it is after the daemon started again.
    fn again(&self) -> Service {
        Self::service(&self.ctx, &self.worktrees, &self.root)
    }

    /// Puts a program on the search path.
    fn install(&self, name: &str, script: &str) {
        program(&self.root.join("bin"), name, script);
    }

    /// A registered repository.
    async fn repo(&self, name: &str) -> String {
        let dir = self.root.join(name);
        std::fs::create_dir_all(&dir).unwrap();
        git(&dir, &["init", "--quiet", "--initial-branch=main"]);
        let dir = dir.to_str().unwrap().to_string();
        self.worktrees.add_repo(&dir).await.unwrap();
        dir
    }

    fn found(servers: &Servers, id: &str) -> Option<String> {
        let server = servers.servers.iter().find(|server| server.id == id);
        server.unwrap().program.clone()
    }
}

fn program(folder: &Path, name: &str, script: &str) {
    std::fs::create_dir_all(folder).unwrap();
    let file = folder.join(name);
    std::fs::write(&file, script).unwrap();
    std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
}

async fn next(session: &mut Session) -> Option<String> {
    tokio::time::timeout(Duration::from_secs(20), session.recv())
        .await
        .expect("the server answers or ends")
}

#[tokio::test]
async fn no_server_starts_in_a_repository_before_the_user_said_it_may() {
    let fixture = Fixture::new();
    fixture.install("rust-analyzer", ECHO);
    let repo = fixture.repo("repo").await;
    let other = fixture.repo("other").await;

    let servers = fixture.service.servers(&repo).await.unwrap();
    assert!(!servers.approved);
    assert_eq!(
        Fixture::found(&servers, "rust").as_deref(),
        Some("rust-analyzer")
    );
    assert!(matches!(
        fixture.service.start(&repo, "rust").await,
        Err(Refused::NotApproved)
    ));

    let mut events = fixture.ctx.events.subscribe();
    let servers = fixture.service.approve(&repo, true).await.unwrap();
    assert!(servers.approved);
    let event = events.recv().await.unwrap();
    assert_eq!(
        (event.topic.as_str(), event.kind.as_str()),
        ("lsp", "changed")
    );
    assert_eq!(event.payload["repo"], servers.repo);
    assert_eq!(event.payload["approved"], true);
    assert!(fixture.service.start(&repo, "rust").await.is_ok());
    // The answer was for one repository.
    assert!(matches!(
        fixture.service.start(&other, "rust").await,
        Err(Refused::NotApproved)
    ));
    // It is kept, and it can be taken back.
    assert!(fixture.again().servers(&repo).await.unwrap().approved);
    assert!(
        !fixture
            .service
            .approve(&repo, false)
            .await
            .unwrap()
            .approved
    );
    assert!(matches!(
        fixture.service.start(&repo, "rust").await,
        Err(Refused::NotApproved)
    ));
    assert!(!fixture.again().servers(&repo).await.unwrap().approved);
}

#[tokio::test]
async fn another_repository_at_the_same_path_is_asked_about_again() {
    let fixture = Fixture::new();
    fixture.install("rust-analyzer", ECHO);
    let repo = fixture.repo("repo").await;
    fixture.service.approve(&repo, true).await.unwrap();

    std::fs::remove_dir_all(&repo).unwrap();
    std::fs::create_dir_all(&repo).unwrap();
    git(
        Path::new(&repo),
        &["init", "--quiet", "--initial-branch=main"],
    );
    assert!(!fixture.service.servers(&repo).await.unwrap().approved);

    // And one taken off the list and added again.
    fixture.service.approve(&repo, true).await.unwrap();
    let id = fixture.worktrees.repos()[0].id.clone();
    fixture.worktrees.remove_repo(&id).unwrap();
    fixture.worktrees.add_repo(&repo).await.unwrap();
    assert!(!fixture.service.servers(&repo).await.unwrap().approved);
}

#[tokio::test]
async fn a_folder_that_is_no_registered_worktree_gets_nothing() {
    let fixture = Fixture::new();
    fixture.install("rust-analyzer", ECHO);
    let repo = fixture.repo("repo").await;
    fixture.service.approve(&repo, true).await.unwrap();
    std::fs::create_dir_all(Path::new(&repo).join("src")).unwrap();
    let plain = fixture.root.join("plain");
    std::fs::create_dir_all(&plain).unwrap();

    for root in [format!("{repo}/src"), plain.to_str().unwrap().to_string()] {
        assert!(matches!(
            fixture.service.servers(&root).await,
            Err(Error::NotFound(_))
        ));
        assert!(matches!(
            fixture.service.start(&root, "rust").await,
            Err(Refused::Failed(Error::NotFound(_)))
        ));
    }
    assert!(matches!(
        fixture.service.start(&repo, "cobol").await,
        Err(Refused::Failed(Error::NotFound(_)))
    ));
}

#[tokio::test]
async fn messages_go_to_the_server_and_come_back_one_at_a_time() {
    let fixture = Fixture::new();
    fixture.install("rust-analyzer", ECHO);
    let repo = fixture.repo("repo").await;
    fixture.service.approve(&repo, true).await.unwrap();

    let mut session = fixture.service.start(&repo, "rust").await.ok().unwrap();
    session
        .send(r#"{"id":1,"method":"initialize"}"#)
        .await
        .unwrap();
    session.send(r#"{"text":"é→"}"#).await.unwrap();
    assert_eq!(
        next(&mut session).await.as_deref(),
        Some(r#"{"id":1,"method":"initialize"}"#)
    );
    assert_eq!(
        next(&mut session).await.as_deref(),
        Some(r#"{"text":"é→"}"#)
    );
}

#[tokio::test]
async fn a_server_is_started_in_the_worktree_with_the_search_path() {
    let fixture = Fixture::new();
    // Says where it is and what it was started with, as one message.
    fixture.install(
        "typescript-language-server",
        "#!/bin/sh\nbody=\"[\\\"$(pwd)\\\",\\\"$*\\\",\\\"$PATH\\\"]\"\nprintf 'Content-Length: %s\\r\\n\\r\\n%s' \"${#body}\" \"$body\"\n",
    );
    let repo = fixture.repo("repo").await;
    fixture.service.approve(&repo, true).await.unwrap();

    let mut session = fixture
        .service
        .start(&repo, "typescript")
        .await
        .ok()
        .unwrap();
    let said: Vec<String> = serde_json::from_str(&next(&mut session).await.unwrap()).unwrap();
    assert_eq!(said[0], repo);
    assert_eq!(said[1], "--stdio");
    assert!(said[2].starts_with(fixture.root.join("bin").to_str().unwrap()));
    // It ended by itself: that is the end of the messages, not a wait.
    assert_eq!(next(&mut session).await, None);
}

#[tokio::test]
async fn the_projects_own_program_comes_first_and_a_missing_one_is_named() {
    let fixture = Fixture::new();
    let repo = fixture.repo("repo").await;
    fixture.service.approve(&repo, true).await.unwrap();

    let servers = fixture.service.servers(&repo).await.unwrap();
    assert_eq!(Fixture::found(&servers, "python"), None);
    let Err(Refused::NotInstalled(install)) = fixture.service.start(&repo, "python").await else {
        panic!("a server that is not there was started");
    };
    assert_eq!(install, "npm install -g pyright");

    // The second choice is taken when the first is not there.
    fixture.install("pylsp", ECHO);
    let servers = fixture.service.servers(&repo).await.unwrap();
    assert_eq!(Fixture::found(&servers, "python").as_deref(), Some("pylsp"));

    fixture.install("typescript-language-server", "#!/bin/sh\nexit 1\n");
    program(
        &Path::new(&repo).join("node_modules/.bin"),
        "typescript-language-server",
        ECHO,
    );
    let mut session = fixture
        .service
        .start(&repo, "typescript")
        .await
        .ok()
        .unwrap();
    session.send("{}").await.unwrap();
    assert_eq!(next(&mut session).await.as_deref(), Some("{}"));
}

#[tokio::test]
async fn a_server_ends_with_its_session_and_what_it_started_ends_too() {
    let fixture = Fixture::new();
    // Starts a helper that would outlive it, and says both numbers.
    fixture.install(
        "gopls",
        "#!/bin/sh\nsleep 600 &\nbody=\"[$$,$!]\"\nprintf 'Content-Length: %s\\r\\n\\r\\n%s' \"${#body}\" \"$body\"\nexec cat\n",
    );
    let repo = fixture.repo("repo").await;
    fixture.service.approve(&repo, true).await.unwrap();

    let mut session = fixture.service.start(&repo, "go").await.ok().unwrap();
    let ids: Vec<i32> = serde_json::from_str(&next(&mut session).await.unwrap()).unwrap();
    let alive = |id: i32| {
        let status = Command::new("kill").args(["-0", &id.to_string()]).output();
        status.unwrap().status.success()
    };
    assert!(alive(ids[0]) && alive(ids[1]));
    drop(session);
    for _ in 0..200 {
        if !alive(ids[0]) && !alive(ids[1]) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(!alive(ids[0]), "the server still runs");
    assert!(!alive(ids[1]), "what the server started still runs");
}

#[tokio::test]
async fn only_so_many_servers_run_at_once() {
    let fixture = Fixture::new();
    fixture.install("rust-analyzer", ECHO);
    let repo = fixture.repo("repo").await;
    fixture.service.approve(&repo, true).await.unwrap();

    let mut sessions = Vec::new();
    for _ in 0..MAX_SESSIONS {
        sessions.push(fixture.service.start(&repo, "rust").await.ok().unwrap());
    }
    assert!(matches!(
        fixture.service.start(&repo, "rust").await,
        Err(Refused::TooMany)
    ));
    sessions.pop();
    assert!(fixture.service.start(&repo, "rust").await.is_ok());
}

#[tokio::test]
async fn a_tool_rustup_only_stands_in_for_is_not_there() {
    let fixture = Fixture::new();
    // As rustup lays it out: the tool is a link to rustup, which knows
    // whether the toolchain has it.
    fixture.install(
        "rustup",
        "#!/bin/sh\ntest -e \"$(dirname \"$0\")/has-it\" || exit 1\ntest \"$1\" = which && exit 0\nexec cat\n",
    );
    let bin = fixture.root.join("bin");
    std::os::unix::fs::symlink("rustup", bin.join("rust-analyzer")).unwrap();
    let repo = fixture.repo("repo").await;
    fixture.service.approve(&repo, true).await.unwrap();

    let servers = fixture.service.servers(&repo).await.unwrap();
    assert_eq!(Fixture::found(&servers, "rust"), None);
    assert!(matches!(
        fixture.service.start(&repo, "rust").await,
        Err(Refused::NotInstalled("rustup component add rust-analyzer"))
    ));

    std::fs::write(bin.join("has-it"), "").unwrap();
    let servers = fixture.service.servers(&repo).await.unwrap();
    assert_eq!(
        Fixture::found(&servers, "rust").as_deref(),
        Some("rust-analyzer")
    );
    assert!(fixture.service.start(&repo, "rust").await.is_ok());
}

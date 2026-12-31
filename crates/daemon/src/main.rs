use std::io::IsTerminal;
use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{bail, Context as _};
use clap::Parser;
use tokio::net::TcpListener;
use workspace_core::Core;
use workspace_daemon::{data_lock, token_file};

/// The Workspace daemon: owns worktrees, agents and terminals on this machine.
#[derive(Parser)]
#[command(name = "workspaced", version)]
struct Args {
    /// Address to listen on. Use a mesh VPN address (for example your
    /// Tailscale IP) to reach this machine from other devices.
    #[arg(long, env = "WORKSPACE_HOST", default_value = "127.0.0.1")]
    host: IpAddr,

    #[arg(long, env = "WORKSPACE_PORT", default_value_t = 7433)]
    port: u16,

    /// Token clients must present. Required unless listening on loopback,
    /// where one is made and kept in the data directory if none is given.
    #[arg(long, env = "WORKSPACE_TOKEN", hide_env_values = true)]
    token: Option<String>,

    /// Where the daemon keeps its state. Defaults to the platform data dir.
    #[arg(long, env = "WORKSPACE_DATA_DIR")]
    data_dir: Option<PathBuf>,
}

fn main() -> anyhow::Result<()> {
    let args = Args::parse();
    // It has been read. What the daemon starts (terminals, agents, git and its
    // hooks) inherits its environment, and has no business with the token.
    // Before anything else runs: the environment is not safe to change while
    // another thread reads it.
    std::env::remove_var("WORKSPACE_TOKEN");
    let runtime = tokio::runtime::Runtime::new()?;
    let ended = runtime.block_on(run(args));
    // Dropped, it would wait for a write to a disk that hangs, for good. It
    // needs a moment to take down agents that would not leave.
    runtime.shutdown_timeout(Duration::from_millis(250));
    ended
}

async fn run(args: Args) -> anyhow::Result<()> {
    workspace_daemon::logging::init();

    let token = args.token.filter(|t| !t.is_empty());
    if !args.host.is_loopback() && token.is_none() {
        bail!(
            "refusing to listen on {} without a token: anyone who can reach that \
             address could run commands on this machine. Pass --token or set WORKSPACE_TOKEN.",
            args.host
        );
    }

    let data_dir = match args.data_dir {
        Some(dir) => dir,
        None => dirs::data_dir()
            .context("no platform data directory; pass --data-dir")?
            .join("workspace"),
    };
    data_lock::own(&data_dir)?;
    workspace_daemon::logging::open_file(&data_dir);
    let addr = SocketAddr::new(args.host, args.port);
    // Before `Core::new`, which carries on what was running: that is not to
    // start for a daemon that ends right here.
    let listener = TcpListener::bind(addr)
        .await
        .with_context(|| format!("could not listen on {addr}"))?;
    // `/monitor-pr` in a chat runs it (ADR-025). First, so that an agent that
    // is carried on finds it.
    workspace_core::agents::skills::install_at_start();
    let core = Arc::new(Core::new(&data_dir)?);
    let (token, made) = match token {
        Some(token) => (token, false),
        None => {
            let token = token_file::load_or_create(&data_dir).with_context(|| {
                let path = token_file::path(&data_dir);
                format!("could not read or save the token in {}", path.display())
            })?;
            (token, true)
        }
    };

    tracing::info!(%addr, data_dir = %data_dir.display(), "workspaced listening");
    if made {
        let path = token_file::path(&data_dir);
        // Not into a log file: those are kept, copied and shared.
        if std::io::stderr().is_terminal() {
            eprintln!("\n  Token: {token}\n  (kept in {})\n", path.display());
        } else {
            eprintln!("Clients need the token in {}", path.display());
        }
    }

    tokio::select! {
        result = workspace_daemon::serve(core.clone(), listener, Some(token)) => result?,
        () = asked_to_stop() => {
            tracing::info!("shutting down");
            // Before the terminals die with this process, so that they are
            // remembered as running and come back next time.
            core.quit().await;
        }
    }
    Ok(())
}

/// Waits for Ctrl+C, or for the SIGTERM that `kill`, service managers and a
/// machine shutting down send.
async fn asked_to_stop() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        if let Ok(mut terminate) = signal(SignalKind::terminate()) {
            tokio::select! {
                _ = tokio::signal::ctrl_c() => {}
                _ = terminate.recv() => {}
            }
            return;
        }
    }
    let _ = tokio::signal::ctrl_c().await;
}

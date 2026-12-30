use std::{net::SocketAddr, time::Duration};

use clap::Parser;
use workspace_relay::{Config, Relay};

/// The Workspace relay server.
#[derive(Parser)]
#[command(name = "workspace-relay", version)]
struct Args {
    #[arg(long, env = "WORKSPACE_RELAY_ADDR", default_value = "127.0.0.1:7434")]
    addr: SocketAddr,

    /// Secret daemons must present to register. Required unless the relay
    /// listens on loopback. Prefer the environment variable: a command-line
    /// argument is visible to other users in the process list.
    #[arg(long, env = "WORKSPACE_RELAY_SECRET", hide_env_values = true)]
    secret: Option<String>,

    /// Seconds a client waits for the daemon's answer before a 504.
    #[arg(long, env = "WORKSPACE_RELAY_TIMEOUT_SECS", default_value_t = 30)]
    timeout_secs: u64,

    /// Largest request or response body, in bytes (at most 32 MiB).
    #[arg(long, env = "WORKSPACE_RELAY_MAX_BODY_BYTES", default_value_t = 8 * 1024 * 1024)]
    max_body_bytes: usize,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt().init();
    let args = Args::parse();

    let secret = args.secret.filter(|secret| !secret.is_empty());
    workspace_relay::check_listen_address(&args.addr, secret.as_deref())
        .map_err(anyhow::Error::msg)?;
    if secret.is_none() {
        tracing::warn!("no registration secret set; any local process can register a daemon");
    }

    let relay = Relay::new(Config {
        secret,
        request_timeout: Duration::from_secs(args.timeout_secs.max(1)),
        max_body_bytes: args.max_body_bytes,
        ..Config::default()
    });
    let listener = tokio::net::TcpListener::bind(args.addr).await?;
    tracing::info!(addr = %args.addr, "workspace-relay listening");
    axum::serve(listener, relay.router()).await?;
    Ok(())
}

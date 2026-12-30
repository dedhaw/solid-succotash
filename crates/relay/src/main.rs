use std::net::SocketAddr;

use clap::Parser;

/// The Workspace relay server.
#[derive(Parser)]
#[command(name = "workspace-relay", version)]
struct Args {
    #[arg(long, env = "WORKSPACE_RELAY_ADDR", default_value = "127.0.0.1:7434")]
    addr: SocketAddr,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt().init();
    let args = Args::parse();
    let listener = tokio::net::TcpListener::bind(args.addr).await?;
    tracing::info!(addr = %args.addr, "workspace-relay listening");
    axum::serve(listener, workspace_relay::app()).await?;
    Ok(())
}

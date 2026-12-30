//! Asking an address whether it runs the Workspace daemon.

use std::net::IpAddr;
use std::time::Duration;

use futures_util::{stream, StreamExt};
use workspace_protocol::network::ProbeResult;
use workspace_protocol::Health;

use crate::{Error, Result};

/// The `name` a Workspace daemon reports from `GET /health`.
const DAEMON_NAME: &str = "workspaced";
/// How many addresses are asked at the same time.
const PARALLEL: usize = 8;
/// A health response is tiny; anything bigger is not ours.
const MAX_BODY: usize = 4096;
/// Upper bound on addresses in one request.
pub const MAX_ADDRESSES: usize = 64;

pub struct Prober {
    client: reqwest::Client,
}

impl Prober {
    pub fn new(timeout: Duration) -> Self {
        let client = reqwest::Client::builder()
            .timeout(timeout)
            .connect_timeout(timeout)
            // Mesh addresses are reached directly, and a health check that
            // redirects elsewhere is not a Workspace daemon.
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("a plain HTTP client always builds");
        Self { client }
    }

    /// Asks one address. Never fails: anything unexpected is "not reachable"
    /// or "not Workspace".
    pub async fn probe(&self, address: &str, port: u16) -> ProbeResult {
        let url = base_url(address, port);
        let mut result = ProbeResult {
            address: address.to_owned(),
            port,
            url: url.clone(),
            reachable: false,
            workspace: false,
            version: None,
        };
        let Ok(mut response) = self.client.get(format!("{url}/health")).send().await else {
            return result;
        };
        result.reachable = true;
        if !response.status().is_success() {
            return result;
        }
        let mut body = Vec::new();
        while let Ok(Some(chunk)) = response.chunk().await {
            body.extend_from_slice(&chunk);
            if body.len() > MAX_BODY {
                return result;
            }
        }
        if let Ok(health) = serde_json::from_slice::<Health>(&body) {
            if health.name == DAEMON_NAME {
                result.workspace = true;
                result.version = Some(health.version);
            }
        }
        result
    }

    /// Asks several addresses, a handful at a time. Results are in the order
    /// the addresses were given.
    pub async fn probe_all(&self, addresses: Vec<String>, port: u16) -> Vec<ProbeResult> {
        stream::iter(addresses)
            .map(|address| async move { self.probe(&address, port).await })
            .buffered(PARALLEL)
            .collect()
            .await
    }
}

/// `http://host:port`, with brackets around an IPv6 address.
pub fn base_url(address: &str, port: u16) -> String {
    match address.parse::<IpAddr>() {
        Ok(IpAddr::V6(ip)) => format!("http://[{ip}]:{port}"),
        _ => format!("http://{address}:{port}"),
    }
}

/// Accepts an IP address or a host name and nothing else: no scheme, port,
/// path, credentials or whitespace. Returns the cleaned-up form.
pub fn validate_address(input: &str) -> Result<String> {
    let text = input.trim();
    let unbracketed = text
        .strip_prefix('[')
        .and_then(|rest| rest.strip_suffix(']'))
        .unwrap_or(text);
    if let Ok(ip) = unbracketed.parse::<IpAddr>() {
        return Ok(ip.to_string());
    }
    let is_host_name = !text.is_empty()
        && text.len() <= 253
        && text.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        });
    if is_host_name {
        Ok(text.to_ascii_lowercase())
    } else {
        Err(Error::Invalid(format!(
            "not an IP address or host name: {input:?}"
        )))
    }
}

#[cfg(test)]
mod tests {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use super::*;

    /// Serves the same canned HTTP response to every connection. Returns the
    /// port it listens on (on 127.0.0.1).
    async fn serve(status_line: &'static str, body: String) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let body = body.clone();
                tokio::spawn(async move {
                    let mut request = [0u8; 2048];
                    let _ = socket.read(&mut request).await;
                    let response = format!(
                        "HTTP/1.1 {status_line}\r\ncontent-type: application/json\r\n\
                         content-length: {}\r\nconnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = socket.write_all(response.as_bytes()).await;
                    let _ = socket.shutdown().await;
                });
            }
        });
        port
    }

    /// A port on 127.0.0.1 that nothing is listening on.
    async fn closed_port() -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        listener.local_addr().unwrap().port()
    }

    fn prober() -> Prober {
        Prober::new(Duration::from_secs(2))
    }

    #[tokio::test]
    async fn recognises_a_workspace_daemon() {
        let port = serve(
            "200 OK",
            r#"{"name":"workspaced","version":"1.2.3"}"#.into(),
        )
        .await;
        let result = prober().probe("127.0.0.1", port).await;
        assert_eq!(
            result,
            ProbeResult {
                address: "127.0.0.1".into(),
                port,
                url: format!("http://127.0.0.1:{port}"),
                reachable: true,
                workspace: true,
                version: Some("1.2.3".into()),
            }
        );
    }

    #[tokio::test]
    async fn another_http_server_is_reachable_but_not_workspace() {
        let other_json = serve("200 OK", r#"{"name":"grafana","version":"9"}"#.into()).await;
        let html = serve("200 OK", "<html>hello</html>".into()).await;
        let not_found = serve("404 Not Found", "{}".into()).await;
        let huge = serve("200 OK", "x".repeat(100_000)).await;

        for port in [other_json, html, not_found, huge] {
            let result = prober().probe("127.0.0.1", port).await;
            assert!(result.reachable, "port {port}");
            assert!(!result.workspace, "port {port}");
            assert_eq!(result.version, None);
        }
    }

    #[tokio::test]
    async fn a_redirect_to_a_daemon_does_not_count() {
        let real = serve("200 OK", r#"{"name":"workspaced","version":"1"}"#.into()).await;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut request = [0u8; 2048];
                let _ = socket.read(&mut request).await;
                let response = format!(
                    "HTTP/1.1 302 Found\r\nlocation: http://127.0.0.1:{real}/health\r\n\
                     content-length: 0\r\nconnection: close\r\n\r\n"
                );
                let _ = socket.write_all(response.as_bytes()).await;
            }
        });
        let result = prober().probe("127.0.0.1", port).await;
        assert!(result.reachable && !result.workspace);
    }

    #[tokio::test]
    async fn a_closed_port_is_not_reachable() {
        let port = closed_port().await;
        let result = prober().probe("127.0.0.1", port).await;
        assert!(!result.reachable);
        assert!(!result.workspace);
    }

    #[tokio::test]
    async fn a_silent_server_times_out_as_not_reachable() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let mut held = Vec::new();
            while let Ok((socket, _)) = listener.accept().await {
                held.push(socket); // accept, then say nothing
            }
        });
        let started = std::time::Instant::now();
        let result = Prober::new(Duration::from_millis(200))
            .probe("127.0.0.1", port)
            .await;
        assert!(!result.reachable && !result.workspace);
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[tokio::test]
    async fn many_addresses_keep_their_order() {
        let up = serve("200 OK", r#"{"name":"workspaced","version":"1"}"#.into()).await;
        // Same port on IPv6 loopback: the test server only listens on IPv4.
        let results = prober()
            .probe_all(
                vec!["::1".into(), "127.0.0.1".into(), "localhost".into()],
                up,
            )
            .await;
        assert_eq!(results.len(), 3);
        assert_eq!(results[0].address, "::1");
        assert_eq!(results[0].url, format!("http://[::1]:{up}"));
        assert!(!results[0].workspace);
        assert!(results[1].workspace);
        assert_eq!(results[2].address, "localhost");
    }

    #[test]
    fn accepts_addresses_and_host_names_only() {
        assert_eq!(validate_address(" 100.64.0.2 ").unwrap(), "100.64.0.2");
        assert_eq!(validate_address("[fd7a::1]").unwrap(), "fd7a::1");
        assert_eq!(validate_address("FD7A::1").unwrap(), "fd7a::1");
        assert_eq!(
            validate_address("Build-Box.example.ts.net").unwrap(),
            "build-box.example.ts.net"
        );

        for bad in [
            "",
            "http://100.64.0.2",
            "100.64.0.2:7433",
            "host/path",
            "user@host",
            "host name",
            "host?x=1",
            "host#frag",
            "-leading.example",
            "double..dot",
            "100.64.0.2\r\nHost: evil",
        ] {
            assert!(validate_address(bad).is_err(), "{bad:?} should be rejected");
        }
        assert!(validate_address(&"a".repeat(300)).is_err());
    }

    #[test]
    fn urls_bracket_ipv6() {
        assert_eq!(base_url("100.64.0.2", 7433), "http://100.64.0.2:7433");
        assert_eq!(base_url("fd7a::1", 7433), "http://[fd7a::1]:7433");
        assert_eq!(base_url("box.example", 80), "http://box.example:80");
    }
}

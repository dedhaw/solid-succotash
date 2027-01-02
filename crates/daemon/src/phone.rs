//! Lets a phone reach the daemon inside the desktop app (ADR-028).
//!
//! That daemon listens on loopback, on a random port, with a token that is new
//! at every launch. When the user switches this on, the same [`Core`] is also
//! served where a phone can find it again: on this machine's mesh VPN
//! addresses, and on 127.0.0.1 for the iPhone simulator, on a port that is
//! remembered, with a token that is kept.
//!
//! It never listens on every interface or on an address no VPN reported.

use std::collections::HashMap;
use std::io::{self, ErrorKind};
use std::net::{IpAddr, Ipv4Addr, Shutdown, SocketAddr};
use std::ops::RangeInclusive;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, Mutex as StdMutex, Weak};
use std::task::{Context, Poll};
use std::time::Duration;

use axum::serve::Listener;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Mutex;
use tokio::task::JoinHandle;
use workspace_core::network::base_url;
use workspace_core::{Core, Error, Result};
use workspace_protocol::network::{PhoneAccess, ProviderKind, ProviderStatus, DEFAULT_DAEMON_PORT};

use crate::{auth::Token, routes::pair::Pairing, token_file, Access};

/// Where it listens: the first that is free, and from then on the same.
const PORTS: RangeInclusive<u16> = DEFAULT_DAEMON_PORT..=7443;

/// How often it looks whether a VPN came up or has another address.
const LOOK_EVERY: Duration = Duration::from_secs(30);

/// How long a program on this machine may take to answer that it has a port.
const TAKEN_LIMIT: Duration = Duration::from_millis(300);

const LOOPBACK: IpAddr = IpAddr::V4(Ipv4Addr::LOCALHOST);
const FILE: &str = "phone-access.json";

/// The switch, and what is open while it is on.
#[derive(Clone)]
pub struct Phone(Arc<Shared>);

struct Shared {
    core: Arc<Core>,
    ports: RangeInclusive<u16>,
    pairing: Pairing,
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    saved: Saved,
    /// Nothing is opened without it.
    token: Option<String>,
    /// All on one port.
    open: Vec<Open>,
    problem: Option<String>,
}

/// What is remembered across launches. The token has a file of its own.
#[derive(Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
struct Saved {
    on: bool,
    port: Option<u16>,
}

/// An address to listen on, and the VPN it belongs to (none: loopback).
type Place = (IpAddr, Option<ProviderKind>);

impl Phone {
    /// As it was left at the last launch: off, if it was never switched on.
    /// Must be called from inside a Tokio runtime. Does not wait for ports.
    pub fn start(core: Arc<Core>) -> Self {
        Self::start_with(core, PORTS, LOOK_EVERY)
    }

    /// [`Phone::start`] with other ports to choose from, looking at the VPNs
    /// more often. For tests.
    pub fn start_with(core: Arc<Core>, ports: RangeInclusive<u16>, look_every: Duration) -> Self {
        let saved = read(&path(&core.ctx.data_dir));
        let phone = Self(Arc::new(Shared {
            core,
            ports,
            pairing: Pairing::new(Token::new(None)),
            state: Mutex::new(State {
                saved,
                ..State::default()
            }),
        }));
        tokio::spawn(watch(Arc::downgrade(&phone.0), look_every));
        phone
    }

    /// Codes made here are traded for the token that is kept, and for none
    /// while this is off.
    pub(crate) fn pairing(&self) -> Pairing {
        self.0.pairing.clone()
    }

    pub async fn status(&self) -> PhoneAccess {
        let state = self.0.state.lock().await;
        let url = |open: &Open| base_url(&open.address.to_string(), open.port);
        let (local, mesh): (Vec<_>, Vec<_>) =
            state.open.iter().partition(|open| open.vpn.is_none());
        PhoneAccess {
            on: state.saved.on,
            port: state.open.first().map(|open| open.port),
            urls: mesh.into_iter().map(url).collect(),
            local_url: local.into_iter().map(url).next(),
            problem: state.problem.clone(),
        }
    }

    /// Switches it on or off, and remembers that. Once this returns after
    /// "off", nothing listens and nobody is connected.
    pub async fn set(&self, on: bool) -> Result<PhoneAccess> {
        let mut state = self.0.state.lock().await;
        let saved = Saved { on, ..state.saved };
        if on {
            self.save(saved).await?;
            state.saved = saved;
            drop(state);
            self.look().await;
        } else {
            state.saved = saved;
            self.0.pairing.hand_over(Token::new(None));
            close(std::mem::take(&mut state.open)).await;
            // Read again next time: who deletes the file wants a new one.
            state.token = None;
            state.problem = None;
            tracing::info!("phone access is off");
            self.save(saved).await.map_err(|error| {
                Error::other(format!(
                    "Phones are cut off now, but that could not be saved, so they \
                     can connect again after a restart: {error}"
                ))
            })?;
            drop(state);
        }
        Ok(self.status().await)
    }

    /// Opens what should be open and is not, and closes what should not be.
    /// While it is off this does nothing, and asks no VPN.
    async fn look(&self) {
        if !self.0.state.lock().await.saved.on {
            return;
        }
        // Takes seconds when a tool hangs. Without the lock, so that switching
        // off does not wait for it.
        let providers = self.0.core.network.providers().await;
        let mut state = self.0.state.lock().await;
        if state.saved.on {
            state.problem = self.open(&mut state, &providers).await.err();
        }
    }

    /// `Err` is what to tell the user. What could be opened is open then too.
    async fn open(
        &self,
        state: &mut State,
        providers: &[ProviderStatus],
    ) -> std::result::Result<(), String> {
        let token = match &state.token {
            Some(token) => token.clone(),
            None => {
                let token = self.load_token().await.map_err(|error| {
                    format!("The token for your phone could not be read or saved: {error}.")
                })?;
                self.0.pairing.hand_over(Token::new(Some(token.clone())));
                state.token.insert(token).clone()
            }
        };

        let wanted = places(providers);
        let (keep, gone) = std::mem::take(&mut state.open)
            .into_iter()
            .partition(|open| still_there(open, &wanted, providers));
        state.open = keep;
        close(gone).await;

        let mut missing = wanted.clone();
        missing.retain(|(address, _)| !state.open.iter().any(|open| open.address == *address));
        if missing.is_empty() {
            return Ok(());
        }

        let mut problem = None;
        if let Some(port) = state.open.first().map(|open| open.port) {
            let mut taken = false;
            for place in missing {
                match bind(place.0, port).await {
                    Ok(listener) => state.open.push(self.serve(listener, place, port, &token)),
                    Err(error) => {
                        taken |= error.kind() == ErrorKind::AddrInUse;
                        problem = Some(cannot_listen(place.0, port, &error));
                    }
                }
            }
            // A phone that is connected, or was, knows this port. Without one
            // there is nobody to lose by taking another.
            if !taken || state.open.iter().any(|open| open.vpn.is_some()) {
                return problem.map_or(Ok(()), Err);
            }
            close(std::mem::take(&mut state.open)).await;
            problem = None;
        }

        let ports = &self.0.ports;
        let remembered = state.saved.port.filter(|port| ports.contains(port));
        for port in remembered.into_iter().chain(ports.clone()) {
            let Some(bound) = bind_all(&wanted, port).await else {
                continue;
            };
            for (place, bound) in bound {
                match bound {
                    Ok(listener) => state.open.push(self.serve(listener, place, port, &token)),
                    Err(error) => problem = Some(cannot_listen(place.0, port, &error)),
                }
            }
            tracing::info!(port, addresses = state.open.len(), "phone access is on");
            let saved = Saved {
                port: Some(port),
                ..state.saved
            };
            if saved != state.saved {
                state.saved = saved;
                if let Err(error) = self.save(saved).await {
                    tracing::warn!(%error, "could not remember the port for phones");
                }
            }
            return problem.map_or(Ok(()), Err);
        }
        Err(format!(
            "Other programs use all ports from {} to {}. Quit one of them, and Workspace tries again.",
            ports.start(),
            ports.end()
        ))
    }

    fn serve(&self, listener: TcpListener, (address, vpn): Place, port: u16, token: &str) -> Open {
        let sockets = Arc::new(Sockets::default());
        let listener = Tracked {
            listener,
            sockets: sockets.clone(),
        };
        // No `phone` in there: a phone cannot switch this.
        let access = Access {
            token: Token::new(Some(token.into())),
            pairing: self.pairing(),
            phone: None,
        };
        let app = crate::app_with(self.0.core.clone(), access);
        let task = tokio::spawn(async move {
            if let Err(error) = axum::serve(listener, app).await {
                tracing::error!(%error, "stopped listening for phones");
            }
        });
        Open {
            address,
            vpn,
            port,
            sockets,
            task,
        }
    }

    async fn load_token(&self) -> io::Result<String> {
        let dir = self.0.core.ctx.data_dir.clone();
        tokio::task::spawn_blocking(move || token_file::load_or_create(&dir)).await?
    }

    async fn save(&self, saved: Saved) -> Result<()> {
        let path = path(&self.0.core.ctx.data_dir);
        let write = tokio::task::spawn_blocking(move || write(&path, saved));
        write.await.map_err(Error::other)?.map_err(Error::Io)
    }
}

async fn watch(phone: Weak<Shared>, look_every: Duration) {
    while let Some(shared) = phone.upgrade() {
        Phone(shared).look().await;
        tokio::time::sleep(look_every).await;
    }
}

/// Loopback, and every address that a VPN which is up says is this machine's.
fn places(providers: &[ProviderStatus]) -> Vec<Place> {
    let mut places: Vec<Place> = vec![(LOOPBACK, None)];
    for provider in providers.iter().filter(|provider| provider.running) {
        for address in &provider.self_addresses {
            // `::ffff:0.0.0.0` is every interface too.
            let Ok(address) = address.parse::<IpAddr>().map(|it| it.to_canonical()) else {
                continue;
            };
            let known = places.iter().any(|(known, _)| *known == address);
            if !known && !address.is_unspecified() && !address.is_multicast() {
                places.push((address, Some(provider.id)));
            }
        }
    }
    places
}

/// A VPN's tool that does not answer in time looks like a VPN that is off. So
/// while it is not known to be up, the address counts as long as this machine
/// has it: a phone is not cut off because the computer is busy.
fn still_there(open: &Open, wanted: &[Place], providers: &[ProviderStatus]) -> bool {
    if open.task.is_finished() {
        return false;
    }
    if wanted.iter().any(|(address, _)| *address == open.address) {
        return true;
    }
    let is_up = |provider: &ProviderStatus| Some(provider.id) == open.vpn && provider.running;
    !providers.iter().any(is_up) && is_ours(open.address).is_ok()
}

/// Fails for an address this machine does not have.
fn is_ours(address: IpAddr) -> io::Result<()> {
    std::net::UdpSocket::bind((address, 0)).map(drop)
}

/// `AddrInUse` also when another program has the port on every interface:
/// macOS would let this one take it over on the one address.
async fn bind(address: IpAddr, port: u16) -> io::Result<TcpListener> {
    // First, so that nothing is sent to another machine below.
    is_ours(address)?;
    let at = SocketAddr::new(address, port);
    if let Ok(Ok(_)) = tokio::time::timeout(TAKEN_LIMIT, TcpStream::connect(at)).await {
        return Err(ErrorKind::AddrInUse.into());
    }
    TcpListener::bind(at).await
}

/// None when `port` is taken on one of them, or is no use even on loopback.
/// An address that cannot be listened on for another reason is in the answer.
async fn bind_all(places: &[Place], port: u16) -> Option<Vec<(Place, io::Result<TcpListener>)>> {
    let mut all = Vec::new();
    for place in places {
        let bound = bind(place.0, port).await;
        match &bound {
            Err(error) if error.kind() == ErrorKind::AddrInUse || place.1.is_none() => {
                return None;
            }
            _ => all.push((*place, bound)),
        }
    }
    Some(all)
}

fn cannot_listen(address: IpAddr, port: u16, error: &io::Error) -> String {
    let url = base_url(&address.to_string(), port);
    if error.kind() == ErrorKind::AddrInUse {
        format!("Another program uses {url}. Quit it, and Workspace tries again.")
    } else {
        format!("Workspace cannot listen on {url}: {error}.")
    }
}

/// One address that is listened on.
struct Open {
    address: IpAddr,
    vpn: Option<ProviderKind>,
    port: u16,
    sockets: Arc<Sockets>,
    task: JoinHandle<()>,
}

/// Stops listening first, so that no connection comes in after the others
/// have been ended.
async fn close(all: Vec<Open>) {
    for open in &all {
        open.task.abort();
    }
    for open in all {
        let _ = open.task.await;
        open.sockets.end();
    }
}

/// A second handle on each connection that is open. Ending the task that
/// serves a connection is not enough: a WebSocket has left it.
#[derive(Default)]
struct Sockets(StdMutex<(u64, HashMap<u64, std::net::TcpStream>)>);

impl Sockets {
    fn lock(&self) -> std::sync::MutexGuard<'_, (u64, HashMap<u64, std::net::TcpStream>)> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn end(&self) {
        for socket in self.lock().1.values() {
            // Fails when the other side was faster.
            let _ = socket.shutdown(Shutdown::Both);
        }
    }
}

struct Tracked {
    listener: TcpListener,
    sockets: Arc<Sockets>,
}

impl Tracked {
    fn track(&self, stream: TcpStream) -> io::Result<Connection> {
        let stream = stream.into_std()?;
        let second = stream.try_clone()?;
        let stream = TcpStream::from_std(stream)?;
        let mut sockets = self.sockets.lock();
        sockets.0 += 1;
        let id = sockets.0;
        sockets.1.insert(id, second);
        Ok(Connection {
            stream,
            id,
            sockets: self.sockets.clone(),
        })
    }
}

impl Listener for Tracked {
    type Io = Connection;
    type Addr = SocketAddr;

    async fn accept(&mut self) -> (Connection, SocketAddr) {
        loop {
            let (stream, from) = Listener::accept(&mut self.listener).await;
            match self.track(stream) {
                Ok(connection) => return (connection, from),
                Err(error) => tracing::warn!(%error, "dropped a connection"),
            }
        }
    }

    fn local_addr(&self) -> io::Result<SocketAddr> {
        self.listener.local_addr()
    }
}

/// A connection that takes itself off the list when it ends.
struct Connection {
    stream: TcpStream,
    id: u64,
    sockets: Arc<Sockets>,
}

impl Drop for Connection {
    fn drop(&mut self) {
        self.sockets.lock().1.remove(&self.id);
    }
}

impl AsyncRead for Connection {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.stream).poll_read(cx, buf)
    }
}

impl AsyncWrite for Connection {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.stream).poll_write(cx, buf)
    }

    fn poll_write_vectored(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bufs: &[io::IoSlice<'_>],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.stream).poll_write_vectored(cx, bufs)
    }

    fn is_write_vectored(&self) -> bool {
        self.stream.is_write_vectored()
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.stream).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.stream).poll_shutdown(cx)
    }
}

fn path(data_dir: &Path) -> PathBuf {
    data_dir.join(FILE)
}

/// Off when there is no file, or none that can be read.
fn read(path: &Path) -> Saved {
    let text = match std::fs::read(path) {
        Ok(text) => text,
        Err(error) if error.kind() == ErrorKind::NotFound => return Saved::default(),
        Err(error) => {
            tracing::warn!(%error, "could not read whether phones may connect; they may not");
            return Saved::default();
        }
    };
    serde_json::from_slice(&text).unwrap_or_else(|error| {
        tracing::warn!(%error, "{FILE} is damaged; phones may not connect");
        Saved::default()
    })
}

/// By way of a second file, so that a crash never leaves half of one.
fn write(path: &Path, saved: Saved) -> io::Result<()> {
    let temporary = path.with_extension("json.tmp");
    std::fs::write(&temporary, serde_json::to_vec_pretty(&saved)?)?;
    std::fs::rename(&temporary, path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vpn(running: bool, addresses: &[&str]) -> ProviderStatus {
        ProviderStatus {
            id: ProviderKind::Tailscale,
            name: "Tailscale".into(),
            installed: true,
            running,
            detail: None,
            self_name: None,
            self_addresses: addresses.iter().map(|it| it.to_string()).collect(),
        }
    }

    #[test]
    fn only_loopback_and_what_a_vpn_reports_is_listened_on() {
        let tailscale = Some(ProviderKind::Tailscale);
        let reported = [
            "100.64.0.1",
            "0.0.0.0",
            "::",
            "::ffff:0.0.0.0",
            "224.0.0.1",
            "127.0.0.1",
            "100.64.0.1",
            "a-name",
            "fd7a::1",
        ];
        assert_eq!(
            places(&[vpn(true, &reported)]),
            [
                (LOOPBACK, None),
                ("100.64.0.1".parse().unwrap(), tailscale),
                ("fd7a::1".parse().unwrap(), tailscale),
            ]
        );
        assert_eq!(places(&[vpn(false, &["100.64.0.1"])]), [(LOOPBACK, None)]);
        assert_eq!(places(&[]), [(LOOPBACK, None)]);
    }

    /// 192.0.2.1 is kept for examples: no machine has it.
    #[tokio::test]
    async fn an_address_stays_while_its_vpn_gives_no_answer() {
        let open = |address: &str| Open {
            address: address.parse().unwrap(),
            vpn: Some(ProviderKind::Tailscale),
            port: 1,
            sockets: Arc::default(),
            task: tokio::spawn(std::future::pending()),
        };
        let (here, left) = (open("::1"), open("192.0.2.1"));
        let silent = [vpn(false, &[])];
        assert!(still_there(&here, &places(&silent), &silent));
        assert!(!still_there(&left, &places(&silent), &silent));
        let moved = [vpn(true, &["100.64.0.9"])];
        assert!(!still_there(&here, &places(&moved), &moved));
    }

    #[test]
    fn a_damaged_file_is_off() {
        let tmp = tempfile::tempdir().unwrap();
        let path = path(tmp.path());
        assert!(!read(&path).on);
        write(
            &path,
            Saved {
                on: true,
                port: Some(7435),
            },
        )
        .unwrap();
        assert!(read(&path).on);
        assert_eq!(read(&path).port, Some(7435));
        std::fs::write(&path, r#"{"on": tr"#).unwrap();
        assert!(!read(&path).on);
    }
}

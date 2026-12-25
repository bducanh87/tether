use crate::config::Config;
use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        ConnectInfo, State,
    },
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use base64::{engine::general_purpose::STANDARD as BASE64_STD, Engine};
use futures_util::{SinkExt, StreamExt};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha1::Sha1;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::{Instant, SystemTime, UNIX_EPOCH},
};
use tokio::sync::{mpsc, Notify, RwLock};

type HmacSha1 = Hmac<Sha1>;
type OutboundTx = mpsc::Sender<String>;

const MAX_WS_MESSAGE_BYTES: usize = 64 * 1024;
const MAX_OUTBOUND_QUEUE: usize = 256;
const MAX_CLAIMS: usize = 50_000;
const MAX_ID_LEN: usize = 64;
const MAX_NAME_LEN: usize = 48;
const CLAIM_GRACE_MS: u64 = 90_000;
const MIN_TTL_SECS: u64 = 30;
const MAX_TTL_SECS: u64 = 7 * 24 * 3600;

static NEXT_CONN_ID: AtomicU64 = AtomicU64::new(1);

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn is_valid_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= MAX_ID_LEN
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn clean_label(s: &str, max_chars: usize) -> String {
    s.chars()
        .filter(|c| !c.is_control())
        .take(max_chars)
        .collect::<String>()
        .trim()
        .to_string()
}

fn hash_token(token: &str) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(token.as_bytes());
    h.finalize().into()
}

fn ct_eq_32(a: &[u8; 32], b: &[u8; 32]) -> bool {
    let mut diff = 0u8;
    for i in 0..32 {
        diff |= a[i] ^ b[i];
    }
    diff == 0
}

pub(crate) fn is_private_or_loopback(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || (v4.octets()[0] == 100 && (v4.octets()[1] & 0xc0) == 64) // CGNAT 100.64.0.0/10
        }
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_private_or_loopback(IpAddr::V4(v4));
            }
            v6.is_loopback()
                || (v6.segments()[0] & 0xfe00) == 0xfc00 // ULA fc00::/7
                || (v6.segments()[0] & 0xffc0) == 0xfe80 // Link-local fe80::/10
        }
    }
}

fn radar_group_for_ip(ip: IpAddr) -> String {
    if is_private_or_loopback(ip) {
        return "lan-local".to_string();
    }
    match ip {
        IpAddr::V4(v4) => format!("pub4:{v4}"),
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                format!("pub4:{v4}")
            } else {
                let s = v6.segments();
                format!("pub6:{:x}:{:x}:{:x}:{:x}", s[0], s[1], s[2], s[3])
            }
        }
    }
}

fn extract_client_ip(addr: SocketAddr, headers: &HeaderMap, trust_proxy: bool) -> IpAddr {
    // Only trust forwarding headers when explicitly enabled AND the direct TCP peer is a private/loopback proxy.
    if trust_proxy && is_private_or_loopback(addr.ip()) {
        if let Some(cf_ip) = headers.get("cf-connecting-ip").and_then(|v| v.to_str().ok()) {
            if let Ok(ip) = cf_ip.trim().parse::<IpAddr>() {
                return ip;
            }
        }
        if let Some(xff) = headers.get("x-forwarded-for").and_then(|v| v.to_str().ok()) {
            // Take the rightmost valid IP (appended by the trusted reverse proxy) to prevent client header spoofing.
            for part in xff.rsplit(',') {
                if let Ok(ip) = part.trim().parse::<IpAddr>() {
                    return ip;
                }
            }
        }
        if let Some(xri) = headers.get("x-real-ip").and_then(|v| v.to_str().ok()) {
            if let Ok(ip) = xri.trim().parse::<IpAddr>() {
                return ip;
            }
        }
    }
    addr.ip()
}

fn split_host_and_port(authority: &str) -> Option<(String, Option<u16>)> {
    let trimmed = authority.trim();
    if trimmed.is_empty() || trimmed.contains('/') || trimmed.contains('@') {
        return None;
    }
    if let Some(rest) = trimmed.strip_prefix('[') {
        let end = rest.find(']')?;
        let host = rest[..end].to_ascii_lowercase();
        let after = &rest[end + 1..];
        if after.is_empty() {
            return Some((host, None));
        }
        let port = after.strip_prefix(':')?.parse::<u16>().ok()?;
        return Some((host, Some(port)));
    }
    if let Some((h, p)) = trimmed.rsplit_once(':') {
        if !h.contains(':') {
            let port = p.parse::<u16>().ok()?;
            return Some((h.to_ascii_lowercase(), Some(port)));
        }
    }
    Some((trimmed.to_ascii_lowercase(), None))
}

fn extract_host_without_port(host_header: &str) -> Option<String> {
    split_host_and_port(host_header)
        .map(|(h, _)| h)
        .filter(|h| !h.is_empty())
}

fn parse_origin_triple(url: &str) -> Option<(&'static str, String, u16)> {
    let trimmed = url.trim();
    let (scheme, default_port, rest) = if let Some(r) = trimmed.strip_prefix("https://") {
        ("https", 443u16, r)
    } else if let Some(r) = trimmed.strip_prefix("http://") {
        ("http", 80u16, r)
    } else {
        return None;
    };
    let authority = rest.split('/').next().unwrap_or("");
    let (host, port) = split_host_and_port(authority)?;
    Some((scheme, host, port.unwrap_or(default_port)))
}

fn validate_ws_origin(
    headers: &HeaderMap,
    peer_ip: IpAddr,
    trust_proxy: bool,
    public_url: Option<&str>,
) -> bool {
    let Some(origin_raw) = headers.get("origin").and_then(|v| v.to_str().ok()) else {
        // Non-browser WebSocket clients (CLI/tests) omit Origin.
        return true;
    };
    let Some((orig_scheme, orig_host, orig_eff_port)) = parse_origin_triple(origin_raw) else {
        return false;
    };
    let default_port = if orig_scheme == "https" { 443u16 } else { 80u16 };

    if let Some(pub_url) = public_url {
        if let Some((pub_scheme, pub_host, pub_port)) = parse_origin_triple(pub_url) {
            if orig_scheme == pub_scheme && orig_host == pub_host && orig_eff_port == pub_port {
                return true;
            }
        }
    }

    let expected_host_hdr = if trust_proxy && is_private_or_loopback(peer_ip) {
        headers
            .get("x-forwarded-host")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.split(',').next())
            .or_else(|| headers.get("host").and_then(|v| v.to_str().ok()))
    } else {
        headers.get("host").and_then(|v| v.to_str().ok())
    };

    let Some(host_str) = expected_host_hdr else {
        return false;
    };
    let Some((exp_host, exp_port)) = split_host_and_port(host_str) else {
        return false;
    };
    let exp_eff_port = exp_port.unwrap_or(default_port);
    orig_host == exp_host && orig_eff_port == exp_eff_port
}

fn is_valid_sealed_invite(v: &Value) -> bool {
    let Some(obj) = v.as_object() else {
        return false;
    };
    let check_field = |k: &str, max_len: usize| {
        obj.get(k)
            .and_then(|x| x.as_str())
            .map(|s| !s.is_empty() && s.len() <= max_len)
            .unwrap_or(false)
    };
    obj.len() <= 4 && check_field("epk", 128) && check_field("n", 64) && check_field("ct", 4096)
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct IceServerEntry {
    pub urls: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub credential: Option<String>,
}

struct CachedCfTurn {
    servers: Vec<IceServerEntry>,
    expires_at: Instant,
}

fn parse_cf_turn_response(body: &Value) -> Vec<IceServerEntry> {
    let parse_one = |obj: &serde_json::Map<String, Value>| -> Option<IceServerEntry> {
        let urls: Vec<String> = match obj.get("urls") {
            Some(Value::String(s)) if !s.trim().is_empty() => vec![s.trim().to_string()],
            Some(Value::Array(arr)) => arr
                .iter()
                .filter_map(|v| v.as_str().map(|s| s.trim().to_string()))
                .filter(|s| !s.is_empty())
                .collect(),
            _ => return None,
        };
        if urls.is_empty() {
            return None;
        }
        Some(IceServerEntry {
            urls,
            username: obj
                .get("username")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string()),
            credential: obj
                .get("credential")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string()),
        })
    };

    let Some(root) = body.get("iceServers") else {
        return Vec::new();
    };
    match root {
        Value::Object(obj) => parse_one(obj).into_iter().collect(),
        Value::Array(arr) => arr
            .iter()
            .filter_map(|v| v.as_object().and_then(parse_one))
            .collect(),
        _ => Vec::new(),
    }
}

pub fn build_stun_servers(cfg: &Config) -> Vec<IceServerEntry> {
    let mut servers = Vec::new();
    if !cfg.stun_urls.is_empty() {
        servers.push(IceServerEntry {
            urls: cfg.stun_urls.clone(),
            username: None,
            credential: None,
        });
    }
    servers
}

pub fn build_ice_servers(cfg: &Config, peer_id: &str, host_header: Option<&str>) -> Vec<IceServerEntry> {
    let mut servers = build_stun_servers(cfg);
    if let Some(secret) = cfg.turn_secret.as_deref() {
        let turn_host = cfg
            .turn_host
            .clone()
            .or_else(|| host_header.and_then(extract_host_without_port))
            .filter(|h| !h.is_empty());

        if let Some(th) = turn_host {
            let exp = (now_ms() / 1000) + cfg.turn_ttl_secs;
            let safe_peer = if peer_id.is_empty() { "guest" } else { peer_id };
            let username = format!("{exp}:{safe_peer}");
            if let Ok(mut mac) = HmacSha1::new_from_slice(secret.as_bytes()) {
                mac.update(username.as_bytes());
                let cred = BASE64_STD.encode(mac.finalize().into_bytes());
                let port = cfg.turn_port;
                let formatted_host = if th.contains(':') && !th.starts_with('[') {
                    format!("[{th}]")
                } else {
                    th
                };
                servers.push(IceServerEntry {
                    urls: vec![
                        format!("turn:{formatted_host}:{port}?transport=udp"),
                        format!("turn:{formatted_host}:{port}?transport=tcp"),
                    ],
                    username: Some(username),
                    credential: Some(cred),
                });
            }
        }
    }
    servers
}

#[derive(Clone)]
struct PeerSession {
    conn_id: u64,
    peer_id: String,
    token_hash: [u8; 32],
    display_name: String,
    device_kind: String,
    radar_visible: bool,
    radar_pk: Option<String>,
    radar_group: String,
    room_id: Option<String>,
    tx: OutboundTx,
    replaced_notify: Arc<Notify>,
}

struct DisconnectedClaim {
    token_hash: [u8; 32],
    expires_at_ms: u64,
}

#[derive(Clone, Serialize)]
pub struct RoomMemberInfo {
    #[serde(rename = "peerId")]
    pub peer_id: String,
    #[serde(rename = "joinedSeq")]
    pub joined_seq: u64,
    pub admitted: bool,
}

struct RoomState {
    host_peer_id: String,
    host_epoch: u64,
    next_seq: u64,
    expires_at_ms: Option<u64>,
    max_members: usize,
    locked: bool,
    members: Vec<RoomMemberInfo>,
}

impl RoomState {
    fn elect_next_host(&mut self) -> Option<String> {
        // Deterministically promote the oldest admitted member; if none marked admitted, oldest overall.
        self.members.sort_by_key(|m| m.joined_seq);
        let candidate = self
            .members
            .iter()
            .find(|m| m.admitted)
            .or_else(|| self.members.first())
            .map(|m| m.peer_id.clone());

        if let Some(ref new_host) = candidate {
            if *new_host != self.host_peer_id {
                self.host_peer_id = new_host.clone();
                self.host_epoch += 1;
            }
            // Ensure the new host is marked admitted
            if let Some(m) = self.members.iter_mut().find(|m| m.peer_id == *new_host) {
                m.admitted = true;
            }
        }
        candidate
    }
}

#[derive(Default)]
struct Hub {
    peers: HashMap<String, PeerSession>,
    claims: HashMap<String, DisconnectedClaim>,
    rooms: HashMap<String, RoomState>,
    active_sockets: usize,
}

#[derive(Clone)]
pub struct AppState {
    pub cfg: Arc<Config>,
    hub: Arc<RwLock<Hub>>,
    http: reqwest::Client,
    cf_turn_cache: Arc<RwLock<Option<CachedCfTurn>>>,
}

impl AppState {
    pub fn new(cfg: Config) -> Self {
        let http = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(6))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        let state = Self {
            cfg: Arc::new(cfg),
            hub: Arc::new(RwLock::new(Hub::default())),
            http,
            cf_turn_cache: Arc::new(RwLock::new(None)),
        };
        state.spawn_sweeper();
        state
    }

    pub async fn resolve_ice_servers(
        &self,
        peer_id: &str,
        host_header: Option<&str>,
    ) -> Vec<IceServerEntry> {
        let mut servers = build_ice_servers(&self.cfg, peer_id, host_header);
        let (Some(key_id), Some(api_token)) = (
            self.cfg.cf_turn_key_id.as_deref(),
            self.cfg.cf_turn_api_token.as_deref(),
        ) else {
            return servers;
        };

        // Check in-memory cache first so we never hit Cloudflare API on every WS reconnect.
        {
            let guard = self.cf_turn_cache.read().await;
            if let Some(cached) = guard.as_ref() {
                if cached.expires_at > Instant::now() {
                    servers.extend(cached.servers.iter().cloned());
                    return servers;
                }
            }
        }

        let url = format!(
            "https://rtc.live.cloudflare.com/v1/turn/keys/{key_id}/credentials/generate-ice-servers"
        );
        let ttl = self.cfg.turn_ttl_secs;
        match self
            .http
            .post(&url)
            .bearer_auth(api_token)
            .json(&json!({ "ttl": ttl }))
            .send()
            .await
        {
            Ok(resp) if resp.status().is_success() => {
                if let Ok(body) = resp.json::<Value>().await {
                    let cf_servers = parse_cf_turn_response(&body);
                    if !cf_servers.is_empty() {
                        let cache_secs = (ttl / 2).clamp(30, 1800);
                        let mut guard = self.cf_turn_cache.write().await;
                        *guard = Some(CachedCfTurn {
                            servers: cf_servers.clone(),
                            expires_at: Instant::now() + std::time::Duration::from_secs(cache_secs),
                        });
                        servers.extend(cf_servers);
                    }
                }
            }
            Ok(resp) => {
                eprintln!("[Tether] Cloudflare TURN API returned HTTP {}", resp.status());
            }
            Err(err) => {
                eprintln!("[Tether] Cloudflare TURN API error: {err}");
            }
        }

        servers
    }

    fn spawn_sweeper(&self) {
        let hub_arc = self.hub.clone();
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(std::time::Duration::from_secs(2));
            loop {
                interval.tick().await;
                let now = now_ms();
                let mut expired_notifications: Vec<(OutboundTx, String)> = Vec::new();

                {
                    let mut hub = hub_arc.write().await;
                    hub.claims.retain(|_, c| c.expires_at_ms > now);

                    let expired_rooms: Vec<String> = hub
                        .rooms
                        .iter()
                        .filter_map(|(rid, r)| {
                            if let Some(exp) = r.expires_at_ms {
                                if now >= exp {
                                    return Some(rid.clone());
                                }
                            }
                            None
                        })
                        .collect();

                    for rid in expired_rooms {
                        if let Some(room) = hub.rooms.remove(&rid) {
                            let msg = json!({
                                "type": "room_expired",
                                "roomId": rid,
                            })
                            .to_string();
                            for m in room.members {
                                if let Some(ps) = hub.peers.get_mut(&m.peer_id) {
                                    if ps.room_id.as_deref() == Some(rid.as_str()) {
                                        ps.room_id = None;
                                    }
                                    expired_notifications.push((ps.tx.clone(), msg.clone()));
                                }
                            }
                        }
                    }
                }

                for (tx, msg) in expired_notifications {
                    let _ = tx.try_send(msg);
                }
            }
        });
    }
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
pub struct LanInterface {
    pub ip: String,
    pub name: String,
    pub kind: String, // "wifi" | "lan" | "vpn" | "virtual"
    pub url: String,
    pub primary: bool,
}

fn detect_default_route_ipv4() -> Option<Ipv4Addr> {
    for probe in ["1.1.1.1:80", "8.8.8.8:80", "192.168.1.1:80", "10.0.0.1:80"] {
        if let Ok(sock) = UdpSocket::bind("0.0.0.0:0") {
            if sock.connect(probe).is_ok() {
                if let Ok(SocketAddr::V4(local)) = sock.local_addr() {
                    let ip = *local.ip();
                    if !ip.is_loopback() && !ip.is_link_local() && !ip.is_unspecified() {
                        return Some(ip);
                    }
                }
            }
        }
    }
    None
}

fn classify_interface_kind(name: &str, ip: Ipv4Addr) -> &'static str {
    let lower = name.to_ascii_lowercase();
    let oct = ip.octets();

    // Virtual adapters (WSL, Hyper-V, VirtualBox, VMware, Docker, bridges)
    const VIRTUAL_PATTERNS: &[&str] = &[
        "vethernet",
        "wsl",
        "hyper-v",
        "docker",
        "vbox",
        "virtualbox",
        "vmware",
        "vmnet",
        "virbr",
        "veth",
        "podman",
        "kube",
        "hamachi",
        "npcap",
        "loopback",
        "teredo",
        "isatap",
        "br-",
    ];
    if VIRTUAL_PATTERNS.iter().any(|p| lower.contains(p)) {
        return "virtual";
    }
    // VirtualBox Host-Only default subnet
    if oct[0] == 192 && oct[1] == 168 && oct[2] == 56 && oct[3] == 1 {
        return "virtual";
    }

    // VPN tunnels (WireGuard, Tailscale, OpenVPN, ZeroTier, WARP, etc.)
    const VPN_PATTERNS: &[&str] = &[
        "wireguard",
        "wg-",
        "wg_",
        "tailscale",
        "zerotier",
        "openvpn",
        "vpn",
        "utun",
        "tun",
        "tap",
        "ppp",
        "warp",
        "cloudflare",
        "nord",
        "mullvad",
        "proton",
        "clash",
        "sing-box",
        "wintun",
    ];
    if lower == "wg"
        || lower.starts_with("wg0")
        || lower.starts_with("wg1")
        || VPN_PATTERNS.iter().any(|p| lower.contains(p))
        || (oct[0] == 100 && (oct[1] & 0xc0) == 64)
    {
        return "vpn";
    }

    // Wireless / Wi-Fi adapters
    const WIFI_PATTERNS: &[&str] = &["wi-fi", "wifi", "wlan", "wireless", "airport", "wlp", "wlx"];
    if WIFI_PATTERNS.iter().any(|p| lower.contains(p)) {
        return "wifi";
    }

    "lan"
}

pub fn rank_lan_interfaces(
    raw_ifaces: &[(String, IpAddr)],
    default_route_ip: Option<Ipv4Addr>,
    port: u16,
) -> Vec<LanInterface> {
    let mut seen = std::collections::HashSet::new();
    let mut scored: Vec<(i32, LanInterface)> = Vec::new();

    for (name, addr) in raw_ifaces {
        let IpAddr::V4(v4) = *addr else { continue };
        if v4.is_loopback() || v4.is_link_local() || v4.is_unspecified() {
            continue;
        }
        let ip_str = v4.to_string();
        if !seen.insert(ip_str.clone()) {
            continue;
        }

        let kind = classify_interface_kind(name, v4);
        let oct = v4.octets();
        let is_gateway_dot1 = oct[3] == 1;
        let is_default = default_route_ip == Some(v4);

        let mut score: i32 = match kind {
            "wifi" => 115,
            "lan" => 110,
            "vpn" => 25,
            _ => -80, // virtual
        };

        if is_default {
            score += match kind {
                "wifi" | "lan" => 50,
                "vpn" => 10,
                _ => 0,
            };
        }
        // Real client NICs on Wi-Fi/LAN DHCP rarely have .1; VM host-only adapters almost always use .1
        if is_gateway_dot1 && (kind == "lan" || kind == "wifi") {
            score -= 45;
        } else if !is_gateway_dot1 {
            score += 20;
        }
        if v4.is_private() {
            score += 10;
        }

        scored.push((
            score,
            LanInterface {
                ip: ip_str.clone(),
                name: clean_label(name, 48),
                kind: kind.to_string(),
                url: format!("http://{ip_str}:{port}"),
                primary: false,
            },
        ));
    }

    scored.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.ip.cmp(&b.1.ip)));

    // Keep non-virtual adapters by default; only include virtual if no real Wi-Fi/LAN/VPN exists.
    let has_usable = scored.iter().any(|(_, it)| it.kind != "virtual");
    let mut result: Vec<LanInterface> = scored
        .into_iter()
        .filter(|(_, it)| !has_usable || it.kind != "virtual")
        .map(|(_, it)| it)
        .collect();

    if let Some(first) = result.first_mut() {
        first.primary = true;
    }
    result
}

pub fn discover_lan_interfaces(port: u16) -> Vec<LanInterface> {
    let raw = local_ip_address::list_afinet_netifas().unwrap_or_default();
    let default_ip = detect_default_route_ipv4();
    rank_lan_interfaces(&raw, default_ip, port)
}

pub async fn health_handler(State(state): State<AppState>) -> impl IntoResponse {
    let hub = state.hub.read().await;
    Json(json!({
        "status": "ok",
        "version": env!("CARGO_PKG_VERSION"),
        "peers": hub.peers.len(),
        "rooms": hub.rooms.len(),
        "lanRadar": state.cfg.lan_radar,
    }))
}

fn is_running_in_container() -> bool {
    #[cfg(target_os = "linux")]
    {
        std::path::Path::new("/.dockerenv").exists()
    }
    #[cfg(not(target_os = "linux"))]
    {
        false
    }
}

fn public_url_points_to_private_ip(url: &str) -> bool {
    let Some((_, host, _)) = parse_origin_triple(url) else {
        return false;
    };
    if host == "localhost" {
        return true;
    }
    let clean = host.trim_start_matches('[').trim_end_matches(']');
    clean
        .parse::<IpAddr>()
        .map(is_private_or_loopback)
        .unwrap_or(false)
}

pub async fn network_handler(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> impl IntoResponse {
    let client_ip = extract_client_ip(addr, &headers, state.cfg.trust_proxy);
    let client_is_private = is_private_or_loopback(client_ip);
    // Privacy guard: only expose host LAN IPs to clients already on the local private network / loopback.
    // Inside a Docker bridge container with an explicit public_url, suppress container-internal eth0 IPs.
    let suppress_container_lan = is_running_in_container() && state.cfg.public_url.is_some();
    let interfaces = if client_is_private && !suppress_container_lan {
        discover_lan_interfaces(state.cfg.port)
    } else {
        Vec::new()
    };
    // Never leak a private LAN public_url (e.g. http://192.168.1.50:54321) to public internet clients
    let public_url = state
        .cfg
        .public_url
        .as_ref()
        .filter(|u| client_is_private || !public_url_points_to_private_ip(u))
        .cloned();
    Json(json!({
        "port": state.cfg.port,
        "publicUrl": public_url,
        "clientIp": client_ip.to_string(),
        "interfaces": interfaces,
    }))
}

pub async fn ice_handler(State(state): State<AppState>) -> impl IntoResponse {
    // Public probe endpoint exposes STUN only; ephemeral TURN credentials are issued over Origin-verified /ws registration.
    let ice = build_stun_servers(&state.cfg);
    let cf_turn = state.cfg.cf_turn_key_id.is_some() && state.cfg.cf_turn_api_token.is_some();
    Json(json!({
        "iceServers": ice,
        "turnEnabled": state.cfg.turn_secret.is_some() || cf_turn,
        "cfTurnEnabled": cf_turn,
    }))
}

pub async fn ws_handler(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    if !validate_ws_origin(
        &headers,
        addr.ip(),
        state.cfg.trust_proxy,
        state.cfg.public_url.as_deref(),
    ) {
        return (StatusCode::FORBIDDEN, "Cross-origin WebSocket rejected").into_response();
    }
    let client_ip = extract_client_ip(addr, &headers, state.cfg.trust_proxy);
    let host_hdr = headers
        .get("host")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    ws.max_message_size(MAX_WS_MESSAGE_BYTES)
        .on_upgrade(move |socket| handle_socket(socket, state, client_ip, host_hdr))
        .into_response()
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum ClientMsg {
    Register {
        #[serde(rename = "peerId")]
        peer_id: String,
        token: String,
        #[serde(rename = "displayName", default)]
        display_name: String,
        #[serde(rename = "deviceKind", default)]
        device_kind: String,
        #[serde(rename = "radarVisible", default = "default_true")]
        radar_visible: bool,
        #[serde(rename = "radarPk", default)]
        radar_pk: Option<String>,
    },
    RadarUpdate {
        #[serde(rename = "displayName", default)]
        display_name: Option<String>,
        #[serde(rename = "radarVisible", default)]
        radar_visible: Option<bool>,
        #[serde(rename = "radarPk", default)]
        radar_pk: Option<String>,
    },
    RadarInvite {
        #[serde(rename = "toPeerId")]
        to_peer_id: String,
        #[serde(rename = "fromName", default)]
        from_name: String,
        #[serde(rename = "sealedInvite")]
        sealed_invite: Value,
    },
    JoinRoom {
        #[serde(rename = "roomId")]
        room_id: String,
        #[serde(rename = "ttlSeconds", default)]
        ttl_seconds: Option<u64>,
        #[serde(rename = "maxMembers", default)]
        max_members: Option<usize>,
    },
    LeaveRoom,
    RoomPolicyMeta {
        #[serde(rename = "ttlSeconds", default)]
        ttl_seconds: Option<u64>,
        #[serde(rename = "clearTtl", default)]
        clear_ttl: bool,
        #[serde(rename = "maxMembers", default)]
        max_members: Option<usize>,
        #[serde(default)]
        locked: Option<bool>,
    },
    SetAdmitted {
        #[serde(rename = "peerId")]
        peer_id: String,
        #[serde(default)]
        admitted: bool,
        #[serde(default)]
        kick: bool,
        #[serde(default)]
        reason: Option<String>,
    },
    Signal {
        #[serde(rename = "toPeerId")]
        to_peer_id: String,
        payload: Value,
    },
    Ping,
}

fn default_true() -> bool {
    true
}

struct RateBucket {
    tokens: f64,
    last: Instant,
}

impl RateBucket {
    fn new() -> Self {
        Self {
            tokens: 140.0,
            last: Instant::now(),
        }
    }

    fn allow(&mut self) -> bool {
        let now = Instant::now();
        let elapsed = now.duration_since(self.last).as_secs_f64();
        self.last = now;
        self.tokens = (self.tokens + elapsed * 75.0).min(140.0);
        if self.tokens >= 1.0 {
            self.tokens -= 1.0;
            true
        } else {
            false
        }
    }
}

async fn handle_socket(
    socket: WebSocket,
    state: AppState,
    client_ip: IpAddr,
    host_hdr: Option<String>,
) {
    {
        let mut hub = state.hub.write().await;
        if hub.active_sockets >= state.cfg.max_ws {
            return;
        }
        hub.active_sockets += 1;
    }

    let conn_id = NEXT_CONN_ID.fetch_add(1, Ordering::Relaxed);
    let radar_group = radar_group_for_ip(client_ip);
    let (mut ws_tx, mut ws_rx) = socket.split();
    let (tx, mut rx) = mpsc::channel::<String>(MAX_OUTBOUND_QUEUE);
    let replaced_notify = Arc::new(Notify::new());

    let writer = tokio::spawn(async move {
        while let Some(msg) = rx.recv().await {
            if ws_tx.send(Message::Text(msg.into())).await.is_err() {
                break;
            }
        }
    });

    let mut my_peer_id: Option<String> = None;
    let mut limiter = RateBucket::new();

    loop {
        let next_frame = tokio::select! {
            biased;
            _ = replaced_notify.notified() => break,
            item = ws_rx.next() => item,
        };
        let Some(Ok(frame)) = next_frame else { break };

        if !limiter.allow() {
            let _ = tx.try_send(
                json!({"type":"error","code":"rate_limited","message":"Rate limit exceeded"})
                    .to_string(),
            );
            break;
        }

        let text = match frame {
            Message::Text(t) => t.to_string(),
            Message::Close(_) => break,
            Message::Ping(_) | Message::Pong(_) => continue,
            Message::Binary(_) => continue,
        };

        if text.len() > MAX_WS_MESSAGE_BYTES {
            break;
        }

        let parsed: ClientMsg = match serde_json::from_str(&text) {
            Ok(m) => m,
            Err(_) => {
                let _ = tx.try_send(
                    json!({"type":"error","code":"bad_json","message":"Invalid signaling payload"})
                        .to_string(),
                );
                continue;
            }
        };

        match parsed {
            ClientMsg::Ping => {
                let _ = tx.try_send(
                    json!({
                        "type": "pong",
                        "serverTimeMs": now_ms(),
                    })
                    .to_string(),
                );
            }
            ClientMsg::Register {
                peer_id,
                token,
                display_name,
                device_kind,
                radar_visible,
                radar_pk,
            } => {
                if my_peer_id.is_some() {
                    continue;
                }
                if !is_valid_id(&peer_id) || token.len() < 16 || token.len() > 128 {
                    let _ = tx.try_send(
                        json!({"type":"error","code":"invalid_register","message":"Invalid peerId or token"})
                            .to_string(),
                    );
                    break;
                }

                let th = hash_token(&token);
                let now = now_ms();
                let mut old_session_to_close: Option<(OutboundTx, Arc<Notify>)> = None;
                let mut radar_targets = Vec::new();

                {
                    let mut hub = state.hub.write().await;
                    if let Some(existing) = hub.peers.get(&peer_id) {
                        if !ct_eq_32(&existing.token_hash, &th) {
                            let _ = tx.try_send(
                                json!({"type":"error","code":"id_taken","message":"Peer ID already claimed"})
                                    .to_string(),
                            );
                            break;
                        }
                        old_session_to_close =
                            Some((existing.tx.clone(), existing.replaced_notify.clone()));
                    } else if let Some(claim) = hub.claims.get(&peer_id) {
                        if claim.expires_at_ms > now && !ct_eq_32(&claim.token_hash, &th) {
                            let _ = tx.try_send(
                                json!({"type":"error","code":"id_taken","message":"Peer ID reserved"})
                                    .to_string(),
                            );
                            break;
                        }
                    }
                    hub.claims.remove(&peer_id);

                    let clean_name = {
                        let n = clean_label(&display_name, MAX_NAME_LEN);
                        if n.is_empty() {
                            "Tether Device".to_string()
                        } else {
                            n
                        }
                    };
                    let clean_kind = {
                        let k = clean_label(&device_kind, 24);
                        if k.is_empty() {
                            "desktop".to_string()
                        } else {
                            k
                        }
                    };
                    let clean_pk = radar_pk
                        .map(|s| clean_label(&s, 128))
                        .filter(|s| !s.is_empty());

                    let prev_room = hub.peers.get(&peer_id).and_then(|p| p.room_id.clone());

                    let session = PeerSession {
                        conn_id,
                        peer_id: peer_id.clone(),
                        token_hash: th,
                        display_name: clean_name,
                        device_kind: clean_kind,
                        radar_visible: state.cfg.lan_radar && radar_visible,
                        radar_pk: clean_pk,
                        radar_group: radar_group.clone(),
                        room_id: prev_room,
                        tx: tx.clone(),
                        replaced_notify: replaced_notify.clone(),
                    };
                    hub.peers.insert(peer_id.clone(), session);
                    my_peer_id = Some(peer_id.clone());

                    if state.cfg.lan_radar {
                        radar_targets = collect_radar_broadcasts(&hub, &radar_group);
                    }
                }

                if let Some((old_tx, old_notify)) = old_session_to_close {
                    let _ = old_tx.try_send(json!({"type":"replaced"}).to_string());
                    old_notify.notify_one();
                }

                let ice = state
                    .resolve_ice_servers(&peer_id, host_hdr.as_deref())
                    .await;
                let lan_ifaces = if is_private_or_loopback(client_ip) {
                    discover_lan_interfaces(state.cfg.port)
                } else {
                    Vec::new()
                };
                let _ = tx.try_send(
                    json!({
                        "type": "registered",
                        "peerId": peer_id,
                        "version": env!("CARGO_PKG_VERSION"),
                        "lanRadarEnabled": state.cfg.lan_radar,
                        "lanInterfaces": lan_ifaces,
                        "iceServers": ice,
                        "serverTimeMs": now,
                    })
                    .to_string(),
                );

                for (t_tx, payload) in radar_targets {
                    let _ = t_tx.try_send(payload);
                }
            }
            ClientMsg::RadarUpdate {
                display_name,
                radar_visible,
                radar_pk,
            } => {
                let Some(ref pid) = my_peer_id else { continue };
                let mut radar_targets = Vec::new();
                {
                    let mut hub = state.hub.write().await;
                    let group = if let Some(p) = hub.peers.get_mut(pid).filter(|p| p.conn_id == conn_id) {
                        if let Some(n) = display_name {
                            let cn = clean_label(&n, MAX_NAME_LEN);
                            if !cn.is_empty() {
                                p.display_name = cn;
                            }
                        }
                        if let Some(vis) = radar_visible {
                            p.radar_visible = state.cfg.lan_radar && vis;
                        }
                        if let Some(pk) = radar_pk {
                            let cpk = clean_label(&pk, 128);
                            p.radar_pk = if cpk.is_empty() { None } else { Some(cpk) };
                        }
                        Some(p.radar_group.clone())
                    } else {
                        None
                    };
                    if let (true, Some(g)) = (state.cfg.lan_radar, group) {
                        radar_targets = collect_radar_broadcasts(&hub, &g);
                    }
                }
                for (t_tx, payload) in radar_targets {
                    let _ = t_tx.try_send(payload);
                }
            }
            ClientMsg::RadarInvite {
                to_peer_id,
                from_name,
                sealed_invite,
            } => {
                let Some(ref pid) = my_peer_id else { continue };
                if !state.cfg.lan_radar
                    || !is_valid_id(&to_peer_id)
                    || &to_peer_id == pid
                    || !is_valid_sealed_invite(&sealed_invite)
                {
                    continue;
                }
                let target_tx = {
                    let hub = state.hub.read().await;
                    let me = hub.peers.get(pid).filter(|p| p.conn_id == conn_id);
                    let dest = hub.peers.get(&to_peer_id);
                    match (me, dest) {
                        (Some(m), Some(d))
                            if m.radar_group == d.radar_group && d.radar_visible =>
                        {
                            Some((
                                d.tx.clone(),
                                clean_label(
                                    if from_name.is_empty() {
                                        &m.display_name
                                    } else {
                                        &from_name
                                    },
                                    MAX_NAME_LEN,
                                ),
                            ))
                        }
                        _ => None,
                    }
                };
                if let Some((d_tx, sender_name)) = target_tx {
                    let _ = d_tx.try_send(
                        json!({
                            "type": "radar_invite",
                            "fromPeerId": pid,
                            "fromName": sender_name,
                            "sealedInvite": sealed_invite,
                        })
                        .to_string(),
                    );
                }
            }
            ClientMsg::JoinRoom {
                room_id,
                ttl_seconds,
                max_members,
            } => {
                let Some(ref pid) = my_peer_id else { continue };
                if !is_valid_id(&room_id) {
                    let _ = tx.try_send(
                        json!({"type":"room_error","code":"invalid_room","message":"Invalid room ID"})
                            .to_string(),
                    );
                    continue;
                }

                // Leave previous room cleanly if switching rooms
                leave_current_room(&state, pid, conn_id).await;

                let now = now_ms();
                let mut outbound: Vec<(OutboundTx, String)> = Vec::new();

                {
                    let mut hub = state.hub.write().await;
                    if !hub.peers.get(pid).map(|p| p.conn_id == conn_id).unwrap_or(false) {
                        break;
                    }

                    // Check if room already exists & expired
                    if let Some(existing_room) = hub.rooms.get(&room_id) {
                        if let Some(exp) = existing_room.expires_at_ms {
                            if now >= exp {
                                hub.rooms.remove(&room_id);
                            }
                        }
                    }

                    let room = hub.rooms.entry(room_id.clone()).or_insert_with(|| {
                        let clamped_max = max_members.unwrap_or(50).clamp(2, 256);
                        let expires = ttl_seconds
                            .filter(|&s| s > 0)
                            .map(|s| now + s.clamp(MIN_TTL_SECS, MAX_TTL_SECS) * 1000);
                        RoomState {
                            host_peer_id: pid.clone(),
                            host_epoch: 1,
                            next_seq: 1,
                            expires_at_ms: expires,
                            max_members: clamped_max,
                            locked: false,
                            members: Vec::new(),
                        }
                    });

                    let already_in = room.members.iter().any(|m| m.peer_id == *pid);
                    if !already_in {
                        if room.locked {
                            let _ = tx.try_send(
                                json!({"type":"room_error","code":"room_locked","message":"Room is locked by host"})
                                    .to_string(),
                            );
                            continue;
                        }
                        if room.members.len() >= room.max_members {
                            let _ = tx.try_send(
                                json!({"type":"room_error","code":"room_full","message":"Room has reached its member limit"})
                                    .to_string(),
                            );
                            continue;
                        }
                    }

                    let joined_seq = if let Some(existing) =
                        room.members.iter().find(|m| m.peer_id == *pid)
                    {
                        existing.joined_seq
                    } else {
                        let seq = room.next_seq;
                        room.next_seq += 1;
                        let is_host = room.host_peer_id == *pid || room.members.is_empty();
                        if room.members.is_empty() {
                            room.host_peer_id = pid.clone();
                        }
                        room.members.push(RoomMemberInfo {
                            peer_id: pid.clone(),
                            joined_seq: seq,
                            admitted: is_host,
                        });
                        seq
                    };

                    let host_id = room.host_peer_id.clone();
                    let host_epoch = room.host_epoch;
                    let expires_at_ms = room.expires_at_ms;
                    let max_m = room.max_members;
                    let locked = room.locked;
                    let peers_snapshot = room.members.clone();

                    if let Some(me) = hub.peers.get_mut(pid) {
                        me.room_id = Some(room_id.clone());
                    }

                    outbound.push((
                        tx.clone(),
                        json!({
                            "type": "room_joined",
                            "roomId": room_id,
                            "you": pid,
                            "hostId": host_id,
                            "hostEpoch": host_epoch,
                            "joinedSeq": joined_seq,
                            "expiresAtMs": expires_at_ms,
                            "maxMembers": max_m,
                            "locked": locked,
                            "peers": peers_snapshot,
                            "serverTimeMs": now,
                        })
                        .to_string(),
                    ));

                    let join_notice = json!({
                        "type": "peer_joined",
                        "peerId": pid,
                        "joinedSeq": joined_seq,
                    })
                    .to_string();

                    for m in &peers_snapshot {
                        if m.peer_id != *pid {
                            if let Some(other) = hub.peers.get(&m.peer_id) {
                                outbound.push((other.tx.clone(), join_notice.clone()));
                            }
                        }
                    }
                }

                for (t_tx, payload) in outbound {
                    let _ = t_tx.try_send(payload);
                }
            }
            ClientMsg::LeaveRoom => {
                let Some(ref pid) = my_peer_id else { continue };
                leave_current_room(&state, pid, conn_id).await;
            }
            ClientMsg::RoomPolicyMeta {
                ttl_seconds,
                clear_ttl,
                max_members,
                locked,
            } => {
                let Some(ref pid) = my_peer_id else { continue };
                let now = now_ms();
                let mut outbound = Vec::new();
                {
                    let mut hub = state.hub.write().await;
                    let rid = hub
                        .peers
                        .get(pid)
                        .filter(|p| p.conn_id == conn_id)
                        .and_then(|p| p.room_id.clone());
                    if let Some(room_id) = rid {
                        let members_and_msg = if let Some(room) = hub.rooms.get_mut(&room_id) {
                            if room.host_peer_id == *pid {
                                if clear_ttl {
                                    room.expires_at_ms = None;
                                } else if let Some(s) = ttl_seconds {
                                    room.expires_at_ms = if s == 0 {
                                        None
                                    } else {
                                        Some(now + s.clamp(MIN_TTL_SECS, MAX_TTL_SECS) * 1000)
                                    };
                                }
                                if let Some(mm) = max_members {
                                    room.max_members = mm.clamp(2, 256);
                                }
                                if let Some(lk) = locked {
                                    room.locked = lk;
                                }
                                let msg = json!({
                                    "type": "room_meta_updated",
                                    "expiresAtMs": room.expires_at_ms,
                                    "maxMembers": room.max_members,
                                    "locked": room.locked,
                                    "serverTimeMs": now,
                                })
                                .to_string();
                                Some((room.members.clone(), msg))
                            } else {
                                None
                            }
                        } else {
                            None
                        };

                        if let Some((members, msg)) = members_and_msg {
                            for m in members {
                                if let Some(ps) = hub.peers.get(&m.peer_id) {
                                    outbound.push((ps.tx.clone(), msg.clone()));
                                }
                            }
                        }
                    }
                }
                for (t_tx, payload) in outbound {
                    let _ = t_tx.try_send(payload);
                }
            }
            ClientMsg::SetAdmitted {
                peer_id: target_id,
                admitted,
                kick,
                reason,
            } => {
                let Some(ref pid) = my_peer_id else { continue };
                if !is_valid_id(&target_id) || &target_id == pid {
                    continue;
                }
                let mut outbound = Vec::new();
                {
                    let mut hub = state.hub.write().await;
                    let rid = hub
                        .peers
                        .get(pid)
                        .filter(|p| p.conn_id == conn_id)
                        .and_then(|p| p.room_id.clone());
                    if let Some(room_id) = rid {
                        let mut was_kicked = false;
                        let mut remaining_members = Vec::new();
                        if let Some(room) = hub.rooms.get_mut(&room_id) {
                            if room.host_peer_id == *pid {
                                if kick {
                                    let before = room.members.len();
                                    room.members.retain(|m| m.peer_id != target_id);
                                    was_kicked = room.members.len() < before;
                                    remaining_members = room.members.clone();
                                } else if let Some(m) =
                                    room.members.iter_mut().find(|m| m.peer_id == target_id)
                                {
                                    m.admitted = admitted;
                                }
                            }
                        }

                        if was_kicked {
                            if let Some(kicked_peer) = hub.peers.get_mut(&target_id) {
                                if kicked_peer.room_id.as_deref() == Some(room_id.as_str()) {
                                    kicked_peer.room_id = None;
                                }
                                let r_txt = reason
                                    .as_deref()
                                    .map(|s| clean_label(s, 80))
                                    .unwrap_or_else(|| "removed_by_host".to_string());
                                outbound.push((
                                    kicked_peer.tx.clone(),
                                    json!({"type":"kicked","reason": r_txt}).to_string(),
                                ));
                            }
                            let left_msg = json!({
                                "type": "peer_left",
                                "peerId": target_id,
                            })
                            .to_string();
                            for m in remaining_members {
                                if let Some(ps) = hub.peers.get(&m.peer_id) {
                                    outbound.push((ps.tx.clone(), left_msg.clone()));
                                }
                            }
                        }
                    }
                }
                for (t_tx, payload) in outbound {
                    let _ = t_tx.try_send(payload);
                }
            }
            ClientMsg::Signal {
                to_peer_id,
                payload,
            } => {
                let Some(ref pid) = my_peer_id else { continue };
                if !is_valid_id(&to_peer_id) || &to_peer_id == pid {
                    continue;
                }
                let dest_tx = {
                    let hub = state.hub.read().await;
                    let me_room = hub
                        .peers
                        .get(pid)
                        .filter(|p| p.conn_id == conn_id)
                        .and_then(|p| p.room_id.as_deref());
                    let dst = hub.peers.get(&to_peer_id);
                    match (me_room, dst) {
                        (Some(r1), Some(d)) if d.room_id.as_deref() == Some(r1) => {
                            Some(d.tx.clone())
                        }
                        _ => None,
                    }
                };
                if let Some(d_tx) = dest_tx {
                    let _ = d_tx.try_send(
                        json!({
                            "type": "signal",
                            "fromPeerId": pid,
                            "payload": payload,
                        })
                        .to_string(),
                    );
                }
            }
        }
    }

    // Cleanup on socket close
    if let Some(ref pid) = my_peer_id {
        cleanup_disconnected_peer(&state, pid, conn_id).await;
    } else {
        let mut hub = state.hub.write().await;
        hub.active_sockets = hub.active_sockets.saturating_sub(1);
    }
    drop(tx);
    let _ = tokio::time::timeout(std::time::Duration::from_millis(150), writer).await;
}

async fn leave_current_room(state: &AppState, pid: &str, conn_id: u64) {
    let mut outbound = Vec::new();
    {
        let mut hub = state.hub.write().await;
        let old_room = hub
            .peers
            .get_mut(pid)
            .filter(|p| p.conn_id == conn_id)
            .and_then(|p| p.room_id.take());
        if let Some(rid) = old_room {
            remove_member_from_room(&mut hub, &rid, pid, &mut outbound);
        }
    }
    for (t_tx, payload) in outbound {
        let _ = t_tx.try_send(payload);
    }
}

async fn cleanup_disconnected_peer(state: &AppState, pid: &str, conn_id: u64) {
    let mut outbound = Vec::new();
    let mut radar_targets = Vec::new();
    {
        let mut hub = state.hub.write().await;
        hub.active_sockets = hub.active_sockets.saturating_sub(1);

        let should_remove = hub
            .peers
            .get(pid)
            .map(|p| p.conn_id == conn_id)
            .unwrap_or(false);

        if should_remove {
            if let Some(removed) = hub.peers.remove(pid) {
                let now = now_ms();
                if hub.claims.len() >= MAX_CLAIMS {
                    hub.claims.retain(|_, c| c.expires_at_ms > now);
                }
                if hub.claims.len() < MAX_CLAIMS {
                    hub.claims.insert(
                        pid.to_string(),
                        DisconnectedClaim {
                            token_hash: removed.token_hash,
                            expires_at_ms: now + CLAIM_GRACE_MS,
                        },
                    );
                }
                if let Some(rid) = removed.room_id {
                    remove_member_from_room(&mut hub, &rid, pid, &mut outbound);
                }
                if state.cfg.lan_radar {
                    radar_targets = collect_radar_broadcasts(&hub, &removed.radar_group);
                }
            }
        }
    }
    for (t_tx, payload) in outbound {
        let _ = t_tx.try_send(payload);
    }
    for (t_tx, payload) in radar_targets {
        let _ = t_tx.try_send(payload);
    }
}

fn remove_member_from_room(
    hub: &mut Hub,
    room_id: &str,
    pid: &str,
    outbound: &mut Vec<(OutboundTx, String)>,
) {
    let mut remove_entire_room = false;
    let mut host_change_event: Option<(String, String, u64)> = None;
    let mut remaining_ids: Vec<String> = Vec::new();

    if let Some(room) = hub.rooms.get_mut(room_id) {
        let was_host = room.host_peer_id == pid;
        let old_host = room.host_peer_id.clone();
        room.members.retain(|m| m.peer_id != pid);

        if room.members.is_empty() {
            remove_entire_room = true;
        } else {
            if was_host {
                if let Some(new_host) = room.elect_next_host() {
                    host_change_event = Some((old_host, new_host, room.host_epoch));
                }
            }
            remaining_ids = room.members.iter().map(|m| m.peer_id.clone()).collect();
        }
    }

    if remove_entire_room {
        hub.rooms.remove(room_id);
        return;
    }

    let left_msg = json!({
        "type": "peer_left",
        "peerId": pid,
    })
    .to_string();

    let host_msg = host_change_event.map(|(old_h, new_h, epoch)| {
        json!({
            "type": "host_changed",
            "oldHostId": old_h,
            "newHostId": new_h,
            "hostEpoch": epoch,
        })
        .to_string()
    });

    for mid in remaining_ids {
        if let Some(ps) = hub.peers.get(&mid) {
            outbound.push((ps.tx.clone(), left_msg.clone()));
            if let Some(ref hm) = host_msg {
                outbound.push((ps.tx.clone(), hm.clone()));
            }
        }
    }
}

fn collect_radar_broadcasts(hub: &Hub, radar_group: &str) -> Vec<(OutboundTx, String)> {
    let group_peers: Vec<&PeerSession> = hub
        .peers
        .values()
        .filter(|p| p.radar_group == radar_group && p.radar_visible)
        .collect();

    let mut out = Vec::with_capacity(group_peers.len());
    for recipient in &group_peers {
        let others: Vec<Value> = group_peers
            .iter()
            .filter(|p| p.peer_id != recipient.peer_id)
            .map(|p| {
                json!({
                    "peerId": p.peer_id,
                    "displayName": p.display_name,
                    "deviceKind": p.device_kind,
                    "radarPk": p.radar_pk,
                })
            })
            .collect();
        let payload = json!({
            "type": "radar_peers",
            "peers": others,
        })
        .to_string();
        out.push((recipient.tx.clone(), payload));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_host_failover_election_prefers_oldest_admitted() {
        let mut room = RoomState {
            host_peer_id: "peer_a".to_string(),
            host_epoch: 1,
            next_seq: 4,
            expires_at_ms: None,
            max_members: 10,
            locked: false,
            members: vec![
                RoomMemberInfo {
                    peer_id: "peer_b_knocking".to_string(),
                    joined_seq: 2,
                    admitted: false,
                },
                RoomMemberInfo {
                    peer_id: "peer_c_admitted".to_string(),
                    joined_seq: 3,
                    admitted: true,
                },
            ],
        };

        let next = room.elect_next_host();
        assert_eq!(next.as_deref(), Some("peer_c_admitted"));
        assert_eq!(room.host_epoch, 2);
        assert_eq!(room.host_peer_id, "peer_c_admitted");
    }

    #[test]
    fn test_radar_subnet_grouping() {
        assert_eq!(
            radar_group_for_ip("192.168.1.45".parse().unwrap()),
            "lan-local"
        );
        assert_eq!(
            radar_group_for_ip("127.0.0.1".parse().unwrap()),
            "lan-local"
        );
        assert_eq!(
            radar_group_for_ip("203.0.113.9".parse().unwrap()),
            "pub4:203.0.113.9"
        );
    }

    #[test]
    fn test_turn_credentials_generation() {
        let mut cfg = Config::default();
        cfg.turn_secret = Some("super-secret-turn-key".to_string());
        cfg.turn_host = Some("turn.example.com".to_string());
        let servers = build_ice_servers(&cfg, "p_1234", None);
        assert_eq!(servers.len(), 2);
        assert!(servers[1].username.as_ref().unwrap().ends_with(":p_1234"));
        assert!(servers[1].credential.is_some());

        // IPv6 Host header fallback must bracket IPv6 literal properly
        cfg.turn_host = None;
        let v6_servers = build_ice_servers(&cfg, "p_v6", Some("[::1]:8080"));
        assert_eq!(v6_servers.len(), 2);
        assert!(v6_servers[1].urls[0].starts_with("turn:[::1]:3478"));
    }

    #[test]
    fn test_parse_cloudflare_turn_response_formats() {
        let single = json!({
            "iceServers": {
                "urls": [
                    "stun:stun.cloudflare.com:3478",
                    "turn:turn.cloudflare.com:3478?transport=udp",
                    "turns:turn.cloudflare.com:5349?transport=tcp"
                ],
                "username": "u_cf_1",
                "credential": "c_cf_1"
            }
        });
        let parsed = parse_cf_turn_response(&single);
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].urls.len(), 3);
        assert_eq!(parsed[0].username.as_deref(), Some("u_cf_1"));
        assert_eq!(parsed[0].credential.as_deref(), Some("c_cf_1"));

        let multi = json!({
            "iceServers": [
                { "urls": "turn:turn.cloudflare.com:3478?transport=tcp", "username": "u2", "credential": "c2" }
            ]
        });
        let parsed_multi = parse_cf_turn_response(&multi);
        assert_eq!(parsed_multi.len(), 1);
        assert_eq!(parsed_multi[0].urls[0], "turn:turn.cloudflare.com:3478?transport=tcp");
    }

    #[test]
    fn test_extract_client_ip_blocks_xff_spoofing() {
        let proxy_addr: SocketAddr = "172.18.0.2:44321".parse().unwrap();
        let mut headers = HeaderMap::new();
        // Attacker prepended 127.0.0.1, trusted proxy appended actual client IP 198.51.100.42
        headers.insert("x-forwarded-for", "127.0.0.1, 198.51.100.42".parse().unwrap());
        assert_eq!(
            extract_client_ip(proxy_addr, &headers, true),
            "198.51.100.42".parse::<IpAddr>().unwrap()
        );

        // Untrusted direct public peer must NOT be allowed to spoof XFF even if trust_proxy=true
        let public_peer: SocketAddr = "203.0.113.55:12345".parse().unwrap();
        assert_eq!(
            extract_client_ip(public_peer, &headers, true),
            "203.0.113.55".parse::<IpAddr>().unwrap()
        );
    }

    #[test]
    fn test_validate_ws_origin_blocks_cswsh() {
        let local_ip: IpAddr = "127.0.0.1".parse().unwrap();
        let mut h_ok = HeaderMap::new();
        h_ok.insert("host", "localhost:8080".parse().unwrap());
        h_ok.insert("origin", "http://localhost:8080".parse().unwrap());
        assert!(validate_ws_origin(&h_ok, local_ip, false, None));

        let mut h_evil = HeaderMap::new();
        h_evil.insert("host", "localhost:8080".parse().unwrap());
        h_evil.insert("origin", "https://evil.example".parse().unwrap());
        assert!(!validate_ws_origin(&h_evil, local_ip, false, None));

        let mut h_null = HeaderMap::new();
        h_null.insert("host", "localhost:8080".parse().unwrap());
        h_null.insert("origin", "null".parse().unwrap());
        assert!(!validate_ws_origin(&h_null, local_ip, false, None));

        let mut h_https_default = HeaderMap::new();
        h_https_default.insert("host", "drop.example.com".parse().unwrap());
        h_https_default.insert("origin", "https://drop.example.com".parse().unwrap());
        assert!(validate_ws_origin(&h_https_default, local_ip, true, None));

        // Explicit --public-url allows matching Origin even when proxy rewrites Host to localhost
        let mut h_pub = HeaderMap::new();
        h_pub.insert("host", "127.0.0.1:54321".parse().unwrap());
        h_pub.insert("origin", "https://tether.example.com".parse().unwrap());
        assert!(validate_ws_origin(
            &h_pub,
            local_ip,
            true,
            Some("https://tether.example.com")
        ));
        assert!(!validate_ws_origin(
            &h_evil,
            local_ip,
            true,
            Some("https://tether.example.com")
        ));

        // Absent Origin (non-browser CLI/tests) is allowed
        let mut h_cli = HeaderMap::new();
        h_cli.insert("host", "127.0.0.1:8080".parse().unwrap());
        assert!(validate_ws_origin(&h_cli, local_ip, false, None));
    }

    #[test]
    fn test_rank_lan_interfaces_prefers_real_lan_or_wifi_over_vpn_and_virtual() {
        let ifaces = vec![
            ("WG-PT78-ait-homelab".to_string(), "10.20.78.5".parse().unwrap()),
            ("Ethernet".to_string(), "172.30.1.199".parse().unwrap()),
            ("Ethernet 3".to_string(), "192.168.56.1".parse().unwrap()),
            ("Ethernet 4".to_string(), "192.168.199.1".parse().unwrap()),
            ("vEthernet (WSL (Hyper-V firewall))".to_string(), "172.26.240.1".parse().unwrap()),
        ];
        // Even if WireGuard hijacks the default route, physical Ethernet LAN must be #1 primary!
        let ranked = rank_lan_interfaces(&ifaces, Some("10.20.78.5".parse().unwrap()), 54321);
        assert_eq!(ranked[0].ip, "172.30.1.199");
        assert_eq!(ranked[0].kind, "lan");
        assert!(ranked[0].primary);
        assert!(!ranked.iter().any(|x| x.ip == "172.26.240.1"));
        assert!(!ranked.iter().any(|x| x.ip == "192.168.56.1"));

        // Laptop on Wi-Fi with VirtualBox + Docker: Wi-Fi must be #1 primary
        let laptop = vec![
            ("docker0".to_string(), "172.17.0.1".parse().unwrap()),
            ("Wi-Fi".to_string(), "192.168.1.42".parse().unwrap()),
            ("VirtualBox Host-Only".to_string(), "192.168.56.1".parse().unwrap()),
        ];
        let ranked_laptop = rank_lan_interfaces(&laptop, Some("192.168.1.42".parse().unwrap()), 54321);
        assert_eq!(ranked_laptop.len(), 1);
        assert_eq!(ranked_laptop[0].ip, "192.168.1.42");
        assert_eq!(ranked_laptop[0].kind, "wifi");
        assert!(ranked_laptop[0].primary);
    }
}

use std::env;
use std::net::IpAddr;

#[derive(Clone, Debug)]
pub struct Config {
    pub host: IpAddr,
    pub port: u16,
    pub public_url: Option<String>,
    pub open_browser: bool,
    pub app_window: bool,
    pub trust_proxy: bool,
    pub lan_radar: bool,
    pub max_ws: usize,
    pub stun_urls: Vec<String>,
    pub turn_host: Option<String>,
    pub turn_port: u16,
    pub turn_secret: Option<String>,
    pub turn_ttl_secs: u64,
    pub cf_turn_key_id: Option<String>,
    pub cf_turn_api_token: Option<String>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            host: "0.0.0.0".parse().unwrap(),
            port: 54321,
            public_url: None,
            open_browser: false,
            app_window: false,
            trust_proxy: false,
            lan_radar: true,
            max_ws: 10_000,
            stun_urls: vec![
                "stun:stun.l.google.com:19302".to_string(),
                "stun:stun.cloudflare.com:3478".to_string(),
            ],
            turn_host: None,
            turn_port: 3478,
            turn_secret: None,
            turn_ttl_secs: 3600,
            cf_turn_key_id: None,
            cf_turn_api_token: None,
        }
    }
}

pub fn normalize_public_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    let lower_prefix: String = trimmed
        .chars()
        .take(8)
        .map(|c| c.to_ascii_lowercase())
        .collect();
    let (scheme, default_port, rest) = if lower_prefix.starts_with("https://") {
        ("https", 443u16, &trimmed[8..])
    } else if lower_prefix.starts_with("http://") {
        ("http", 80u16, &trimmed[7..])
    } else {
        return Err(format!(
            "Invalid public URL '{raw}': must start with http:// or https://"
        ));
    };

    if rest.is_empty()
        || rest.contains('/')
        || rest.contains('?')
        || rest.contains('#')
        || rest.contains('@')
        || rest.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(format!(
            "Invalid public URL '{raw}': provide origin only (e.g. https://tether.example.com)"
        ));
    }

    let (host, port) = if let Some(after_open) = rest.strip_prefix('[') {
        let end = after_open
            .find(']')
            .ok_or_else(|| format!("Invalid IPv6 host in public URL '{raw}'"))?;
        let h = &after_open[..end];
        if h.is_empty() {
            return Err(format!("Empty IPv6 host in public URL '{raw}'"));
        }
        let tail = &after_open[end + 1..];
        let p = if tail.is_empty() {
            None
        } else if let Some(ps) = tail.strip_prefix(':') {
            Some(
                ps.parse::<u16>()
                    .map_err(|_| format!("Invalid port in public URL '{raw}'"))?,
            )
        } else {
            return Err(format!("Invalid authority in public URL '{raw}'"));
        };
        (format!("[{}]", h.to_ascii_lowercase()), p)
    } else if let Some((h, ps)) = rest.rsplit_once(':') {
        if h.is_empty() || h.contains(':') {
            return Err(format!("Invalid host in public URL '{raw}'"));
        }
        let p = ps
            .parse::<u16>()
            .map_err(|_| format!("Invalid port in public URL '{raw}'"))?;
        (h.to_ascii_lowercase(), Some(p))
    } else {
        (rest.to_ascii_lowercase(), None)
    };

    if !host
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'[' | b']' | b':'))
    {
        return Err(format!("Invalid characters in public URL host '{raw}'"));
    }

    match port {
        Some(0) => Err(format!("Invalid port 0 in public URL '{raw}'")),
        Some(p) if p != default_port => Ok(format!("{scheme}://{host}:{p}")),
        _ => Ok(format!("{scheme}://{host}")),
    }
}

fn parse_bool_env(val: &str) -> Result<bool, String> {
    match val.trim().to_ascii_lowercase().as_str() {
        "1" | "true" | "yes" | "on" => Ok(true),
        "0" | "false" | "no" | "off" => Ok(false),
        _ => Err(format!("Invalid boolean value: {val}")),
    }
}

fn first_non_empty_env<F>(get_env: &F, keys: &[&str]) -> Option<String>
where
    F: Fn(&str) -> Option<String>,
{
    for k in keys {
        if let Some(v) = get_env(k) {
            let trimmed = v.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

impl Config {
    pub fn from_env_and_args() -> Result<Self, String> {
        let args: Vec<String> = env::args().skip(1).collect();
        if args.iter().any(|a| a == "-h" || a == "--help") {
            print_help();
            std::process::exit(0);
        }
        if args.iter().any(|a| a == "-v" || a == "--version") {
            println!("tether {}", env!("CARGO_PKG_VERSION"));
            std::process::exit(0);
        }
        Self::parse_from(|k| env::var(k).ok(), &args)
    }

    pub fn parse_from<F>(get_env: F, args: &[String]) -> Result<Self, String>
    where
        F: Fn(&str) -> Option<String>,
    {
        let mut cfg = Self::default();

        if let Some(v) = first_non_empty_env(&get_env, &["TETHER_HOST"]) {
            cfg.host = v
                .parse()
                .map_err(|_| format!("Invalid TETHER_HOST: {v}"))?;
        }
        if let Some(v) = first_non_empty_env(&get_env, &["TETHER_PORT", "PORT"]) {
            cfg.port = v
                .parse()
                .map_err(|_| format!("Invalid TETHER_PORT/PORT: {v}"))?;
        }
        if let Some(v) = first_non_empty_env(&get_env, &["TETHER_PUBLIC_URL", "PUBLIC_URL"]) {
            cfg.public_url = Some(normalize_public_url(&v)?);
        }
        if let Some(v) = first_non_empty_env(&get_env, &["TETHER_TRUST_PROXY"]) {
            cfg.trust_proxy = parse_bool_env(&v)
                .map_err(|_| format!("Invalid TETHER_TRUST_PROXY: {v}"))?;
        }
        if let Some(v) = first_non_empty_env(&get_env, &["TETHER_LAN_RADAR"]) {
            cfg.lan_radar = parse_bool_env(&v)
                .map_err(|_| format!("Invalid TETHER_LAN_RADAR: {v}"))?;
        }
        if let Some(v) = first_non_empty_env(&get_env, &["TETHER_NO_RADAR"]) {
            if parse_bool_env(&v).map_err(|_| format!("Invalid TETHER_NO_RADAR: {v}"))? {
                cfg.lan_radar = false;
            }
        }
        if let Some(v) = first_non_empty_env(&get_env, &["TETHER_MAX_WS"]) {
            let parsed: usize = v
                .parse()
                .map_err(|_| format!("Invalid TETHER_MAX_WS: {v}"))?;
            if parsed == 0 {
                return Err("TETHER_MAX_WS must be at least 1".to_string());
            }
            cfg.max_ws = parsed;
        }
        if let Some(v) = first_non_empty_env(&get_env, &["TETHER_TURN_HOST", "TURN_HOST"]) {
            cfg.turn_host = Some(v);
        }
        if let Some(v) = first_non_empty_env(&get_env, &["TETHER_TURN_PORT", "TURN_PORT"]) {
            cfg.turn_port = v
                .parse()
                .map_err(|_| format!("Invalid TURN_PORT: {v}"))?;
        }
        if let Some(v) = first_non_empty_env(&get_env, &["TETHER_TURN_SECRET", "TURN_SECRET"]) {
            cfg.turn_secret = Some(v);
        } else if let Some(path) =
            first_non_empty_env(&get_env, &["TETHER_TURN_SECRET_FILE", "TURN_SECRET_FILE"])
        {
            let content = std::fs::read_to_string(&path)
                .map_err(|e| format!("Failed reading TURN_SECRET_FILE: {e}"))?;
            let trimmed = content.trim().to_string();
            if !trimmed.is_empty() {
                cfg.turn_secret = Some(trimmed);
            }
        }
        if let Some(v) =
            first_non_empty_env(&get_env, &["TETHER_TURN_TTL_SECONDS", "TURN_TTL_SECONDS"])
        {
            let parsed: u64 = v
                .parse()
                .map_err(|_| format!("Invalid TURN_TTL_SECONDS: {v}"))?;
            cfg.turn_ttl_secs = parsed.clamp(60, 86_400);
        }
        if let Some(v) = first_non_empty_env(&get_env, &["TETHER_CF_TURN_KEY_ID", "CF_TURN_KEY_ID"])
        {
            cfg.cf_turn_key_id = Some(v);
        }
        if let Some(v) = first_non_empty_env(
            &get_env,
            &["TETHER_CF_TURN_API_TOKEN", "CF_TURN_API_TOKEN"],
        ) {
            cfg.cf_turn_api_token = Some(v);
        } else if let Some(path) = first_non_empty_env(
            &get_env,
            &["TETHER_CF_TURN_API_TOKEN_FILE", "CF_TURN_API_TOKEN_FILE"],
        ) {
            let content = std::fs::read_to_string(&path)
                .map_err(|e| format!("Failed reading CF_TURN_API_TOKEN_FILE: {e}"))?;
            let trimmed = content.trim().to_string();
            if !trimmed.is_empty() {
                cfg.cf_turn_api_token = Some(trimmed);
            }
        }
        if let Some(v) = first_non_empty_env(&get_env, &["TETHER_STUN_URLS", "STUN_URLS"]) {
            let urls: Vec<String> = v
                .split(',')
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            if !urls.is_empty() {
                cfg.stun_urls = urls;
            }
        }

        let mut iter = args.iter();
        while let Some(arg) = iter.next() {
            match arg.as_str() {
                "-p" | "--port" => {
                    let val = iter.next().ok_or("--port requires a number")?;
                    cfg.port = val.parse().map_err(|_| format!("Invalid port: {val}"))?;
                }
                "-H" | "--host" => {
                    let val = iter.next().ok_or("--host requires an IP address")?;
                    cfg.host = val.parse().map_err(|_| format!("Invalid host IP: {val}"))?;
                }
                "--public-url" => {
                    let val = iter
                        .next()
                        .ok_or("--public-url requires a URL (e.g. https://tether.example.com)")?;
                    cfg.public_url = Some(normalize_public_url(val)?);
                }
                "--open" => cfg.open_browser = true,
                "--app" => cfg.app_window = true,
                "--trust-proxy" => cfg.trust_proxy = true,
                "--no-lan-radar" => cfg.lan_radar = false,
                "--max-ws" => {
                    let val = iter.next().ok_or("--max-ws requires a number")?;
                    let parsed: usize =
                        val.parse().map_err(|_| format!("Invalid max-ws: {val}"))?;
                    if parsed == 0 {
                        return Err("--max-ws must be at least 1".to_string());
                    }
                    cfg.max_ws = parsed;
                }
                "--turn-host" => {
                    let val = iter.next().ok_or("--turn-host requires a hostname/IP")?;
                    let trimmed = val.trim().to_string();
                    if !trimmed.is_empty() {
                        cfg.turn_host = Some(trimmed);
                    }
                }
                "--turn-port" => {
                    let val = iter.next().ok_or("--turn-port requires a number")?;
                    cfg.turn_port = val
                        .parse()
                        .map_err(|_| format!("Invalid turn-port: {val}"))?;
                }
                "--turn-secret" => {
                    let val = iter.next().ok_or("--turn-secret requires a value")?;
                    let trimmed = val.trim().to_string();
                    if !trimmed.is_empty() {
                        cfg.turn_secret = Some(trimmed);
                    }
                }
                "--cf-turn-key-id" => {
                    let val = iter.next().ok_or("--cf-turn-key-id requires a value")?;
                    let trimmed = val.trim().to_string();
                    if !trimmed.is_empty() {
                        cfg.cf_turn_key_id = Some(trimmed);
                    }
                }
                "--cf-turn-api-token" => {
                    let val = iter.next().ok_or("--cf-turn-api-token requires a value")?;
                    let trimmed = val.trim().to_string();
                    if !trimmed.is_empty() {
                        cfg.cf_turn_api_token = Some(trimmed);
                    }
                }
                other => return Err(format!("Unknown argument: {other} (try --help)")),
            }
        }

        Ok(cfg)
    }
}

pub fn print_help() {
    println!(
        "\
Tether v{} — Ultra-Lightweight Single-Binary P2P E2EE Workspace

USAGE:
    tether [OPTIONS]

OPTIONS:
    -p, --port <PORT>          HTTP & WebSocket port (default: 54321, env: TETHER_PORT)
    -H, --host <IP>            Bind address (default: 0.0.0.0, env: TETHER_HOST)
        --public-url <URL>     Canonical domain/URL for QR & share links (env: TETHER_PUBLIC_URL)
        --open                 Open Tether in the default web browser on start
        --app                  Open Tether in a desktop window (Windows: restore from tray)
        --no-lan-radar         Disable AirDrop-style local network radar presence (env: TETHER_LAN_RADAR=false)
        --trust-proxy          Trust reverse-proxy client IP headers (env: TETHER_TRUST_PROXY=true)
        --max-ws <COUNT>       Max simultaneous WebSocket clients (default: 10000, env: TETHER_MAX_WS)
        --turn-host <HOST>     Optional Coturn TURN relay hostname or IP (env: TETHER_TURN_HOST)
        --turn-port <PORT>     Optional Coturn TURN port (default: 3478, env: TETHER_TURN_PORT)
        --turn-secret <KEY>    Shared HMAC secret for ephemeral TURN credentials (env: TETHER_TURN_SECRET)
        --cf-turn-key-id <ID>  Cloudflare Realtime TURN Key ID (env: TETHER_CF_TURN_KEY_ID)
        --cf-turn-api-token <T> Cloudflare Realtime TURN API Token (env: TETHER_CF_TURN_API_TOKEN)
    -v, --version              Print version
    -h, --help                 Print this help message",
        env!("CARGO_PKG_VERSION")
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[test]
    fn test_default_port_is_54321() {
        let cfg = Config::default();
        assert_eq!(cfg.port, 54321);
        assert!(cfg.lan_radar);
        assert_eq!(cfg.max_ws, 10_000);
    }

    #[test]
    fn test_docker_and_readme_env_vars_parsed_correctly() {
        let mut envs = HashMap::new();
        envs.insert("TETHER_HOST", "127.0.0.1");
        envs.insert("TETHER_PORT", "9090");
        envs.insert("TETHER_TRUST_PROXY", "true");
        envs.insert("TETHER_LAN_RADAR", "false");
        envs.insert("TETHER_MAX_WS", "2048");
        envs.insert("TETHER_TURN_HOST", "turn.tether.test");
        envs.insert("TETHER_TURN_PORT", "5349");
        envs.insert("TETHER_TURN_SECRET", "top-secret-value");
        envs.insert("TETHER_CF_TURN_KEY_ID", "cf-key-123");
        envs.insert("TETHER_CF_TURN_API_TOKEN", "cf-tok-456");
        envs.insert("TETHER_PUBLIC_URL", "HTTPS://Tether.Example.com:443/");

        let cfg = Config::parse_from(|k| envs.get(k).map(|v| (*v).to_string()), &[]).unwrap();
        assert_eq!(cfg.host.to_string(), "127.0.0.1");
        assert_eq!(cfg.port, 9090);
        assert_eq!(cfg.public_url.as_deref(), Some("https://tether.example.com"));
        assert_eq!(cfg.cf_turn_key_id.as_deref(), Some("cf-key-123"));
        assert_eq!(cfg.cf_turn_api_token.as_deref(), Some("cf-tok-456"));
        assert!(cfg.trust_proxy);
        assert!(!cfg.lan_radar);
        assert_eq!(cfg.max_ws, 2048);
        assert_eq!(cfg.turn_host.as_deref(), Some("turn.tether.test"));
        assert_eq!(cfg.turn_port, 5349);
        assert_eq!(cfg.turn_secret.as_deref(), Some("top-secret-value"));
    }

    #[test]
    fn test_legacy_env_vars_and_short_host_flag() {
        let mut envs = HashMap::new();
        envs.insert("TETHER_TRUST_PROXY", "1");
        envs.insert("TETHER_NO_RADAR", "1");
        envs.insert("TURN_HOST", "legacy.turn.test");
        envs.insert("TURN_SECRET", "legacy-secret");

        let args = vec!["-H".to_string(), "127.0.0.1".to_string(), "-p".to_string(), "8181".to_string()];
        let cfg = Config::parse_from(|k| envs.get(k).map(|v| (*v).to_string()), &args).unwrap();
        assert_eq!(cfg.host.to_string(), "127.0.0.1");
        assert_eq!(cfg.port, 8181);
        assert!(cfg.trust_proxy);
        assert!(!cfg.lan_radar);
        assert_eq!(cfg.turn_host.as_deref(), Some("legacy.turn.test"));
        assert_eq!(cfg.turn_secret.as_deref(), Some("legacy-secret"));
    }

    #[test]
    fn test_public_url_flag_and_validation() {
        let args = vec![
            "--public-url".to_string(),
            "http://192.168.1.50:54321/".to_string(),
        ];
        let cfg = Config::parse_from(|_| None, &args).unwrap();
        assert_eq!(cfg.public_url.as_deref(), Some("http://192.168.1.50:54321"));

        assert!(normalize_public_url("ftp://example.com").is_err());
        assert!(normalize_public_url("https://example.com/subpath").is_err());
        assert!(normalize_public_url("https://example.com:0").is_err());
        assert_eq!(
            normalize_public_url("http://example.com:80/").unwrap(),
            "http://example.com"
        );
    }
}

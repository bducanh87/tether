#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

mod assets;
mod config;
#[cfg(windows)]
mod service;
mod signaling;
#[cfg(windows)]
mod tray;

use axum::{
    extract::{ConnectInfo, Path, Request, State},
    http::{header, HeaderMap, HeaderValue},
    middleware::{self, Next},
    response::Response,
    routing::get,
    Router,
};
#[cfg(windows)]
use axum::{
    extract::Query,
    http::StatusCode,
    response::IntoResponse,
    routing::options,
};
use config::Config;
use signaling::AppState;
use std::net::SocketAddr;

#[cfg(windows)]
pub fn local_capture_token() -> &'static str {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    use sha2::{Digest, Sha256};
    use std::sync::OnceLock;
    static TOKEN: OnceLock<String> = OnceLock::new();
    TOKEN.get_or_init(|| {
        let mut h = Sha256::new();
        h.update(std::process::id().to_le_bytes());
        h.update(signaling::now_ms().to_le_bytes());
        h.update(format!("{:?}", std::time::Instant::now()).as_bytes());
        URL_SAFE_NO_PAD.encode(h.finalize())
    })
}

#[cfg(windows)]
#[derive(serde::Deserialize)]
struct CaptureQuery {
    m: Option<usize>,
    q: Option<u8>,
}

#[cfg(windows)]
fn apply_local_capture_cors(headers: &HeaderMap, out: &mut HeaderMap) {
    if let Some(orig) = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) {
        let cfg = tray::unattended::load_config();
        let allowed = orig.starts_with("http://localhost:")
            || orig.starts_with("http://127.0.0.1:")
            || (!cfg.server_url.is_empty()
                && orig.eq_ignore_ascii_case(cfg.server_url.trim_end_matches('/')));
        if allowed {
            if let Ok(v) = HeaderValue::from_str(orig) {
                out.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, v);
            }
            out.insert(
                header::ACCESS_CONTROL_ALLOW_HEADERS,
                HeaderValue::from_static("X-Tether-Local"),
            );
            out.insert(
                header::ACCESS_CONTROL_ALLOW_METHODS,
                HeaderValue::from_static("GET, OPTIONS"),
            );
            out.insert(
                header::HeaderName::from_static("access-control-allow-private-network"),
                HeaderValue::from_static("true"),
            );
        }
    }
}

#[cfg(windows)]
async fn local_frame_options(
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    if !addr.ip().is_loopback() {
        return StatusCode::FORBIDDEN.into_response();
    }
    let mut res = StatusCode::NO_CONTENT.into_response();
    apply_local_capture_cors(&headers, res.headers_mut());
    res
}

#[cfg(windows)]
async fn local_frame_handler(
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    Query(q): Query<CaptureQuery>,
    headers: HeaderMap,
) -> Response {
    if !addr.ip().is_loopback() {
        return StatusCode::FORBIDDEN.into_response();
    }
    let expected = local_capture_token().as_bytes();
    let got = headers
        .get("x-tether-local")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .as_bytes();
    if got.len() != expected.len()
        || got
            .iter()
            .zip(expected.iter())
            .fold(0u8, |acc, (a, b)| acc | (a ^ b))
            != 0
    {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let mon = q.m.unwrap_or(0);
    let quality = q.q.unwrap_or(68).clamp(35, 92);
    let captured = tokio::task::spawn_blocking(move || {
        tray::unattended::capture_monitor_jpeg(mon, quality)
    })
    .await;

    match captured {
        Ok(Ok((w, h, bytes))) => {
            let mut res = (StatusCode::OK, bytes).into_response();
            let rh = res.headers_mut();
            rh.insert(header::CONTENT_TYPE, HeaderValue::from_static("image/jpeg"));
            rh.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            if let Ok(v) = HeaderValue::from_str(&w.to_string()) {
                rh.insert(header::HeaderName::from_static("x-tether-width"), v);
            }
            if let Ok(v) = HeaderValue::from_str(&h.to_string()) {
                rh.insert(header::HeaderName::from_static("x-tether-height"), v);
            }
            apply_local_capture_cors(&headers, rh);
            res
        }
        _ => StatusCode::SERVICE_UNAVAILABLE.into_response(),
    }
}

fn is_room_slug(s: &str) -> bool {
    // Matches room slugs like `abc-defg-hij` or custom 3..48 alphanumeric/dash slugs without dots
    s.len() >= 3
        && s.len() <= 48
        && !s.contains('.')
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

async fn catch_all_get(Path(path): Path<String>, headers: HeaderMap) -> Response {
    let clean = path.trim_matches('/');
    if clean.starts_with("r/") {
        let slug = &clean[2..];
        if is_room_slug(slug) {
            return assets::serve_room_shell(headers).await;
        }
    } else if !clean.contains('/') && is_room_slug(clean) {
        return assets::serve_room_shell(headers).await;
    }
    assets::serve_static_path(clean, headers).await
}

fn launch_ui(url: &str, app_mode: bool) {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;

        if app_mode {
            let candidates = [
                r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
                r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
                r"C:\Program Files\Google\Chrome\Application\chrome.exe",
            ];
            for bin in candidates {
                if std::path::Path::new(bin).exists() {
                    let _ = std::process::Command::new(bin)
                        .arg(format!("--app={url}"))
                        .spawn();
                    return;
                }
            }
        }
        let _ = std::process::Command::new("cmd")
            .creation_flags(CREATE_NO_WINDOW)
            .args(["/C", "start", "", url])
            .spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = app_mode;
        let _ = std::process::Command::new("open").arg(url).spawn();
    }
    #[cfg(target_os = "linux")]
    {
        if app_mode {
            let candidates = [
                "google-chrome",
                "chromium",
                "chromium-browser",
                "microsoft-edge",
                "brave-browser",
            ];
            for bin in candidates {
                if std::process::Command::new(bin)
                    .arg(format!("--app={url}"))
                    .spawn()
                    .is_ok()
                {
                    return;
                }
            }
        }
        let _ = std::process::Command::new("xdg-open").arg(url).spawn();
    }
}

async fn security_headers_middleware(
    State(state): State<AppState>,
    req: Request,
    next: Next,
) -> Response {
    let peer_is_local = req
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|ci| signaling::is_private_or_loopback(ci.0.ip()))
        .unwrap_or(false);

    let forwarded_https = state.cfg.trust_proxy
        && peer_is_local
        && (req
            .headers()
            .get("x-forwarded-proto")
            .and_then(|v| v.to_str().ok())
            .map(|v| {
                v.split(',')
                    .next()
                    .unwrap_or("")
                    .trim()
                    .eq_ignore_ascii_case("https")
            })
            .unwrap_or(false)
            || req
                .headers()
                .get("cf-visitor")
                .and_then(|v| v.to_str().ok())
                .map(|v| v.contains("\"https\""))
                .unwrap_or(false));

    let mut res = next.run(req).await;
    if forwarded_https {
        res.headers_mut().insert(
            header::STRICT_TRANSPORT_SECURITY,
            HeaderValue::from_static("max-age=31536000; includeSubDomains"),
        );
    }
    res
}

#[tokio::main]
async fn main() {
    #[cfg(windows)]
    {
        let args: Vec<String> = std::env::args().skip(1).collect();
        if args.iter().any(|a| a == "--service") {
            std::process::exit(service::run_windows_service());
        }
        if args.iter().any(|a| a == "--install-service") {
            std::process::exit(service::manage_service(true));
        }
        if args.iter().any(|a| a == "--uninstall-service") {
            std::process::exit(service::manage_service(false));
        }
    }

    let cfg = match Config::from_env_and_args() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("Error: {e}");
            std::process::exit(2);
        }
    };

    #[cfg(windows)]
    let _instance = match tray::claim(cfg.port, cfg.open_browser && !cfg.app_window).await {
        Ok(Some(handle)) => handle,
        Ok(None) => return,
        Err(err) => {
            eprintln!("Cannot initialize the Tether desktop session: {err}");
            std::process::exit(1);
        }
    };
    let bind_addr = SocketAddr::new(cfg.host, cfg.port);
    let local_url = format!("http://localhost:{}", cfg.port);
    let lan_ifaces = signaling::discover_lan_interfaces(cfg.port);
    let should_open = cfg.open_browser;
    let should_app = cfg.app_window;
    let radar_on = cfg.lan_radar;
    let public_url_display = cfg.public_url.clone();

    let state = AppState::new(cfg);

    let app = Router::new()
        .route("/", get(assets::serve_index))
        .route("/healthz", get(signaling::health_handler))
        .route("/api/health", get(signaling::health_handler))
        .route("/api/network", get(signaling::network_handler))
        .route("/api/ice", get(signaling::ice_handler))
        .route("/ws", get(signaling::ws_handler));
    #[cfg(windows)]
    let app = app
        .route("/api/local/frame", get(local_frame_handler))
        .route("/api/local/frame", options(local_frame_options));
    let app = app
        .route("/{*path}", get(catch_all_get))
        .layer(middleware::from_fn_with_state(
            state.clone(),
            security_headers_middleware,
        ))
        .with_state(state);

    let listener = match tokio::net::TcpListener::bind(bind_addr).await {
        Ok(l) => l,
        Err(e) => {
            #[cfg(not(windows))]
            if (should_app || should_open) && e.kind() == std::io::ErrorKind::AddrInUse {
                println!("Tether is already running on {local_url} — opening UI...");
                launch_ui(&local_url, should_app);
                std::process::exit(0);
            }
            eprintln!("Failed to bind {bind_addr}: {e}");
            std::process::exit(1);
        }
    };

    println!("============================================================");
    println!(
        "  Tether v{} — Single-Binary P2P E2EE Workspace",
        env!("CARGO_PKG_VERSION")
    );
    println!("============================================================");
    println!("  Local   : {local_url}");
    if let Some(ref pub_url) = public_url_display {
        println!("  Public  : {pub_url}");
    }
    for iface in &lan_ifaces {
        let tag = if iface.primary { "AUTO" } else { iface.kind.as_str() };
        println!("  LAN     : {}  [{} · {}]", iface.url, tag.to_uppercase(), iface.name);
    }
    println!(
        "  Radar   : {}",
        if radar_on {
            "ENABLED (AirDrop-style nearby device discovery)"
        } else {
            "DISABLED"
        }
    );
    println!("  Press Ctrl+C to stop.");
    println!("============================================================");

    if (should_app || should_open) && !(cfg!(windows) && should_app) {
        let u = local_url.clone();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(250)).await;
            launch_ui(&u, should_app);
        });
    }

    let serve = axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(async move {
        #[cfg(windows)]
        tray::wait_for_exit(bind_addr.port(), should_app).await;
        #[cfg(not(windows))]
        let _ = tokio::signal::ctrl_c().await;
        println!("\nShutting down Tether...");
    });

    if let Err(e) = serve.await {
        eprintln!("Server error: {e}");
        std::process::exit(1);
    }
}

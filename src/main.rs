#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

mod assets;
mod config;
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
use config::Config;
use signaling::AppState;
use std::net::SocketAddr;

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
        .route("/ws", get(signaling::ws_handler))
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

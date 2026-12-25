use axum::{
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
};
use sha2::{Digest, Sha256};
use std::sync::OnceLock;

const INDEX_HTML: &str = include_str!("../web/index.html");
const MANIFEST_JSON: &str = include_str!("../web/manifest.webmanifest");
const SW_JS: &str = include_str!("../web/sw.js");
const ICON_SVG: &str = include_str!("../web/assets/icon.svg");
const STYLE_CSS: &str = include_str!("../web/css/style.css");

const JS_I18N: &str = include_str!("../web/js/i18n.js");
const JS_PQ: &str = include_str!("../web/js/pq.js");
const JS_CRYPTO: &str = include_str!("../web/js/crypto.js");
const JS_QR: &str = include_str!("../web/js/qr.js");
const JS_JSQR: &str = include_str!("../web/js/jsqr.js");
const JS_ZIP: &str = include_str!("../web/js/zip.js");
const JS_HIGHLIGHT: &str = include_str!("../web/js/highlight.js");
const JS_SINK: &str = include_str!("../web/js/sink.js");
const JS_TRANSFER: &str = include_str!("../web/js/transfer.js");
const JS_ROOM: &str = include_str!("../web/js/room.js");
const JS_SCREEN: &str = include_str!("../web/js/screen.js");
const JS_CALL: &str = include_str!("../web/js/call.js");
const JS_MEETING: &str = include_str!("../web/js/meeting.js");
const JS_PRESENTATION: &str = include_str!("../web/js/presentation.js");
const JS_APP: &str = include_str!("../web/js/app.js");

static BUILD_ETAG: OnceLock<String> = OnceLock::new();

pub fn asset_etag() -> &'static str {
    BUILD_ETAG.get_or_init(|| {
        let mut h = Sha256::new();
        for part in [
            INDEX_HTML,
            MANIFEST_JSON,
            SW_JS,
            ICON_SVG,
            STYLE_CSS,
            JS_I18N,
            JS_PQ,
            JS_CRYPTO,
            JS_QR,
            JS_JSQR,
            JS_ZIP,
            JS_HIGHLIGHT,
            JS_SINK,
            JS_TRANSFER,
            JS_ROOM,
            JS_SCREEN,
            JS_CALL,
            JS_MEETING,
            JS_PRESENTATION,
            JS_APP,
        ] {
            h.update(part.as_bytes());
        }
        let digest = h.finalize();
        format!(
            "\"th-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}\"",
            digest[0], digest[1], digest[2], digest[3], digest[4], digest[5]
        )
    })
}

fn respond_asset(
    req_headers: &HeaderMap,
    content_type: &'static str,
    cache_control: &'static str,
    noindex: bool,
    body: &'static str,
) -> Response {
    let etag = asset_etag();
    if let Some(inm) = req_headers.get(header::IF_NONE_MATCH) {
        if inm.to_str().ok() == Some(etag) {
            let mut res = StatusCode::NOT_MODIFIED.into_response();
            apply_common_headers(res.headers_mut(), content_type, cache_control, etag, noindex);
            return res;
        }
    }

    let mut res = (StatusCode::OK, body).into_response();
    apply_common_headers(res.headers_mut(), content_type, cache_control, etag, noindex);
    res
}

fn apply_common_headers(
    headers: &mut HeaderMap,
    content_type: &'static str,
    cache_control: &'static str,
    etag: &'static str,
    noindex: bool,
) {
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static(cache_control),
    );
    if let Ok(v) = HeaderValue::from_str(etag) {
        headers.insert(header::ETAG, v);
    }
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; frame-src 'self' blob:; font-src 'self'; connect-src 'self' ws: wss:; worker-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'",
        ),
    );
    headers.insert(
        header::HeaderName::from_static("x-content-type-options"),
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::HeaderName::from_static("x-frame-options"),
        HeaderValue::from_static("SAMEORIGIN"),
    );
    headers.insert(
        header::HeaderName::from_static("referrer-policy"),
        HeaderValue::from_static("same-origin"),
    );
    if noindex {
        headers.insert(
            header::HeaderName::from_static("x-robots-tag"),
            HeaderValue::from_static("noindex, nofollow"),
        );
    }
}

pub async fn serve_index(headers: HeaderMap) -> Response {
    respond_asset(
        &headers,
        "text/html; charset=utf-8",
        "no-cache",
        false,
        INDEX_HTML,
    )
}

pub async fn serve_room_shell(headers: HeaderMap) -> Response {
    respond_asset(
        &headers,
        "text/html; charset=utf-8",
        "no-cache",
        true,
        INDEX_HTML,
    )
}

pub async fn serve_static_path(path: &str, headers: HeaderMap) -> Response {
    let p = path.trim_start_matches('/');
    match p {
        "manifest.webmanifest" => respond_asset(
            &headers,
            "application/manifest+json; charset=utf-8",
            "no-cache",
            false,
            MANIFEST_JSON,
        ),
        "sw.js" => respond_asset(
            &headers,
            "application/javascript; charset=utf-8",
            "no-cache",
            false,
            SW_JS,
        ),
        "assets/icon.svg" | "favicon.svg" => respond_asset(
            &headers,
            "image/svg+xml; charset=utf-8",
            "public, max-age=86400",
            false,
            ICON_SVG,
        ),
        "css/style.css" => respond_asset(
            &headers,
            "text/css; charset=utf-8",
            "public, max-age=86400, stale-while-revalidate=604800",
            false,
            STYLE_CSS,
        ),
        "js/i18n.js" => respond_asset(
            &headers,
            "application/javascript; charset=utf-8",
            "public, max-age=86400, stale-while-revalidate=604800",
            false,
            JS_I18N,
        ),
        "js/pq.js" => respond_asset(
            &headers,
            "application/javascript; charset=utf-8",
            "public, max-age=86400, stale-while-revalidate=604800",
            false,
            JS_PQ,
        ),
        "js/crypto.js" => respond_asset(
            &headers,
            "application/javascript; charset=utf-8",
            "public, max-age=86400, stale-while-revalidate=604800",
            false,
            JS_CRYPTO,
        ),
        "js/qr.js" => respond_asset(
            &headers,
            "application/javascript; charset=utf-8",
            "public, max-age=86400, stale-while-revalidate=604800",
            false,
            JS_QR,
        ),
        "js/jsqr.js" => respond_asset(
            &headers,
            "application/javascript; charset=utf-8",
            "public, max-age=86400, stale-while-revalidate=604800",
            false,
            JS_JSQR,
        ),
        "js/zip.js" => respond_asset(
            &headers,
            "application/javascript; charset=utf-8",
            "public, max-age=86400, stale-while-revalidate=604800",
            false,
            JS_ZIP,
        ),
        "js/highlight.js" => respond_asset(
            &headers,
            "application/javascript; charset=utf-8",
            "public, max-age=86400, stale-while-revalidate=604800",
            false,
            JS_HIGHLIGHT,
        ),
        "js/sink.js" => respond_asset(
            &headers,
            "application/javascript; charset=utf-8",
            "public, max-age=86400, stale-while-revalidate=604800",
            false,
            JS_SINK,
        ),
        "js/transfer.js" => respond_asset(
            &headers,
            "application/javascript; charset=utf-8",
            "public, max-age=86400, stale-while-revalidate=604800",
            false,
            JS_TRANSFER,
        ),
        "js/call.js" | "js/meeting.js" | "js/presentation.js" | "js/screen.js" => respond_asset(
            &headers,
            "application/javascript; charset=utf-8",
            "public, max-age=86400, stale-while-revalidate=604800",
            false,
            match p {
                "js/call.js" => JS_CALL,
                "js/meeting.js" => JS_MEETING,
                "js/presentation.js" => JS_PRESENTATION,
                _ => JS_SCREEN,
            },
        ),
        "js/room.js" => respond_asset(
            &headers,
            "application/javascript; charset=utf-8",
            "public, max-age=86400, stale-while-revalidate=604800",
            false,
            JS_ROOM,
        ),
        "js/app.js" => respond_asset(
            &headers,
            "application/javascript; charset=utf-8",
            "public, max-age=86400, stale-while-revalidate=604800",
            false,
            JS_APP,
        ),
        _ => (StatusCode::NOT_FOUND, "404 Not Found").into_response(),
    }
}

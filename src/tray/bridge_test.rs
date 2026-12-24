use super::*;
use axum::{response::Html, routing::get, Router};
use std::time::Duration;

// Exercise the real WebView2 message bridge with no screen capture and no OS input.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "uses the Windows desktop and WebView2"]
async fn desktop_bridge_checks_support_and_refuses_an_unshared_desktop() {
    let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = socket.local_addr().unwrap().port();
    let passed = std::sync::Arc::new(tokio::sync::Notify::new());
    let done = passed.clone();
    let router = Router::new()
        .route("/", get(|| async {
            Html(r#"<!doctype html><title>Tether test</title>
            <script>
              const host = window.chrome.webview;
              const token = 'a'.repeat(32);
              let checked = false;
              host.addEventListener('message', ({data}) => {
                if (!checked && ['assist-ready', 'assist-unavailable'].includes(data)) {
                  checked = true;
                  host.postMessage({ assist: 'ask', name: 'Test', sas: '123456', token });
                } else if (checked && data.type === 'assist-rejected' && data.token === token && data.reason === 'unavailable') {
                  fetch('/passed');
                }
              });
              host.postMessage({ assist: 'check' });
            </script>"#)
        }))
        .route("/passed", get(move || async move { done.notify_one(); "ok" }));
    let server = tokio::spawn(async move { axum::serve(socket, router).await.unwrap() });
    let ui = std::thread::spawn(move || unsafe { run(port, true) });
    let result = tokio::time::timeout(Duration::from_secs(12), passed.notified()).await;
    server.abort();
    if notify_instance(port, EXIT) {
        ui.join().unwrap().unwrap();
    }
    result.expect("WebView2 must reject a request when there is no shared monitor");
}

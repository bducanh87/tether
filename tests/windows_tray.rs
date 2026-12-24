#![cfg(windows)]

// Run on an interactive Windows desktop with Explorer and WebView2 installed:
// cargo test --release --test windows_tray -- --ignored
use std::{
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    process::{Child, Command},
    thread::sleep,
    time::{Duration, Instant},
};
use windows::{
    core::HSTRING,
    Win32::{
        Foundation::{LPARAM, WPARAM},
        UI::{Shell::*, WindowsAndMessaging::*},
    },
};

struct Server(Child);
impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn until<T>(desc: &str, mut f: impl FnMut() -> Option<T>) -> T {
    let start = Instant::now();
    loop {
        if let Some(value) = f() {
            return value;
        }
        assert!(
            start.elapsed() < Duration::from_secs(15),
            "Timed out: {desc}"
        );
        sleep(Duration::from_millis(80));
    }
}

fn room_connected(port: u16) -> bool {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(2)))
        .unwrap();
    stream
        .write_all(b"GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
        .unwrap();
    let mut response = String::new();
    stream.read_to_string(&mut response).unwrap();
    let health: serde_json::Value =
        serde_json::from_str(response.split_once("\r\n\r\n").unwrap().1).unwrap();
    health["rooms"] == 1 && health["peers"] == 1
}

#[test]
#[ignore = "uses the Windows desktop"]
fn hide_restore_and_exit() {
    let class = HSTRING::from("Tether.Desktop.Main");
    assert!(
        unsafe { FindWindowW(&class, None) }.is_err(),
        "Run this desktop test with Tether closed"
    );
    let port = TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_tether"));
    cmd.args([
        "--host",
        "127.0.0.1",
        "--port",
        &port.to_string(),
        "--no-lan-radar",
    ]);
    let mut app = Server(cmd.spawn().unwrap());
    let hwnd = until("tray window", || unsafe { FindWindowW(&class, None).ok() });
    let mut pid = 0;
    let thread = unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
    assert_eq!(pid, app.0.id());
    let icon = NOTIFYICONIDENTIFIER {
        cbSize: std::mem::size_of::<NOTIFYICONIDENTIFIER>() as _,
        hWnd: hwnd,
        uID: 1,
        ..Default::default()
    };
    until("registered tray icon", || unsafe {
        Shell_NotifyIconGetRect(&icon).ok()
    });
    let visible = || unsafe { IsWindowVisible(hwnd).as_bool() };
    let send =
        |msg, wp, lp| unsafe { PostMessageW(Some(hwnd), msg, WPARAM(wp), LPARAM(lp)).unwrap() };
    let tray_click = |event| send(WM_APP + 1, 1, event as isize);
    assert!(!visible());
    tray_click(WM_LBUTTONUP);
    until("WebView2 room", || {
        (visible() && room_connected(port)).then_some(())
    });
    for msg in [WM_CLOSE, WM_SYSCOMMAND] {
        let command = if msg == WM_SYSCOMMAND {
            SC_MINIMIZE as usize
        } else {
            0
        };
        send(msg, command, 0);
        until(
            if msg == WM_CLOSE {
                "close to tray"
            } else {
                "minimize after parallel launches"
            },
            || (!visible()).then_some(()),
        );
        sleep(Duration::from_millis(300));
        assert!(room_connected(port));
        if msg == WM_CLOSE {
            // A simultaneous launch, including one from a different port,
            // must restore this same WebView and then exit.
            let other_port = TcpListener::bind("127.0.0.1:0")
                .unwrap()
                .local_addr()
                .unwrap()
                .port();
            let mut launches = Vec::new();
            for i in 0..6 {
                let mut launch = Command::new(env!("CARGO_BIN_EXE_tether"));
                let requested_port = if i < 2 { port } else { other_port };
                launch.args([
                    "--host",
                    "127.0.0.1",
                    "--port",
                    &requested_port.to_string(),
                    "--no-lan-radar",
                ]);
                if i % 2 == 0 {
                    launch.arg("--app");
                }
                launches.push(Server(launch.spawn().unwrap()));
            }
            for launch in &mut launches {
                assert!(until("duplicate exits", || launch.0.try_wait().unwrap()).success());
            }
            assert_eq!(unsafe { FindWindowW(&class, None) }.unwrap(), hwnd);
            assert!(TcpListener::bind(("127.0.0.1", other_port)).is_ok());
        } else {
            tray_click(WM_LBUTTONUP);
        }
        until("restored", || visible().then_some(()));
        assert!(room_connected(port));
    }
    send(WM_CLOSE, 0, 0);
    until("hidden before exit", || (!visible()).then_some(()));
    let select_item = |letter: char| {
        tray_click(WM_RBUTTONUP);
        until("context menu", || unsafe {
            let mut gui = GUITHREADINFO {
                cbSize: std::mem::size_of::<GUITHREADINFO>() as _,
                ..Default::default()
            };
            GetGUIThreadInfo(thread, &mut gui).ok()?;
            (gui.hwndMenuOwner == hwnd && gui.flags.contains(GUI_INMENUMODE)).then_some(())
        });
        sleep(Duration::from_millis(250));
        send(WM_CHAR, letter as usize, 1);
    };
    // Rời phòng is only available after WebView2 reports the active room.
    select_item('r');
    until("left room", || (!room_connected(port)).then_some(()));
    assert!(!visible());
    select_item('t');
    let status = until("tray exit", || app.0.try_wait().unwrap());
    assert!(status.success());
    assert!(unsafe { Shell_NotifyIconGetRect(&icon) }.is_err());
    assert!(TcpListener::bind(("127.0.0.1", port)).is_ok());

    // Exercise the race before a window or listener exists. Only one process
    // should remain and it must release the session lock when it exits.
    let mut concurrent: Vec<_> = (0..5).map(|_| Server(cmd.spawn().unwrap())).collect();
    let winner = until("one instance after cold start", || {
        let mut running = Vec::new();
        for child in &mut concurrent {
            match child.0.try_wait().unwrap() {
                Some(status) => assert!(status.success()),
                None => running.push(child.0.id()),
            }
        }
        if running.len() == 1 {
            Some(running[0])
        } else {
            None
        }
    });
    let hwnd2 = until("new tray window", || unsafe {
        FindWindowW(&class, None).ok()
    });
    unsafe {
        GetWindowThreadProcessId(hwnd2, Some(&mut pid));
        assert_eq!(pid, winner);
    }
    until("restored room after cold start", || {
        room_connected(port).then_some(())
    });
    unsafe {
        PostMessageW(Some(hwnd2), WM_APP + 3, WPARAM(0), LPARAM(0)).unwrap();
    }
    let owner = concurrent.iter_mut().find(|s| s.0.id() == winner).unwrap();
    assert!(until("final shutdown", || owner.0.try_wait().unwrap()).success());
}

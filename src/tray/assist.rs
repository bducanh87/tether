//! Attended assistance. Only the native dialog can turn a request into a grant.
use super::*;
use std::time::{Duration, Instant};
use windows::Win32::UI::Input::KeyboardAndMouse::*;

pub(super) const PROMPT: u32 = WM_APP + 4;
pub(super) const DISCONNECT: u32 = WM_APP + 5;
pub(super) const WATCH: usize = 2;
pub(super) const STOP: i32 = 91;

unsafe extern "system" fn stop_bar_proc(
    bar: HWND,
    msg: u32,
    wp: WPARAM,
    lp: LPARAM,
    id: usize,
    owner: usize,
) -> LRESULT {
    match msg {
        WM_LBUTTONDOWN | WM_CLOSE | BM_CLICK => {
            let _ = post(HWND(owner as _), DISCONNECT);
            return LRESULT(0);
        }
        WM_NCDESTROY => {
            let _ = RemoveWindowSubclass(bar, Some(stop_bar_proc), id);
        }
        _ => {}
    }
    DefSubclassProc(bar, msg, wp, lp)
}

unsafe fn create_stop_bar(hwnd: HWND) -> Result<HWND> {
    let width = 480.min(GetSystemMetrics(SM_CXSCREEN));
    // Independent of the main window so it remains visible in compact mode.
    let bar = CreateWindowExW(
        WS_EX_TOPMOST | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
        w!("BUTTON"),
        if cfg!(test) {
            w!("Tether · Kiểm thử nút ngắt")
        } else {
            w!("Tether · Đang được điều khiển · Bấm để ngắt (Ctrl+Alt+F9)")
        },
        WS_POPUP | WS_VISIBLE | WS_BORDER,
        (GetSystemMetrics(SM_CXSCREEN) - width) / 2,
        0,
        width,
        40,
        None,
        None,
        None,
        None,
    )?;
    if !SetWindowSubclass(bar, Some(stop_bar_proc), 1, hwnd.0 as usize).as_bool()
        || !IsWindowVisible(bar).as_bool()
    {
        let _ = DestroyWindow(bar);
        return Err(windows::Win32::Foundation::E_FAIL.into());
    }
    Ok(bar)
}

#[derive(serde::Deserialize)]
#[serde(tag = "assist", rename_all = "lowercase", deny_unknown_fields)]
pub(super) enum Command {
    Check,
    Ask {
        token: String,
        name: String,
        sas: String,
    },
    End,
    Pulse {
        token: String,
    },
    Input {
        token: String,
        action: String,
        x: Option<f64>,
        y: Option<f64>,
        down: Option<bool>,
        key: Option<String>,
    },
}

pub(super) struct Session {
    token: String,
    prompt: String,
    created: Instant,
    pulse: Instant,
    banner: Option<HWND>,
}

impl Session {
    fn valid(&self, now: Instant) -> bool {
        if self.banner.is_some() {
            now.duration_since(self.created) < Duration::from_secs(300)
                && now.duration_since(self.pulse) < Duration::from_secs(5)
        } else {
            now.duration_since(self.created) < Duration::from_secs(30)
        }
    }

    fn accepts(&self, token: &str, now: Instant) -> bool {
        self.banner.is_some() && self.token == token && self.valid(now)
    }
}

fn valid_request(token: &str, sas: &str) -> bool {
    token.len() == 32
        && token
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
        && sas.len() == 6
        && sas.bytes().all(|c| c.is_ascii_digit())
}

impl Desktop {
    unsafe fn view(&self) -> Option<ICoreWebView2> {
        self.controller.borrow().as_ref()?.CoreWebView2().ok()
    }

    unsafe fn notify(&self, message: PCWSTR) {
        if let Some(view) = self.view() {
            let _ = view.PostWebMessageAsString(message);
        }
    }

    pub(super) unsafe fn report_support(&self) {
        if self.visible_control_bar() {
            return;
        }
        let hwnd = self.icon.get().hWnd;
        self.notify(
            if !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() {
                w!("assist-hidden")
            } else if GetSystemMetrics(SM_CMONITORS) == 1 {
                w!("assist-ready")
            } else {
                w!("assist-unavailable")
            },
        );
    }

    pub(super) unsafe fn visible_control_bar(&self) -> bool {
        self.assist.borrow().as_ref().is_some_and(|s| {
            s.valid(Instant::now())
                && s.banner
                    .is_some_and(|bar| IsWindowVisible(bar).as_bool() && !IsIconic(bar).as_bool())
        })
    }

    unsafe fn reject_request(&self, token: &str, reason: &str) {
        if let Some(view) = self.view() {
            let msg = serde_json::json!({"type":"assist-rejected","token":token,"reason":reason});
            let _ = view.PostWebMessageAsJson(&HSTRING::from(msg.to_string()));
        }
    }

    unsafe fn sharing_monitor(&self) -> bool {
        let status = self.status.get();
        status.online && status.room && status.sharing && GetSystemMetrics(SM_CMONITORS) == 1
    }

    unsafe fn attending(&self) -> bool {
        let hwnd = self.icon.get().hWnd;
        self.sharing_monitor() && IsWindowVisible(hwnd).as_bool() && !IsIconic(hwnd).as_bool()
    }

    pub(super) unsafe fn assist_command(&self, cmd: Command) {
        match cmd {
            Command::Check => self.report_support(),
            Command::End => self.revoke(),
            Command::Ask { token, name, sas } => {
                if self.assist.borrow().is_some() {
                    self.reject_request(&token, "busy");
                    return;
                }
                if !self.attending() || !valid_request(&token, &sas) {
                    self.report_support();
                    self.reject_request(&token, "unavailable");
                    return;
                }
                let name: String = name
                    .chars()
                    .filter(|c| c.is_alphanumeric() || " -._".contains(*c))
                    .take(36)
                    .collect();
                let prompt = format!("Cho «{name}» (SAS {sas}) điều khiển máy 5 phút, kể cả khi thu nhỏ?\nCtrl + Alt + F9 để ngắt.");
                let now = Instant::now();
                self.assist.replace(Some(Session {
                    token,
                    prompt,
                    created: now,
                    pulse: now,
                    banner: None,
                }));
                // WebView2 callbacks must return before entering a modal message loop.
                if post(self.icon.get().hWnd, PROMPT).is_err() {
                    self.revoke();
                }
            }
            Command::Pulse { token } => {
                if let Some(session) = self.assist.borrow_mut().as_mut() {
                    let now = Instant::now();
                    if session.accepts(&token, now) {
                        session.pulse = now;
                    }
                }
            }
            Command::Input {
                token,
                action,
                x,
                y,
                down,
                key,
            } => {
                if !self
                    .assist
                    .borrow()
                    .as_ref()
                    .is_some_and(|s| s.accepts(&token, Instant::now()))
                {
                    return;
                }
                if !self.sharing_monitor() || !self.visible_control_bar() {
                    self.revoke();
                    return;
                }
                let Some(events) = inputs(&action, x, y, down, key.as_deref()) else {
                    return;
                };
                // Keep local modifier combinations and emergency keys local.
                if [VK_CONTROL, VK_MENU, VK_LWIN, VK_RWIN, VK_SHIFT]
                    .iter()
                    .any(|k| GetAsyncKeyState(k.0.into()) < 0)
                {
                    return;
                }
                if SendInput(&events, std::mem::size_of::<INPUT>() as i32) != events.len() as u32 {
                    self.revoke();
                }
            }
        }
    }

    pub(super) unsafe fn confirm_control(&self) {
        let request = self
            .assist
            .borrow()
            .as_ref()
            .filter(|s| s.banner.is_none() && !s.prompt.is_empty())
            .map(|s| (s.token.clone(), s.prompt.clone()));
        let Some((token, prompt)) = request else {
            return;
        };
        let hwnd = self.icon.get().hWnd;
        if !self.attending() {
            self.revoke();
            return;
        }
        if let Some(session) = self.assist.borrow_mut().as_mut() {
            session.prompt.clear();
        }
        let answer = MessageBoxW(
            Some(hwnd),
            &HSTRING::from(prompt),
            w!("Tether · Điều khiển từ xa"),
            MB_YESNO | MB_DEFBUTTON2 | MB_ICONWARNING | MB_SETFOREGROUND,
        );
        // Room, display and request may all have changed during the dialog.
        if !self
            .assist
            .borrow()
            .as_ref()
            .is_some_and(|s| s.token == token)
        {
            return;
        }
        let reason = if !self.assist.borrow().as_ref().unwrap().valid(Instant::now()) {
            Some("timeout")
        } else if !self.attending() {
            Some("unavailable")
        } else if answer != IDYES {
            Some("declined")
        } else {
            None
        };
        if let Some(reason) = reason {
            self.assist.take();
            self.reject_request(&token, reason);
            return;
        }
        if RegisterHotKey(
            Some(hwnd),
            STOP,
            MOD_CONTROL | MOD_ALT | MOD_NOREPEAT,
            VK_F9.0.into(),
        )
        .is_err()
        {
            self.assist.take();
            self.reject_request(&token, "hotkey");
            return;
        }
        let Ok(bar) = create_stop_bar(hwnd) else {
            let _ = UnregisterHotKey(Some(hwnd), STOP);
            self.revoke();
            return;
        };
        if let Some(session) = self.assist.borrow_mut().as_mut() {
            session.banner = Some(bar);
            session.created = Instant::now();
            session.pulse = session.created;
        }
        let payload = serde_json::json!({"type":"assist-approved","token":token});
        if SetTimer(Some(hwnd), WATCH, 500, None) == 0
            || !self.view().is_some_and(|view| {
                view.PostWebMessageAsJson(&HSTRING::from(payload.to_string()))
                    .is_ok()
            })
        {
            self.revoke();
        }
    }

    pub(super) unsafe fn check_control(&self) {
        if !self.visible_control_bar() || !self.sharing_monitor() {
            self.revoke();
        }
    }

    pub(super) unsafe fn revoke(&self) {
        let Some(session) = self.assist.take() else {
            return;
        };
        if let Some(bar) = session.banner {
            let hwnd = self.icon.get().hWnd;
            let _ = KillTimer(Some(hwnd), WATCH);
            let _ = UnregisterHotKey(Some(hwnd), STOP);
            let _ = DestroyWindow(bar);
        }
        self.notify(w!("assist-ended"));
        self.report_support();
    }
}

fn mouse(flags: MOUSE_EVENT_FLAGS, dx: i32, dy: i32, data: u32) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx,
                dy,
                mouseData: data,
                dwFlags: flags,
                ..Default::default()
            },
        },
    }
}

fn inputs(
    action: &str,
    x: Option<f64>,
    y: Option<f64>,
    down: Option<bool>,
    key: Option<&str>,
) -> Option<Vec<INPUT>> {
    let mut events = Vec::with_capacity(4);
    match action {
        "move" | "click" | "right" => {
            let coord = |v: f64| {
                (0.0..=1.0)
                    .contains(&v)
                    .then(|| (v * 65535.0).round() as i32)
            };
            events.push(mouse(
                MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_MOVE,
                coord(x?)?,
                coord(y?)?,
                0,
            ));
            if action != "move" {
                let (press, release) = if action == "click" {
                    (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP)
                } else {
                    (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP)
                };
                events.push(mouse(press, 0, 0, 0));
                events.push(mouse(release, 0, 0, 0));
            }
        }
        "wheel" => events.push(mouse(
            MOUSEEVENTF_WHEEL,
            0,
            0,
            if down? { -120i32 as u32 } else { 120 },
        )),
        "key" => {
            let key = key?;
            let mut pair = |vk, scan, flags| {
                for dw_flags in [flags, flags | KEYEVENTF_KEYUP] {
                    events.push(INPUT {
                        r#type: INPUT_KEYBOARD,
                        Anonymous: INPUT_0 {
                            ki: KEYBDINPUT {
                                wVk: vk,
                                wScan: scan,
                                dwFlags: dw_flags,
                                ..Default::default()
                            },
                        },
                    });
                }
            };
            let vk = match key {
                "Enter" => VK_RETURN,
                "Backspace" => VK_BACK,
                "Delete" => VK_DELETE,
                "ArrowLeft" => VK_LEFT,
                "ArrowRight" => VK_RIGHT,
                "ArrowUp" => VK_UP,
                "ArrowDown" => VK_DOWN,
                _ => {
                    if key.chars().count() != 1 || key.chars().next()?.is_control() {
                        return None;
                    }
                    for unit in key.encode_utf16() {
                        pair(VIRTUAL_KEY(0), unit, KEYEVENTF_UNICODE);
                    }
                    return Some(events);
                }
            };
            pair(
                vk,
                0,
                if matches!(vk, VK_BACK | VK_RETURN) {
                    KEYBD_EVENT_FLAGS(0)
                } else {
                    KEYEVENTF_EXTENDEDKEY
                },
            );
        }
        _ => return None,
    }
    Some(events)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "uses the Windows desktop and a test stop button"]
    fn tray_requires_a_visible_stop_button_and_never_accepts_new_requests() {
        unsafe {
            let hwnd = CreateWindowExW(
                WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
                w!("STATIC"),
                w!("Tether test"),
                WS_POPUP | WS_VISIBLE,
                0,
                0,
                8,
                8,
                None,
                None,
                None,
                None,
            )
            .unwrap();
            let bar = create_stop_bar(hwnd).unwrap();
            let now = Instant::now();
            let d = Desktop {
                url: String::new(),
                icon: Cell::new(NOTIFYICONDATAW {
                    hWnd: hwnd,
                    ..Default::default()
                }),
                status: Cell::new(Status {
                    room: true,
                    online: true,
                    sharing: true,
                    ..Default::default()
                }),
                windowed: Cell::new(None),
                loading: Cell::new(false),
                taskbar_created: 0,
                controller: RefCell::new(None),
                assist: RefCell::new(Some(Session {
                    token: "test".into(),
                    prompt: String::new(),
                    created: now,
                    pulse: now,
                    banner: Some(bar),
                })),
            };
            d.hide(hwnd);
            assert!(!d.attending());
            assert!(d.visible_control_bar());
            if GetSystemMetrics(SM_CMONITORS) == 1 {
                d.check_control();
                assert!(d.visible_control_bar());
            }
            SendMessageW(bar, BM_CLICK, None, None);
            let mut msg = MSG::default();
            assert!(
                PeekMessageW(&mut msg, Some(hwnd), DISCONNECT, DISCONNECT, PM_REMOVE).as_bool()
            );
            let _ = ShowWindow(bar, SW_HIDE);
            d.check_control();
            assert!(d.assist.borrow().is_none());
            d.assist_command(Command::Ask {
                token: "a".repeat(32),
                name: "Test".into(),
                sas: "012345".into(),
            });
            assert!(d.assist.borrow().is_none());
            DestroyWindow(hwnd).unwrap();
        }
    }

    #[test]
    fn control_needs_explicit_consent_fresh_pulse_and_matching_session() {
        let now = Instant::now();
        let mut session = Session {
            token: "session".into(),
            prompt: String::new(),
            created: now,
            pulse: now,
            banner: None,
        };
        assert!(!session.accepts("session", now));
        assert!(!session.valid(now + Duration::from_secs(30)));
        session.banner = Some(HWND::default()); // No system input is sent in tests.
        assert!(!session.accepts("another", now));
        assert!(session.accepts("session", now));
        assert!(!session.accepts("session", now + Duration::from_secs(5)));
        session.pulse = now + Duration::from_secs(299);
        assert!(session.accepts("session", session.pulse));
        assert!(!session.accepts("session", now + Duration::from_secs(300)));
    }

    #[test]
    fn bridge_rejects_unknown_fields_and_malformed_requests() {
        assert!(valid_request(&"a".repeat(32), "012345"));
        assert!(!valid_request(&"a".repeat(31), "012345"));
        assert!(!valid_request(&"a".repeat(32), "a12345"));
        assert!(serde_json::from_str::<Command>(
            r#"{"assist":"ask","token":"a","sas":"012345","name":"b","approved":true}"#
        )
        .is_err());
        assert!(serde_json::from_str::<Command>(
            r#"{"assist":"input","action":"move","x":0.2,"y":1,"token":"t"}"#
        )
        .is_ok());
    }

    #[test]
    fn only_paired_clicks_and_basic_keys_are_allowed() {
        assert_eq!(
            inputs("click", Some(0.0), Some(1.0), None, None)
                .unwrap()
                .len(),
            3
        );
        for v in [1.1, -1.0, f64::NAN] {
            assert!(inputs("move", Some(v), Some(0.0), None, None).is_none());
        }
        assert!(inputs("wheel", None, None, None, None).is_none());
        let key = |k| inputs("key", None, None, None, Some(k));
        for k in ["F9", "Control", "Alt", "Escape", "abc", "\r", ""] {
            assert!(key(k).is_none());
        }
        for k in ["Enter", "ArrowRight", "đ"] {
            assert_eq!(key(k).unwrap().len(), 2);
        }
    }
}

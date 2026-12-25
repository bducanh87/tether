//! Attended & Unattended remote assistance for Windows.
//! Supports multi-monitor virtual desktop mapping, drag-and-drop mouse input,
//! keyboard shortcuts, configurable session duration, and optional LocalSystem
//! service routing for UAC / elevated Admin windows and Lock Screen control.
use super::unattended::{self, MonitorRect};
use super::*;
use crate::service::RawInputEvent;
use std::time::{Duration, Instant};
use windows::Win32::Foundation::COLORREF;
use windows::Win32::Graphics::Gdi::{
    BeginPaint, CreateFontW, CreateRoundRectRgn, CreateSolidBrush, DeleteObject, DrawTextW,
    EndPaint, FillRect, InvalidateRect, SelectObject, SetBkMode, SetTextColor, SetWindowRgn,
    CLEARTYPE_QUALITY, CLIP_DEFAULT_PRECIS, DEFAULT_CHARSET, DEFAULT_PITCH, DT_CENTER,
    DT_SINGLELINE, DT_VCENTER, FF_DONTCARE, HFONT, OUT_DEFAULT_PRECIS, PAINTSTRUCT, TRANSPARENT,
};
use windows::Win32::UI::Input::KeyboardAndMouse::*;

pub(super) const PROMPT: u32 = WM_APP + 4;
pub(super) const DISCONNECT: u32 = WM_APP + 5;
pub(super) const WATCH: usize = 2;
pub(super) const STOP: i32 = 91;

const BAR_TIMER: usize = 101;
const BAR_W_EXPANDED: i32 = 236;
const BAR_H_EXPANDED: i32 = 28;
const BAR_W_COLLAPSED: i32 = 84;
const BAR_H_COLLAPSED: i32 = 5;

struct StopBarState {
    owner: HWND,
    expanded: bool,
    hovered: bool,
    created: Instant,
    last_active: Instant,
    font: HFONT,
}

unsafe fn apply_bar_layout(bar: HWND, expanded: bool) {
    let sw = GetSystemMetrics(SM_CXSCREEN);
    let (w, h) = if expanded {
        (BAR_W_EXPANDED.min(sw), BAR_H_EXPANDED)
    } else {
        (BAR_W_COLLAPSED.min(sw), BAR_H_COLLAPSED)
    };
    let x = (sw - w) / 2;
    let _ = SetWindowPos(bar, Some(HWND_TOPMOST), x, 0, w, h, SWP_NOACTIVATE);
    let rgn = CreateRoundRectRgn(0, -10, w + 1, h + 1, 12, 12);
    if !rgn.is_invalid() {
        let _ = SetWindowRgn(bar, Some(rgn), true);
    }
    let _ = InvalidateRect(Some(bar), None, false);
}

unsafe extern "system" fn stop_bar_proc(
    bar: HWND,
    msg: u32,
    wp: WPARAM,
    lp: LPARAM,
    id: usize,
    data: usize,
) -> LRESULT {
    let state = &mut *(data as *mut StopBarState);
    match msg {
        WM_ERASEBKGND => return LRESULT(1),
        WM_SETCURSOR => {
            if let Ok(cursor) = LoadCursorW(None, IDC_HAND) {
                SetCursor(Some(cursor));
                return LRESULT(1);
            }
        }
        WM_PAINT => {
            let mut ps = PAINTSTRUCT::default();
            let hdc = BeginPaint(bar, &mut ps);
            if !hdc.is_invalid() {
                let mut rc = RECT::default();
                let _ = GetClientRect(bar, &mut rc);
                if state.expanded {
                    // Sleek TeamViewer / UltraViewer dark pill
                    let bg_color = if state.hovered {
                        COLORREF(0x002B2018) // subtle dark highlight on hover
                    } else {
                        COLORREF(0x001D140E) // deep slate #0e141d
                    };
                    let bg = CreateSolidBrush(bg_color);
                    let _ = FillRect(hdc, &rc, bg);
                    let _ = DeleteObject(bg.into());

                    // Thin 2px bottom accent strip (emerald normally, red on hover)
                    let accent_color = if state.hovered {
                        COLORREF(0x004444EF) // #ef4444 red
                    } else {
                        COLORREF(0x0081B910) // #10b981 emerald
                    };
                    let accent = CreateSolidBrush(accent_color);
                    let bar_rc = RECT {
                        left: 0,
                        top: (rc.bottom - 2).max(0),
                        right: rc.right,
                        bottom: rc.bottom,
                    };
                    let _ = FillRect(hdc, &bar_rc, accent);
                    let _ = DeleteObject(accent.into());

                    let old_font = if !state.font.is_invalid() {
                        Some(SelectObject(hdc, state.font.into()))
                    } else {
                        None
                    };
                    SetBkMode(hdc, TRANSPARENT);
                    SetTextColor(hdc, COLORREF(0x00F4F7FA));
                    let mut text: Vec<u16> = if cfg!(test) {
                        "Tether · Test".encode_utf16().collect()
                    } else if state.hovered {
                        "✕  Ngắt điều khiển (Ctrl+Alt+F9)".encode_utf16().collect()
                    } else {
                        "●  Tether · Ngắt (Ctrl+Alt+F9)".encode_utf16().collect()
                    };
                    let mut text_rc = RECT {
                        left: 6,
                        top: 0,
                        right: rc.right - 6,
                        bottom: (rc.bottom - 2).max(0),
                    };
                    let _ = DrawTextW(
                        hdc,
                        &mut text,
                        &mut text_rc,
                        DT_CENTER | DT_VCENTER | DT_SINGLELINE,
                    );
                    if let Some(prev) = old_font {
                        let _ = SelectObject(hdc, prev);
                    }
                } else {
                    // Auto-hidden 5px emerald pull-down tab at top center
                    let tab = CreateSolidBrush(COLORREF(0x0081B910));
                    let _ = FillRect(hdc, &rc, tab);
                    let _ = DeleteObject(tab.into());
                }
                let _ = EndPaint(bar, &ps);
            }
            return LRESULT(0);
        }
        WM_TIMER if wp.0 == BAR_TIMER => {
            let mut pt = POINT::default();
            if GetCursorPos(&mut pt).is_ok() {
                let sw = GetSystemMetrics(SM_CXSCREEN);
                let cx = sw / 2;
                let in_zone = if state.expanded {
                    pt.y <= BAR_H_EXPANDED + 8 && (pt.x - cx).abs() <= BAR_W_EXPANDED / 2 + 16
                } else {
                    pt.y <= 10 && (pt.x - cx).abs() <= BAR_W_COLLAPSED / 2 + 24
                };
                let now = Instant::now();
                if in_zone {
                    state.last_active = now;
                    if !state.expanded {
                        state.expanded = true;
                        state.hovered = true;
                        apply_bar_layout(bar, true);
                    } else if !state.hovered {
                        state.hovered = true;
                        let _ = InvalidateRect(Some(bar), None, false);
                    }
                } else {
                    if state.hovered {
                        state.hovered = false;
                        let _ = InvalidateRect(Some(bar), None, false);
                    }
                    let delay = if now.duration_since(state.created) < Duration::from_secs(4) {
                        Duration::from_secs(3)
                    } else {
                        Duration::from_millis(1400)
                    };
                    if state.expanded && now.duration_since(state.last_active) >= delay {
                        state.expanded = false;
                        apply_bar_layout(bar, false);
                    }
                }
            }
            return LRESULT(0);
        }
        WM_LBUTTONDOWN => {
            if !state.expanded {
                state.expanded = true;
                state.hovered = true;
                state.last_active = Instant::now();
                apply_bar_layout(bar, true);
                return LRESULT(0);
            }
            let _ = post(state.owner, DISCONNECT);
            return LRESULT(0);
        }
        WM_CLOSE | BM_CLICK => {
            let _ = post(state.owner, DISCONNECT);
            return LRESULT(0);
        }
        WM_NCDESTROY => {
            let _ = KillTimer(Some(bar), BAR_TIMER);
            let _ = RemoveWindowSubclass(bar, Some(stop_bar_proc), id);
            if !state.font.is_invalid() {
                let _ = DeleteObject(state.font.into());
            }
            drop(Box::from_raw(data as *mut StopBarState));
            return LRESULT(0);
        }
        _ => {}
    }
    DefSubclassProc(bar, msg, wp, lp)
}

unsafe fn create_stop_bar(hwnd: HWND) -> Result<HWND> {
    let sw = GetSystemMetrics(SM_CXSCREEN);
    let width = BAR_W_EXPANDED.min(sw);
    // Compact TeamViewer/UltraViewer-style dark pill docked to top-center with auto-hide.
    let bar = CreateWindowExW(
        WS_EX_TOPMOST | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
        w!("STATIC"),
        w!("Tether"),
        WS_POPUP | WS_VISIBLE | WINDOW_STYLE(0x0100), // SS_NOTIFY
        (sw - width) / 2,
        0,
        width,
        BAR_H_EXPANDED,
        None,
        None,
        None,
        None,
    )?;
    let font = CreateFontW(
        -13,
        0,
        0,
        0,
        600,
        0,
        0,
        0,
        DEFAULT_CHARSET,
        OUT_DEFAULT_PRECIS,
        CLIP_DEFAULT_PRECIS,
        CLEARTYPE_QUALITY,
        (DEFAULT_PITCH.0 | FF_DONTCARE.0) as u32,
        w!("Segoe UI"),
    );
    let now = Instant::now();
    let state = Box::into_raw(Box::new(StopBarState {
        owner: hwnd,
        expanded: true,
        hovered: false,
        created: now,
        last_active: now,
        font,
    }));
    if !SetWindowSubclass(bar, Some(stop_bar_proc), 1, state as usize).as_bool()
        || !IsWindowVisible(bar).as_bool()
    {
        if !font.is_invalid() {
            let _ = DeleteObject(font.into());
        }
        drop(Box::from_raw(state));
        let _ = DestroyWindow(bar);
        return Err(windows::Win32::Foundation::E_FAIL.into());
    }
    apply_bar_layout(bar, true);
    let _ = SetTimer(Some(bar), BAR_TIMER, 150, None);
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
        #[serde(default)]
        monitor: Option<usize>,
        #[serde(default)]
        width: Option<i32>,
        #[serde(default)]
        height: Option<i32>,
        #[serde(default)]
        unattended: bool,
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
        button: Option<u8>,
        down: Option<bool>,
        dx: Option<i32>,
        dy: Option<i32>,
        key: Option<String>,
        #[serde(default)]
        ctrl: bool,
        #[serde(default)]
        alt: bool,
        #[serde(default)]
        shift: bool,
        #[serde(default)]
        meta: bool,
    },
    Monitor {
        index: usize,
    },
    Duration {
        secs: u64,
    },
    UnattendedSave {
        enabled: bool,
        server_url: String,
        room_id: String,
        room_key: String,
        password_verifier: String,
        monitor: usize,
        duration_secs: u64,
    },
    InstallService,
    UninstallService,
}

pub(super) struct Session {
    token: String,
    prompt: String,
    created: Instant,
    pulse: Instant,
    duration_secs: u64, // 0 = unlimited until revoked
    monitor: MonitorRect,
    banner: Option<HWND>,
}

impl Session {
    fn valid(&self, now: Instant) -> bool {
        if self.banner.is_some() {
            let within_duration = self.duration_secs == 0
                || now.duration_since(self.created) < Duration::from_secs(self.duration_secs);
            within_duration && now.duration_since(self.pulse) < Duration::from_secs(5)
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

fn duration_label(secs: u64) -> String {
    match secs {
        0 => "không giới hạn (đến khi bấm ngắt)".to_string(),
        s if s % 60 == 0 => format!("{} phút", s / 60),
        s => format!("{s} giây"),
    }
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

    unsafe fn notify_json(&self, value: serde_json::Value) {
        if let Some(view) = self.view() {
            let _ = view.PostWebMessageAsJson(&HSTRING::from(value.to_string()));
        }
    }

    pub(super) unsafe fn report_support(&self) {
        let monitors = unattended::list_monitors();
        let ready = !monitors.is_empty();
        let service_running = crate::service::is_service_running();
        let cfg = unattended::load_config();
        let duration = self.assist_duration.get();
        let local_token = crate::local_capture_token();

        self.notify_json(serde_json::json!({
            "type": "assist-support",
            "ready": ready,
            "monitors": monitors,
            "selectedMonitor": self.selected_monitor.get(),
            "service": service_running,
            "durationSecs": duration,
            "localToken": local_token,
            "unattended": {
                "enabled": cfg.enabled,
                "serverUrl": cfg.server_url,
                "roomId": cfg.room_id,
                "roomKey": cfg.room_key,
                "passwordVerifier": cfg.password_verifier,
                "monitor": cfg.monitor,
                "durationSecs": cfg.duration_secs,
            }
        }));

        if !self.visible_control_bar() {
            self.notify(if ready {
                w!("assist-ready")
            } else {
                w!("assist-unavailable")
            });
        }
    }

    pub(super) unsafe fn visible_control_bar(&self) -> bool {
        self.assist.borrow().as_ref().is_some_and(|s| {
            s.valid(Instant::now())
                && s.banner
                    .is_some_and(|bar| IsWindowVisible(bar).as_bool() && !IsIconic(bar).as_bool())
        })
    }

    unsafe fn reject_request(&self, token: &str, reason: &str) {
        self.notify_json(serde_json::json!({
            "type": "assist-rejected",
            "token": token,
            "reason": reason
        }));
    }

    unsafe fn sharing_monitor(&self) -> bool {
        let status = self.status.get();
        status.online && status.room && status.sharing && !unattended::list_monitors().is_empty()
    }

    unsafe fn attending(&self) -> bool {
        self.sharing_monitor()
    }

    pub(super) unsafe fn assist_command(&self, cmd: Command) {
        match cmd {
            Command::Check => self.report_support(),
            Command::End => self.revoke(),
            Command::Monitor { index } => {
                self.selected_monitor.set(index);
                self.report_support();
            }
            Command::Duration { secs } => {
                let normalized = match secs {
                    0 | 300 | 1800 => secs,
                    _ => 300,
                };
                self.assist_duration.set(normalized);
                self.report_support();
            }
            Command::UnattendedSave {
                enabled,
                server_url,
                room_id,
                room_key,
                password_verifier,
                monitor,
                duration_secs,
            } => {
                let cfg = unattended::UnattendedConfig {
                    enabled,
                    server_url: server_url.trim().trim_end_matches('/').to_string(),
                    room_id: room_id.trim().to_string(),
                    room_key: room_key.trim().to_string(),
                    password_verifier: password_verifier.trim().to_string(),
                    monitor,
                    duration_secs,
                };
                self.selected_monitor.set(monitor);
                self.assist_duration.set(duration_secs);
                let _ = unattended::save_config(&cfg);
                self.report_support();
            }
            Command::InstallService => {
                std::thread::spawn(|| {
                    let _ = crate::service::manage_service(true);
                });
            }
            Command::UninstallService => {
                std::thread::spawn(|| {
                    let _ = crate::service::manage_service(false);
                });
            }
            Command::Ask {
                token,
                name,
                sas,
                monitor,
                width,
                height,
                unattended: want_unattended,
            } => {
                if self.assist.borrow().is_some() {
                    self.reject_request(&token, "busy");
                    return;
                }
                if !self.attending() || !valid_request(&token, &sas) {
                    self.report_support();
                    self.reject_request(&token, "unavailable");
                    return;
                }
                let mon = match unattended::pick_monitor(
                    monitor.or_else(|| Some(self.selected_monitor.get())),
                    width.zip(height),
                ) {
                    Some(m) => m,
                    None => {
                        self.reject_request(&token, "unavailable");
                        return;
                    }
                };
                let duration_secs = self.assist_duration.get();
                let cfg = unattended::load_config();
                let auto_approve = want_unattended && cfg.enabled && !cfg.password_verifier.is_empty();

                let now = Instant::now();
                if auto_approve {
                    self.assist.replace(Some(Session {
                        token: token.clone(),
                        prompt: String::new(),
                        created: now,
                        pulse: now,
                        duration_secs: cfg.duration_secs,
                        monitor: mon,
                        banner: None,
                    }));
                    self.activate_grant(&token);
                    return;
                }

                let name: String = name
                    .chars()
                    .filter(|c| c.is_alphanumeric() || " -._".contains(*c))
                    .take(36)
                    .collect();
                let dur_text = duration_label(duration_secs);
                let prompt = format!(
                    "Cho «{name}» (SAS {sas}) điều khiển màn hình #{} ({}×{}) trong {dur_text}?\nCtrl + Alt + F9 để ngắt bất cứ lúc nào.",
                    mon.index + 1,
                    mon.width,
                    mon.height
                );
                self.assist.replace(Some(Session {
                    token,
                    prompt,
                    created: now,
                    pulse: now,
                    duration_secs,
                    monitor: mon,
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
                button,
                down,
                dx,
                dy,
                key,
                ctrl,
                alt,
                shift,
                meta,
            } => {
                let mon = {
                    let guard = self.assist.borrow();
                    let Some(s) = guard.as_ref().filter(|s| s.accepts(&token, Instant::now()))
                    else {
                        return;
                    };
                    s.monitor.clone()
                };
                if !self.sharing_monitor() || !self.visible_control_bar() {
                    self.revoke();
                    return;
                }
                if action == "sas" {
                    let _ = crate::service::try_send_sas();
                    return;
                }
                let vdesk = virtual_desktop_rect();
                let Some(raw_events) = build_raw_inputs(
                    &action,
                    x,
                    y,
                    button,
                    down,
                    dx,
                    dy,
                    key.as_deref(),
                    Modifiers {
                        ctrl,
                        alt,
                        shift,
                        meta,
                    },
                    &mon,
                    vdesk,
                ) else {
                    return;
                };
                // Prefer elevated LocalSystem helper service when running (enables UAC/Admin/Lock Screen)
                if crate::service::try_send_inputs(&raw_events).is_ok() {
                    return;
                }
                // Fallback to user-mode SendInput
                let win_events: Vec<INPUT> =
                    raw_events.iter().map(RawInputEvent::to_win32).collect();
                if SendInput(&win_events, std::mem::size_of::<INPUT>() as i32)
                    != win_events.len() as u32
                {
                    // Do not revoke on UIPI rejection (e.g. hovering over an elevated window without service)
                }
            }
        }
    }

    unsafe fn activate_grant(&self, token: &str) {
        let hwnd = self.icon.get().hWnd;
        if RegisterHotKey(
            Some(hwnd),
            STOP,
            MOD_CONTROL | MOD_ALT | MOD_NOREPEAT,
            VK_F9.0.into(),
        )
        .is_err()
        {
            self.assist.take();
            self.reject_request(token, "hotkey");
            return;
        }
        let Ok(bar) = create_stop_bar(hwnd) else {
            let _ = UnregisterHotKey(Some(hwnd), STOP);
            self.revoke();
            return;
        };
        let duration_secs = {
            let mut guard = self.assist.borrow_mut();
            let Some(session) = guard.as_mut().filter(|s| s.token == token) else {
                let _ = UnregisterHotKey(Some(hwnd), STOP);
                let _ = DestroyWindow(bar);
                return;
            };
            session.banner = Some(bar);
            session.created = Instant::now();
            session.pulse = session.created;
            session.duration_secs
        };
        let payload = serde_json::json!({
            "type": "assist-approved",
            "token": token,
            "durationSecs": duration_secs,
        });
        if SetTimer(Some(hwnd), WATCH, 500, None) == 0
            || !self.view().is_some_and(|view| {
                view.PostWebMessageAsJson(&HSTRING::from(payload.to_string()))
                    .is_ok()
            })
        {
            self.revoke();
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
        let owner = (IsWindowVisible(hwnd).as_bool() && !IsIconic(hwnd).as_bool()).then_some(hwnd);
        let answer = MessageBoxW(
            owner,
            &HSTRING::from(prompt),
            w!("Tether · Điều khiển từ xa"),
            MB_YESNO | MB_DEFBUTTON2 | MB_ICONWARNING | MB_SETFOREGROUND | MB_TOPMOST,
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
        self.activate_grant(&token);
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

#[derive(Clone, Copy, Default)]
struct Modifiers {
    ctrl: bool,
    alt: bool,
    shift: bool,
    meta: bool,
}

#[derive(Clone, Copy)]
struct VirtualDesktop {
    left: i32,
    top: i32,
    width: i32,
    height: i32,
}

unsafe fn virtual_desktop_rect() -> VirtualDesktop {
    let left = GetSystemMetrics(SM_XVIRTUALSCREEN);
    let top = GetSystemMetrics(SM_YVIRTUALSCREEN);
    let width = GetSystemMetrics(SM_CXVIRTUALSCREEN).max(1);
    let height = GetSystemMetrics(SM_CYVIRTUALSCREEN).max(1);
    VirtualDesktop {
        left,
        top,
        width,
        height,
    }
}

fn map_to_virtual_desktop(
    x: f64,
    y: f64,
    mon: &MonitorRect,
    vdesk: VirtualDesktop,
) -> Option<(i32, i32)> {
    if !(0.0..=1.0).contains(&x) || !(0.0..=1.0).contains(&y) {
        return None;
    }
    let px = mon.left as f64 + x * (mon.width.saturating_sub(1) as f64);
    let py = mon.top as f64 + y * (mon.height.saturating_sub(1) as f64);
    let vx = ((px - vdesk.left as f64) * 65535.0 / (vdesk.width.saturating_sub(1).max(1) as f64))
        .round()
        .clamp(0.0, 65535.0) as i32;
    let vy = ((py - vdesk.top as f64) * 65535.0 / (vdesk.height.saturating_sub(1).max(1) as f64))
        .round()
        .clamp(0.0, 65535.0) as i32;
    Some((vx, vy))
}

fn raw_mouse(flags: MOUSE_EVENT_FLAGS, dx: i32, dy: i32, data: u32) -> RawInputEvent {
    RawInputEvent::Mouse {
        flags: flags.0,
        dx,
        dy,
        data,
    }
}

fn raw_key(vk: VIRTUAL_KEY, scan: u16, flags: KEYBD_EVENT_FLAGS) -> RawInputEvent {
    RawInputEvent::Key {
        vk: vk.0,
        scan,
        flags: flags.0,
    }
}

fn map_virtual_key(key: &str) -> Option<(VIRTUAL_KEY, bool)> {
    let (vk, ext) = match key {
        "Enter" => (VK_RETURN, false),
        "Backspace" => (VK_BACK, false),
        "Tab" => (VK_TAB, false),
        "Escape" => (VK_ESCAPE, false),
        " " | "Space" => (VK_SPACE, false),
        "Delete" => (VK_DELETE, true),
        "Insert" => (VK_INSERT, true),
        "Home" => (VK_HOME, true),
        "End" => (VK_END, true),
        "PageUp" => (VK_PRIOR, true),
        "PageDown" => (VK_NEXT, true),
        "ArrowLeft" => (VK_LEFT, true),
        "ArrowRight" => (VK_RIGHT, true),
        "ArrowUp" => (VK_UP, true),
        "ArrowDown" => (VK_DOWN, true),
        "Meta" | "OS" => (VK_LWIN, true),
        "F1" => (VK_F1, false),
        "F2" => (VK_F2, false),
        "F3" => (VK_F3, false),
        "F4" => (VK_F4, false),
        "F5" => (VK_F5, false),
        "F6" => (VK_F6, false),
        "F7" => (VK_F7, false),
        "F8" => (VK_F8, false),
        "F9" => (VK_F9, false),
        "F10" => (VK_F10, false),
        "F11" => (VK_F11, false),
        "F12" => (VK_F12, false),
        _ => return None,
    };
    Some((vk, ext))
}

fn ascii_vk_for_shortcut(ch: char) -> Option<VIRTUAL_KEY> {
    let u = ch.to_ascii_uppercase();
    match u {
        'A'..='Z' | '0'..='9' => Some(VIRTUAL_KEY(u as u16)),
        '-' | '_' => Some(VK_OEM_MINUS),
        '=' | '+' => Some(VK_OEM_PLUS),
        '[' | '{' => Some(VK_OEM_4),
        ']' | '}' => Some(VK_OEM_6),
        ';' | ':' => Some(VK_OEM_1),
        '\'' | '"' => Some(VK_OEM_7),
        ',' | '<' => Some(VK_OEM_COMMA),
        '.' | '>' => Some(VK_OEM_PERIOD),
        '/' | '?' => Some(VK_OEM_2),
        '\\' | '|' => Some(VK_OEM_5),
        '`' | '~' => Some(VK_OEM_3),
        _ => None,
    }
}

#[allow(clippy::too_many_arguments)]
fn build_raw_inputs(
    action: &str,
    x: Option<f64>,
    y: Option<f64>,
    button: Option<u8>,
    down: Option<bool>,
    dx: Option<i32>,
    dy: Option<i32>,
    key: Option<&str>,
    mods: Modifiers,
    mon: &MonitorRect,
    vdesk: VirtualDesktop,
) -> Option<Vec<RawInputEvent>> {
    let mut events = Vec::with_capacity(10);
    match action {
        "move" | "click" | "right" | "down" | "up" => {
            let (vx, vy) = map_to_virtual_desktop(x?, y?, mon, vdesk)?;
            events.push(raw_mouse(
                MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK | MOUSEEVENTF_MOVE,
                vx,
                vy,
                0,
            ));
            match action {
                "click" => {
                    events.push(raw_mouse(MOUSEEVENTF_LEFTDOWN, 0, 0, 0));
                    events.push(raw_mouse(MOUSEEVENTF_LEFTUP, 0, 0, 0));
                }
                "right" => {
                    events.push(raw_mouse(MOUSEEVENTF_RIGHTDOWN, 0, 0, 0));
                    events.push(raw_mouse(MOUSEEVENTF_RIGHTUP, 0, 0, 0));
                }
                "down" => {
                    let f = match button.unwrap_or(0) {
                        1 => MOUSEEVENTF_MIDDLEDOWN,
                        2 => MOUSEEVENTF_RIGHTDOWN,
                        _ => MOUSEEVENTF_LEFTDOWN,
                    };
                    events.push(raw_mouse(f, 0, 0, 0));
                }
                "up" => {
                    let f = match button.unwrap_or(0) {
                        1 => MOUSEEVENTF_MIDDLEUP,
                        2 => MOUSEEVENTF_RIGHTUP,
                        _ => MOUSEEVENTF_LEFTUP,
                    };
                    events.push(raw_mouse(f, 0, 0, 0));
                }
                _ => {}
            }
        }
        "wheel" => {
            if let Some(delta_y) = dy {
                let step = delta_y.clamp(-600, 600);
                if step != 0 {
                    events.push(raw_mouse(MOUSEEVENTF_WHEEL, 0, 0, step as u32));
                }
            } else if let Some(d) = down {
                events.push(raw_mouse(
                    MOUSEEVENTF_WHEEL,
                    0,
                    0,
                    if d { -120i32 as u32 } else { 120 },
                ));
            }
            if let Some(delta_x) = dx {
                let step = delta_x.clamp(-600, 600);
                if step != 0 {
                    events.push(raw_mouse(MOUSEEVENTF_HWHEEL, 0, 0, step as u32));
                }
            }
            if events.is_empty() {
                return None;
            }
        }
        "key" => {
            let key = key?;
            // Never allow remote peer to forge the local emergency disconnect hotkey (Ctrl+Alt+F9).
            if key == "F9" && mods.ctrl && mods.alt {
                return None;
            }
            let has_shortcut_mod = mods.ctrl || mods.alt || mods.meta;

            // Press requested modifiers first
            let mut active_mods: Vec<(VIRTUAL_KEY, bool)> = Vec::new();
            if mods.ctrl {
                active_mods.push((VK_CONTROL, false));
            }
            if mods.alt {
                active_mods.push((VK_MENU, false));
            }
            if mods.shift && (has_shortcut_mod || map_virtual_key(key).is_some()) {
                active_mods.push((VK_SHIFT, false));
            }
            if mods.meta {
                active_mods.push((VK_LWIN, true));
            }

            if let Some((vk, ext)) = map_virtual_key(key) {
                for &(m_vk, m_ext) in &active_mods {
                    let fl = if m_ext { KEYEVENTF_EXTENDEDKEY } else { KEYBD_EVENT_FLAGS(0) };
                    events.push(raw_key(m_vk, 0, fl));
                }
                let fl = if ext { KEYEVENTF_EXTENDEDKEY } else { KEYBD_EVENT_FLAGS(0) };
                events.push(raw_key(vk, 0, fl));
                events.push(raw_key(vk, 0, fl | KEYEVENTF_KEYUP));
                for &(m_vk, m_ext) in active_mods.iter().rev() {
                    let fl = if m_ext { KEYEVENTF_EXTENDEDKEY } else { KEYBD_EVENT_FLAGS(0) };
                    events.push(raw_key(m_vk, 0, fl | KEYEVENTF_KEYUP));
                }
                return Some(events);
            }

            let mut chars = key.chars();
            let ch = chars.next()?;
            if chars.next().is_some() || ch.is_control() {
                return None;
            }

            if has_shortcut_mod {
                let vk = ascii_vk_for_shortcut(ch)?;
                for &(m_vk, m_ext) in &active_mods {
                    let fl = if m_ext { KEYEVENTF_EXTENDEDKEY } else { KEYBD_EVENT_FLAGS(0) };
                    events.push(raw_key(m_vk, 0, fl));
                }
                events.push(raw_key(vk, 0, KEYBD_EVENT_FLAGS(0)));
                events.push(raw_key(vk, 0, KEYEVENTF_KEYUP));
                for &(m_vk, m_ext) in active_mods.iter().rev() {
                    let fl = if m_ext { KEYEVENTF_EXTENDEDKEY } else { KEYBD_EVENT_FLAGS(0) };
                    events.push(raw_key(m_vk, 0, fl | KEYEVENTF_KEYUP));
                }
                return Some(events);
            }

            // Plain text character (supports full Unicode / Vietnamese)
            for unit in key.encode_utf16() {
                events.push(raw_key(VIRTUAL_KEY(0), unit, KEYEVENTF_UNICODE));
                events.push(raw_key(
                    VIRTUAL_KEY(0),
                    unit,
                    KEYEVENTF_UNICODE | KEYEVENTF_KEYUP,
                ));
            }
        }
        _ => return None,
    }
    Some(events)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn primary_mon() -> MonitorRect {
        MonitorRect {
            index: 0,
            name: "DISPLAY1".into(),
            left: 0,
            top: 0,
            width: 1920,
            height: 1080,
            primary: true,
        }
    }

    fn dual_vdesk() -> VirtualDesktop {
        VirtualDesktop {
            left: 0,
            top: 0,
            width: 3840,
            height: 1080,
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
            duration_secs: 300,
            monitor: primary_mon(),
            banner: None,
        };
        assert!(!session.accepts("session", now));
        assert!(!session.valid(now + Duration::from_secs(30)));
        session.banner = Some(HWND::default());
        assert!(!session.accepts("another", now));
        assert!(session.accepts("session", now));
        assert!(!session.accepts("session", now + Duration::from_secs(5)));
        session.pulse = now + Duration::from_secs(299);
        assert!(session.accepts("session", session.pulse));
        assert!(!session.accepts("session", now + Duration::from_secs(300)));

        // Unlimited duration (0) stays valid as long as pulse is fresh
        session.duration_secs = 0;
        session.pulse = now + Duration::from_secs(3600);
        assert!(session.accepts("session", session.pulse));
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
            r#"{"assist":"input","action":"down","button":0,"x":0.2,"y":1,"token":"t"}"#
        )
        .is_ok());
        assert!(serde_json::from_str::<Command>(
            r#"{"assist":"input","action":"key","key":"c","ctrl":true,"token":"t"}"#
        )
        .is_ok());
    }

    #[test]
    fn multi_monitor_drag_and_shortcuts_map_accurately() {
        let right_mon = MonitorRect {
            index: 1,
            name: "DISPLAY2".into(),
            left: 1920,
            top: 0,
            width: 1920,
            height: 1080,
            primary: false,
        };
        let vd = dual_vdesk();
        // Center of right monitor should map near 75% of virtual desktop width (~49151)
        let (vx, vy) = map_to_virtual_desktop(0.5, 0.5, &right_mon, vd).unwrap();
        assert!((49000..=49300).contains(&vx), "vx={vx}");
        assert!((32600..=32900).contains(&vy), "vy={vy}");

        // Drag down + up
        let down_ev = build_raw_inputs(
            "down",
            Some(0.25),
            Some(0.5),
            Some(0),
            None,
            None,
            None,
            None,
            Modifiers::default(),
            &right_mon,
            vd,
        )
        .unwrap();
        assert_eq!(down_ev.len(), 2);

        // Ctrl+C shortcut produces 4 events (Ctrl down, C down, C up, Ctrl up)
        let ctrl_c = build_raw_inputs(
            "key",
            None,
            None,
            None,
            None,
            None,
            None,
            Some("c"),
            Modifiers {
                ctrl: true,
                ..Default::default()
            },
            &right_mon,
            vd,
        )
        .unwrap();
        assert_eq!(ctrl_c.len(), 4);

        // Ctrl+Alt+F9 emergency kill-switch is ALWAYS blocked remotely
        assert!(build_raw_inputs(
            "key",
            None,
            None,
            None,
            None,
            None,
            None,
            Some("F9"),
            Modifiers {
                ctrl: true,
                alt: true,
                ..Default::default()
            },
            &right_mon,
            vd,
        )
        .is_none());

        // Unicode Vietnamese character works without modifiers
        let vn = build_raw_inputs(
            "key",
            None,
            None,
            None,
            None,
            None,
            None,
            Some("đ"),
            Modifiers::default(),
            &right_mon,
            vd,
        )
        .unwrap();
        assert_eq!(vn.len(), 2);
    }
}

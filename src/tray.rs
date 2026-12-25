mod assist;
#[cfg(test)]
mod bridge_test;
pub mod unattended;
use std::cell::{Cell, OnceCell, RefCell};
use std::os::windows::io::{FromRawHandle, OwnedHandle};
use webview2_com::{
    take_pwstr, ContainsFullScreenElementChangedEventHandler,
    CreateCoreWebView2ControllerCompletedHandler, CreateCoreWebView2EnvironmentCompletedHandler,
    Microsoft::Web::WebView2::Win32::*, WebMessageReceivedEventHandler,
};
use windows::{
    core::{w, Result, HSTRING, PCWSTR, PWSTR},
    Win32::{
        Foundation::{
            GetLastError, ERROR_ALREADY_EXISTS, HINSTANCE, HWND, LPARAM, LRESULT, POINT, RECT,
            WPARAM,
        },
        Graphics::Gdi::{
            GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
        },
        System::{Com::*, LibraryLoader::GetModuleHandleW, Threading::CreateMutexW},
        UI::{HiDpi::*, Shell::*, WindowsAndMessaging::*},
    },
};

const TRAY_EVENT: u32 = WM_APP + 1;
const OPEN: u32 = WM_APP + 2;
const EXIT: u32 = WM_APP + 3;
const BROWSER: u32 = WM_APP + 6;
const RETRY_ICON: usize = 1;
const HIDE_SHARE_BAR: usize = 3;
const COPY: usize = 10;
const QR: usize = 11;
const PAUSE: usize = 12;
const RESUME: usize = 13;
const STOP_SCREEN: usize = 14;
const LEAVE: usize = 15;
const SETTINGS: usize = 16;
const STOP_MIC: usize = 17;
const STOP_CAMERA: usize = 18;
const STOP_RECORDING: usize = 19;
const REVOKE: usize = 20;
const REMOTE_SETTINGS: usize = 21;
const INSTALL_SERVICE: usize = 22;
const UNINSTALL_SERVICE: usize = 23;

#[derive(Clone, Copy, Default, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Status {
    room: bool,
    online: bool,
    sharing: bool,
    paused: bool,
    members: u32,
    transfers: u32,
    microphone: bool,
    camera: bool,
    recording: bool,
}

impl Status {
    fn summary(self) -> String {
        let mut text = if self.room {
            format!("{} thiết bị", self.members)
        } else {
            "Chưa vào phòng".to_owned()
        };
        if !self.online {
            text.push_str(" · Mất kết nối máy chủ");
        }
        if self.sharing {
            text.push_str(" · Đang chia sẻ màn hình");
        }
        if self.microphone {
            text.push_str(" · Mic");
        }
        if self.camera {
            text.push_str(" · Camera");
        }
        if self.recording {
            text.push_str(" · Đang ghi");
        }
        if self.paused {
            text.push_str(" · Tạm dừng truyền tệp");
        } else if self.transfers > 0 {
            text.push_str(&format!(" · Đang truyền {} tệp", self.transfers));
        }
        text
    }
}

fn class_name(_port: u16) -> HSTRING {
    #[cfg(test)]
    return HSTRING::from(format!("Tether.Test.{_port}"));
    #[cfg(not(test))]
    HSTRING::from("Tether.Desktop.Main")
}

fn post(hwnd: HWND, message: u32) -> Result<()> {
    unsafe { PostMessageW(Some(hwnd), message, WPARAM(0), LPARAM(0)) }
}

// The handle, not a PID file or a TCP port, owns this Windows session's tray.
// Acquire it before interface discovery and hold it through server shutdown.
pub async fn claim(port: u16, browser: bool) -> Result<Option<OwnedHandle>> {
    // Keep the installed 1.2.x window reachable during an in-place upgrade.
    for legacy_port in [port, 54321] {
        let legacy = HSTRING::from(format!("Tether.Desktop.{legacy_port}"));
        if let Ok(hwnd) = unsafe { FindWindowW(&legacy, None) } {
            if browser {
                crate::launch_ui(&format!("http://localhost:{legacy_port}"), false);
            } else {
                post(hwnd, OPEN)?;
            }
            return Ok(None);
        }
    }
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        let (handle, exists) = unsafe {
            let mutex = CreateMutexW(None, false, w!("Local\\Tether.Desktop.Main"))?;
            let exists = GetLastError() == ERROR_ALREADY_EXISTS;
            (OwnedHandle::from_raw_handle(mutex.0), exists)
        };
        if !exists {
            return Ok(Some(handle));
        }
        // A concurrent launcher may have claimed the mutex but not created
        // its window yet. Never start a second WebView or browser as fallback.
        drop(handle);
        if notify_instance(port, if browser { BROWSER } else { OPEN }) {
            return Ok(None);
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(windows::Win32::Foundation::ERROR_TIMEOUT
                .to_hresult()
                .into());
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
}

fn notify_instance(port: u16, message: u32) -> bool {
    unsafe { FindWindowW(&class_name(port), None) }
        .and_then(|hwnd| post(hwnd, message))
        .is_ok()
}

pub async fn wait_for_exit(port: u16, show: bool) {
    let (tx, mut done) = tokio::sync::oneshot::channel();
    // WebView2 and its host window must live on the same STA message loop.
    std::thread::spawn(move || {
        let result = unsafe { run(port, show) };
        let _ = tx.send(result);
    });
    tokio::select! {
        result = &mut done => {
            if !matches!(result, Ok(Ok(()))) {
                eprintln!("Desktop unavailable: {result:?}");
                if show {
                    crate::launch_ui(&format!("http://localhost:{port}"), true);
                }
                let _ = tokio::signal::ctrl_c().await;
            }
        }
        _ = tokio::signal::ctrl_c() => {
            if notify_instance(port, EXIT) {
                let _ = tokio::time::timeout(std::time::Duration::from_secs(2), done).await;
            }
        }
    }
}

struct Desktop {
    url: String,
    icon: Cell<NOTIFYICONDATAW>,
    status: Cell<Status>,
    windowed: Cell<Option<(i32, WINDOWPLACEMENT)>>,
    assist: RefCell<Option<assist::Session>>,
    selected_monitor: Cell<usize>,
    assist_duration: Cell<u64>,
    pre_approve: Cell<bool>,
    picker_bar: Cell<Option<HWND>>,
    picker_state: Cell<assist::PickerWatch>,
    consent_card: Cell<Option<HWND>>,
    taskbar_created: u32,
    loading: Cell<bool>,
    controller: RefCell<Option<ICoreWebView2Controller>>,
}

thread_local! {
    static DESKTOP: OnceCell<Desktop> = const { OnceCell::new() };
}

unsafe fn run(port: u16, show: bool) -> Result<()> {
    let _ = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    let instance = HINSTANCE(GetModuleHandleW(None)?.0);
    let class = class_name(port);
    let icon =
        LoadIconW(Some(instance), PCWSTR(1 as _)).or_else(|_| LoadIconW(None, IDI_APPLICATION))?;
    let wc = WNDCLASSW {
        lpfnWndProc: Some(window_proc),
        hInstance: instance,
        hIcon: icon,
        hCursor: LoadCursorW(None, IDC_ARROW)?,
        lpszClassName: PCWSTR(class.as_ptr()),
        ..Default::default()
    };
    if RegisterClassW(&wc) == 0 {
        return Err(windows::core::Error::from_thread());
    }
    let hwnd = CreateWindowExW(
        Default::default(),
        &class,
        w!("Tether"),
        WS_OVERLAPPEDWINDOW,
        CW_USEDEFAULT,
        CW_USEDEFAULT,
        1120,
        840,
        None,
        None,
        Some(instance),
        None,
    )?;
    let mut data = NOTIFYICONDATAW {
        cbSize: std::mem::size_of::<NOTIFYICONDATAW>() as u32,
        hWnd: hwnd,
        uID: 1,
        uFlags: NIF_MESSAGE | NIF_ICON | NIF_TIP,
        uCallbackMessage: TRAY_EVENT,
        hIcon: icon,
        ..Default::default()
    };
    let tip: Vec<_> = format!("Tether · localhost:{port}")
        .encode_utf16()
        .collect();
    data.szTip[..tip.len()].copy_from_slice(&tip);
    let saved_cfg = unattended::load_config();
    let auto_start_unattended = saved_cfg.enabled
        && !saved_cfg.room_id.is_empty()
        && !saved_cfg.room_key.is_empty()
        && !saved_cfg.password_verifier.is_empty();
    let start_url = if auto_start_unattended {
        let base = if saved_cfg.server_url.starts_with("http://")
            || saved_cfg.server_url.starts_with("https://")
        {
            saved_cfg.server_url.trim_end_matches('/').to_string()
        } else {
            format!("http://localhost:{port}")
        };
        format!("{base}/r/{}#{}", saved_cfg.room_id, saved_cfg.room_key)
    } else {
        format!("http://localhost:{port}")
    };
    DESKTOP.with(|state| {
        state.get_or_init(|| Desktop {
            url: start_url,
            icon: Cell::new(data),
            status: Cell::new(Status::default()),
            windowed: Cell::new(None),
            assist: RefCell::new(None),
            selected_monitor: Cell::new(saved_cfg.monitor),
            assist_duration: Cell::new(saved_cfg.duration_secs),
            pre_approve: Cell::new(false),
            picker_bar: Cell::new(None),
            picker_state: Cell::new(assist::PickerWatch::Idle),
            consent_card: Cell::new(None),
            taskbar_created: RegisterWindowMessageW(w!("TaskbarCreated")),
            loading: Cell::new(false),
            controller: RefCell::new(None),
        });
    });
    register_icon(&data);
    let com = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
    if show {
        let _ = post(hwnd, OPEN);
    } else if auto_start_unattended {
        // Spin up WebView2 silently in the tray so Unattended Access is live immediately after boot.
        DESKTOP.with(|state| {
            if let Some(d) = state.get() {
                if !d.loading.replace(true) {
                    let _ = create_webview(hwnd, false);
                }
            }
        });
    }
    let mut msg = MSG::default();
    while GetMessageW(&mut msg, None, 0, 0).0 > 0 {
        let _ = TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }
    let _ = Shell_NotifyIconW(NIM_DELETE, &data);
    DESKTOP.with(|state| {
        if let Some(controller) = state.get().and_then(|d| d.controller.take()) {
            let _ = controller.Close();
        }
    });
    let _ = DestroyWindow(hwnd);
    if com.is_ok() {
        CoUninitialize();
    }
    Ok(())
}

// Explorer can start after Tether at sign-in, or restart during a transfer.
unsafe fn register_icon(data: &NOTIFYICONDATAW) {
    if Shell_NotifyIconW(NIM_ADD, data).as_bool() || Shell_NotifyIconW(NIM_MODIFY, data).as_bool() {
        let _ = KillTimer(Some(data.hWnd), RETRY_ICON);
    } else {
        SetTimer(Some(data.hWnd), RETRY_ICON, 3000, None);
    }
}

unsafe extern "system" fn window_proc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    DESKTOP.with(|state| {
        if let Some(d) = state.get() {
            match msg {
                TRAY_EVENT => match lp.0 as u32 {
                    WM_LBUTTONUP => {
                        let _ = post(hwnd, OPEN);
                    }
                    WM_RBUTTONUP => {
                        let _ = menu(hwnd, d);
                    }
                    _ => {}
                },
                OPEN => d.open(hwnd),
                BROWSER => crate::launch_ui(&d.url, false),
                EXIT => {
                    d.revoke();
                    if d.status.get().recording {
                        d.open(hwnd);
                        MessageBoxW(
                            Some(hwnd),
                            w!("Hãy dừng và lưu bản ghi trước khi thoát Tether."),
                            w!("Tether"),
                            MB_OK | MB_ICONINFORMATION,
                        );
                    } else {
                        PostQuitMessage(0);
                    }
                }
                assist::PROMPT => d.confirm_control(),
                assist::CONSENT_ACCEPT => d.finish_consent(true, wp.0 as u64, false),
                assist::CONSENT_DECLINE => d.finish_consent(false, 0, wp.0 == 1),
                assist::PICKER_TOGGLE => d.apply_picker_toggle(wp.0 != 0, lp.0 as u64),
                assist::DISCONNECT => d.revoke(),
                WM_TIMER if wp.0 == assist::WATCH => d.check_control(),
                WM_TIMER if wp.0 == assist::WATCH_PICKER => d.sync_picker_bar(),
                WM_HOTKEY if wp.0 == assist::STOP as usize => d.revoke(),
                WM_DISPLAYCHANGE => {
                    d.revoke();
                    d.report_support();
                }
                WM_CLOSE | WM_SYSCOMMAND
                    if msg == WM_CLOSE || wp.0 as u32 & 0xfff0 == SC_MINIMIZE =>
                {
                    d.hide(hwnd);
                }
                WM_SIZE if wp.0 == SIZE_MINIMIZED as usize => {
                    d.hide(hwnd);
                }
                WM_SIZE => {
                    if let Some(controller) = d.controller.borrow().as_ref() {
                        let _ = resize(hwnd, controller);
                    }
                }
                WM_DPICHANGED => {
                    let r = &*(lp.0 as *const RECT);
                    let _ = SetWindowPos(
                        hwnd,
                        None,
                        r.left,
                        r.top,
                        r.right - r.left,
                        r.bottom - r.top,
                        SWP_NOZORDER | SWP_NOACTIVATE,
                    );
                }
                WM_TIMER if wp.0 == RETRY_ICON => register_icon(&d.icon.get()),
                WM_TIMER if wp.0 == HIDE_SHARE_BAR => d.hide_webview_share_bar(),
                m if m != 0 && m == d.taskbar_created => register_icon(&d.icon.get()),
                _ => return DefWindowProcW(hwnd, msg, wp, lp),
            }
            return LRESULT(0);
        }
        DefWindowProcW(hwnd, msg, wp, lp)
    })
}

unsafe fn menu(hwnd: HWND, d: &Desktop) -> Result<()> {
    let mut pt = POINT::default();
    GetCursorPos(&mut pt)?;
    let menu = CreatePopupMenu()?;
    let result = (|| {
        let status = d.status.get();
        let loaded = d.controller.borrow().is_some();
        let label = if loaded {
            status.summary()
        } else {
            "Máy chủ đang chạy".into()
        };
        AppendMenuW(menu, MF_STRING | MF_GRAYED, 0, &HSTRING::from(label))?;
        AppendMenuW(menu, MF_STRING, OPEN as usize, w!("Mở Tether"))?;
        if status.room {
            AppendMenuW(menu, MF_STRING, COPY, w!("Sao chép liên kết phòng"))?;
            AppendMenuW(menu, MF_STRING, QR, w!("Hiển thị mã QR"))?;
        }
        if loaded {
            AppendMenuW(menu, MF_SEPARATOR, 0, None)?;
            if status.paused {
                AppendMenuW(menu, MF_STRING, RESUME, w!("Tiếp tục truyền tệp"))?;
            } else if status.transfers > 0 {
                AppendMenuW(menu, MF_STRING, PAUSE, w!("Tạm dừng truyền tệp"))?;
            }
            if status.sharing {
                AppendMenuW(menu, MF_STRING, STOP_SCREEN, w!("Dừng chia sẻ màn hình"))?;
            }
            if d.assist.borrow().is_some() {
                AppendMenuW(menu, MF_STRING, REVOKE, w!("Thu hồi quyền điều khiển"))?;
            }
            if status.microphone {
                AppendMenuW(menu, MF_STRING, STOP_MIC, w!("Tắt mic"))?;
            }
            if status.camera {
                AppendMenuW(menu, MF_STRING, STOP_CAMERA, w!("Tắt webcam"))?;
            }
            if status.recording {
                AppendMenuW(menu, MF_STRING, STOP_RECORDING, w!("Dừng và lưu bản ghi"))?;
            }
            AppendMenuW(menu, MF_STRING, SETTINGS, w!("Cài đặt chia sẻ màn hình"))?;
            AppendMenuW(menu, MF_STRING, REMOTE_SETTINGS, w!("Điều khiển từ xa & Unattended"))?;
            if status.room {
                AppendMenuW(menu, MF_STRING, LEAVE, w!("Rời phòng"))?;
            }
        }
        AppendMenuW(menu, MF_SEPARATOR, 0, None)?;
        if crate::service::is_service_running() {
            AppendMenuW(menu, MF_STRING, UNINSTALL_SERVICE, w!("Gỡ dịch vụ Admin (UAC)"))?;
        } else {
            AppendMenuW(menu, MF_STRING, INSTALL_SERVICE, w!("Cài dịch vụ Admin (UAC)"))?;
        }
        AppendMenuW(menu, MF_STRING, EXIT as usize, w!("Thoát"))?;
        let _ = SetForegroundWindow(hwnd);
        let action = TrackPopupMenu(
            menu,
            TPM_RETURNCMD | TPM_RIGHTBUTTON,
            pt.x,
            pt.y,
            None,
            hwnd,
            None,
        )
        .0 as u32;
        let command = match action as usize {
            COPY => "copy",
            QR => "qr",
            PAUSE => "pause",
            RESUME => "resume",
            STOP_SCREEN => "stop-screen",
            STOP_MIC => "stop-mic",
            STOP_CAMERA => "stop-camera",
            STOP_RECORDING => "stop-recording",
            REVOKE => {
                d.revoke();
                return Ok(());
            }
            INSTALL_SERVICE => {
                std::thread::spawn(|| {
                    let _ = crate::service::manage_service(true);
                });
                return Ok(());
            }
            UNINSTALL_SERVICE => {
                std::thread::spawn(|| {
                    let _ = crate::service::manage_service(false);
                });
                return Ok(());
            }
            LEAVE => "leave",
            SETTINGS => "settings",
            REMOTE_SETTINGS => "remote-settings",
            _ => return post(hwnd, action),
        };
        if matches!(action as usize, COPY | QR | SETTINGS | REMOTE_SETTINGS) {
            d.open(hwnd);
        }
        if let Some(controller) = d.controller.borrow().as_ref() {
            controller
                .CoreWebView2()?
                .PostWebMessageAsString(&HSTRING::from(command))?;
        }
        post(hwnd, WM_NULL)
    })();
    let _ = DestroyMenu(menu);
    result
}

unsafe fn resize(hwnd: HWND, controller: &ICoreWebView2Controller) -> Result<()> {
    let mut bounds = RECT::default();
    GetClientRect(hwnd, &mut bounds)?;
    controller.SetBounds(bounds)
}

impl Desktop {
    unsafe fn hide(&self, hwnd: HWND) {
        // Only a confirmed session with its own visible stop control survives.
        if !self.visible_control_bar() {
            self.revoke();
        }
        if self.windowed.get().is_some() {
            self.set_fullscreen(false);
            if let Some(controller) = self.controller.borrow().as_ref() {
                if let Ok(view) = controller.CoreWebView2() {
                    let _ = view.PostWebMessageAsString(w!("exit-fullscreen"));
                }
            }
        }
        let _ = ShowWindow(hwnd, SW_HIDE);
        self.report_support();
    }

    // WebView2 expands the document inside its host. Fit that host to the
    // current monitor and retain the original maximized or normal placement.
    unsafe fn set_fullscreen(&self, full: bool) {
        let hwnd = self.icon.get().hWnd;
        if full == self.windowed.get().is_some() {
            return;
        }
        if full {
            if !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() {
                return;
            }
            let mut info = MONITORINFO {
                cbSize: std::mem::size_of::<MONITORINFO>() as _,
                ..Default::default()
            };
            let mut placement = WINDOWPLACEMENT {
                length: std::mem::size_of::<WINDOWPLACEMENT>() as _,
                ..Default::default()
            };
            let monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
            if !GetMonitorInfoW(monitor, &mut info).as_bool()
                || GetWindowPlacement(hwnd, &mut placement).is_err()
            {
                return;
            }
            let style = GetWindowLongW(hwnd, GWL_STYLE);
            self.windowed.set(Some((style, placement)));
            if IsZoomed(hwnd).as_bool() {
                let _ = ShowWindow(hwnd, SW_RESTORE);
            }
            let borderless = (style as u32 & !(WS_OVERLAPPEDWINDOW | WS_MAXIMIZE).0) | WS_POPUP.0;
            SetWindowLongW(hwnd, GWL_STYLE, borderless as i32);
            let r = info.rcMonitor;
            if SetWindowPos(
                hwnd,
                Some(HWND_TOP),
                r.left,
                r.top,
                r.right - r.left,
                r.bottom - r.top,
                SWP_FRAMECHANGED,
            )
            .is_err()
            {
                self.set_fullscreen(false);
            }
        } else if let Some((style, placement)) = self.windowed.take() {
            SetWindowLongW(hwnd, GWL_STYLE, style);
            let _ = SetWindowPlacement(hwnd, &placement);
            let _ = SetWindowPos(
                hwnd,
                None,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
            );
        }
    }

    unsafe fn bind_status(&self, webview: &ICoreWebView2) -> Result<()> {
        let local_prefix = self
            .url
            .split("/r/")
            .next()
            .unwrap_or(&self.url)
            .trim_end_matches('/')
            .to_string()
            + "/";
        let handler = WebMessageReceivedEventHandler::create(Box::new(move |_, args| {
            let Some(args) = args else { return Ok(()) };
            let mut value = PWSTR::null();
            args.Source(&mut value)?;
            let src = take_pwstr(value);
            let allowed_unattended = {
                let cfg = unattended::load_config();
                !cfg.server_url.is_empty()
                    && src.starts_with(&(cfg.server_url.trim_end_matches('/').to_string() + "/"))
            };
            if !src.starts_with(&local_prefix) && !allowed_unattended {
                return Ok(());
            }
            args.WebMessageAsJson(&mut value)?;
            let raw = take_pwstr(value);
            if let Ok(cmd) = serde_json::from_str::<assist::Command>(&raw) {
                DESKTOP.with(|state| {
                    if let Some(d) = state.get() {
                        d.assist_command(cmd);
                    }
                });
                return Ok(());
            }
            let Ok(status) = serde_json::from_str::<Status>(&raw) else {
                return Ok(());
            };
            DESKTOP.with(|state| {
                let Some(d) = state.get() else { return };
                d.status.set(status);
                if status.sharing {
                    d.hide_webview_share_bar();
                    SetTimer(Some(d.icon.get().hWnd), HIDE_SHARE_BAR, 500, None);
                } else {
                    let _ = KillTimer(Some(d.icon.get().hWnd), HIDE_SHARE_BAR);
                    if matches!(d.picker_state.get(), assist::PickerWatch::Idle) {
                        d.pre_approve.set(false);
                    }
                }
                if !status.online || !status.room || !status.sharing {
                    d.revoke();
                }
                let mut icon = d.icon.get();
                let tip = format!("Tether · {}", status.summary());
                icon.szTip.fill(0);
                for (slot, unit) in icon.szTip.iter_mut().take(127).zip(tip.encode_utf16()) {
                    *slot = unit;
                }
                d.icon.set(icon);
                let _ = Shell_NotifyIconW(NIM_MODIFY, &icon);
            });
            Ok(())
        }));
        let mut token = 0;
        webview.add_WebMessageReceived(&handler, &mut token)?;
        let fullscreen =
            ContainsFullScreenElementChangedEventHandler::create(Box::new(|view, _| {
                if let Some(view) = view {
                    let mut full = windows::core::BOOL::default();
                    view.ContainsFullScreenElement(&mut full)?;
                    DESKTOP.with(|state| {
                        if let Some(d) = state.get() {
                            d.set_fullscreen(full.as_bool());
                        }
                    });
                }
                Ok(())
            }));
        webview.add_ContainsFullScreenElementChanged(&fullscreen, &mut token)
    }

    unsafe fn open(&self, hwnd: HWND) {
        if let Some(controller) = self.controller.borrow().as_ref() {
            if IsIconic(hwnd).as_bool() {
                let _ = ShowWindow(hwnd, SW_RESTORE);
            } else if !IsWindowVisible(hwnd).as_bool() {
                let _ = ShowWindow(hwnd, SW_SHOW);
            } else if GetForegroundWindow() == hwnd {
                return;
            }
            let _ = SetForegroundWindow(hwnd);
            let _ = controller.MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
            self.report_support();
        } else if !self.loading.replace(true) {
            if let Err(err) = create_webview(hwnd, true) {
                self.fallback(err);
            }
        }
    }

    fn fallback(&self, err: windows::core::Error) {
        self.loading.set(false);
        eprintln!("WebView2 unavailable: {err}");
        crate::launch_ui(&self.url, true);
    }

    // Hide Edge WebView2's redundant bottom "is sharing your screen" floating bar
    // (Tether already renders its own compact auto-hiding top pill & tray stop controls).
    unsafe fn hide_webview_share_bar(&self) {
        let Some(ctrl) = self.controller.borrow().as_ref().cloned() else {
            return;
        };
        let Ok(view) = ctrl.CoreWebView2() else {
            return;
        };
        let mut pid: u32 = 0;
        if view.BrowserProcessId(&mut pid).is_err() || pid == 0 {
            return;
        }
        let _ = EnumWindows(Some(hide_share_bar_enum), LPARAM(pid as isize));
    }
}

unsafe extern "system" fn hide_share_bar_enum(hwnd: HWND, lp: LPARAM) -> windows::core::BOOL {
    if !IsWindowVisible(hwnd).as_bool() {
        return true.into();
    }
    let mut win_pid: u32 = 0;
    let _ = GetWindowThreadProcessId(hwnd, Some(&mut win_pid));
    if win_pid != lp.0 as u32 {
        return true.into();
    }
    let ex = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
    if (ex & WS_EX_TOPMOST.0) == 0 {
        return true.into();
    }
    let mut rc = RECT::default();
    if GetWindowRect(hwnd, &mut rc).is_err() {
        return true.into();
    }
    let w = rc.right - rc.left;
    let h = rc.bottom - rc.top;
    // Edge WebView2's screen-sharing bar is a narrow topmost Chrome_WidgetWin_1 strip (~36-65px tall)
    if (240..=960).contains(&w) && (24..=96).contains(&h) {
        let mut cls = [0u16; 64];
        let len = GetClassNameW(hwnd, &mut cls) as usize;
        let name = String::from_utf16_lossy(&cls[..len]);
        if name.starts_with("Chrome_WidgetWin_") {
            let _ = ShowWindow(hwnd, SW_HIDE);
        }
    }
    true.into()
}

// Create the browser only on first open (or silently when Unattended Access is enabled).
// Hiding the window leaves the live document, WebRTC channels and file handles intact.
unsafe fn create_webview(hwnd: HWND, show_on_ready: bool) -> Result<()> {
    let dir = std::env::var_os("LOCALAPPDATA")
        .ok_or_else(|| windows::core::Error::from(windows::Win32::Foundation::E_FAIL))?;
    let profile = std::path::PathBuf::from(dir)
        .join("Tether")
        .join("WebView2");
    let ready =
        CreateCoreWebView2ControllerCompletedHandler::create(Box::new(move |status, ctrl| {
            DESKTOP.with(|state| {
                let d = state.get().unwrap();
                let result = (|| {
                    status?;
                    let ctrl = ctrl.ok_or(windows::Win32::Foundation::E_POINTER)?;
                    resize(hwnd, &ctrl)?;
                    let webview = ctrl.CoreWebView2()?;
                    d.bind_status(&webview)?;
                    webview.Navigate(&HSTRING::from(&d.url))?;
                    ctrl.SetIsVisible(true)?;
                    d.controller.replace(Some(ctrl));
                    if show_on_ready {
                        d.open(hwnd);
                    }
                    Ok(())
                })();
                if let Err(err) = result {
                    d.fallback(err);
                }
            });
            Ok(())
        }));
    let created =
        CreateCoreWebView2EnvironmentCompletedHandler::create(Box::new(move |status, env| {
            let result = status.and_then(|_| {
                env.ok_or(windows::Win32::Foundation::E_POINTER)?
                    .CreateCoreWebView2Controller(hwnd, &ready)
            });
            if let Err(err) = result {
                DESKTOP.with(|state| state.get().unwrap().fallback(err));
            }
            Ok(())
        }));
    CreateCoreWebView2EnvironmentWithOptions(
        None,
        &HSTRING::from(profile.as_os_str()),
        None,
        &created,
    )
}

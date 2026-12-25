//! Optional Windows `LocalSystem` helper service (`tether.exe --service`) for UAC,
//! elevated Admin windows, and Lock Screen input/capture over a local-only Named Pipe.
#![cfg(windows)]

use base64::{engine::general_purpose::STANDARD as BASE64_STD, Engine};
use serde::{Deserialize, Serialize};
use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, Ordering};
use windows::{
    core::{w, HSTRING, PCWSTR, PWSTR},
    Win32::{
        Foundation::{
            CloseHandle, GetLastError, LocalFree, ERROR_BROKEN_PIPE, ERROR_PIPE_CONNECTED,
            GENERIC_READ, GENERIC_WRITE, HANDLE, HLOCAL, INVALID_HANDLE_VALUE,
        },
        Graphics::Gdi::*,
        Security::{
            Authorization::{
                ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
            },
            PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES,
        },
        Storage::FileSystem::{
            CreateFileW, FlushFileBuffers, ReadFile, WriteFile, FILE_ATTRIBUTE_NORMAL,
            FILE_FLAGS_AND_ATTRIBUTES, FILE_SHARE_NONE, OPEN_EXISTING, PIPE_ACCESS_DUPLEX,
        },
        System::{
            LibraryLoader::{GetProcAddress, LoadLibraryW},
            Pipes::{
                ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, WaitNamedPipeW,
                PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_WAIT,
            },
            Services::*,
            StationsAndDesktops::{
                CloseDesktop, GetThreadDesktop, OpenInputDesktop, SetThreadDesktop,
                DESKTOP_CONTROL_FLAGS,
            },
            Threading::GetCurrentThreadId,
        },
        UI::{
            Input::KeyboardAndMouse::{
                SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT,
                KEYBD_EVENT_FLAGS, MOUSEINPUT, MOUSE_EVENT_FLAGS, VIRTUAL_KEY,
            },
            Shell::ShellExecuteW,
            WindowsAndMessaging::SW_HIDE,
        },
    },
};

pub const PIPE_NAME: PCWSTR = w!(r"\\.\pipe\Tether.SystemHelper.v1");
pub const SERVICE_NAME: &str = "TetherService";
const MAX_PIPE_MSG: usize = 8 * 1024 * 1024;

static SERVICE_STOP: AtomicBool = AtomicBool::new(false);
static mut SVC_STATUS_HANDLE: SERVICE_STATUS_HANDLE = SERVICE_STATUS_HANDLE(std::ptr::null_mut());

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum RawInputEvent {
    Mouse {
        flags: u32,
        dx: i32,
        dy: i32,
        data: u32,
    },
    Key {
        vk: u16,
        scan: u16,
        flags: u32,
    },
}

impl RawInputEvent {
    pub fn to_win32(&self) -> INPUT {
        match *self {
            RawInputEvent::Mouse {
                flags,
                dx,
                dy,
                data,
            } => INPUT {
                r#type: INPUT_MOUSE,
                Anonymous: INPUT_0 {
                    mi: MOUSEINPUT {
                        dx,
                        dy,
                        mouseData: data,
                        dwFlags: MOUSE_EVENT_FLAGS(flags),
                        ..Default::default()
                    },
                },
            },
            RawInputEvent::Key { vk, scan, flags } => INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 {
                    ki: KEYBDINPUT {
                        wVk: VIRTUAL_KEY(vk),
                        wScan: scan,
                        dwFlags: KEYBD_EVENT_FLAGS(flags),
                        ..Default::default()
                    },
                },
            },
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "lowercase")]
enum ServiceRequest {
    Ping,
    Input {
        events: Vec<RawInputEvent>,
    },
    SendSas,
    Capture {
        left: i32,
        top: i32,
        width: i32,
        height: i32,
        quality: u8,
    },
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "lowercase")]
enum ServiceResponse {
    Ok {
        #[serde(skip_serializing_if = "Option::is_none")]
        version: Option<String>,
    },
    Frame {
        width: u16,
        height: u16,
        jpeg_b64: String,
    },
    Err {
        message: String,
    },
}

/// Capture a rectangular desktop region to JPEG bytes using Win32 GDI.
/// Works in both user-mode and LocalSystem (when attached to the active input desktop).
pub fn capture_rect_jpeg(
    left: i32,
    top: i32,
    width: i32,
    height: i32,
    quality: u8,
) -> Result<(u16, u16, Vec<u8>), String> {
    if width <= 0 || height <= 0 || width > 8192 || height > 8192 {
        return Err("Invalid capture dimensions".to_string());
    }
    unsafe {
        let screen_dc = GetDC(None);
        if screen_dc.is_invalid() {
            return Err("GetDC failed".to_string());
        }
        let mem_dc = CreateCompatibleDC(Some(screen_dc));
        if mem_dc.is_invalid() {
            ReleaseDC(None, screen_dc);
            return Err("CreateCompatibleDC failed".to_string());
        }
        let bmp = CreateCompatibleBitmap(screen_dc, width, height);
        if bmp.is_invalid() {
            let _ = DeleteDC(mem_dc);
            ReleaseDC(None, screen_dc);
            return Err("CreateCompatibleBitmap failed".to_string());
        }
        let prev = SelectObject(mem_dc, HGDIOBJ(bmp.0));
        let blt_ok = BitBlt(
            mem_dc,
            0,
            0,
            width,
            height,
            Some(screen_dc),
            left,
            top,
            SRCCOPY | CAPTUREBLT,
        );

        let mut bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width,
                biHeight: -height, // top-down
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };

        let mut bgra = vec![0u8; (width as usize) * (height as usize) * 4];
        let lines = if blt_ok.is_ok() {
            GetDIBits(
                mem_dc,
                bmp,
                0,
                height as u32,
                Some(bgra.as_mut_ptr() as *mut c_void),
                &mut bmi,
                DIB_RGB_COLORS,
            )
        } else {
            0
        };

        SelectObject(mem_dc, prev);
        let _ = DeleteObject(HGDIOBJ(bmp.0));
        let _ = DeleteDC(mem_dc);
        ReleaseDC(None, screen_dc);

        if lines == 0 {
            return Err("BitBlt/GetDIBits failed".to_string());
        }

        // Convert BGRA -> RGB in-place for jpeg-encoder
        let pixel_count = (width as usize) * (height as usize);
        let mut rgb = Vec::with_capacity(pixel_count * 3);
        for px in bgra.chunks_exact(4) {
            rgb.push(px[2]);
            rgb.push(px[1]);
            rgb.push(px[0]);
        }

        let mut out = Vec::with_capacity(64 * 1024);
        let enc = jpeg_encoder::Encoder::new(&mut out, quality.clamp(35, 92));
        enc.encode(
            &rgb,
            width as u16,
            height as u16,
            jpeg_encoder::ColorType::Rgb,
        )
        .map_err(|e| format!("JPEG encode failed: {e}"))?;

        Ok((width as u16, height as u16, out))
    }
}

/// Temporarily switch the current thread onto the active Windows input desktop
/// (e.g. Winlogon Lock Screen or UAC Secure Desktop) while running `f`.
unsafe fn on_input_desktop<T>(f: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    let orig = GetThreadDesktop(GetCurrentThreadId()).ok();
    let input = OpenInputDesktop(
        DESKTOP_CONTROL_FLAGS(0),
        false,
        windows::Win32::System::StationsAndDesktops::DESKTOP_ACCESS_FLAGS(0x000F_01FFu32), // DESKTOP_ALL_ACCESS
    );
    let switched = match input {
        Ok(h) => {
            let ok = SetThreadDesktop(h).is_ok();
            Some((h, ok))
        }
        Err(_) => None,
    };
    let result = f();
    if let Some(orig_desk) = orig {
        let _ = SetThreadDesktop(orig_desk);
    }
    if let Some((h, _)) = switched {
        let _ = CloseDesktop(h);
    }
    result
}

unsafe fn trigger_sas() -> Result<(), String> {
    let lib = LoadLibraryW(w!("sas.dll")).map_err(|e| format!("LoadLibrary(sas.dll): {e}"))?;
    let proc = GetProcAddress(lib, windows::core::s!("SendSAS"))
        .ok_or_else(|| "SendSAS symbol not found".to_string())?;
    let send_sas: extern "system" fn(i32) = std::mem::transmute(proc);
    // FALSE (0) = called from LocalSystem service
    send_sas(0);
    Ok(())
}

unsafe fn write_frame(pipe: HANDLE, payload: &[u8]) -> Result<(), String> {
    let len = (payload.len() as u32).to_le_bytes();
    let mut written = 0u32;
    WriteFile(pipe, Some(&len), Some(&mut written), None)
        .map_err(|e| format!("pipe write len: {e}"))?;
    let mut offset = 0usize;
    while offset < payload.len() {
        let mut n = 0u32;
        WriteFile(pipe, Some(&payload[offset..]), Some(&mut n), None)
            .map_err(|e| format!("pipe write body: {e}"))?;
        if n == 0 {
            return Err("pipe short write".to_string());
        }
        offset += n as usize;
    }
    let _ = FlushFileBuffers(pipe);
    Ok(())
}

unsafe fn read_frame(pipe: HANDLE) -> Result<Vec<u8>, String> {
    let mut len_buf = [0u8; 4];
    let mut read = 0u32;
    let mut got = 0usize;
    while got < 4 {
        ReadFile(pipe, Some(&mut len_buf[got..]), Some(&mut read), None)
            .map_err(|e| format!("pipe read len: {e}"))?;
        if read == 0 {
            return Err("pipe EOF".to_string());
        }
        got += read as usize;
    }
    let len = u32::from_le_bytes(len_buf) as usize;
    if len == 0 || len > MAX_PIPE_MSG {
        return Err(format!("invalid pipe frame size: {len}"));
    }
    let mut buf = vec![0u8; len];
    let mut offset = 0usize;
    while offset < len {
        let mut n = 0u32;
        ReadFile(pipe, Some(&mut buf[offset..]), Some(&mut n), None)
            .map_err(|e| format!("pipe read body: {e}"))?;
        if n == 0 {
            return Err("pipe short read".to_string());
        }
        offset += n as usize;
    }
    Ok(buf)
}

unsafe fn handle_request(req: ServiceRequest) -> ServiceResponse {
    match req {
        ServiceRequest::Ping => ServiceResponse::Ok {
            version: Some(env!("CARGO_PKG_VERSION").to_string()),
        },
        ServiceRequest::Input { events } => {
            if events.is_empty() || events.len() > 16 {
                return ServiceResponse::Err {
                    message: "Invalid input batch size".to_string(),
                };
            }
            let win_events: Vec<INPUT> = events.iter().map(RawInputEvent::to_win32).collect();
            match on_input_desktop(|| {
                let sent = SendInput(&win_events, std::mem::size_of::<INPUT>() as i32);
                if sent == win_events.len() as u32 {
                    Ok(())
                } else {
                    Err(format!("SendInput sent {sent}/{}", win_events.len()))
                }
            }) {
                Ok(()) => ServiceResponse::Ok { version: None },
                Err(message) => ServiceResponse::Err { message },
            }
        }
        ServiceRequest::SendSas => match trigger_sas() {
            Ok(()) => ServiceResponse::Ok { version: None },
            Err(message) => ServiceResponse::Err { message },
        },
        ServiceRequest::Capture {
            left,
            top,
            width,
            height,
            quality,
        } => match on_input_desktop(|| capture_rect_jpeg(left, top, width, height, quality)) {
            Ok((w, h, jpeg)) => ServiceResponse::Frame {
                width: w,
                height: h,
                jpeg_b64: BASE64_STD.encode(&jpeg),
            },
            Err(message) => ServiceResponse::Err { message },
        },
    }
}

unsafe fn pipe_server_loop() {
    // SYSTEM full, Administrators full, Authenticated Users (local interactive) read/write.
    let sddl = w!("D:(A;;GA;;;SY)(A;;GA;;;BA)(A;;GRGW;;;AU)");
    let mut sd = PSECURITY_DESCRIPTOR::default();
    let sd_ok = ConvertStringSecurityDescriptorToSecurityDescriptorW(
        sddl,
        SDDL_REVISION_1,
        &mut sd,
        None,
    )
    .is_ok();

    let sa = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: if sd_ok { sd.0 } else { std::ptr::null_mut() },
        bInheritHandle: false.into(),
    };

    while !SERVICE_STOP.load(Ordering::Relaxed) {
        let pipe = CreateNamedPipeW(
            PIPE_NAME,
            FILE_FLAGS_AND_ATTRIBUTES(PIPE_ACCESS_DUPLEX.0),
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
            4,
            64 * 1024,
            64 * 1024,
            1000,
            Some(&sa),
        );
        if pipe == INVALID_HANDLE_VALUE {
            std::thread::sleep(std::time::Duration::from_millis(500));
            continue;
        }

        let connected = ConnectNamedPipe(pipe, None).is_ok()
            || GetLastError() == ERROR_PIPE_CONNECTED;
        if connected && !SERVICE_STOP.load(Ordering::Relaxed) {
            loop {
                let raw = match read_frame(pipe) {
                    Ok(v) => v,
                    Err(_) => break,
                };
                let resp = match serde_json::from_slice::<ServiceRequest>(&raw) {
                    Ok(req) => handle_request(req),
                    Err(e) => ServiceResponse::Err {
                        message: format!("bad json: {e}"),
                    },
                };
                if let Ok(bytes) = serde_json::to_vec(&resp) {
                    if write_frame(pipe, &bytes).is_err() {
                        break;
                    }
                }
                if GetLastError() == ERROR_BROKEN_PIPE {
                    break;
                }
            }
            let _ = DisconnectNamedPipe(pipe);
        }
        let _ = CloseHandle(pipe);
    }

    if sd_ok && !sd.0.is_null() {
        let _ = LocalFree(Some(HLOCAL(sd.0)));
    }
}

unsafe fn set_service_state(state: SERVICE_STATUS_CURRENT_STATE, controls: u32) {
    let status = SERVICE_STATUS {
        dwServiceType: SERVICE_WIN32_OWN_PROCESS,
        dwCurrentState: state,
        dwControlsAccepted: controls,
        dwWin32ExitCode: 0,
        dwServiceSpecificExitCode: 0,
        dwCheckPoint: 0,
        dwWaitHint: 0,
    };
    let _ = SetServiceStatus(SVC_STATUS_HANDLE, &status);
}

unsafe extern "system" fn service_ctrl_handler(
    control: u32,
    _event_type: u32,
    _event_data: *mut c_void,
    _context: *mut c_void,
) -> u32 {
    match control {
        SERVICE_CONTROL_STOP | SERVICE_CONTROL_SHUTDOWN => {
            SERVICE_STOP.store(true, Ordering::SeqCst);
            set_service_state(SERVICE_STOP_PENDING, 0);
            // Wake ConnectNamedPipe by briefly touching the pipe
            let _ = WaitNamedPipeW(PIPE_NAME, 50);
            let _ = CreateFileW(
                PIPE_NAME,
                GENERIC_READ.0 | GENERIC_WRITE.0,
                FILE_SHARE_NONE,
                None,
                OPEN_EXISTING,
                FILE_ATTRIBUTE_NORMAL,
                None,
            )
            .map(|h| {
                let _ = CloseHandle(h);
            });
            0
        }
        _ => 0,
    }
}

unsafe extern "system" fn service_main(_argc: u32, _argv: *mut PWSTR) {
    let name = HSTRING::from(SERVICE_NAME);
    if let Ok(handle) = RegisterServiceCtrlHandlerExW(&name, Some(service_ctrl_handler), None) {
        SVC_STATUS_HANDLE = handle;
        set_service_state(
            SERVICE_RUNNING,
            SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_SHUTDOWN,
        );
        pipe_server_loop();
        set_service_state(SERVICE_STOPPED, 0);
    }
}

pub fn run_windows_service() -> i32 {
    let mut name: Vec<u16> = SERVICE_NAME.encode_utf16().chain(std::iter::once(0)).collect();
    let table = [
        SERVICE_TABLE_ENTRYW {
            lpServiceName: PWSTR(name.as_mut_ptr()),
            lpServiceProc: Some(service_main),
        },
        SERVICE_TABLE_ENTRYW::default(),
    ];
    unsafe {
        if StartServiceCtrlDispatcherW(table.as_ptr()).is_ok() {
            0
        } else {
            // Allow direct elevated debug testing outside SCM if needed
            eprintln!("TetherService: StartServiceCtrlDispatcherW failed (run via Windows Service Control Manager).");
            1
        }
    }
}

fn call_service(req: &ServiceRequest) -> Result<ServiceResponse, String> {
    let payload = serde_json::to_vec(req).map_err(|e| format!("encode: {e}"))?;
    unsafe {
        let _ = WaitNamedPipeW(PIPE_NAME, 120);
        let pipe = CreateFileW(
            PIPE_NAME,
            GENERIC_READ.0 | GENERIC_WRITE.0,
            FILE_SHARE_NONE,
            None,
            OPEN_EXISTING,
            FILE_ATTRIBUTE_NORMAL,
            None,
        )
        .map_err(|e| format!("service unavailable: {e}"))?;

        let result = (|| {
            write_frame(pipe, &payload)?;
            let raw = read_frame(pipe)?;
            serde_json::from_slice::<ServiceResponse>(&raw).map_err(|e| format!("decode: {e}"))
        })();
        let _ = CloseHandle(pipe);
        result
    }
}

pub fn is_service_running() -> bool {
    matches!(call_service(&ServiceRequest::Ping), Ok(ServiceResponse::Ok { .. }))
}

pub fn try_send_inputs(events: &[RawInputEvent]) -> Result<(), String> {
    match call_service(&ServiceRequest::Input {
        events: events.to_vec(),
    })? {
        ServiceResponse::Ok { .. } => Ok(()),
        ServiceResponse::Err { message } => Err(message),
        _ => Err("Unexpected service response".to_string()),
    }
}

pub fn try_send_sas() -> Result<(), String> {
    match call_service(&ServiceRequest::SendSas)? {
        ServiceResponse::Ok { .. } => Ok(()),
        ServiceResponse::Err { message } => Err(message),
        _ => Err("Unexpected service response".to_string()),
    }
}

pub fn try_capture_rect_jpeg(
    left: i32,
    top: i32,
    width: i32,
    height: i32,
    quality: u8,
) -> Result<(u16, u16, Vec<u8>), String> {
    match call_service(&ServiceRequest::Capture {
        left,
        top,
        width,
        height,
        quality,
    })? {
        ServiceResponse::Frame {
            width,
            height,
            jpeg_b64,
        } => {
            let bytes = BASE64_STD
                .decode(jpeg_b64.as_bytes())
                .map_err(|e| format!("b64: {e}"))?;
            Ok((width, height, bytes))
        }
        ServiceResponse::Err { message } => Err(message),
        _ => Err("Unexpected service response".to_string()),
    }
}

/// Install or uninstall `TetherService` via `sc.exe` (elevating with UAC if needed).
pub fn manage_service(install: bool) -> i32 {
    let exe = match std::env::current_exe() {
        Ok(p) => p,
        Err(e) => {
            eprintln!("Cannot resolve tether.exe path: {e}");
            return 1;
        }
    };
    let svc_exe = std::env::var_os("LOCALAPPDATA")
        .map(std::path::PathBuf::from)
        .map(|base| base.join("Tether").join("tether-service.exe"))
        .and_then(|dst| {
            if let Some(parent) = dst.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            std::fs::copy(&exe, &dst).ok().map(|_| dst)
        })
        .unwrap_or(exe);
    let cmd = if install {
        format!(
            "sc.exe stop {SERVICE_NAME} >nul 2>&1 & sc.exe delete {SERVICE_NAME} >nul 2>&1 & ping -n 2 127.0.0.1 >nul & sc.exe create {SERVICE_NAME} binPath= \"\\\"{}\\\" --service\" start= auto DisplayName= \"Tether Remote Control Service\" & sc.exe description {SERVICE_NAME} \"Enables UAC, Admin window, and Lock Screen remote control for Tether\" & sc.exe start {SERVICE_NAME}",
            svc_exe.display()
        )
    } else {
        format!("sc.exe stop {SERVICE_NAME} >nul 2>&1 & sc.exe delete {SERVICE_NAME}")
    };
    let args = format!("/C {cmd}");
    unsafe {
        let res = ShellExecuteW(
            None,
            w!("runas"),
            w!("cmd.exe"),
            &HSTRING::from(args),
            None,
            SW_HIDE,
        );
        if res.0 as isize > 32 {
            0
        } else {
            1
        }
    }
}

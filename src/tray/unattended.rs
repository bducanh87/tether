//! Unattended Access configuration (`%LOCALAPPDATA%\Tether\unattended.json`)
//! and monitor enumeration + native screen capture helper (Windows).
#![cfg(windows)]

use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use windows::Win32::{
    Foundation::{LPARAM, RECT},
    Graphics::Gdi::{
        EnumDisplayMonitors, GetMonitorInfoW, HDC, HMONITOR, MONITORINFOEXW,
    },
    UI::WindowsAndMessaging::MONITORINFOF_PRIMARY,
};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct MonitorRect {
    pub index: usize,
    pub name: String,
    pub left: i32,
    pub top: i32,
    pub width: i32,
    pub height: i32,
    pub primary: bool,
}

unsafe extern "system" fn enum_monitor_cb(
    hmon: HMONITOR,
    _hdc: HDC,
    _rect: *mut RECT,
    data: LPARAM,
) -> windows::core::BOOL {
    let list = &mut *(data.0 as *mut Vec<MonitorRect>);
    let mut info = MONITORINFOEXW::default();
    info.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;
    if GetMonitorInfoW(hmon, &mut info.monitorInfo as *mut _).as_bool() {
        let rc = info.monitorInfo.rcMonitor;
        let raw_name: String = info
            .szDevice
            .iter()
            .take_while(|&&c| c != 0)
            .map(|&c| char::from_u32(c as u32).unwrap_or('?'))
            .collect();
        let primary = (info.monitorInfo.dwFlags & MONITORINFOF_PRIMARY) != 0;
        list.push(MonitorRect {
            index: list.len(),
            name: raw_name,
            left: rc.left,
            top: rc.top,
            width: (rc.right - rc.left).max(1),
            height: (rc.bottom - rc.top).max(1),
            primary,
        });
    }
    true.into()
}

pub fn list_monitors() -> Vec<MonitorRect> {
    let mut list: Vec<MonitorRect> = Vec::new();
    unsafe {
        let _ = EnumDisplayMonitors(
            None,
            None,
            Some(enum_monitor_cb),
            LPARAM(&mut list as *mut Vec<MonitorRect> as isize),
        );
    }
    // Keep primary monitor at index 0 for predictable defaults
    list.sort_by_key(|m| (!m.primary, m.left, m.top));
    for (idx, m) in list.iter_mut().enumerate() {
        m.index = idx;
    }
    list
}

pub fn pick_monitor(index: Option<usize>, match_size: Option<(i32, i32)>) -> Option<MonitorRect> {
    let monitors = list_monitors();
    if monitors.is_empty() {
        return None;
    }
    if let Some(i) = index {
        if let Some(m) = monitors.get(i) {
            return Some(m.clone());
        }
    }
    if let Some((w, h)) = match_size {
        if let Some(m) = monitors.iter().find(|m| m.width == w && m.height == h) {
            return Some(m.clone());
        }
    }
    monitors
        .iter()
        .find(|m| m.primary)
        .or_else(|| monitors.first())
        .cloned()
}

/// Capture the selected monitor to JPEG bytes. Prefers the `LocalSystem` helper service
/// when installed (captures UAC & Lock Screen), falling back to user-mode GDI capture.
pub fn capture_monitor_jpeg(index: usize, quality: u8) -> Result<(u16, u16, Vec<u8>), String> {
    let mon = pick_monitor(Some(index), None).ok_or_else(|| "No monitor found".to_string())?;
    if let Ok(frame) =
        crate::service::try_capture_rect_jpeg(mon.left, mon.top, mon.width, mon.height, quality)
    {
        return Ok(frame);
    }
    crate::service::capture_rect_jpeg(mon.left, mon.top, mon.width, mon.height, quality)
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnattendedConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub server_url: String,
    #[serde(default)]
    pub room_id: String,
    #[serde(default)]
    pub room_key: String,
    #[serde(default)]
    pub password_verifier: String,
    #[serde(default)]
    pub monitor: usize,
    #[serde(default = "default_duration")]
    pub duration_secs: u64,
}

fn default_duration() -> u64 {
    300
}

fn config_path() -> Option<PathBuf> {
    let base = std::env::var_os("LOCALAPPDATA")?;
    Some(PathBuf::from(base).join("Tether").join("unattended.json"))
}

pub fn load_config() -> UnattendedConfig {
    let Some(path) = config_path() else {
        return UnattendedConfig::default();
    };
    let Ok(raw) = std::fs::read_to_string(path) else {
        return UnattendedConfig::default();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

pub fn save_config(cfg: &UnattendedConfig) -> Result<(), String> {
    let path = config_path().ok_or_else(|| "LOCALAPPDATA unavailable".to_string())?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("mkdir: {e}"))?;
    }
    let body = serde_json::to_string_pretty(cfg).map_err(|e| format!("serialize: {e}"))?;
    std::fs::write(&path, body).map_err(|e| format!("write: {e}"))
}

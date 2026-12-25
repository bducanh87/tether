//! Attended & Unattended remote assistance for Windows.
//! Supports multi-monitor virtual desktop mapping, drag-and-drop mouse input,
//! keyboard shortcuts, configurable session duration, and optional LocalSystem
//! service routing for UAC / elevated Admin windows and Lock Screen control.
use super::unattended::{self, MonitorRect};
use super::*;
use crate::service::RawInputEvent;
use std::time::{Duration, Instant};
use windows::Win32::Foundation::COLORREF;
use windows::Win32::Graphics::Dwm::{
    DwmSetWindowAttribute, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND,
};
use windows::Win32::Graphics::Gdi::{
    BeginPaint, CreateFontW, CreateRoundRectRgn, CreateSolidBrush, DeleteObject, DrawTextW,
    EndPaint, FillRect, InvalidateRect, SelectObject, SetBkMode, SetTextColor, SetWindowRgn,
    CLEARTYPE_QUALITY, CLIP_DEFAULT_PRECIS, DEFAULT_CHARSET, DEFAULT_PITCH, DT_CENTER,
    DT_SINGLELINE, DT_VCENTER, FF_DONTCARE, HFONT, OUT_DEFAULT_PRECIS, PAINTSTRUCT, TRANSPARENT,
};
use windows::Win32::UI::Input::KeyboardAndMouse::*;

pub(super) const PROMPT: u32 = WM_APP + 4;
pub(super) const DISCONNECT: u32 = WM_APP + 5;
pub(super) const CONSENT_ACCEPT: u32 = WM_APP + 7;
pub(super) const CONSENT_DECLINE: u32 = WM_APP + 8;
pub(super) const PICKER_TOGGLE: u32 = WM_APP + 9;
pub(super) const WATCH: usize = 2;
pub(super) const WATCH_PICKER: usize = 4;
pub(super) const STOP: i32 = 91;

#[derive(Clone, Copy)]
pub(super) enum PickerWatch {
    Idle,
    WaitingOpen(Instant),
    Attached,
    WaitingShareStart(Instant),
}

const fn rgb(r: u8, g: u8, b: u8) -> COLORREF {
    COLORREF((r as u32) | ((g as u32) << 8) | ((b as u32) << 16))
}

unsafe fn fill_color(hdc: windows::Win32::Graphics::Gdi::HDC, rc: &RECT, color: COLORREF) {
    let brush = CreateSolidBrush(color);
    let _ = FillRect(hdc, rc, brush);
    let _ = DeleteObject(brush.into());
}

unsafe fn stroke_rect(
    hdc: windows::Win32::Graphics::Gdi::HDC,
    rc: &RECT,
    color: COLORREF,
    t: i32,
) {
    let brush = CreateSolidBrush(color);
    let _ = FillRect(
        hdc,
        &RECT {
            left: rc.left,
            top: rc.top,
            right: rc.right,
            bottom: rc.top + t,
        },
        brush,
    );
    let _ = FillRect(
        hdc,
        &RECT {
            left: rc.left,
            top: rc.bottom - t,
            right: rc.right,
            bottom: rc.bottom,
        },
        brush,
    );
    let _ = FillRect(
        hdc,
        &RECT {
            left: rc.left,
            top: rc.top,
            right: rc.left + t,
            bottom: rc.bottom,
        },
        brush,
    );
    let _ = FillRect(
        hdc,
        &RECT {
            left: rc.right - t,
            top: rc.top,
            right: rc.right,
            bottom: rc.bottom,
        },
        brush,
    );
    let _ = DeleteObject(brush.into());
}

unsafe fn make_ui_font(px: i32, weight: i32) -> HFONT {
    CreateFontW(
        -px,
        0,
        0,
        0,
        weight,
        0,
        0,
        0,
        DEFAULT_CHARSET,
        OUT_DEFAULT_PRECIS,
        CLIP_DEFAULT_PRECIS,
        CLEARTYPE_QUALITY,
        (DEFAULT_PITCH.0 | FF_DONTCARE.0) as u32,
        w!("Segoe UI"),
    )
}

unsafe fn round_popup_corners(hwnd: HWND, w: i32, h: i32, radius: i32) {
    let pref = DWMWCP_ROUND;
    if DwmSetWindowAttribute(
        hwnd,
        DWMWA_WINDOW_CORNER_PREFERENCE,
        (&pref as *const _) as *const _,
        std::mem::size_of_val(&pref) as u32,
    )
    .is_err()
    {
        let rgn = CreateRoundRectRgn(0, 0, w + 1, h + 1, radius, radius);
        if !rgn.is_invalid() {
            let _ = SetWindowRgn(hwnd, Some(rgn), true);
        }
    }
}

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

const PICKER_BAR_TIMER: usize = 102;
const CONSENT_TIMER: usize = 103;
const DURATIONS: [(u64, &str); 3] = [(300, "5 phút"), (1800, "30 phút"), (0, "Không giới hạn")];

fn pt_in(rc: &RECT, x: i32, y: i32) -> bool {
    x >= rc.left && x < rc.right && y >= rc.top && y < rc.bottom
}

unsafe fn draw_str(
    hdc: windows::Win32::Graphics::Gdi::HDC,
    font: HFONT,
    color: COLORREF,
    rc: &RECT,
    text: &str,
    center: bool,
) {
    let prev = (!font.is_invalid()).then(|| SelectObject(hdc, font.into()));
    SetBkMode(hdc, TRANSPARENT);
    SetTextColor(hdc, color);
    let mut buf: Vec<u16> = text.encode_utf16().collect();
    let mut box_rc = *rc;
    let fmt = if center {
        DT_CENTER | DT_VCENTER | DT_SINGLELINE
    } else {
        DT_VCENTER | DT_SINGLELINE
    };
    let _ = DrawTextW(hdc, &mut buf, &mut box_rc, fmt);
    if let Some(old) = prev {
        let _ = SelectObject(hdc, old);
    }
}

struct PickerBarState {
    owner: HWND,
    dpi: i32,
    enabled: bool,
    duration: u64,
    hover_zone: i32, // -1 none, 0 toggle, 1..=3 duration pills
    font_main: HFONT,
    font_small: HFONT,
}

impl PickerBarState {
    fn sc(&self, px: i32) -> i32 {
        (px * self.dpi + 48) / 96
    }

    fn pill_rects(&self, w: i32, h: i32) -> [RECT; 3] {
        let pad_r = self.sc(12);
        let pill_h = self.sc(26);
        let top = (h - pill_h) / 2;
        let bottom = top + pill_h;
        let w2 = self.sc(96);
        let w1 = self.sc(60);
        let w0 = self.sc(54);
        let gap = self.sc(5);
        let r2 = RECT {
            left: w - pad_r - w2,
            top,
            right: w - pad_r,
            bottom,
        };
        let r1 = RECT {
            left: r2.left - gap - w1,
            top,
            right: r2.left - gap,
            bottom,
        };
        let r0 = RECT {
            left: r1.left - gap - w0,
            top,
            right: r1.left - gap,
            bottom,
        };
        [r0, r1, r2]
    }
}

unsafe extern "system" fn picker_bar_proc(
    bar: HWND,
    msg: u32,
    wp: WPARAM,
    lp: LPARAM,
    id: usize,
    data: usize,
) -> LRESULT {
    let st = &mut *(data as *mut PickerBarState);
    match msg {
        WM_ERASEBKGND => return LRESULT(1),
        WM_SETCURSOR => {
            if let Ok(cur) = LoadCursorW(None, IDC_HAND) {
                SetCursor(Some(cur));
                return LRESULT(1);
            }
        }
        WM_PAINT => {
            let mut ps = PAINTSTRUCT::default();
            let hdc = BeginPaint(bar, &mut ps);
            if !hdc.is_invalid() {
                let mut rc = RECT::default();
                let _ = GetClientRect(bar, &mut rc);
                let bg = if st.enabled {
                    rgb(13, 28, 34)
                } else {
                    rgb(22, 27, 36)
                };
                fill_color(hdc, &rc, bg);
                let border = if st.enabled {
                    rgb(16, 185, 129)
                } else if st.hover_zone == 0 {
                    rgb(75, 98, 128)
                } else {
                    rgb(52, 66, 86)
                };
                stroke_rect(hdc, &rc, border, 1);

                // Modern switch track + thumb on the left
                let sw_w = st.sc(36);
                let sw_h = st.sc(20);
                let sw_x = st.sc(14);
                let sw_y = (rc.bottom - sw_h) / 2;
                let sw_rc = RECT {
                    left: sw_x,
                    top: sw_y,
                    right: sw_x + sw_w,
                    bottom: sw_y + sw_h,
                };
                fill_color(
                    hdc,
                    &sw_rc,
                    if st.enabled {
                        rgb(16, 185, 129)
                    } else {
                        rgb(55, 68, 87)
                    },
                );
                let pad = st.sc(3);
                let knob = sw_h - pad * 2;
                let kx = if st.enabled {
                    sw_rc.right - pad - knob
                } else {
                    sw_rc.left + pad
                };
                fill_color(
                    hdc,
                    &RECT {
                        left: kx,
                        top: sw_y + pad,
                        right: kx + knob,
                        bottom: sw_y + pad + knob,
                    },
                    rgb(248, 250, 252),
                );

                let pills = st.pill_rects(rc.right, rc.bottom);
                let text_rc = RECT {
                    left: sw_rc.right + st.sc(10),
                    top: 0,
                    right: (pills[0].left - st.sc(8)).max(sw_rc.right + st.sc(40)),
                    bottom: rc.bottom,
                };
                let label = if st.enabled {
                    "Đã bật điều khiển chuột & bàn phím từ xa"
                } else {
                    "Cấp quyền điều khiển chuột & bàn phím luôn"
                };
                let label_color = if st.enabled {
                    rgb(96, 244, 209)
                } else {
                    rgb(232, 240, 248)
                };
                draw_str(hdc, st.font_main, label_color, &text_rc, label, false);

                for (idx, ((secs, title), prc)) in DURATIONS.iter().zip(pills.iter()).enumerate() {
                    let selected = st.enabled && st.duration == *secs;
                    let hovered = st.hover_zone == (idx as i32 + 1);
                    let p_bg = if selected {
                        rgb(16, 72, 60)
                    } else if hovered {
                        rgb(38, 52, 72)
                    } else {
                        rgb(28, 37, 50)
                    };
                    let p_bd = if selected {
                        rgb(16, 185, 129)
                    } else {
                        rgb(60, 76, 98)
                    };
                    let p_fg = if selected {
                        rgb(96, 244, 209)
                    } else {
                        rgb(186, 201, 218)
                    };
                    fill_color(hdc, prc, p_bg);
                    stroke_rect(hdc, prc, p_bd, 1);
                    draw_str(hdc, st.font_small, p_fg, prc, title, true);
                }
                let _ = EndPaint(bar, &ps);
            }
            return LRESULT(0);
        }
        WM_TIMER if wp.0 == PICKER_BAR_TIMER => {
            let mut pt = POINT::default();
            let mut wrc = RECT::default();
            if GetCursorPos(&mut pt).is_ok() && GetWindowRect(bar, &mut wrc).is_ok() {
                let mut zone = -1;
                if pt_in(&wrc, pt.x, pt.y) {
                    let lx = pt.x - wrc.left;
                    let ly = pt.y - wrc.top;
                    let pills = st.pill_rects(wrc.right - wrc.left, wrc.bottom - wrc.top);
                    zone = 0;
                    for (i, prc) in pills.iter().enumerate() {
                        if pt_in(prc, lx, ly) {
                            zone = i as i32 + 1;
                            break;
                        }
                    }
                }
                if zone != st.hover_zone {
                    st.hover_zone = zone;
                    let _ = InvalidateRect(Some(bar), None, false);
                }
            }
            return LRESULT(0);
        }
        WM_LBUTTONDOWN => {
            let lx = (lp.0 & 0xffff) as i16 as i32;
            let ly = ((lp.0 >> 16) & 0xffff) as i16 as i32;
            let mut rc = RECT::default();
            let _ = GetClientRect(bar, &mut rc);
            let pills = st.pill_rects(rc.right, rc.bottom);
            let mut hit_pill = None;
            for (i, prc) in pills.iter().enumerate() {
                if pt_in(prc, lx, ly) {
                    hit_pill = Some(DURATIONS[i].0);
                    break;
                }
            }
            if let Some(dur) = hit_pill {
                st.duration = dur;
                st.enabled = true;
            } else {
                st.enabled = !st.enabled;
            }
            let _ = PostMessageW(
                Some(st.owner),
                PICKER_TOGGLE,
                WPARAM(usize::from(st.enabled)),
                LPARAM(st.duration as isize),
            );
            let _ = InvalidateRect(Some(bar), None, false);
            return LRESULT(0);
        }
        WM_NCDESTROY => {
            let _ = KillTimer(Some(bar), PICKER_BAR_TIMER);
            let _ = RemoveWindowSubclass(bar, Some(picker_bar_proc), id);
            if !st.font_main.is_invalid() {
                let _ = DeleteObject(st.font_main.into());
            }
            if !st.font_small.is_invalid() {
                let _ = DeleteObject(st.font_small.into());
            }
            drop(Box::from_raw(data as *mut PickerBarState));
            return LRESULT(0);
        }
        _ => {}
    }
    DefSubclassProc(bar, msg, wp, lp)
}

#[allow(clippy::too_many_arguments)]
unsafe fn create_picker_bar(
    owner: HWND,
    x: i32,
    y: i32,
    w: i32,
    h: i32,
    dpi: i32,
    enabled: bool,
    duration: u64,
) -> Result<HWND> {
    let bar = CreateWindowExW(
        WS_EX_TOPMOST | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
        w!("STATIC"),
        w!("Tether · Quyền điều khiển"),
        WS_POPUP | WS_VISIBLE | WINDOW_STYLE(0x0100),
        x,
        y,
        w,
        h,
        None,
        None,
        None,
        None,
    )?;
    let norm_dur = match duration {
        0 | 300 | 1800 => duration,
        _ => 0,
    };
    let font_main = make_ui_font((13 * dpi + 48) / 96, 600);
    let font_small = make_ui_font((11 * dpi + 48) / 96, 600);
    let state = Box::into_raw(Box::new(PickerBarState {
        owner,
        dpi,
        enabled,
        duration: norm_dur,
        hover_zone: -1,
        font_main,
        font_small,
    }));
    if !SetWindowSubclass(bar, Some(picker_bar_proc), 2, state as usize).as_bool() {
        if !font_main.is_invalid() {
            let _ = DeleteObject(font_main.into());
        }
        if !font_small.is_invalid() {
            let _ = DeleteObject(font_small.into());
        }
        drop(Box::from_raw(state));
        let _ = DestroyWindow(bar);
        return Err(windows::Win32::Foundation::E_FAIL.into());
    }
    round_popup_corners(bar, w, h, 12);
    let _ = SetTimer(Some(bar), PICKER_BAR_TIMER, 80, None);
    let _ = InvalidateRect(Some(bar), None, false);
    Ok(bar)
}

struct ConsentCardState {
    owner: HWND,
    dpi: i32,
    peer_name: String,
    sas: String,
    mon: MonitorRect,
    duration: u64,
    created: Instant,
    hover_id: i32, // 0 none, 1..=3 duration pills, 10 decline, 11 accept
    last_rem: u64,
    font_title: HFONT,
    font_peer: HFONT,
    font_body: HFONT,
    font_btn: HFONT,
}

impl ConsentCardState {
    fn sc(&self, px: i32) -> i32 {
        (px * self.dpi + 48) / 96
    }

    fn remaining(&self) -> u64 {
        30u64.saturating_sub(self.created.elapsed().as_secs())
    }

    fn pill_rects(&self, w: i32) -> [RECT; 3] {
        let top = self.sc(128);
        let bottom = self.sc(156);
        let x0 = self.sc(98);
        let gap = self.sc(6);
        let w0 = self.sc(74);
        let w1 = self.sc(80);
        let r0 = RECT {
            left: x0,
            top,
            right: x0 + w0,
            bottom,
        };
        let r1 = RECT {
            left: r0.right + gap,
            top,
            right: r0.right + gap + w1,
            bottom,
        };
        let r2 = RECT {
            left: r1.right + gap,
            top,
            right: w - self.sc(20),
            bottom,
        };
        [r0, r1, r2]
    }

    fn button_rects(&self, w: i32, h: i32) -> (RECT, RECT) {
        let pad = self.sc(20);
        let btn_h = self.sc(38);
        let bottom = h - self.sc(16);
        let top = bottom - btn_h;
        let accept_w = self.sc(184);
        let decline_w = self.sc(118);
        let gap = self.sc(10);
        let accept = RECT {
            left: w - pad - accept_w,
            top,
            right: w - pad,
            bottom,
        };
        let decline = RECT {
            left: accept.left - gap - decline_w,
            top,
            right: accept.left - gap,
            bottom,
        };
        (decline, accept)
    }
}

unsafe extern "system" fn consent_card_proc(
    card: HWND,
    msg: u32,
    wp: WPARAM,
    lp: LPARAM,
    id: usize,
    data: usize,
) -> LRESULT {
    let st = &mut *(data as *mut ConsentCardState);
    match msg {
        WM_ERASEBKGND => return LRESULT(1),
        WM_SETCURSOR => {
            if st.hover_id > 0 {
                if let Ok(cur) = LoadCursorW(None, IDC_HAND) {
                    SetCursor(Some(cur));
                    return LRESULT(1);
                }
            }
        }
        WM_KEYDOWN => {
            if wp.0 == VK_ESCAPE.0 as usize {
                let _ = PostMessageW(Some(st.owner), CONSENT_DECLINE, WPARAM(0), LPARAM(0));
                return LRESULT(0);
            }
            if wp.0 == VK_RETURN.0 as usize {
                let _ = PostMessageW(
                    Some(st.owner),
                    CONSENT_ACCEPT,
                    WPARAM(st.duration as usize),
                    LPARAM(0),
                );
                return LRESULT(0);
            }
        }
        WM_PAINT => {
            let mut ps = PAINTSTRUCT::default();
            let hdc = BeginPaint(card, &mut ps);
            if !hdc.is_invalid() {
                let mut rc = RECT::default();
                let _ = GetClientRect(card, &mut rc);
                fill_color(hdc, &rc, rgb(11, 19, 32));
                stroke_rect(hdc, &rc, rgb(32, 66, 68), 1);

                // Top 3px Tether emerald accent glow strip
                fill_color(
                    hdc,
                    &RECT {
                        left: 1,
                        top: 1,
                        right: rc.right - 1,
                        bottom: st.sc(4),
                    },
                    rgb(16, 185, 129),
                );

                // Header
                let pad = st.sc(20);
                let dot_sz = st.sc(9);
                let dot_y = st.sc(22);
                fill_color(
                    hdc,
                    &RECT {
                        left: pad,
                        top: dot_y,
                        right: pad + dot_sz,
                        bottom: dot_y + dot_sz,
                    },
                    rgb(16, 185, 129),
                );
                draw_str(
                    hdc,
                    st.font_title,
                    rgb(244, 248, 252),
                    &RECT {
                        left: pad + dot_sz + st.sc(9),
                        top: st.sc(12),
                        right: rc.right - pad,
                        bottom: st.sc(42),
                    },
                    "Tether · Yêu cầu điều khiển từ xa",
                    false,
                );

                // Peer + SAS + Monitor info card
                let info_rc = RECT {
                    left: pad,
                    top: st.sc(48),
                    right: rc.right - pad,
                    bottom: st.sc(116),
                };
                fill_color(hdc, &info_rc, rgb(17, 29, 46));
                stroke_rect(hdc, &info_rc, rgb(34, 54, 79), 1);

                let peer_line = format!("{}   ·   Mã bảo mật SAS {}", st.peer_name, st.sas);
                draw_str(
                    hdc,
                    st.font_peer,
                    rgb(96, 244, 209),
                    &RECT {
                        left: info_rc.left + st.sc(12),
                        top: info_rc.top + st.sc(8),
                        right: info_rc.right - st.sc(12),
                        bottom: info_rc.top + st.sc(36),
                    },
                    &peer_line,
                    false,
                );
                let mon_line = format!(
                    "Màn hình #{} ({}×{})  ·  Ctrl + Alt + F9 để ngắt tức thì",
                    st.mon.index + 1,
                    st.mon.width,
                    st.mon.height
                );
                draw_str(
                    hdc,
                    st.font_body,
                    rgb(154, 173, 196),
                    &RECT {
                        left: info_rc.left + st.sc(12),
                        top: info_rc.top + st.sc(36),
                        right: info_rc.right - st.sc(12),
                        bottom: info_rc.bottom - st.sc(6),
                    },
                    &mon_line,
                    false,
                );

                // Duration selector row
                draw_str(
                    hdc,
                    st.font_body,
                    rgb(154, 173, 196),
                    &RECT {
                        left: pad,
                        top: st.sc(128),
                        right: st.sc(96),
                        bottom: st.sc(156),
                    },
                    "Thời lượng:",
                    false,
                );
                let pills = st.pill_rects(rc.right);
                for (i, ((secs, label), prc)) in DURATIONS.iter().zip(pills.iter()).enumerate() {
                    let sel = st.duration == *secs;
                    let hov = st.hover_id == (i as i32 + 1);
                    let bg = if sel {
                        rgb(16, 68, 58)
                    } else if hov {
                        rgb(32, 48, 69)
                    } else {
                        rgb(20, 32, 48)
                    };
                    let bd = if sel {
                        rgb(16, 185, 129)
                    } else {
                        rgb(48, 68, 94)
                    };
                    let fg = if sel {
                        rgb(96, 244, 209)
                    } else {
                        rgb(203, 213, 225)
                    };
                    fill_color(hdc, prc, bg);
                    stroke_rect(hdc, prc, bd, 1);
                    draw_str(hdc, st.font_body, fg, prc, label, true);
                }

                // Bottom action buttons
                let (dec_rc, acc_rc) = st.button_rects(rc.right, rc.bottom);
                fill_color(
                    hdc,
                    &dec_rc,
                    if st.hover_id == 10 {
                        rgb(36, 53, 78)
                    } else {
                        rgb(23, 36, 54)
                    },
                );
                stroke_rect(hdc, &dec_rc, rgb(52, 73, 102), 1);
                draw_str(
                    hdc,
                    st.font_btn,
                    rgb(226, 232, 240),
                    &dec_rc,
                    "Từ chối (Esc)",
                    true,
                );

                fill_color(
                    hdc,
                    &acc_rc,
                    if st.hover_id == 11 {
                        rgb(52, 211, 153)
                    } else {
                        rgb(16, 185, 129)
                    },
                );
                let accept_label = format!("✓  Cho phép ({}s)", st.remaining());
                draw_str(
                    hdc,
                    st.font_btn,
                    rgb(3, 22, 16),
                    &acc_rc,
                    &accept_label,
                    true,
                );

                let _ = EndPaint(card, &ps);
            }
            return LRESULT(0);
        }
        WM_TIMER if wp.0 == CONSENT_TIMER => {
            let rem = st.remaining();
            if rem == 0 {
                let _ = PostMessageW(Some(st.owner), CONSENT_DECLINE, WPARAM(1), LPARAM(0));
                return LRESULT(0);
            }
            let mut dirty = rem != st.last_rem;
            st.last_rem = rem;

            let mut pt = POINT::default();
            let mut wrc = RECT::default();
            if GetCursorPos(&mut pt).is_ok() && GetWindowRect(card, &mut wrc).is_ok() {
                let mut hit = 0;
                if pt_in(&wrc, pt.x, pt.y) {
                    let lx = pt.x - wrc.left;
                    let ly = pt.y - wrc.top;
                    let w = wrc.right - wrc.left;
                    let h = wrc.bottom - wrc.top;
                    let (dec_rc, acc_rc) = st.button_rects(w, h);
                    if pt_in(&dec_rc, lx, ly) {
                        hit = 10;
                    } else if pt_in(&acc_rc, lx, ly) {
                        hit = 11;
                    } else {
                        for (i, prc) in st.pill_rects(w).iter().enumerate() {
                            if pt_in(prc, lx, ly) {
                                hit = i as i32 + 1;
                                break;
                            }
                        }
                    }
                }
                if hit != st.hover_id {
                    st.hover_id = hit;
                    dirty = true;
                }
            }
            if dirty {
                let _ = InvalidateRect(Some(card), None, false);
            }
            return LRESULT(0);
        }
        WM_LBUTTONDOWN => {
            let lx = (lp.0 & 0xffff) as i16 as i32;
            let ly = ((lp.0 >> 16) & 0xffff) as i16 as i32;
            let mut rc = RECT::default();
            let _ = GetClientRect(card, &mut rc);
            let (dec_rc, acc_rc) = st.button_rects(rc.right, rc.bottom);
            if pt_in(&dec_rc, lx, ly) {
                let _ = PostMessageW(Some(st.owner), CONSENT_DECLINE, WPARAM(0), LPARAM(0));
                return LRESULT(0);
            }
            if pt_in(&acc_rc, lx, ly) {
                let _ = PostMessageW(
                    Some(st.owner),
                    CONSENT_ACCEPT,
                    WPARAM(st.duration as usize),
                    LPARAM(0),
                );
                return LRESULT(0);
            }
            for (i, prc) in st.pill_rects(rc.right).iter().enumerate() {
                if pt_in(prc, lx, ly) {
                    st.duration = DURATIONS[i].0;
                    let _ = InvalidateRect(Some(card), None, false);
                    break;
                }
            }
            return LRESULT(0);
        }
        WM_CLOSE => {
            let _ = PostMessageW(Some(st.owner), CONSENT_DECLINE, WPARAM(0), LPARAM(0));
            return LRESULT(0);
        }
        WM_NCDESTROY => {
            let _ = KillTimer(Some(card), CONSENT_TIMER);
            let _ = RemoveWindowSubclass(card, Some(consent_card_proc), id);
            for f in [st.font_title, st.font_peer, st.font_body, st.font_btn] {
                if !f.is_invalid() {
                    let _ = DeleteObject(f.into());
                }
            }
            drop(Box::from_raw(data as *mut ConsentCardState));
            return LRESULT(0);
        }
        _ => {}
    }
    DefSubclassProc(card, msg, wp, lp)
}

unsafe fn create_consent_card(
    owner: HWND,
    peer_name: String,
    sas: String,
    mon: MonitorRect,
    duration_secs: u64,
    created: Instant,
) -> Result<HWND> {
    let dpi = GetDpiForWindow(owner).max(96) as i32;
    let w = (460 * dpi + 48) / 96;
    let h = (228 * dpi + 48) / 96;
    let x = mon.left + (mon.width - w).max(0) / 2;
    let y = mon.top + (mon.height - h).max(0) / 3;
    let card = CreateWindowExW(
        WS_EX_TOPMOST | WS_EX_APPWINDOW,
        w!("STATIC"),
        w!("Tether · Điều khiển từ xa"),
        WS_POPUP | WS_VISIBLE | WINDOW_STYLE(0x0100),
        x,
        y,
        w,
        h,
        None,
        None,
        None,
        None,
    )?;
    let norm_dur = match duration_secs {
        0 | 300 | 1800 => duration_secs,
        _ => 0,
    };
    let font_title = make_ui_font((15 * dpi + 48) / 96, 700);
    let font_peer = make_ui_font((14 * dpi + 48) / 96, 600);
    let font_body = make_ui_font((12 * dpi + 48) / 96, 500);
    let font_btn = make_ui_font((13 * dpi + 48) / 96, 700);
    let state = Box::into_raw(Box::new(ConsentCardState {
        owner,
        dpi,
        peer_name,
        sas,
        mon,
        duration: norm_dur,
        created,
        hover_id: 0,
        last_rem: 30,
        font_title,
        font_peer,
        font_body,
        font_btn,
    }));
    if !SetWindowSubclass(card, Some(consent_card_proc), 3, state as usize).as_bool() {
        for f in [font_title, font_peer, font_body, font_btn] {
            if !f.is_invalid() {
                let _ = DeleteObject(f.into());
            }
        }
        drop(Box::from_raw(state));
        let _ = DestroyWindow(card);
        return Err(windows::Win32::Foundation::E_FAIL.into());
    }
    round_popup_corners(card, w, h, 16);
    let _ = SetForegroundWindow(card);
    let _ = SetTimer(Some(card), CONSENT_TIMER, 120, None);
    let _ = InvalidateRect(Some(card), None, false);
    Ok(card)
}

#[derive(serde::Deserialize)]
#[serde(tag = "assist", rename_all = "lowercase", deny_unknown_fields)]
pub(super) enum Command {
    Check,
    PrepareShare,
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
    peer_name: String,
    sas: String,
    created: Instant,
    pulse: Instant,
    duration_secs: u64, // 0 = unlimited until revoked
    monitor: MonitorRect,
    rem_x: f64,
    rem_y: f64,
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
            "version": 150,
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
            Command::PrepareShare => {
                self.pre_approve.set(false);
                self.picker_state
                    .set(PickerWatch::WaitingOpen(Instant::now()));
                let _ = SetTimer(Some(self.icon.get().hWnd), WATCH_PICKER, 45, None);
            }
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
                let auto_approve =
                    want_unattended && cfg.enabled && !cfg.password_verifier.is_empty();
                let pre_approved = self.pre_approve.get();

                let now = Instant::now();
                if auto_approve || pre_approved {
                    let eff_dur = if auto_approve {
                        cfg.duration_secs
                    } else {
                        duration_secs
                    };
                    self.assist.replace(Some(Session {
                        token: token.clone(),
                        prompt: String::new(),
                        peer_name: String::new(),
                        sas: String::new(),
                        created: now,
                        pulse: now,
                        duration_secs: eff_dur,
                        monitor: mon,
                        rem_x: 0.0,
                        rem_y: 0.0,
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
                    "Cho «{name}» (SAS {sas}) điều khiển màn hình #{} ({}×{}) trong {dur_text}?",
                    mon.index + 1,
                    mon.width,
                    mon.height
                );
                self.assist.replace(Some(Session {
                    token,
                    prompt,
                    peer_name: if name.is_empty() {
                        "Thiết bị trong phòng".into()
                    } else {
                        name
                    },
                    sas,
                    created: now,
                    pulse: now,
                    duration_secs,
                    monitor: mon,
                    rem_x: 0.0,
                    rem_y: 0.0,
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
                let mut cursor_echo: Option<(f64, f64)> = None;
                let raw_opt = if matches!(
                    action.as_str(),
                    "rel" | "relclick" | "relright" | "reldown" | "relup"
                ) {
                    let mut pt = POINT::default();
                    let _ = GetCursorPos(&mut pt);
                    let mut guard = self.assist.borrow_mut();
                    let Some(s) = guard.as_mut().filter(|s| s.accepts(&token, Instant::now()))
                    else {
                        return;
                    };
                    let res = build_relative_mouse(
                        &action,
                        x,
                        y,
                        button,
                        pt.x,
                        pt.y,
                        &mut s.rem_x,
                        &mut s.rem_y,
                        &mon,
                        vdesk,
                    );
                    if let Some((_, nx, ny)) = &res {
                        cursor_echo = Some((*nx, *ny));
                    }
                    res.map(|(ev, _, _)| ev)
                } else {
                    build_raw_inputs(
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
                    )
                };
                let Some(raw_events) = raw_opt else {
                    return;
                };
                let sent_via_svc = crate::service::try_send_inputs(&raw_events).is_ok();
                if !sent_via_svc {
                    let win_events: Vec<INPUT> =
                        raw_events.iter().map(RawInputEvent::to_win32).collect();
                    let _ = SendInput(&win_events, std::mem::size_of::<INPUT>() as i32);
                }
                if let Some((cx, cy)) = cursor_echo {
                    self.notify_json(serde_json::json!({
                        "type": "assist-cursor",
                        "x": cx,
                        "y": cy,
                    }));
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
        self.close_consent_card();
        let details = self
            .assist
            .borrow()
            .as_ref()
            .filter(|s| s.banner.is_none() && !s.prompt.is_empty())
            .map(|s| {
                (
                    s.peer_name.clone(),
                    s.sas.clone(),
                    s.monitor.clone(),
                    s.duration_secs,
                    s.created,
                )
            });
        let Some((peer_name, sas, mon, duration_secs, created)) = details else {
            return;
        };
        if !self.attending() {
            self.revoke();
            return;
        }
        if let Some(session) = self.assist.borrow_mut().as_mut() {
            session.prompt.clear();
        }
        let hwnd = self.icon.get().hWnd;
        match create_consent_card(hwnd, peer_name, sas, mon, duration_secs, created) {
            Ok(card) => self.consent_card.set(Some(card)),
            Err(_) => self.revoke(),
        }
    }

    pub(super) unsafe fn finish_consent(&self, accepted: bool, duration_secs: u64, timed_out: bool) {
        self.close_consent_card();
        let token = self
            .assist
            .borrow()
            .as_ref()
            .filter(|s| s.banner.is_none())
            .map(|s| s.token.clone());
        let Some(token) = token else {
            return;
        };
        let valid_now = self
            .assist
            .borrow()
            .as_ref()
            .is_some_and(|s| s.valid(Instant::now()));
        let reason = if timed_out || !valid_now {
            Some("timeout")
        } else if !self.attending() {
            Some("unavailable")
        } else if !accepted {
            Some("declined")
        } else {
            None
        };
        if let Some(reason) = reason {
            self.assist.take();
            self.reject_request(&token, reason);
            return;
        }
        let norm_dur = match duration_secs {
            0 | 300 | 1800 => duration_secs,
            _ => self.assist_duration.get(),
        };
        self.assist_duration.set(norm_dur);
        if let Some(s) = self.assist.borrow_mut().as_mut() {
            s.duration_secs = norm_dur;
        }
        self.activate_grant(&token);
    }

    unsafe fn close_consent_card(&self) {
        if let Some(card) = self.consent_card.take() {
            let _ = DestroyWindow(card);
        }
    }

    unsafe fn close_picker_bar(&self) {
        if let Some(bar) = self.picker_bar.take() {
            let _ = DestroyWindow(bar);
        }
    }

    pub(super) unsafe fn apply_picker_toggle(&self, enabled: bool, duration_secs: u64) {
        let norm = match duration_secs {
            0 | 300 | 1800 => duration_secs,
            _ => 0,
        };
        self.pre_approve.set(enabled);
        self.assist_duration.set(norm);
    }

    pub(super) unsafe fn sync_picker_bar(&self) {
        let hwnd = self.icon.get().hWnd;
        let picker_rc = self.find_webview_picker_rect();
        if let Some(rc) = picker_rc {
            self.picker_state.set(PickerWatch::Attached);
            let dpi = GetDpiForWindow(hwnd).max(96) as i32;
            let bar_h = (50 * dpi + 48) / 96;
            let gap = (6 * dpi + 48) / 96;
            let w = (rc.right - rc.left).max(360);
            let sh = GetSystemMetrics(SM_CYSCREEN);
            let y = if rc.bottom + gap + bar_h <= sh - 8 {
                rc.bottom + gap
            } else {
                (rc.top - gap - bar_h).max(4)
            };
            if let Some(bar) = self.picker_bar.get() {
                if IsWindowVisible(bar).as_bool() {
                    let _ = SetWindowPos(
                        bar,
                        Some(HWND_TOPMOST),
                        rc.left,
                        y,
                        w,
                        bar_h,
                        SWP_NOACTIVATE,
                    );
                    round_popup_corners(bar, w, bar_h, 12);
                    return;
                }
                self.close_picker_bar();
            }
            if let Ok(bar) = create_picker_bar(
                hwnd,
                rc.left,
                y,
                w,
                bar_h,
                dpi,
                self.pre_approve.get(),
                self.assist_duration.get(),
            ) {
                self.picker_bar.set(Some(bar));
            }
            return;
        }

        // Picker dialog is not currently visible
        self.close_picker_bar();
        match self.picker_state.get() {
            PickerWatch::WaitingOpen(t) => {
                if self.status.get().sharing || t.elapsed() > Duration::from_secs(15) {
                    self.picker_state.set(PickerWatch::Idle);
                    let _ = KillTimer(Some(hwnd), WATCH_PICKER);
                }
            }
            PickerWatch::Attached => {
                self.picker_state
                    .set(PickerWatch::WaitingShareStart(Instant::now()));
            }
            PickerWatch::WaitingShareStart(t) => {
                if self.status.get().sharing {
                    self.picker_state.set(PickerWatch::Idle);
                    let _ = KillTimer(Some(hwnd), WATCH_PICKER);
                    self.report_support();
                } else if t.elapsed() > Duration::from_millis(2000) {
                    self.pre_approve.set(false);
                    self.picker_state.set(PickerWatch::Idle);
                    let _ = KillTimer(Some(hwnd), WATCH_PICKER);
                }
            }
            PickerWatch::Idle => {
                let _ = KillTimer(Some(hwnd), WATCH_PICKER);
            }
        }
    }

    unsafe fn find_webview_picker_rect(&self) -> Option<RECT> {
        let ctrl = self.controller.borrow().as_ref().cloned()?;
        let view = ctrl.CoreWebView2().ok()?;
        let mut pid: u32 = 0;
        if view.BrowserProcessId(&mut pid).is_err() || pid == 0 {
            return None;
        }
        struct Search {
            pid: u32,
            found: Option<RECT>,
        }
        unsafe extern "system" fn visit(hwnd: HWND, lp: LPARAM) -> windows::core::BOOL {
            if !IsWindowVisible(hwnd).as_bool() {
                return true.into();
            }
            let s = &mut *(lp.0 as *mut Search);
            let mut win_pid: u32 = 0;
            let _ = GetWindowThreadProcessId(hwnd, Some(&mut win_pid));
            if win_pid != s.pid {
                return true.into();
            }
            let ex = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
            if (ex & WS_EX_TOOLWINDOW.0) != 0 {
                return true.into();
            }
            let mut rc = RECT::default();
            if GetWindowRect(hwnd, &mut rc).is_err() {
                return true.into();
            }
            let w = rc.right - rc.left;
            let h = rc.bottom - rc.top;
            if (360..=1150).contains(&w) && (240..=880).contains(&h) {
                let mut cls = [0u16; 64];
                let len = GetClassNameW(hwnd, &mut cls) as usize;
                if String::from_utf16_lossy(&cls[..len]).starts_with("Chrome_WidgetWin_") {
                    s.found = Some(rc);
                    return false.into();
                }
            }
            true.into()
        }
        let mut search = Search { pid, found: None };
        let _ = EnumWindows(Some(visit), LPARAM((&mut search as *mut Search) as isize));
        search.found
    }

    pub(super) unsafe fn check_control(&self) {
        if !self.visible_control_bar() || !self.sharing_monitor() {
            self.revoke();
        }
    }

    pub(super) unsafe fn revoke(&self) {
        self.close_consent_card();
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

#[allow(clippy::too_many_arguments)]
fn build_relative_mouse(
    action: &str,
    rx: Option<f64>,
    ry: Option<f64>,
    button: Option<u8>,
    cur_x: i32,
    cur_y: i32,
    rem_x: &mut f64,
    rem_y: &mut f64,
    mon: &MonitorRect,
    vdesk: VirtualDesktop,
) -> Option<(Vec<RawInputEvent>, f64, f64)> {
    let max_x = mon.left + mon.width.saturating_sub(1);
    let max_y = mon.top + mon.height.saturating_sub(1);
    let base_x = cur_x.clamp(mon.left, max_x);
    let base_y = cur_y.clamp(mon.top, max_y);
    let span_x = mon.width.saturating_sub(1).max(1) as f64;
    let span_y = mon.height.saturating_sub(1).max(1) as f64;

    let mut events = Vec::with_capacity(4);
    if action == "rel" {
        let dx_norm = rx?;
        let dy_norm = ry?;
        if !dx_norm.is_finite()
            || !dy_norm.is_finite()
            || !(-2.0..=2.0).contains(&dx_norm)
            || !(-2.0..=2.0).contains(&dy_norm)
        {
            return None;
        }
        let fx = dx_norm * span_x + *rem_x;
        let fy = dy_norm * span_y + *rem_y;
        let ix = fx.trunc();
        let iy = fy.trunc();
        *rem_x = fx - ix;
        *rem_y = fy - iy;
        let nx = (base_x as f64 + ix).clamp(mon.left as f64, max_x as f64);
        let ny = (base_y as f64 + iy).clamp(mon.top as f64, max_y as f64);
        let vx = ((nx - vdesk.left as f64) * 65535.0
            / (vdesk.width.saturating_sub(1).max(1) as f64))
            .round()
            .clamp(0.0, 65535.0) as i32;
        let vy = ((ny - vdesk.top as f64) * 65535.0
            / (vdesk.height.saturating_sub(1).max(1) as f64))
            .round()
            .clamp(0.0, 65535.0) as i32;
        events.push(raw_mouse(
            MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK | MOUSEEVENTF_MOVE,
            vx,
            vy,
            0,
        ));
        let norm_x = ((nx - mon.left as f64) / span_x).clamp(0.0, 1.0);
        let norm_y = ((ny - mon.top as f64) / span_y).clamp(0.0, 1.0);
        return Some((events, norm_x, norm_y));
    }

    // In-place click/drag without jumping the cursor unless it drifted onto another monitor
    if base_x != cur_x || base_y != cur_y {
        let vx = ((base_x as f64 - vdesk.left as f64) * 65535.0
            / (vdesk.width.saturating_sub(1).max(1) as f64))
            .round()
            .clamp(0.0, 65535.0) as i32;
        let vy = ((base_y as f64 - vdesk.top as f64) * 65535.0
            / (vdesk.height.saturating_sub(1).max(1) as f64))
            .round()
            .clamp(0.0, 65535.0) as i32;
        events.push(raw_mouse(
            MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK | MOUSEEVENTF_MOVE,
            vx,
            vy,
            0,
        ));
    }
    match action {
        "relclick" => {
            events.push(raw_mouse(MOUSEEVENTF_LEFTDOWN, 0, 0, 0));
            events.push(raw_mouse(MOUSEEVENTF_LEFTUP, 0, 0, 0));
        }
        "relright" => {
            events.push(raw_mouse(MOUSEEVENTF_RIGHTDOWN, 0, 0, 0));
            events.push(raw_mouse(MOUSEEVENTF_RIGHTUP, 0, 0, 0));
        }
        "reldown" => {
            let f = match button.unwrap_or(0) {
                1 => MOUSEEVENTF_MIDDLEDOWN,
                2 => MOUSEEVENTF_RIGHTDOWN,
                _ => MOUSEEVENTF_LEFTDOWN,
            };
            events.push(raw_mouse(f, 0, 0, 0));
        }
        "relup" => {
            let f = match button.unwrap_or(0) {
                1 => MOUSEEVENTF_MIDDLEUP,
                2 => MOUSEEVENTF_RIGHTUP,
                _ => MOUSEEVENTF_LEFTUP,
            };
            events.push(raw_mouse(f, 0, 0, 0));
        }
        _ => return None,
    }
    let norm_x = ((base_x - mon.left) as f64 / span_x).clamp(0.0, 1.0);
    let norm_y = ((base_y - mon.top) as f64 / span_y).clamp(0.0, 1.0);
    Some((events, norm_x, norm_y))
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
        "PrintScreen" => (VK_SNAPSHOT, true),
        "ScrollLock" => (VK_SCROLL, false),
        "Pause" => (VK_PAUSE, false),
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
            peer_name: String::new(),
            sas: String::new(),
            created: now,
            pulse: now,
            duration_secs: 300,
            monitor: primary_mon(),
            rem_x: 0.0,
            rem_y: 0.0,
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
        assert!(serde_json::from_str::<Command>(r#"{"assist":"prepareshare"}"#).is_ok());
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

        // Relative trackpad mouse preserves sub-pixel precision & clicks in-place without jumping
        let mut rx = 0.0;
        let mut ry = 0.0;
        let (m1, nx, ny) = build_relative_mouse(
            "rel",
            Some(0.1),
            Some(-0.05),
            None,
            2400,
            500,
            &mut rx,
            &mut ry,
            &right_mon,
            vd,
        )
        .unwrap();
        assert_eq!(m1.len(), 1);
        assert!(nx > 0.34 && nx < 0.36);
        assert!(ny > 0.40 && ny < 0.42);
        let (clk, _, _) = build_relative_mouse(
            "relclick",
            None,
            None,
            None,
            2400,
            500,
            &mut rx,
            &mut ry,
            &right_mon,
            vd,
        )
        .unwrap();
        assert_eq!(clk.len(), 2); // Pure LEFTDOWN + LEFTUP with zero cursor jump!
    }
}

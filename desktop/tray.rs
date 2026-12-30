//! The hidden top-level owner receives shell callbacks on the GPUI thread.
use super::background::Target;
use gpui::Window;
use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use std::{
    cell::{Cell, RefCell},
    collections::VecDeque,
    mem::size_of,
    ptr::{null, null_mut},
    rc::Rc,
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, POINT, WPARAM},
    System::LibraryLoader::GetModuleHandleW,
    UI::{Shell::*, WindowsAndMessaging::*},
};

const CALLBACK: u32 = WM_APP + 1;
const FOCUS: u32 = WM_APP + 2;
const NIN_KEYSELECT: u32 = NIN_SELECT | 1;
// GPUI 0.2.2's Windows frame request bypasses the dirty-frame optimization.
const GPUI_FORCE_FRAME: u32 = WM_USER + 5;
const BALLOON_LIMIT: Duration = Duration::from_secs(60);

pub enum Action {
    Show,
    Scan,
    ToggleChecks,
    Exit,
    Activate(Target),
    Refresh,
}

struct Owner {
    icon: HICON,
    id: Cell<u16>,
    attached: Cell<bool>,
    checks: Cell<bool>,
    busy: Cell<bool>,
    main: Cell<HWND>,
    taskbar_created: u32,
    in_flight: Cell<Option<Instant>>,
    target: RefCell<Option<Target>>,
    actions: RefCell<VecDeque<Action>>,
}

pub struct Tray {
    hwnd: HWND,
    owner: Rc<Owner>,
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(Some(0)).collect()
}

fn copy_text(buffer: &mut [u16], text: &str) {
    let mut offset = 0;
    for ch in text.chars().filter(|ch| !ch.is_control()) {
        let mut units = [0; 2];
        let units = ch.encode_utf16(&mut units);
        if offset + units.len() >= buffer.len() {
            break;
        }
        buffer[offset..offset + units.len()].copy_from_slice(units);
        offset += units.len();
    }
}

pub fn startup_error(error: &str) {
    unsafe {
        MessageBoxW(
            null_mut(),
            wide(error).as_ptr(),
            wide("LiUp").as_ptr(),
            MB_ICONERROR,
        );
    }
}

fn window_hwnd(window: &Window) -> Option<HWND> {
    match HasWindowHandle::window_handle(window).ok()?.as_raw() {
        RawWindowHandle::Win32(handle) => Some(handle.hwnd.get() as HWND),
        _ => None,
    }
}

pub fn visibility(window: &Window, visible: bool) -> bool {
    let Some(hwnd) = window_hwnd(window) else {
        return false;
    };
    unsafe {
        let mode = if !visible {
            SW_HIDE
        } else if IsIconic(hwnd) != 0 {
            SW_RESTORE
        } else {
            SW_SHOW
        };
        ShowWindowAsync(hwnd, mode) != 0
    }
}

pub fn redraw(window: &mut Window) {
    window.refresh();
    if let Some(hwnd) = window_hwnd(window) {
        // Request a full frame after GPUI releases its window borrow. An idle
        // or recently restored D3D window can retain a stale frame on WM_PAINT.
        unsafe {
            if IsWindowVisible(hwnd) != 0 {
                PostMessageW(hwnd, GPUI_FORCE_FRAME, 0, 0);
            }
        }
    }
}

impl Owner {
    fn data(&self, hwnd: HWND, id: u16) -> NOTIFYICONDATAW {
        NOTIFYICONDATAW {
            cbSize: size_of::<NOTIFYICONDATAW>() as u32,
            hWnd: hwnd,
            uID: u32::from(id),
            ..Default::default()
        }
    }

    fn add(&self, hwnd: HWND, id: u16) -> bool {
        let mut data = self.data(hwnd, id);
        data.uFlags = NIF_ICON | NIF_MESSAGE | NIF_TIP | NIF_SHOWTIP;
        data.hIcon = self.icon;
        data.uCallbackMessage = CALLBACK;
        copy_text(&mut data.szTip, "LiUp · 鲤跃");
        unsafe {
            if Shell_NotifyIconW(NIM_ADD, &data) == 0 {
                return false;
            }
            data.Anonymous.uVersion = NOTIFYICON_VERSION_4;
            if Shell_NotifyIconW(NIM_SETVERSION, &data) == 0 {
                Shell_NotifyIconW(NIM_DELETE, &data);
                return false;
            }
        }
        true
    }
}

impl Tray {
    pub fn new(checks: bool) -> Result<Self, String> {
        let class = wide("LiUp.Tray.Owner");
        let instance = unsafe { GetModuleHandleW(null()) };
        let owner = Rc::new(Owner {
            icon: unsafe { LoadIconW(instance, 1usize as _) },
            id: Cell::new(1),
            attached: Cell::new(false),
            checks: Cell::new(checks),
            busy: Cell::new(false),
            main: Cell::new(null_mut()),
            taskbar_created: unsafe { RegisterWindowMessageW(wide("TaskbarCreated").as_ptr()) },
            in_flight: Cell::new(None),
            target: RefCell::default(),
            actions: RefCell::default(),
        });
        let hwnd = unsafe {
            RegisterClassW(&WNDCLASSW {
                lpfnWndProc: Some(window_proc),
                hInstance: instance,
                lpszClassName: class.as_ptr(),
                ..Default::default()
            });
            CreateWindowExW(
                WS_EX_TOOLWINDOW,
                class.as_ptr(),
                wide("LiUp Tray").as_ptr(),
                WS_POPUP,
                0,
                0,
                0,
                0,
                null_mut(),
                null_mut(),
                instance,
                null(),
            )
        };
        if hwnd.is_null() {
            return Err("无法建立 Windows 托盘窗口".into());
        }
        unsafe {
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, Rc::as_ptr(&owner) as isize);
        }
        let tray = Self { hwnd, owner };
        if tray.owner.icon.is_null() || !tray.owner.add(hwnd, tray.owner.id.get()) {
            return Err("Windows 托盘暂不可用".into());
        }
        tray.owner.attached.set(true);
        Ok(tray)
    }

    pub fn available(&self) -> bool {
        self.owner.attached.get()
    }

    pub fn sync(&self, checks: bool, busy: bool) {
        self.owner.checks.set(checks);
        self.owner.busy.set(busy);
    }

    pub fn next_action(&self) -> Option<Action> {
        self.owner.actions.borrow_mut().pop_front()
    }

    pub fn focus(&self, window: &Window) {
        if let Some(hwnd) = window_hwnd(window) {
            self.owner.main.set(hwnd);
            unsafe { PostMessageW(self.hwnd, FOCUS, 0, 0) };
        }
    }

    pub fn ready(&self) -> bool {
        self.available()
            && self
                .owner
                .in_flight
                .get()
                .is_none_or(|since| since.elapsed() >= BALLOON_LIMIT)
    }

    pub fn notify(&self, target: &Target, name: &str) -> bool {
        let old_id = self.owner.id.get();
        let id = old_id.wrapping_add(1).max(1);
        // A late callback for an older balloon can never select the new target.
        if !self.owner.add(self.hwnd, id) {
            return false;
        }
        self.owner.id.set(id);
        self.owner.in_flight.set(None);
        self.owner.target.borrow_mut().take();
        let mut data = self.owner.data(self.hwnd, id);
        data.uFlags = NIF_INFO;
        // Explorer accepts the standard information notification while the
        // notification area keeps LiUp's application icon.
        data.dwInfoFlags = NIIF_INFO | NIIF_NOSOUND | NIIF_RESPECT_QUIET_TIME;
        copy_text(&mut data.szInfoTitle, "LiUp · 发现新版本");
        let message = if crate::release::own(target) {
            format!("LiUp {} · 打开主窗口查看更新命令，尚未下载", target.version)
        } else {
            format!("{name} · {} · {}", target.provider, target.version)
        };
        copy_text(&mut data.szInfo, &message);
        unsafe {
            Shell_NotifyIconW(NIM_DELETE, &self.owner.data(self.hwnd, old_id));
            if Shell_NotifyIconW(NIM_MODIFY, &data) == 0 {
                return false;
            }
        }
        self.owner.in_flight.set(Some(Instant::now()));
        *self.owner.target.borrow_mut() = Some(target.clone());
        true
    }
}

impl Drop for Tray {
    fn drop(&mut self) {
        unsafe {
            SetWindowLongPtrW(self.hwnd, GWLP_USERDATA, 0);
            Shell_NotifyIconW(NIM_DELETE, &self.owner.data(self.hwnd, self.owner.id.get()));
            DestroyWindow(self.hwnd);
        }
    }
}

unsafe extern "system" fn window_proc(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    unsafe {
        let pointer = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *const Owner;
        if pointer.is_null() {
            return DefWindowProcW(hwnd, message, wparam, lparam);
        }
        // Native menu tracking can pump messages. Keep the owner alive through reentry.
        Rc::increment_strong_count(pointer);
        let owner = Rc::from_raw(pointer);
        if message == FOCUS {
            SetForegroundWindow(owner.main.get());
            return 0;
        }
        if message != 0 && message == owner.taskbar_created {
            owner.in_flight.set(None);
            owner.attached.set(owner.add(hwnd, owner.id.get()));
            return 0;
        }
        if message != CALLBACK {
            return DefWindowProcW(hwnd, message, wparam, lparam);
        }
        let event = u32::from(lparam as u16);
        if (lparam >> 16) as u16 != owner.id.get() {
            if event == NIN_BALLOONUSERCLICK {
                owner.actions.borrow_mut().push_back(Action::Refresh);
            }
            return 0;
        }
        let action = match event {
            NIN_SELECT | NIN_KEYSELECT | WM_LBUTTONUP => Some(Action::Show),
            WM_CONTEXTMENU => {
                let mut point = POINT {
                    x: i32::from(wparam as i16),
                    y: i32::from((wparam >> 16) as i16),
                };
                if point.x == -1 && point.y == -1 {
                    GetCursorPos(&mut point);
                }
                menu(hwnd, &owner, point)
            }
            NIN_BALLOONUSERCLICK => {
                owner.in_flight.set(None);
                Some(
                    owner
                        .target
                        .borrow_mut()
                        .take()
                        .map_or(Action::Refresh, Action::Activate),
                )
            }
            NIN_BALLOONHIDE | NIN_BALLOONTIMEOUT => {
                owner.in_flight.set(None);
                None
            }
            _ => None,
        };
        if let Some(action) = action {
            owner.actions.borrow_mut().push_back(action);
        }
        0
    }
}

fn menu(hwnd: HWND, owner: &Owner, point: POINT) -> Option<Action> {
    unsafe {
        let menu = CreatePopupMenu();
        if menu.is_null() {
            return None;
        }
        let check_label = if owner.checks.get() {
            "暂停后台检查"
        } else {
            "恢复后台检查"
        };
        for (id, label, flags) in [
            (1, "显示主窗口", MF_STRING),
            (
                2,
                "立即检查",
                if owner.busy.get() {
                    MF_GRAYED
                } else {
                    MF_STRING
                },
            ),
            (3, check_label, MF_STRING),
            (4, "退出 LiUp", MF_STRING),
        ] {
            AppendMenuW(menu, flags, id, wide(label).as_ptr());
        }
        SetForegroundWindow(hwnd);
        let selected = TrackPopupMenu(
            menu,
            TPM_RETURNCMD | TPM_NONOTIFY | TPM_RIGHTBUTTON,
            point.x,
            point.y,
            0,
            hwnd,
            null(),
        );
        PostMessageW(hwnd, WM_NULL, 0, 0);
        DestroyMenu(menu);
        Shell_NotifyIconW(NIM_SETFOCUS, &owner.data(hwnd, owner.id.get()));
        match selected {
            1 => Some(Action::Show),
            2 => Some(Action::Scan),
            3 => Some(Action::ToggleChecks),
            4 => Some(Action::Exit),
            _ => None,
        }
    }
}

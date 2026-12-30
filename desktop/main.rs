#![cfg_attr(windows, windows_subsystem = "windows")]

#[cfg(windows)]
mod background;
#[cfg(windows)]
mod brand;
#[cfg(windows)]
mod model;
#[cfg(windows)]
mod release;
#[cfg(windows)]
mod tray;
#[cfg(windows)]
mod ui;
#[cfg(windows)]
mod worker;

#[cfg(windows)]
fn main() {
    use gpui::{prelude::*, *};
    use gpui_component::Root;
    let _lease = match liup_core::installation_lease(true) {
        Ok(lease) => lease,
        Err(error) => {
            tray::startup_error(&error.to_string());
            return;
        }
    };
    let profile = match background::Profile::open() {
        Ok(Some(profile)) => profile,
        Ok(None) => return,
        Err(error) => {
            tray::startup_error(&error);
            return;
        }
    };
    let installed = _lease.is_some();
    Application::new().run(move |cx| {
        gpui_component::init(cx);
        cx.on_window_closed(|cx| {
            if cx.windows().is_empty() {
                cx.quit();
            }
        })
        .detach();
        let bounds = Bounds::centered(None, size(px(1230.), px(780.)), cx);
        let options = WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(bounds)),
            window_min_size: Some(size(px(970.), px(560.))),
            titlebar: Some(TitlebarOptions {
                title: Some("LiUp · 鲤跃".into()),
                ..Default::default()
            }),
            ..Default::default()
        };
        cx.open_window(options, |window, cx| {
            let view = cx.new(|cx| ui::Desktop::new(profile, installed, window, cx));
            let handle = view.downgrade();
            window.on_window_should_close(cx, move |window, cx| {
                handle
                    .update(cx, |view, cx| view.close(window, cx))
                    .unwrap_or(true)
            });
            cx.new(|cx| Root::new(view, window, cx))
        })
        .expect("LiUp 无法打开窗口，请检查 Direct3D 11 驱动或使用 liup web");
        cx.activate(true);
    });
}

#[cfg(not(windows))]
fn main() {
    eprintln!("LiUp 桌面仅支持 Windows。");
    std::process::exit(1);
}

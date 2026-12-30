use super::{
    background::{INTERVALS, Profile, Settings, Target},
    model::{Filter, Phase, Session},
    release::{self, Discovery},
    tray::{self, Action, Tray},
    worker::{self, Job, Message},
};
use gpui::{prelude::*, *};
use gpui_component::input::{Input, InputEvent, InputState};
use liup_core::{Finding, Plan, UpdateAction, UpdateMode, UpdateRequest, UpdateStatus};
use std::{
    collections::VecDeque,
    env,
    path::PathBuf,
    time::{Duration, Instant},
};

include!(concat!(env!("OUT_DIR"), "/palette.rs"));

fn label(id: &str) -> &str {
    match id {
        "winget" => "WinGet",
        "scoop" => "Scoop",
        "npm" => "npm",
        "choco" => "Chocolatey",
        "native" => "脚本安装",
        "github" => "GitHub Releases",
        _ => id,
    }
}

fn describe(r: &UpdateRequest) -> String {
    let mode = if r.mode == UpdateMode::Latest {
        "执行时最新版，可能变化"
    } else {
        "锁定版本"
    };
    format!(
        "{} · {}\n{} · {}\n{} → {} · {}",
        r.name, r.provider, r.scope, r.id, r.expected_installed, r.expected_candidate, mode
    )
}
fn status(f: &Finding) -> (&'static str, u32) {
    if f.ignored {
        return ("已忽略", SUB);
    }
    match f.status {
        UpdateStatus::Current => ("已是当前", SUB),
        UpdateStatus::NotReported => ("未报告", SUB),
        UpdateStatus::Unknown => ("未知", WARN),
        UpdateStatus::UpdateAvailable => match f.update_action {
            Some(UpdateAction::Run { .. }) => ("可更新", SUCCESS),
            _ => ("仅检测", WARN),
        },
    }
}

fn row() -> Div {
    div().flex().items_center()
}
fn col() -> Div {
    div().flex().flex_col()
}
fn muted(text: impl Into<SharedString>) -> Div {
    div()
        .text_size(px(13.))
        .text_color(rgb(SUB))
        .child(text.into())
}
fn title(text: impl Into<SharedString>) -> Div {
    div()
        .font_weight(FontWeight::SEMIBOLD)
        .text_size(px(16.))
        .child(text.into())
}
fn tag(id: impl Into<ElementId>, text: impl Into<SharedString>, on: bool) -> Stateful<Div> {
    row()
        .id(id)
        .justify_center()
        .px_3()
        .h(px(34.))
        .rounded_md()
        .cursor_pointer()
        .flex_none()
        .bg(rgb(if on { INK } else { 0xffffff }))
        .text_color(rgb(if on { 0xffffff } else { INK }))
        .border_1()
        .border_color(rgb(if on { INK } else { CONTROL }))
        .hover(move |d| d.bg(rgb(if on { PRESSED } else { HOVER })))
        .child(text.into())
}

fn note(text: impl Into<SharedString>, alert: bool) -> Div {
    div()
        .p_3()
        .rounded_md()
        .text_size(px(13.))
        .line_height(px(21.))
        .bg(rgb(if alert { CAUTION } else { HOVER }))
        .text_color(rgb(if alert { WARN } else { INK }))
        .child(text.into())
}

fn field(key: &str, value: &str) -> Div {
    row()
        .items_start()
        .gap_2()
        .child(muted(key.to_owned()).w(px(63.)).flex_none())
        .child(div().min_w_0().flex_1().child(value.to_owned()))
}

#[derive(Clone, Copy, PartialEq)]
enum Panel {
    Detail,
    Activity,
    Diagnostics,
    Confirm,
    Preview,
    Background,
}

pub struct Desktop {
    brand: super::brand::Brand,
    session: Session,
    root: PathBuf,
    binary: PathBuf,
    input: Entity<InputState>,
    window: AnyWindowHandle,
    scroll: UniformListScrollHandle,
    panel: Panel,
    job_name: Option<String>,
    plan: Plan,
    hint: String,
    profile: Profile,
    tray: Option<Tray>,
    hidden: bool,
    next_check: Instant,
    release: Discovery,
    refresh_requested: bool,
    locate_after: Option<Target>,
    notices: VecDeque<(Target, String)>,
    next_notice: Instant,
    background_error: Option<String>,
}

impl Desktop {
    pub fn new(
        profile: Profile,
        installed: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let exe = env::current_exe().expect("desktop executable path");
        let packaged_plugins = exe.parent().unwrap().parent().unwrap();
        let root = env::var_os("LIUP_PLUGIN_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| packaged_plugins.to_owned());
        let binary = env::var_os("LIUP_BIN")
            .map(PathBuf::from)
            .unwrap_or_else(|| packaged_plugins.with_file_name("liup.exe"));
        let input =
            cx.new(|cx| InputState::new(window, cx).placeholder("搜索名称、版本或安装范围"));
        cx.subscribe(&input, |this, input, event: &InputEvent, cx| {
            if matches!(event, InputEvent::Change) {
                this.session.query = input.read(cx).value().trim().to_lowercase();
                this.refilter(cx);
            }
        })
        .detach();
        let mut background_error = profile.warning.clone();
        let tray = if profile.settings.resident {
            match Tray::new(profile.settings.checks) {
                Ok(tray) => Some(tray),
                Err(error) => {
                    background_error = Some(error);
                    None
                }
            }
        } else {
            None
        };
        let mut view = Self {
            session: Session::default(),
            brand: Default::default(),
            input,
            window: window.window_handle(),
            root,
            binary,
            scroll: UniformListScrollHandle::new(),
            panel: Panel::Detail,
            job_name: None,
            plan: Plan {
                items: vec![],
                retry_of: None,
            },
            hint: String::new(),
            profile,
            tray,
            hidden: false,
            next_check: Instant::now(),
            release: Discovery::installed(installed),
            refresh_requested: false,
            locate_after: None,
            notices: VecDeque::new(),
            next_notice: Instant::now(),
            background_error,
        };
        cx.spawn_in(window, async move |view, cx| {
            let timer = cx.background_executor().clone();
            loop {
                timer.timer(Duration::from_millis(200)).await;
                let Ok(alive) = cx
                    .update(|window, cx| view.update(cx, |this, cx| this.tick(window, cx)).is_ok())
                else {
                    break;
                };
                if !alive {
                    break;
                }
            }
        })
        .detach();
        view.launch(Job::Discover, cx);
        view
    }

    fn can_exit(&mut self, cx: &mut Context<Self>) -> bool {
        if self.job_name.is_some() {
            self.hint = "更新及复扫结束后可关闭窗口".into();
            cx.notify();
            return false;
        }
        true
    }

    pub fn close(&mut self, window: &mut Window, cx: &mut Context<Self>) -> bool {
        if !self.can_exit(cx) {
            return false;
        }
        if self.tray.as_ref().is_some_and(Tray::available) && tray::visibility(window, false) {
            self.hidden = true;
            return false;
        }
        true
    }

    fn show(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if tray::visibility(window, true) {
            self.refresh_requested |= std::mem::take(&mut self.hidden);
            if let Some(tray) = &self.tray {
                tray.focus(window);
            }
        }
        tray::redraw(window);
        cx.notify();
    }

    fn configure(&mut self, settings: Settings, cx: &mut Context<Self>) {
        let previous = self.profile.settings;
        let new_tray = if settings.resident && !self.tray.as_ref().is_some_and(Tray::available) {
            match Tray::new(settings.checks) {
                Ok(tray) => Some(tray),
                Err(error) => {
                    self.background_error = Some(error);
                    cx.notify();
                    return;
                }
            }
        } else {
            None
        };
        match self.profile.configure(settings) {
            Ok(()) => {
                self.background_error = self.profile.warning.clone();
                if !settings.resident {
                    self.tray = None;
                } else if new_tray.is_some() {
                    self.tray = new_tray;
                }
                if settings.resident && settings.checks && (!previous.resident || !previous.checks)
                {
                    self.next_check = Instant::now();
                } else if previous.minutes != settings.minutes {
                    self.next_check = Instant::now() + settings.interval();
                }
                if !settings.resident || !settings.checks || !settings.notifications {
                    self.notices.clear();
                }
                self.sync_tray();
            }
            Err(error) => self.background_error = Some(error),
        }
        cx.notify();
    }

    fn sync_tray(&self) {
        if let Some(tray) = &self.tray {
            tray.sync(self.profile.settings.checks, self.session.busy);
        }
    }

    fn tick(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.tray.as_ref().is_some_and(|tray| !tray.available()) {
            self.show(window, cx);
            self.tray = None;
            self.background_error = Some("Windows 托盘暂不可用，请在后台设置中重新启用".into());
        }
        while let Some(action) = self.tray.as_ref().and_then(Tray::next_action) {
            match action {
                Action::Show => self.show(window, cx),
                Action::Scan => {
                    if !self.session.busy {
                        self.refresh_requested = true;
                    }
                }
                Action::ToggleChecks => {
                    let mut settings = self.profile.settings;
                    settings.checks = !settings.checks;
                    self.configure(settings, cx);
                }
                Action::Exit => {
                    if self.can_exit(cx) {
                        window.remove_window();
                        return;
                    }
                    self.show(window, cx);
                }
                Action::Activate(target) => {
                    self.show(window, cx);
                    if !release::own(&target) {
                        self.locate_after = Some(target);
                    }
                    self.refresh_requested = true;
                }
                Action::Refresh => {
                    self.show(window, cx);
                    self.refresh_requested = true;
                }
            }
        }
        let settings = self.profile.settings;
        let enabled = self.tray.is_some() && settings.resident && settings.checks;
        if self.release.poll(enabled) {
            cx.notify();
        }
        if self.session.busy {
            return;
        }
        let due = enabled && Instant::now() >= self.next_check;
        if due {
            self.release.start();
        }
        if std::mem::take(&mut self.refresh_requested) || due {
            if self.locate_after.is_some() {
                self.input
                    .update(cx, |input, cx| input.set_value("", window, cx));
                self.session.query.clear();
            }
            self.launch(Job::Scan(None), cx);
            tray::redraw(window);
            return;
        }
        if enabled
            && settings.notifications
            && self.profile.notifications_readable
            && let Some(target) = self.release.next.as_ref()
            && self.release.attempted.as_ref() != Some(target)
            && !self.profile.sent.contains(target)
            && let Some(tray) = self.tray.as_ref().filter(|t| t.ready())
        {
            self.release.attempted = Some(target.clone());
            if tray.notify(target, "LiUp")
                && let Err(error) = self.profile.record(target.clone())
            {
                self.background_error = Some(error);
                cx.notify();
            }
        }
        if Instant::now() >= self.next_notice
            && let Some(tray) = self.tray.as_ref().filter(|tray| tray.ready())
            && let Some((target, name)) = self.notices.pop_front()
        {
            self.next_notice = Instant::now() + Duration::from_secs(2);
            let ignored = liup_core::is_ignored_version(
                &target.provider,
                &target.id,
                &target.scope,
                &target.version,
            );
            let submitted = match ignored {
                Ok(true) => return,
                Ok(false) if self.profile.sent.contains(&target) => return,
                Ok(false) if !tray.notify(&target, &name) => {
                    self.notices.push_front((target, name));
                    self.next_notice = Instant::now() + Duration::from_secs(30);
                    return;
                }
                Ok(false) => self.profile.record(target),
                Err(error) => Err(format!("无法确认忽略规则，已暂停本轮通知：{error}")),
            };
            if let Err(error) = submitted {
                self.notices.clear();
                self.background_error = Some(error);
                cx.notify();
            }
        }
    }

    fn locate(&mut self, target: Target) {
        self.panel = Panel::Detail;
        self.session.selected = None;
        self.session.active = None;
        self.session.filter = Filter::All;
        self.session.filter_rows();
        let row = self.session.rows.iter().position(|(id, index)| {
            let channel = &self.session.channels[id];
            *id == target.provider
                && channel.phase == Phase::Ready
                && target.matches(&channel.items[*index])
        });
        if let Some(row) = row {
            self.session.selected = Some((target.provider, target.id));
            self.scroll.scroll_to_item_strict(row, ScrollStrategy::Top);
            self.hint = "已定位通知中的更新".into();
        } else {
            self.hint = "通知中的版本当前已不可用 · 已刷新清单".into();
        }
    }

    fn collect_notices(&mut self, scope: Option<&str>) {
        let settings = self.profile.settings;
        if self.tray.is_none()
            || !settings.checks
            || !settings.notifications
            || !self.profile.notifications_readable
        {
            return;
        }
        self.notices.extend(
            self.session
                .channels
                .iter()
                .filter(|(id, channel)| {
                    channel.phase == Phase::Ready && scope.is_none_or(|scope| scope == *id)
                })
                .flat_map(|(id, channel)| {
                    channel.items.iter().filter_map(|finding| {
                        let target = Target::from_finding(id, finding)?;
                        (!self.profile.sent.contains(&target))
                            .then(|| (target, finding.installation.name.clone()))
                    })
                }),
        );
    }

    fn refilter(&mut self, cx: &mut Context<Self>) {
        self.session.filter_rows();
        self.session.clear_hidden_selection();
        self.scroll.scroll_to_item_strict(0, ScrollStrategy::Top);
        if self.panel == Panel::Confirm {
            self.panel = Panel::Detail;
        }
        self.hint.clear();
        cx.notify();
    }

    fn launch(&mut self, job: Job, cx: &mut Context<Self>) {
        let scope = match &job {
            Job::Scan(s) => s.clone(),
            Job::Discover => None,
            Job::Update(p) if p.items.len() == 1 => Some(p.items[0].provider.clone()),
            Job::Update(_) => None,
            Job::Ignore(r, _) => Some(r.provider.clone()),
        };
        if !self.session.begin(scope.clone()) {
            return;
        }
        self.notices.clear();
        self.sync_tray();
        self.hint.clear();
        self.plan = Plan {
            items: vec![],
            retry_of: None,
        };
        if let Job::Update(plan) = &job {
            self.job_name = Some(format!("正在处理 {} 项", plan.items.len()));
            self.panel = Panel::Activity;
        } else if matches!(self.panel, Panel::Confirm | Panel::Preview) {
            self.panel = Panel::Detail;
        }
        let discover = matches!(job, Job::Discover);
        let scan = matches!(job, Job::Scan(_));
        let activation = if scan && scope.is_none() {
            self.locate_after.take()
        } else {
            None
        };
        let generation = self.session.generation;
        let window = self.window;
        let rx = worker::start(self.root.clone(), job);
        cx.notify();
        cx.spawn(async move |view, cx| {
            let mut activation = activation;
            loop {
                let msg = rx.recv().await.unwrap_or_else(|_| {
                    Message::End(Err("后台任务中断 · 请重扫核实实际状态".into()))
                });
                let end = matches!(msg, Message::End(_));
                let updated = view
                    .update(cx, |this, cx| {
                        let s = &mut this.session;
                        if s.generation != generation || !s.busy {
                            return;
                        }
                        match msg {
                            Message::Catalog(ids, diagnostics) => {
                                s.diagnostics = diagnostics;
                                for id in ids {
                                    s.channels.entry(id).or_default();
                                }
                            }
                            Message::Phase(phase) => s.progress = phase,
                            Message::History(rows) => s.history = rows,
                            Message::Scan(event) => s.event(event),
                            Message::End(result) => {
                                let ok = result.is_ok();
                                s.end(result);
                                if discover && ok && !s.channels.is_empty() {
                                    s.progress = "尚未扫描 · 选择渠道后开始".into();
                                }
                                if this.job_name.take().is_some() {
                                    this.hint.clear();
                                }
                                if scan && scope.is_none() {
                                    this.next_check =
                                        Instant::now() + this.profile.settings.interval();
                                }
                            }
                        }
                        s.filter_rows();
                        if end {
                            s.clear_hidden_selection();
                            this.sync_tray();
                            if scan && this.session.error.is_none() {
                                this.collect_notices(scope.as_deref());
                            }
                            if let Some(target) = activation.take()
                                && this.locate_after.is_none()
                            {
                                this.locate(target);
                            }
                        }
                        cx.notify();
                    })
                    .is_ok();
                if end && updated {
                    let _ = window.update(cx, |_, window, _| tray::redraw(window));
                    if scan {
                        // A restored HWND may have received its first present
                        // before the compositor finished making it visible.
                        cx.background_executor()
                            .timer(Duration::from_millis(200))
                            .await;
                        let _ = window.update(cx, |_, window, _| tray::redraw(window));
                    }
                }
                if !updated || end {
                    break;
                }
            }
        })
        .detach();
    }

    fn rail(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let s = &self.session;
        let mut rail = col()
            .id("rail")
            .w(px(168.))
            .flex_none()
            .h_full()
            .overflow_y_scroll()
            .gap_1()
            .p_3()
            .border_r_1()
            .border_color(rgb(LINE))
            .bg(rgb(WASH))
            .child(title("渠道").px_2().py_2());
        for (idx, key) in std::iter::once(None)
            .chain(s.channels.keys().map(Some))
            .enumerate()
        {
            let active = s.active.as_ref() == key;
            let name = key.map(|k| label(k)).unwrap_or("所有渠道");
            let value = key.cloned();
            let mut button = col()
                .id(("provider", idx))
                .flex_none()
                .gap_1()
                .p_2()
                .rounded_md()
                .cursor_pointer()
                .when(active, |d| d.bg(rgb(SELECTED)).text_color(rgb(ACTIVE)))
                .when(!active, |d| d.hover(|d| d.bg(rgb(HOVER))))
                .child(
                    div()
                        .truncate()
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(name.to_string()),
                );
            if let Some(id) = key {
                let c = &s.channels[id];
                button = button.child(
                    muted(c.label()).when(matches!(c.phase, Phase::Error | Phase::Missing), |d| {
                        d.text_color(rgb(DANGER))
                    }),
                );
            }
            rail = rail.child(button.on_click(cx.listener(move |this, _, _, cx| {
                this.session.active = value.clone();
                this.session.selected = None;
                this.panel = Panel::Detail;
                this.refilter(cx);
            })));
        }
        rail
    }

    fn table(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let s = &self.session;
        let mut filters = row()
            .p_3()
            .gap_2()
            .flex_none()
            .child(div().flex_1().min_w_0().child(Input::new(&self.input)));
        for (idx, (kind, text)) in [
            (Filter::All, "全部"),
            (Filter::Updates, "可更新"),
            (Filter::Issues, "异常"),
        ]
        .into_iter()
        .enumerate()
        {
            filters = filters.child(
                tag(("filter", idx), text, false)
                    .when(kind == s.filter, |d| {
                        d.bg(rgb(SELECTED))
                            .border_color(rgb(SELECTED))
                            .text_color(rgb(ACTIVE))
                            .font_weight(FontWeight::SEMIBOLD)
                            .hover(|d| d.bg(rgb(SELECTED)))
                    })
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.session.filter = kind;
                        this.refilter(cx);
                    })),
            );
        }
        let head = row()
            .flex_none()
            .px_3()
            .h(px(36.))
            .bg(rgb(WASH))
            .border_b_1()
            .border_color(rgb(LINE))
            .children(
                ["软件 / 渠道", "安装范围", "本机", "候选", "状态"]
                    .into_iter()
                    .zip([0.26, 0.25, 0.16, 0.16, 0.17])
                    .map(|(t, w)| muted(t).w(relative(w))),
            );
        let body = col().flex_1().min_w_0().h_full().child(filters).child(head);
        if s.rows.is_empty() {
            let hint = if s.busy {
                "正在读取清单…"
            } else if s.generation <= 1 {
                "选择左侧渠道，点击右上角扫描"
            } else {
                "当前范围没有匹配的安装实例"
            };
            return body.child(
                col()
                    .flex_1()
                    .items_center()
                    .justify_center()
                    .gap_3()
                    .child(title("软件清单"))
                    .child(muted(hint)),
            );
        }
        body.child(
            uniform_list(
                "inventory",
                s.rows.len(),
                cx.processor(|this, range: std::ops::Range<usize>, _, cx| {
                    let s = &this.session;
                    range
                        .filter_map(|idx| {
                            let (id, n) = s.rows.get(idx)?;
                            let c = &s.channels[id];
                            let f = &c.items[*n];
                            let i = &f.installation;
                            let key = (id.clone(), i.id.clone());
                            let chosen = s.selected.as_ref() == Some(&key);
                            let (state, color) = if c.old {
                                ("上次结果", WARN)
                            } else if c.phase == Phase::Checking {
                                ("检查中", SUB)
                            } else {
                                status(f)
                            };
                            let cell = |text: &str, w: f32| {
                                div()
                                    .w(relative(w))
                                    .pr_2()
                                    .truncate()
                                    .child(text.to_owned())
                            };
                            Some(
                                row()
                                    .id(("row", idx))
                                    .px_3()
                                    .w_full()
                                    .h(px(59.))
                                    .border_b_1()
                                    .border_color(rgb(LINE))
                                    .cursor_pointer()
                                    .when(chosen, |d| {
                                        d.bg(rgb(SELECTED))
                                            .border_l_2()
                                            .border_color(rgb(ACCENT))
                                            .border_b_0()
                                    })
                                    .when(!chosen, |d| d.hover(|d| d.bg(rgb(HOVER))))
                                    .child(
                                        col()
                                            .w(relative(0.26))
                                            .pr_2()
                                            .child(
                                                div()
                                                    .font_weight(FontWeight::SEMIBOLD)
                                                    .truncate()
                                                    .child(i.name.clone()),
                                            )
                                            .child(muted(label(id).to_owned()).truncate()),
                                    )
                                    .child(cell(&i.scope, 0.25))
                                    .child(cell(&i.installed, 0.16))
                                    .child(cell(f.candidate.as_deref().unwrap_or("—"), 0.16))
                                    .child(
                                        div()
                                            .text_size(px(13.))
                                            .text_color(rgb(color))
                                            .rounded_md()
                                            .px_1()
                                            .bg(rgb(if color == SUCCESS {
                                                POSITIVE
                                            } else if color == WARN {
                                                CAUTION
                                            } else {
                                                WASH
                                            }))
                                            .child(state),
                                    )
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.session.selected = Some(key.clone());
                                        this.panel = Panel::Detail;
                                        this.hint.clear();
                                        cx.notify();
                                    })),
                            )
                        })
                        .collect::<Vec<_>>()
                }),
            )
            .track_scroll(self.scroll.clone())
            .flex_1()
            .min_h_0(),
        )
    }

    fn details(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let s = &self.session;
        let mut body = col().gap_3().flex_none().w_full();
        match self.panel {
            Panel::Background => {
                let settings = self.profile.settings;
                body = body
                    .child(title("后台设置"))
                    .child(muted("启用托盘常驻后，关闭窗口会收起 LiUp。"))
                    .child(
                        tag(
                            "resident",
                            if settings.resident {
                                "关闭托盘常驻"
                            } else {
                                "开启托盘常驻"
                            },
                            settings.resident,
                        )
                        .on_click(cx.listener(|this, _, _, cx| {
                            let mut settings = this.profile.settings;
                            settings.resident = !settings.resident;
                            this.configure(settings, cx);
                        })),
                    )
                    .child(
                        tag(
                            "checks",
                            if settings.checks {
                                "后台检查 · 开"
                            } else {
                                "后台检查 · 关"
                            },
                            settings.checks,
                        )
                        .on_click(cx.listener(|this, _, _, cx| {
                            let mut settings = this.profile.settings;
                            settings.checks = !settings.checks;
                            this.configure(settings, cx);
                        })),
                    )
                    .child(muted("检查周期 · 分钟"));
                let mut intervals = row().gap_1().flex_wrap();
                for (index, minutes) in INTERVALS.into_iter().enumerate() {
                    intervals = intervals.child(
                        tag(
                            ("minutes", index),
                            minutes.to_string(),
                            minutes == settings.minutes,
                        )
                        .on_click(cx.listener(move |this, _, _, cx| {
                            let mut settings = this.profile.settings;
                            settings.minutes = minutes;
                            this.configure(settings, cx);
                        })),
                    );
                }
                body = body
                    .child(intervals)
                    .child(
                        tag(
                            "notices",
                            if settings.notifications {
                                "更新通知 · 开"
                            } else {
                                "更新通知 · 关"
                            },
                            settings.notifications,
                        )
                        .on_click(cx.listener(|this, _, _, cx| {
                            let mut settings = this.profile.settings;
                            settings.notifications = !settings.notifications;
                            this.configure(settings, cx);
                        })),
                    )
                    .child(muted(
                        "后台只查新。安装版有发行公钥时也会检查 LiUp，需退出后在终端确认。",
                    ));
                if let Some(error) = &self.background_error {
                    body = body.child(note(error.clone(), true));
                }
            }
            Panel::Preview => {
                body = body.child(title(format!("确认更新 · {} 项", self.plan.items.len())));
                if let Some(id) = self.plan.retry_of {
                    body = body.child(muted(format!("仅重试失败项 · {id}")));
                }
                for r in &self.plan.items {
                    body = body.child(note(describe(r), false));
                }
                let plan = self.plan.clone();
                body = body
                    .child(tag("batch-go", "确认执行", true).on_click(cx.listener(
                        move |this, _, _, cx| {
                            if this.panel == Panel::Preview
                                && this.plan == plan
                                && !plan.items.is_empty()
                            {
                                this.launch(Job::Update(plan.clone()), cx)
                            }
                        },
                    )))
                    .child(tag("discard", "取消并清空", false).on_click(cx.listener(
                        |this, _, _, cx| {
                            this.plan.items.clear();
                            this.plan.retry_of = None;
                            this.panel = Panel::Detail;
                            cx.notify();
                        },
                    )));
            }
            Panel::Activity => {
                body = body.child(title("更新历史"));
                if let Some(name) = &self.job_name {
                    body = body.child(note(format!("{name}\n{}", s.progress), false));
                }
                if s.history.is_empty() && !s.busy {
                    body = body.child(muted("还没有更新任务"));
                }
                for (index, batch) in s.history.iter().enumerate() {
                    body = body.child(title(format!("批次 {}", batch.id)));
                    if let Some(parent) = batch.retry_of {
                        body = body.child(muted(format!("重试自 {parent}")));
                    }
                    if !s.busy
                        && let Some(plan) = batch.retry()
                    {
                        body = body.child(tag(("retry", index), "仅重试失败项", true).on_click(
                            cx.listener(move |this, _, _, cx| {
                                if !this.session.busy {
                                    this.plan = plan.clone();
                                    this.panel = Panel::Preview;
                                    cx.notify();
                                }
                            }),
                        ));
                    }
                    for record in &batch.records {
                        use liup_core::UpdateResultStatus::*;
                        let r = &record.result;
                        let state = match r.status {
                            Updated => "已更新",
                            AlreadyCurrent => "已是目标版本",
                            Stale => "已跳过",
                            Failed => "更新失败",
                            Unverified => "结果未核实",
                            RestartRequired => "需要重启",
                            Busy => "已有任务持锁",
                        };
                        let seconds = record.time / 1000;
                        let time = format!(
                            "UTC {:02}:{:02}:{:02} · Unix {}",
                            seconds / 3600 % 24,
                            seconds / 60 % 60,
                            seconds % 60,
                            seconds
                        );
                        body = body.child(note(
                            format!(
                                "{}\n{}\n{} · 实装 {}\n{}",
                                time,
                                describe(&record.request),
                                state,
                                r.installed.as_deref().unwrap_or("未知"),
                                r.detail
                            ),
                            !matches!(r.status, Updated | AlreadyCurrent),
                        ));
                    }
                }
            }
            Panel::Diagnostics => {
                body = body
                    .child(title("插件诊断"))
                    .child(muted(self.root.display().to_string()));
                if s.diagnostics.is_empty() && s.error.is_none() {
                    body = body.child(note("未发现插件清单错误", false));
                }
                for msg in &s.diagnostics {
                    body = body.child(note(msg.clone(), true));
                }
                for (id, c) in &s.channels {
                    body = body
                        .child(title(format!("{} · {}", label(id), c.label())))
                        .child(muted(c.detail.clone()));
                }
            }
            Panel::Detail | Panel::Confirm => {
                if let Some((id, c, f)) = s.current() {
                    let i = &f.installation;
                    let confirm = self.panel == Panel::Confirm;
                    let source = match id {
                        "scoop" => "本地 Scoop bucket 快照",
                        "npm" => "npm 全局目录与注册表",
                        "winget" => "WinGet 软件源",
                        "choco" => "Chocolatey 已配置源",
                        "native" => "脚本规则与厂商版本信息",
                        "github" => "纳管的 Windows 绿色软件",
                        _ => &c.detail,
                    };
                    body = body
                        .child(title(if confirm {
                            "确认单项更新"
                        } else {
                            "安装详情"
                        }))
                        .child(title(i.name.clone()).text_color(rgb(INK)))
                        .child(field("渠道", label(id)))
                        .child(field("范围", &i.scope))
                        .child(field("本机", &i.installed))
                        .child(field("候选", f.candidate.as_deref().unwrap_or("—")))
                        .child(field("数据来源", source))
                        .child(field("安装 ID", &i.id));
                    if let Some(detail) = &f.detail {
                        body = body.child(muted(detail.clone()));
                    }
                    if c.old || matches!(c.phase, Phase::Error | Phase::Missing) {
                        body = body
                            .child(note(
                                if c.old {
                                    "上次结果 · 重新扫描成功后才能更新"
                                } else {
                                    "本轮检查未完成，请重新扫描"
                                },
                                true,
                            ))
                            .child(muted(c.detail.clone()));
                    } else if f.ignored {
                        body = body.child(note("已忽略此版本", false));
                    } else if let Some(request) = s.request() {
                        let latest = request.mode == UpdateMode::Latest;
                        let caption = if latest {
                            "更新到渠道最新版".to_owned()
                        } else {
                            format!("锁定版本 {}", request.expected_candidate)
                        };
                        let text = if latest {
                            "按执行时的渠道最新版更新，实际版本可能与所见不同。结束后复查实装版本。"
                        } else {
                            "只更新到本次所见版本。若复核候选已变化，将停止并重新扫描。"
                        };
                        body = body.child(note(text, confirm));
                        if confirm {
                            let generation = s.generation;
                            let key = s.selected.clone();
                            body = body
                                .child(muted("仅更新以上实例，确认后将调用对应渠道。"))
                                .child(tag("commit", format!("确认 · {caption}"), true).on_click(
                                    cx.listener(move |this, _, _, cx| {
                                        if this.panel == Panel::Confirm
                                            && this.session.generation == generation
                                            && this.session.selected == key
                                            && let Some(req) = this.session.request()
                                        {
                                            this.launch(
                                                Job::Update(Plan {
                                                    items: vec![req],
                                                    retry_of: None,
                                                }),
                                                cx,
                                            );
                                        }
                                    }),
                                ))
                                .child(tag("cancel", "返回", false).on_click(cx.listener(
                                    |this, _, _, cx| {
                                        this.panel = Panel::Detail;
                                        cx.notify();
                                    },
                                )));
                        } else {
                            body = body.child(tag("prepare", caption, true).on_click(cx.listener(
                                |this, _, _, cx| {
                                    if this.session.request().is_some() {
                                        this.panel = Panel::Confirm;
                                        cx.notify();
                                    }
                                },
                            )));
                        }
                    } else if let Some(UpdateAction::Blocked { reason }) = &f.update_action {
                        body = body.child(note(reason.clone(), true));
                    } else {
                        body = body.child(muted(if s.busy {
                            "任务中 · 暂不可更新"
                        } else {
                            status(f).0
                        }));
                    }
                    if !confirm && let Some(req) = s.request() {
                        let ignore = !f.ignored;
                        let request = req.clone();
                        if !f.ignored {
                            let picked =
                                self.plan.retry_of.is_none() && self.plan.items.contains(&req);
                            body = body.child(
                                tag(
                                    "pick",
                                    if picked {
                                        "移出批次"
                                    } else {
                                        "加入批次"
                                    },
                                    false,
                                )
                                .on_click(cx.listener(
                                    move |this, _, _, cx| {
                                        if this.session.request() != Some(request.clone()) {
                                            return;
                                        }
                                        if this.plan.retry_of.take().is_some() {
                                            this.plan.items.clear();
                                        }
                                        this.plan.items.retain(|r| r != &request);
                                        if !picked {
                                            this.plan.items.push(request.clone());
                                        }
                                        cx.notify();
                                    },
                                )),
                            );
                        }
                        body = body.child(
                            tag(
                                "ignore",
                                if ignore {
                                    "忽略此版本"
                                } else {
                                    "取消忽略"
                                },
                                false,
                            )
                            .on_click(cx.listener(
                                move |this, _, _, cx| {
                                    if this.session.request() == Some(req.clone()) {
                                        this.launch(Job::Ignore(req.clone(), ignore), cx)
                                    }
                                },
                            )),
                        );
                    }
                    if !confirm && !f.ignored && s.request().is_some() {
                        if let Some(cmd) = liup_core::command::powershell_update(
                            &self.binary,
                            &self.root,
                            id,
                            &i.id,
                        ) {
                            body = body
                                .child(tag("copy", "复制按 ID 定位命令", false).on_click(
                                    cx.listener(move |this, _, _, cx| {
                                        cx.write_to_clipboard(ClipboardItem::new_string(
                                            cmd.clone(),
                                        ));
                                        this.hint = "已复制 PowerShell 命令".into();
                                        cx.notify();
                                    }),
                                ))
                                .child(muted(
                                    "PowerShell 5.1 / 7 · 执行会重扫并更新这份安装，候选可能变化。",
                                ));
                        }
                    }
                } else {
                    body = body
                        .child(title("安装详情"))
                        .child(muted("选择一行，核对安装范围和数据来源。"));
                    if let Some(id) = &s.active
                        && let Some(c) = s.channels.get(id)
                    {
                        body = body
                            .child(title(format!("{} · {}", label(id), c.label())))
                            .child(muted(c.detail.clone()));
                    }
                }
            }
        }
        if let Some(err) = &s.error {
            body = body.child(
                note(err.clone(), true)
                    .bg(rgb(NEGATIVE))
                    .text_color(rgb(DANGER)),
            );
        }
        if matches!(
            self.panel,
            Panel::Activity | Panel::Diagnostics | Panel::Background
        ) {
            body = body.child(tag("back", "返回详情", false).on_click(cx.listener(
                |this, _, _, cx| {
                    this.panel = Panel::Detail;
                    cx.notify();
                },
            )));
        }
        div()
            .id(("detail", self.panel as usize))
            .h_full()
            .w(px(300.))
            .flex_none()
            .overflow_y_scroll()
            .bg(rgb(WASH))
            .p_4()
            .border_l_1()
            .border_color(rgb(LINE))
            .child(body)
    }
}

impl Render for Desktop {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let s = &self.session;
        let active = s.active.as_deref().map(label).unwrap_or("所有渠道");
        let mut top = row()
            .flex_none()
            .h(px(54.))
            .bg(rgb(PAPER))
            .px_5()
            .gap_4()
            .border_b_1()
            .border_color(rgb(LINE))
            .child(self.brand.element(window))
            .child(div().flex_1());
        if !s.busy && !self.plan.items.is_empty() {
            top = top.child(
                tag(
                    "preview",
                    format!("预览批次 · {}", self.plan.items.len()),
                    true,
                )
                .on_click(cx.listener(|this, _, _, cx| {
                    if !this.session.busy {
                        this.panel = Panel::Preview;
                        cx.notify();
                    }
                })),
            );
        }
        for (id, text, panel) in [
            (
                "activity",
                format!("历史  {}", s.history.len()),
                Panel::Activity,
            ),
            (
                "diagnostics",
                format!("插件诊断  {}", s.diagnostics.len()),
                Panel::Diagnostics,
            ),
            ("background", "后台设置".into(), Panel::Background),
        ] {
            top = top.child(
                div()
                    .id(id)
                    .cursor_pointer()
                    .text_color(rgb(SUB))
                    .hover(|d| d.text_color(rgb(INK)).underline())
                    .child(text)
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.panel = panel;
                        cx.notify();
                    })),
            );
        }
        let mut count = 0;
        let mut updates = 0;
        for (id, c) in &s.channels {
            if s.active.as_ref().is_none_or(|a| a == id) {
                count += c.items.len();
                if !c.old {
                    updates += c
                        .items
                        .iter()
                        .filter(|f| !f.ignored && f.status == UpdateStatus::UpdateAvailable)
                        .count();
                }
            }
        }
        let summary = format!(
            "{active}    ·    {count} 个安装实例    ·    {updates} 个有新版本    ·    匹配 {} 项",
            s.rows.len()
        );
        let scan_button =
            if s.busy {
                tag("busy", s.progress.clone(), false)
                    .cursor_default()
                    .bg(rgb(SELECTED))
                    .text_color(rgb(ACTIVE))
                    .hover(|d| d.bg(rgb(SELECTED)))
            } else {
                let text = if s.active.is_some() {
                    format!("扫描 {active}")
                } else {
                    "扫描全部".into()
                };
                tag("scan", text, true).on_click(cx.listener(|this, _, _, cx| {
                    this.launch(Job::Scan(this.session.active.clone()), cx)
                }))
            };
        let toolbar = row()
            .justify_between()
            .flex_none()
            .h(px(85.))
            .px_5()
            .border_b_1()
            .border_color(rgb(LINE))
            .child(
                col()
                    .gap_1()
                    .flex_1()
                    .min_w_0()
                    .child(title("软件更新").text_size(px(22.)))
                    .child(muted(summary).truncate()),
            )
            .child(scan_button);
        let footer = row()
            .h(px(40.))
            .flex_none()
            .justify_between()
            .px_5()
            .border_t_1()
            .border_color(rgb(LINE))
            .child(muted(s.progress.clone()).when(s.error.is_some(), |d| d.text_color(rgb(DANGER))))
            .child(muted(if self.hint.is_empty() {
                "本地历史 · 跨会话保留".into()
            } else {
                self.hint.clone()
            }));
        col()
            .size_full()
            .bg(rgb(0xffffff))
            .text_size(px(14.))
            .font_family("Microsoft YaHei UI")
            .text_color(rgb(INK))
            .child(top)
            .when_some(self.release.next.as_ref(), |body, target| {
                body.child(
                    row()
                        .flex_none()
                        .px_5()
                        .gap_4()
                        .h(px(48.))
                        .bg(rgb(SELECTED))
                        .child(title(format!(
                            "LiUp {} → {}",
                            release::CURRENT,
                            target.version
                        )))
                        .child(muted(
                            "退出托盘和 Web 后，在 PowerShell 运行命令并核对版号。",
                        ))
                        .child(div().flex_1())
                        .child(
                            tag("copy-release", "复制更新命令", true).on_click(cx.listener(
                                |this, _, _, cx| {
                                    cx.write_to_clipboard(ClipboardItem::new_string(
                                        release::COMMAND.to_owned(),
                                    ));
                                    this.hint = "已复制 liup self-update · 尚未下载".into();
                                    cx.notify();
                                },
                            )),
                        ),
                )
            })
            .child(toolbar)
            .child(
                row()
                    .flex_1()
                    .min_h_0()
                    .w_full()
                    .child(self.rail(cx))
                    .child(self.table(cx))
                    .child(self.details(cx)),
            )
            .child(footer)
    }
}

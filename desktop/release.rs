//! The existing tray timer only asks for authenticated metadata. Confirmation
//! stays in the separate, interactive command after desktop exit.
use crate::background::Target;
use semver::Version;
use std::{
    env,
    os::windows::process::CommandExt,
    path::PathBuf,
    process::{Command, Stdio},
    sync::mpsc::{self, Receiver, TryRecvError},
    thread,
};

pub const COMMAND: &str = r#"& "$env:LOCALAPPDATA\Programs\LiUp\liup.exe" self-update"#;
pub const CURRENT: &str = env!("CARGO_PKG_VERSION");

pub fn own(target: &Target) -> bool {
    target.provider == "@liup" && target.id == "windows-x64"
}

fn candidate(output: &str) -> Option<Target> {
    let v = Version::parse(output.trim()).ok()?;
    if !v.pre.is_empty() || !v.build.is_empty() || v <= Version::parse(CURRENT).ok()? {
        return None;
    }
    Some(Target {
        provider: "@liup".into(),
        id: "windows-x64".into(),
        scope: "current-user".into(),
        version: v.to_string(),
    })
}

enum Response {
    NoKey,
    Checked(Option<Target>),
}

fn check(entry: PathBuf) -> Response {
    let Ok(result) = Command::new(entry)
        .args(["self-update", "--background"])
        .creation_flags(0x08000000) // CREATE_NO_WINDOW
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
    else {
        return Response::Checked(None);
    };
    if result.status.code() == Some(4) {
        return Response::NoKey;
    }
    let next = result
        .status
        .success()
        .then(|| candidate(&String::from_utf8_lossy(&result.stdout)))
        .flatten();
    Response::Checked(next)
}

#[derive(Default)]
pub struct Discovery {
    entry: Option<PathBuf>,
    pending: Option<Receiver<Response>>,
    discard: bool,
    pub next: Option<Target>,
    pub attempted: Option<Target>,
}

impl Discovery {
    pub fn installed(has_lease: bool) -> Self {
        let entry = (|| {
            if !has_lease {
                return None;
            }
            let root = PathBuf::from(env::var_os("LOCALAPPDATA")?)
                .join("Programs")
                .join("LiUp");
            // Do not take a caller-supplied plugin root or LIUP_BIN as an updater.
            if !root.is_absolute()
                || env::current_exe().ok()? != root.join("app/plugins/desktop/desktop.exe")
            {
                return None;
            }
            Some(root.join("liup.exe"))
        })();
        Self {
            entry,
            ..Default::default()
        }
    }

    pub fn start(&mut self) {
        if self.pending.is_some() {
            return;
        }
        let Some(entry) = self.entry.clone() else {
            return;
        };
        let (tx, rx) = mpsc::channel();
        if thread::Builder::new()
            .name("liup-release".into())
            .spawn(move || {
                let _ = tx.send(check(entry));
            })
            .is_ok()
        {
            self.pending = Some(rx);
            self.discard = false;
        }
    }

    pub fn poll(&mut self, enabled: bool) -> bool {
        let previous = self.next.clone();
        if !enabled {
            self.next = None;
            self.discard = true;
        }
        if let Some(rx) = &self.pending {
            match rx.try_recv() {
                Err(TryRecvError::Empty) => {}
                result => {
                    self.pending = None;
                    match result {
                        Ok(Response::NoKey) => {
                            self.entry = None;
                            self.next = None;
                        }
                        Ok(Response::Checked(next)) if !self.discard => self.next = next,
                        _ => self.next = None,
                    }
                }
            }
        }
        previous != self.next
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_one_higher_stable_version() {
        assert_eq!(candidate("99.2.0\n").unwrap().version, "99.2.0");
        for text in [
            CURRENT,
            "0.0.1",
            "99.2.0-beta",
            "99.2.0+build",
            "99.2.0\n99.3.0",
            "not available",
        ] {
            assert!(candidate(text).is_none());
        }
    }

    #[test]
    fn no_portable_check_or_late_result_after_disabling() {
        let mut s = Discovery::installed(false);
        s.start();
        assert!(s.pending.is_none());
        let (tx, rx) = mpsc::channel();
        s.pending = Some(rx);
        s.poll(false);
        tx.send(Response::Checked(candidate("99.2.0")))
            .ok()
            .unwrap();
        assert!(!s.poll(true));
        assert!(s.next.is_none());
    }

    #[test]
    fn no_key_stops_further_spawns_and_identical_versions_do_not_repaint() {
        let mut s = Discovery {
            entry: Some("unused".into()),
            ..Default::default()
        };
        for changed in [true, false] {
            let (tx, rx) = mpsc::channel();
            s.pending = Some(rx);
            tx.send(Response::Checked(candidate("99.2.0")))
                .ok()
                .unwrap();
            assert_eq!(s.poll(true), changed);
        }
        let (tx, rx) = mpsc::channel();
        s.pending = Some(rx);
        tx.send(Response::NoKey).ok().unwrap();
        assert!(s.poll(true));
        assert!(s.entry.is_none() && s.next.is_none());
    }
}

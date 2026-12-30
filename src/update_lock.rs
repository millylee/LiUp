use crate::{UpdateResult, UpdateResultStatus};
use std::{
    env,
    fs::{self, File},
    path::{Path, PathBuf},
};

pub fn state_dir() -> Option<PathBuf> {
    if let Some(root) = env::var_os("LIUP_STATE_DIR") {
        return Some(PathBuf::from(root)).filter(|path| path.is_absolute());
    }
    #[cfg(windows)]
    let base = env::var_os("LOCALAPPDATA").map(PathBuf::from);
    #[cfg(not(windows))]
    let base = env::var_os("XDG_STATE_HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .or_else(|| env::var_os("HOME").map(|home| PathBuf::from(home).join(".local/state")));
    base.filter(|path| path.is_absolute())
        .map(|path| path.join("liup"))
}

pub(super) fn lock_updates() -> Result<File, UpdateResult> {
    let dir = state_dir().ok_or_else(|| {
        UpdateResult::new(
            UpdateResultStatus::Failed,
            "无法确定当前用户的 LiUp 状态目录",
        )
    })?;
    lock_in(&dir)
}

fn lock_in(dir: &Path) -> Result<File, UpdateResult> {
    let busy = || UpdateResult::new(UpdateResultStatus::Busy, "已有更新正在运行，请稍后再试");
    let failed = |err| {
        UpdateResult::new(
            UpdateResultStatus::Failed,
            format!("无法锁定更新任务：{err}"),
        )
    };
    fs::create_dir_all(dir).map_err(failed)?;
    // Each run opens the same persistent file. Dropping the handle releases the lock.
    let mut options = File::options();
    options.create(true).truncate(false).read(true).write(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(0);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let file = options.open(dir.join("update.lock")).map_err(|err| {
        #[cfg(windows)]
        if matches!(err.raw_os_error(), Some(32 | 33)) {
            return busy(); // ERROR_SHARING_VIOLATION / ERROR_LOCK_VIOLATION
        }
        failed(err)
    })?;
    #[cfg(unix)]
    {
        use nix::{
            errno::Errno,
            fcntl::{FlockArg, flock},
        };
        use std::os::fd::AsRawFd;
        loop {
            match flock(file.as_raw_fd(), FlockArg::LockExclusiveNonblock) {
                Ok(()) => break,
                Err(Errno::EINTR) => continue,
                Err(Errno::EWOULDBLOCK) => return Err(busy()),
                Err(err) => return Err(failed(std::io::Error::from_raw_os_error(err as i32))),
            }
        }
    }
    Ok(file)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{io::Write, thread};

    #[test]
    fn concurrent_update_is_busy_until_the_owner_drops_its_handle() {
        let temp = tempfile::tempdir().unwrap();
        let state = temp.path().join("state");
        let mut owner = lock_in(&state).unwrap();
        owner.write_all(b"same file").unwrap();

        let busy =
            thread::scope(|scope| scope.spawn(|| lock_in(&state).unwrap_err()).join().unwrap());
        assert_eq!(busy.status, UpdateResultStatus::Busy);

        drop(owner);
        let next = lock_in(&state).unwrap();
        assert_eq!(next.metadata().unwrap().len(), 9);
        drop(next);
        assert_eq!(fs::read(state.join("update.lock")).unwrap(), b"same file");
    }
}

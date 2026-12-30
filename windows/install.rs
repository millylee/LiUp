use crate::package::*;
use anyhow::{Context, Result, bail, ensure};
use std::{
    env,
    fs::{self, File},
    io::{Read, Write},
    os::windows::fs::OpenOptionsExt,
    path::{Component, Path, PathBuf, Prefix},
    process::Command,
};

const OWNER: &[u8] = b"LiUp Windows x64 installation v1\n";
const BUSY: &str = "请先退出 LiUp（包括托盘、Web 和其他安装进程）再重试";

fn location() -> Result<PathBuf> {
    let base = PathBuf::from(env::var_os("LOCALAPPDATA").context("缺少 LOCALAPPDATA")?);
    ensure!(
        base.is_absolute()
            && matches!(base.components().next(),Some(Component::Prefix(p)) if matches!(p.kind(),Prefix::Disk(_))),
        "仅支持本机盘符"
    );
    let mut path = PathBuf::new();
    for part in base.components() {
        path.push(part);
        match part {
            Component::Prefix(_) | Component::RootDir => continue,
            Component::Normal(name)
                if !name.to_string_lossy().ends_with([' ', '.'])
                    && !name.to_string_lossy().contains(':') =>
            {
                ensure!(check(&path, true)?, "本地目录缺失")
            }
            _ => bail!("路径越界"),
        }
    }
    ensure!(base.parent().is_some(), "拒绝盘符根目录");
    Ok(base.join("Programs").join("LiUp"))
}

fn lock(root: &Path, remove: bool) -> Result<Option<File>> {
    let programs = root.parent().unwrap();
    if !check(programs, true)? {
        if remove {
            return Ok(None);
        }
        fs::create_dir(programs)?;
    }
    if !check(root, true)? {
        if remove {
            return Ok(None);
        }
        fs::create_dir(root)?;
    }
    let guard = root.join(".liup-lock");
    let mut opts = File::options();
    opts.read(true).write(true).share_mode(0);
    let file = if !check(&guard, false)? {
        ensure!(fs::read_dir(root)?.next().is_none(), "拒绝接管非空目录");
        if remove {
            return Ok(None);
        }
        let mut f = opts.create_new(true).open(&guard).context(BUSY)?;
        f.write_all(OWNER)?;
        f.sync_all()?;
        f
    } else {
        let mut f = opts.open(&guard).context(BUSY)?;
        let mut tag = Vec::new();
        (&mut f).take(64).read_to_end(&mut tag)?;
        ensure!(tag == OWNER, "安装目录归属不明");
        f
    };
    Ok(Some(file))
}

fn preflight(app: &Path, r: &Receipt, strict: bool) -> Result<()> {
    for name in files().chain([RECORD]) {
        let p = path_in(app, name)?;
        if check(&p, false)? {
            File::options()
                .read(true)
                .share_mode(0)
                .open(&p)
                .context(BUSY)?;
        }
        if strict && name != RECORD {
            ensure!(digest(&p)? == r.files[name], "文件已修改，拒绝覆盖 {name}");
        }
    }
    Ok(())
}

// Moving an entire tree could strand a user's plugin in a retired directory.
// Refuse the upgrade before switching if the tree has any unknown entries.
fn check_tree(app: &Path, dir: &Path) -> Result<()> {
    for entry in fs::read_dir(dir)? {
        let p = entry?.path();
        if files().chain([RECORD]).any(|n| app.join(n) == p) {
            check(&p, false)?;
        } else {
            ensure!(
                files().any(|n| app.join(n).starts_with(&p)) && check(&p, true)?,
                "请先移出额外的用户文件 {}",
                p.display()
            );
            check_tree(app, &p)?;
        }
    }
    Ok(())
}

// Do not enumerate and delete arbitrary files. Even a manipulated record
// cannot add names to the fixed set or make us follow a junction.
fn clean(app: &Path, r: &Receipt) -> Result<()> {
    preflight(app, r, false)?;
    for name in files() {
        let p = path_in(app, name)?;
        if check(&p, false)? {
            if digest(&p)? == r.files[name] {
                fs::remove_file(&p)?;
            } else {
                eprintln!("保留修改过的文件 {name}");
            }
        }
        for dir in p.ancestors().skip(1).take_while(|d| *d != app) {
            let _ = fs::remove_dir(dir);
        }
    }
    fs::remove_file(app.join(RECORD))?;
    if fs::remove_dir(app).is_err() {
        eprintln!("保留非空目录 {}", app.display());
    }
    Ok(())
}

fn readback(app: &Path, r: &Receipt) -> Result<()> {
    ensure!(receipt(app)? == *r, "安装记录不一致");
    preflight(app, r, true)?;
    let out = Command::new(app.join("liup.exe"))
        .arg("--version")
        .output()
        .context("执行已安装 CLI 回读版本失败")?;
    let actual = std::str::from_utf8(&out.stdout)?.trim();
    ensure!(
        out.status.success() && actual == format!("liup {}", r.version),
        "实装版本不一致"
    );
    println!("已验证 {actual}");
    Ok(())
}

// A scanner can hold a newly created file without delete sharing. Only retry
// a directory rename, under the installation lock and with an empty destination.
// Never retry a failed ownership, digest, lease or launch check.
fn move_tree(from: &Path, to: &Path) -> Result<()> {
    for delay in [0, 100, 250, 500] {
        if delay != 0 {
            std::thread::sleep(std::time::Duration::from_millis(delay));
        }
        ensure!(
            check(from, true)? && !check(to, true)?,
            "切换目录状态已变化"
        );
        match fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(e) if matches!(e.raw_os_error(), Some(5 | 32 | 33)) && delay != 500 => continue,
            Err(e) => return Err(e.into()),
        }
    }
    unreachable!()
}

fn aside(dir: &Path, label: &str) -> Result<PathBuf> {
    let dest = dir.with_file_name(format!(".{label}-{}", std::process::id()));
    ensure!(!check(&dest, true)?, "已有保留目录，请检查后重试");
    move_tree(dir, &dest).context("归档旧目录失败")?;
    Ok(dest)
}

fn recover(root: &Path) -> Result<()> {
    let app = root.join("app");
    let old = root.join(".previous");
    if check(&old, true)? {
        let r = receipt(&old)?;
        preflight(&old, &r, true)?;
        if check(&app, true)? {
            let interrupted = receipt(&app)?;
            preflight(&app, &interrupted, false)?;
            let saved = aside(&app, "interrupted")?;
            eprintln!("保留未提交目录 {}", saved.display());
        }
        move_tree(&old, &app).context("恢复旧版目录失败")?;
        println!("恢复到 {}", r.version);
    }
    Ok(())
}

fn apply(root: &Path, package: Vec<u8>, remove: bool, expected: Option<&str>) -> Result<()> {
    let app = root.join("app");
    let shim = root.join("liup.exe");
    let old = root.join(".previous");
    let current = if check(&app, true)? {
        let r = receipt(&app)?;
        ensure!(digest(&shim)? == r.launcher, "启动器已更改，拒绝操作");
        ensure!(
            stable(&r.version)? <= stable(VERSION)?,
            "拒绝旧安装器或降级"
        );
        preflight(&app, &r, !remove)?;
        if !remove && r.version != VERSION {
            check_tree(&app, &app)?;
        }
        Some(r)
    } else {
        None
    };
    if let Some(from) = expected {
        ensure!(
            current.as_ref().is_some_and(|r| r.version == from) && stable(from)? < stable(VERSION)?,
            "确认后安装版本已变化"
        );
    }
    if remove {
        let r = current.context("没有可卸载的安装记录")?;
        File::options()
            .read(true)
            .write(true)
            .share_mode(0)
            .open(&shim)
            .context(BUSY)?;
        clean(&app, &r)?;
        fs::remove_file(&shim)?;
        println!("已卸载 LiUp，保留所有用户状态和额外文件");
        return Ok(());
    }
    let stage_dir = root.join(format!(
        ".stage-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)?
            .as_nanos()
    ));
    let next = stage(
        &stage_dir,
        package,
        current.as_ref().map(|r| r.launcher.clone()),
    )
    .context("准备安装暂存文件失败")?;
    if let Some(r) = &current {
        if r.version == VERSION {
            clean(&stage_dir, &next)?;
            ensure!(r.files == next.files, "同版本内容不同，拒绝替换");
            return readback(&app, r);
        }
        move_tree(&app, &old)
            .context("保留旧版失败")
            .context(BUSY)?;
    } else if check(&shim, false)? {
        ensure!(digest(&shim)? == next.launcher, "拒绝覆盖现有入口");
    } else {
        create(
            &shim,
            &fs::read(stage_dir.join(SHIM)).context("读取暂存启动器失败")?,
        )
        .context("创建根目录启动器失败")?;
    }
    let mut promoted = false;
    let result = (|| -> Result<()> {
        move_tree(&stage_dir, &app).context("暂存目录切换到 app 失败")?;
        promoted = true;
        ensure!(digest(&shim)? == next.launcher, "启动器校验失败");
        readback(&app, &next).context("切换后检查失败")?;
        if let Some(r) = &current {
            // The rename is the commit point. Before it, any interruption
            // leaves .previous intact. Afterwards cleanup is best-effort.
            let retired = aside(&old, "retired")?;
            if let Err(e) = clean(&retired, r) {
                eprintln!("旧文件保留在 {}。{e}", retired.display())
            }
        }
        Ok(())
    })();
    if let Err(e) = result {
        eprintln!("切换未提交。{e:#}");
        if promoted {
            move_tree(&app, &stage_dir).context("撤回新目录失败，请重试安装器恢复")?;
        }
        if let Some(r) = &current {
            move_tree(&old, &app).context("回滚目录失败，请重试安装器恢复")?;
            readback(&app, r)?;
            eprintln!("已回滚 {}", r.version);
        } else if digest(&shim)? == next.launcher {
            fs::remove_file(&shim)?;
        }
        clean(&stage_dir, &next).context("清理未提交暂存文件失败")?;
        return Err(e);
    }
    println!(
        "运行 {} open desktop 或 self-update，官方渠道和 Web 需要 Node.js 24",
        shim.display()
    );
    Ok(())
}

pub fn run(args: &[String]) -> Result<u8> {
    let a: Vec<_> = args.iter().map(String::as_str).collect();
    let (remove, expected) = match a.as_slice() {
        [] | ["--silent"] => (false, None),
        ["--uninstall"] | ["--uninstall", "--silent"] => (true, None),
        ["--silent", "--from", from, "--to", to] if *to == VERSION => (false, Some(*from)),
        _ => {
            eprintln!("安装 [--silent] 或卸载 --uninstall [--silent]");
            return Ok(2);
        }
    };
    use windows_sys::Win32::System::{
        SystemInformation::IMAGE_FILE_MACHINE_AMD64,
        Threading::{GetCurrentProcess, IsWow64Process2},
    };
    let (mut process, mut native) = (0, 0);
    // SAFETY: pseudo handle for this process, two valid output pointers.
    let ok = unsafe { IsWow64Process2(GetCurrentProcess(), &mut process, &mut native) };
    ensure!(
        cfg!(target_arch = "x86_64")
            && ok != 0
            && native == IMAGE_FILE_MACHINE_AMD64
            && process == 0,
        "仅支持原生 Windows x64"
    );
    let root = location()?;
    let bytes = payload()?;
    if !args.iter().any(|v| v == "--silent") {
        println!(
            "LiUp {VERSION} · Windows x64\n{}\n仅当前用户，不修改 PATH、不创建快捷方式。保留用户状态。\n输入 YES 确认{}，其他输入取消。",
            root.display(),
            if remove { "卸载" } else { "安装或升级" }
        );
        let mut answer = String::new();
        std::io::stdin().read_line(&mut answer)?;
        if answer.trim() != "YES" {
            return Ok(3);
        }
    }
    let Some(guard) = lock(&root, remove)? else {
        return Ok(0);
    };
    recover(&root)?;
    apply(&root, bytes, remove, expected)?;
    if remove {
        drop(guard);
        fs::remove_file(root.join(".liup-lock"))?;
        let _ = fs::remove_dir(root);
    }
    Ok(0)
}

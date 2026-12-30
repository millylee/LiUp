use anyhow::{Context, Result, ensure};
use semver::Version;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    env, fs,
    io::{Cursor, Read, Write},
    os::windows::fs::MetadataExt,
    path::Path,
};

pub const VERSION: &str = env!("CARGO_PKG_VERSION");
pub const RECORD: &str = ".liup-install.json";
pub const SHIM: &str = "maintenance/launcher.exe";
pub const LIMIT: u64 = 128 * 1024 * 1024;

pub fn files() -> impl Iterator<Item = &'static str> {
    include_str!("files.txt").lines()
}
pub fn stable(s: &str) -> Result<Version> {
    let v = Version::parse(s)?;
    ensure!(
        v.pre.is_empty() && v.build.is_empty() && v.to_string() == s,
        "需要稳定版号"
    );
    Ok(v)
}
pub fn sha(data: &[u8]) -> String {
    format!("{:x}", Sha256::digest(data))
}

// Never derive paths from a receipt or from ZIP entry names. Only paths
// compiled into this installer can be written, compared or removed.
#[derive(Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Receipt {
    pub product: String,
    pub version: String,
    pub launcher: String,
    pub files: BTreeMap<String, String>,
}

pub fn check(p: &Path, dir: bool) -> Result<bool> {
    match fs::symlink_metadata(p) {
        Ok(m) => {
            ensure!(
                m.file_attributes() & 0x400 == 0
                    && if dir {
                        m.is_dir()
                    } else {
                        m.is_file() && m.len() <= LIMIT
                    },
                "拒绝链接、异常类型或过大文件 {}",
                p.display()
            );
            Ok(true)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}
pub fn path_in(app: &Path, name: &str) -> Result<std::path::PathBuf> {
    let p = app.join(name);
    for q in p.ancestors().skip(1).take_while(|q| q.starts_with(app)) {
        check(q, true)?;
    }
    check(&p, false)?;
    Ok(p)
}
pub fn create(p: &Path, data: &[u8]) -> Result<()> {
    let mut f = fs::File::create_new(p)?;
    f.write_all(data)?;
    f.sync_all()?;
    Ok(())
}
pub fn digest(p: &Path) -> Result<String> {
    ensure!(check(p, false)?, "文件缺失 {}", p.display());
    Ok(sha(&fs::read(p)?))
}
pub fn receipt(app: &Path) -> Result<Receipt> {
    let p = path_in(app, RECORD)?;
    ensure!(fs::metadata(&p)?.len() <= 16384, "安装记录异常");
    let r: Receipt = serde_json::from_slice(&fs::read(&p)?)?;
    stable(&r.version)?;
    ensure!(
        r.product == "LiUp/windows-x64/1"
            && r.files.len() == files().count()
            && files().all(|n| r.files.contains_key(n)),
        "安装归属或清单不匹配"
    );
    Ok(r)
}

// The trailer detects accidental corruption. Only the independently pinned
// signature over the entire setup digest authenticates network updates.
pub fn payload() -> Result<Vec<u8>> {
    let exe = env::current_exe()?;
    ensure!(check(&exe, false)?, "安装器无效");
    let data = fs::read(exe)?;
    let end = data.len().checked_sub(40).context("缺少安装包")?;
    ensure!(
        Sha256::digest(&data[..end + 8])[..] == data[end + 8..],
        "安装包损坏"
    );
    let size = u64::from_le_bytes(data[end..end + 8].try_into()?) as usize;
    let start = end.checked_sub(size).context("安装包长度异常")?;
    ensure!(start > 0, "安装器缺失");
    Ok(data[start..end].to_vec())
}

pub fn stage(app: &Path, bytes: Vec<u8>, existing: Option<String>) -> Result<Receipt> {
    let mut zip = zip::ZipArchive::new(Cursor::new(bytes))?;
    ensure!(zip.len() == files().count(), "包成员数量不匹配");
    let mut total = 0;
    let mut map = BTreeMap::new();
    let mut validated = Vec::new();
    for name in files() {
        let mut file = zip.by_name(name)?;
        ensure!(file.size() <= LIMIT - total, "展开超限");
        total += file.size();
        ensure!(file.name_raw() == name.as_bytes(), "包成员异常");
        let mut data = Vec::new();
        let size = file.size();
        (&mut file).take(size + 1).read_to_end(&mut data)?;
        ensure!(data.len() as u64 == size, "包成员长度异常");
        if name.ends_with(".exe") {
            let offset = u32::from_le_bytes(data.get(60..64).context("PE")?.try_into()?) as usize;
            ensure!(
                data.starts_with(b"MZ") && data.get(offset..offset + 6) == Some(b"PE\0\0\x64\x86"),
                "程序架构错误"
            );
        }
        map.insert(name.to_string(), sha(&data));
        validated.push((name, data));
    }
    // Never leave executable fragments behind for an invalid package.
    fs::create_dir(app)?;
    for (name, data) in validated {
        let p = path_in(app, name)?;
        fs::create_dir_all(p.parent().unwrap())?;
        create(&p, &data)?;
    }
    let r = Receipt {
        product: "LiUp/windows-x64/1".into(),
        version: VERSION.into(),
        launcher: existing.unwrap_or_else(|| map[SHIM].clone()),
        files: map,
    };
    create(&app.join(RECORD), &serde_json::to_vec(&r)?)?;
    Ok(r)
}

//! 可选中文增强包。只下载固定版本的识别网络和字表，视频内容始终留在本机。
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::os::windows::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use serde::Serialize;
use sha2::{Digest, Sha256};

const REPOSITORY: &str = "PP-OCRv6_small_rec_onnx";
const REVISION: &str = "b8f84f0b80c529de40b4fbb3544b84fa7233a513";
const INVALID: &str = "中文增强包不完整或校验失败，请重新安装";
const FILES: [(&str, u64, &str); 2] = [
    (
        "inference.onnx",
        21159378,
        "5435fd747c9e0efe15a96d0b378d5bd157e9492ed8fd80edf08f30d02fa24634",
    ),
    (
        "inference.yml",
        150579,
        "ab078671bb49f06228eadccd34f1bb501e157f7a047095ffb943ba81512c77d1",
    ),
];
static INSTALL: Mutex<()> = Mutex::new(());

#[derive(Serialize)]
pub struct PackStatus {
    installed: bool,
    size: u64,
    name: &'static str,
}

pub fn directory(root: &Path) -> PathBuf {
    root.join("video-lyrics").join(REVISION)
}

pub fn status(root: &Path) -> PackStatus {
    let dir = directory(root);
    PackStatus {
        installed: FILES.iter().all(|&(name, size, _)| {
            fs::symlink_metadata(dir.join(name)).is_ok_and(|m| m.is_file() && m.len() == size)
        }),
        name: REPOSITORY,
        size: FILES.iter().map(|v| v.1).sum(),
    }
}

pub fn adjacent(exe: &Path) -> Option<PathBuf> {
    let dir = exe.parent()?.join("中文增强包");
    fs::symlink_metadata(&dir)
        .is_ok_and(|m| m.is_dir())
        .then_some(dir)
}

// 安装和加载时检查哈希。提取进程持有共享读句柄直至 WinML 完成加载。
pub(super) fn verified(dir: &Path) -> Result<Vec<File>, String> {
    FILES
        .iter()
        .map(|&(name, size, expected)| {
            let path = dir.join(name);
            if !fs::symlink_metadata(&path).is_ok_and(|m| m.is_file() && m.len() == size) {
                return Err(INVALID.into());
            }
            let mut file = OpenOptions::new()
                .read(true)
                .share_mode(1)
                .open(path)
                .map_err(|_| INVALID)?;
            let mut sha = Sha256::new();
            std::io::copy(&mut file, &mut sha).map_err(|_| INVALID)?;
            if format!("{:x}", sha.finalize()) != expected {
                return Err(INVALID.into());
            }
            Ok(file)
        })
        .collect()
}

struct Pending(PathBuf);
impl Drop for Pending {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

pub fn install(
    root: &Path,
    local: Option<&Path>,
    check: impl Fn() -> Result<(), String>,
    mut progress: impl FnMut(u8) -> Result<(), String>,
) -> Result<(), String> {
    check()?;
    let _lock = INSTALL.try_lock().map_err(|_| "中文增强包正在安装中")?;
    let dir = directory(root);
    if verified(&dir).is_ok() {
        return Ok(());
    }
    fs::create_dir_all(&dir).map_err(|_| "无法创建增强包目录")?;
    let total = FILES.iter().map(|v| v.1).sum::<u64>();
    let mut received = 0;
    let mut last = 0;
    let mut pending = Vec::new();
    for (name, size, expected) in FILES {
        check()?;
        let mut reader: Box<dyn Read> = match local {
            Some(path) => {
                let source = path.join(name);
                if !fs::symlink_metadata(&source).is_ok_and(|m| m.is_file() && m.len() == size) {
                    return Err(
                        "请选择包含完整 inference.onnx 和 inference.yml 的官方模型文件夹".into(),
                    );
                }
                Box::new(File::open(source).map_err(|_| "无法读取离线增强包")?)
            }
            None => {
                let url = format!(
                    "https://huggingface.co/PaddlePaddle/{REPOSITORY}/resolve/{REVISION}/{name}"
                );
                let response = crate::services::proxy::agent()
                    .get(url)
                    .config()
                    .timeout_connect(Some(Duration::from_secs(15)))
                    .timeout_recv_body(Some(Duration::from_secs(30)))
                    .timeout_global(Some(Duration::from_secs(180)))
                    .build()
                    .header("Accept-Encoding", "identity")
                    .call()
                    .map_err(|_| "无法从 Hugging Face 下载中文增强包，可改用离线导入")?;
                Box::new(response.into_body().into_reader())
            }
        };
        let temp = dir.join(format!(".{:032x}.partial", rand::random::<u128>()));
        let mut output = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp)
            .map_err(|_| "无法写入增强包目录")?;
        let temp = Pending(temp);
        {
            let mut buffer = vec![0u8; 64 * 1024];
            let mut sha = Sha256::new();
            let mut count = 0;
            loop {
                check()?;
                let len = reader.read(&mut buffer).map_err(|_| "读取增强包失败")?;
                if len == 0 {
                    break;
                }
                count += len as u64;
                if count > size {
                    return Err(INVALID.to_owned());
                }
                sha.update(&buffer[..len]);
                output
                    .write_all(&buffer[..len])
                    .map_err(|_| "保存增强包失败")?;
                received += len as u64;
                let percent = (received * 99 / total) as u8;
                if percent != last {
                    progress(percent)?;
                    last = percent;
                }
            }
            if count != size || format!("{:x}", sha.finalize()) != expected {
                return Err(INVALID.into());
            }
            output.sync_all().map_err(|_| "保存增强包失败")?;
            drop(output);
            pending.push((temp, dir.join(name)));
        }
    }
    // 两个文件都通过哈希校验后才替换。用户取消或第二个文件损坏时保留原有文件。
    check()?;
    for (temp, dest) in pending {
        fs::rename(&temp.0, dest).map_err(|_| "安装失败，请等待其他识别任务结束后重试")?;
    }
    progress(100)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    #[test]
    fn automatic_pack_is_resolved_beside_the_executable_only() {
        let base = std::env::temp_dir().join(format!("biu-pack-{:032x}", rand::random::<u128>()));
        let exe = base.join("test.exe");
        assert!(adjacent(&exe).is_none());
        let folder = base.join("中文增强包");
        fs::create_dir_all(&folder).unwrap();
        assert_eq!(adjacent(&exe).as_ref(), Some(&folder));
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn interrupted_or_modified_offline_pack_is_never_loaded() {
        let root = std::env::temp_dir().join(format!("biu-ocr-{:032x}", rand::random::<u128>()));
        let local = root.join("input");
        fs::create_dir_all(&local).unwrap();
        for (name, size, _) in FILES {
            File::create(local.join(name))
                .unwrap()
                .set_len(size)
                .unwrap();
        }
        // 故意用同样大小的全零文件，不能只依赖文件大小。
        assert!(verified(&local).is_err());
        let cancelled = Cell::new(false);
        let error = install(
            &root,
            Some(&local),
            || {
                if cancelled.get() {
                    Err("cancel".into())
                } else {
                    Ok(())
                }
            },
            |percent| {
                cancelled.set(percent >= 1);
                Ok(())
            },
        )
        .unwrap_err();
        assert_eq!(error, "cancel");
        assert_eq!(fs::read_dir(directory(&root)).unwrap().count(), 0);
        let error = install(&root, Some(&local), || Ok(()), |_| Ok(())).unwrap_err();
        assert_eq!(error, INVALID);
        assert!(!status(&root).installed);
        assert_eq!(fs::read_dir(directory(&root)).unwrap().count(), 0);
        fs::remove_dir_all(root).unwrap();
    }
}

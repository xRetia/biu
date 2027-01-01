//! 用户明确点击提取，且没有本地视频或可用的人工字幕轨时，临时读取授权画面。
//! 不接受前端提供的媒体网址。请求仅绑定到当前稿件、分 P 与任务号。
use super::{open_source, session, Preview, BUSY, CANCELLED};
use crate::services::{bili, download::lyric_frames};
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};

const SOURCE_ERROR: &str = "无法获取这条视频的画面，请检查网络或在 Biu 登录后重试";

const FOLDER: &str = "lyric-frames";

/// 上次退出或崩溃时来不及删除的临时画面，启动时清掉。
pub(super) fn sweep(cache: &Path) {
    let _ = fs::remove_dir_all(cache.join(FOLDER));
}

/// 只负责本次创建的私有目录和文件。出错、取消或释放源时清理，来不及的由下次启动清理。
pub(super) struct PictureFile(PathBuf);
impl PictureFile {
    fn new(root: &Path) -> Result<Self, String> {
        let folder = root.join(FOLDER);
        let err = "无法创建视频画面的临时文件";
        fs::create_dir_all(&folder).map_err(|_| err)?;
        let dir = folder.join(format!("{:032x}", rand::random::<u128>()));
        fs::create_dir(&dir).map_err(|_| err)?;
        Ok(Self(dir.join("picture.mp4")))
    }
}
impl Drop for PictureFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
        if let Some(dir) = self.0.parent() {
            let _ = fs::remove_dir(dir);
        }
    }
}

fn validate(bvid: &str, cid: &str) -> Result<i64, String> {
    let invalid = "视频编号或分 P 无效";
    if bvid.len() != 12
        || !bvid.starts_with("BV")
        || !bvid.bytes().all(|c| c.is_ascii_alphanumeric())
        || !cid.bytes().all(|c| c.is_ascii_digit())
    {
        return Err(invalid.into());
    }
    cid.parse::<i64>()
        .ok()
        .filter(|&id| id > 0)
        .ok_or_else(|| invalid.to_string())
}

fn check_part(view: &Value, bvid: &str, cid: i64) -> Result<(), String> {
    if view["code"].as_i64() != Some(0) || view["data"]["bvid"].as_str() != Some(bvid) {
        return Err(SOURCE_ERROR.into());
    }
    let data = &view["data"];
    let page = data["pages"]
        .as_array()
        .and_then(|list| list.iter().find(|page| page["cid"].as_i64() == Some(cid)))
        .ok_or("找不到所选分 P，请刷新歌曲信息")?;
    if data["rights"]["download"].as_i64() != Some(1) {
        return Err("这条视频不支持自动读取画面，可使用已有字幕或手动选择本地视频".into());
    }
    if !matches!(page["duration"].as_u64(), Some(1..=1800)) {
        return Err("仅支持时长明确且不超过 30 分钟的视频".into());
    }
    Ok(())
}

pub struct Request {
    generation: u64,
    job: u32,
}

impl Request {
    pub fn begin(job: u32) -> Result<Self, String> {
        let mut state = session();
        if state.active.is_some() || state.fetching.is_some() {
            return Err(BUSY.into());
        }
        if job <= state.last_fetch {
            return Err(CANCELLED.into());
        }
        state.last_fetch = job;
        state.generation = state.generation.wrapping_add(1);
        state.fetching = Some(job);
        Ok(Self {
            generation: state.generation,
            job,
        })
    }

    fn check(&self) -> Result<(), String> {
        let state = session();
        if state.generation != self.generation || state.fetching != Some(self.job) {
            return Err(CANCELLED.into());
        }
        Ok(())
    }

    pub fn fetch(
        self,
        root: &Path,
        bvid: &str,
        cid: &str,
        mut progress: impl FnMut(u8) -> Result<(), String>,
    ) -> Result<Preview, String> {
        let cid = validate(bvid, cid)?;
        self.check()?;
        let view = bili::video_view_raw(bvid).map_err(|_| SOURCE_ERROR)?;
        check_part(&view, bvid, cid)?;
        self.check()?;
        let play = bili::playurl_raw(bvid, cid).map_err(|_| SOURCE_ERROR)?;
        self.check()?;
        let file = PictureFile::new(root)?;
        let mut last = None;
        lyric_frames::fetch(&play, &file.0, |percent| {
            self.check()?;
            if last != Some(percent) {
                progress(percent)?;
                last = Some(percent)
            }
            Ok(())
        })?;
        self.check()?;
        let path = file.0.clone();
        open_source(&path, self.generation, Some(file))
    }
}

impl Drop for Request {
    fn drop(&mut self) {
        let mut state = session();
        if state.generation == self.generation && state.fetching == Some(self.job) {
            state.fetching = None;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn requires_an_exact_authorized_part() {
        let bvid = "BVabcdef1234";
        let mut view = json!({"code":0,"data":{"bvid":bvid,"rights":{"download":1},"pages":[{"cid":111,"duration":185},{"cid":222,"duration":2000}]}});
        assert_eq!(validate(bvid, "111").unwrap(), 111);
        assert!(validate("https://invalid", "1").is_err());
        assert!(validate(bvid, "-1").is_err());
        assert!(validate(bvid, "1/2").is_err());
        assert!(check_part(&view, bvid, 111).is_ok());
        assert!(check_part(&view, bvid, 222).is_err());
        assert!(check_part(&view, bvid, 333).is_err());
        assert!(check_part(&view, "BVaaaabbbbcc", 111).is_err());
        view["data"]["rights"]["download"] = json!(0);
        assert!(check_part(&view, bvid, 111).is_err());
    }
    #[test]
    fn failed_or_cancelled_download_only_removes_its_own_picture() {
        let root = std::env::temp_dir().join(format!("biu-frames-{:032x}", rand::random::<u128>()));
        let file = PictureFile::new(&root).unwrap();
        let path = file.0.clone();
        let keep = root.join("user.mp4");
        fs::write(&keep, b"not a temporary capture").unwrap();
        fs::write(&path, b"partial").unwrap();
        drop(file);
        assert!(!path.exists());
        assert!(!path.parent().unwrap().exists());
        assert!(keep.is_file());
        fs::remove_dir_all(root).unwrap();
    }
}

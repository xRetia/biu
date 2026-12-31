//! 一键提取只按歌曲身份找已获准的本地文件，不接受前端传入的路径或 URL。
use super::{local_path, local_video, EXTENSIONS};
use crate::services::{download::DownloadTask, local_music};
use std::path::{Path, PathBuf};

#[derive(serde::Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Target {
    Online { bvid: String, cid: String },
    Local { id: String },
}

pub fn matches_download(task: &DownloadTask, bvid: &str, cid: &str) -> bool {
    !bvid.is_empty()
        && !cid.is_empty()
        && task.status == "completed"
        && task.output_file_type == "video"
        && task.bvid.as_deref() == Some(bvid)
        && task.cid.as_ref().is_some_and(|value| match value {
            serde_json::Value::String(s) => s == cid,
            serde_json::Value::Number(n) => n.is_u64() && n.to_string() == cid,
            _ => false,
        })
}

fn usable(path: &Path) -> bool {
    local_video(path) && std::fs::symlink_metadata(path).is_ok_and(|m| m.is_file() && m.len() > 0)
}

pub fn downloaded(tasks: &[DownloadTask], bvid: &str, cid: &str) -> Option<PathBuf> {
    tasks
        .iter()
        .filter(|t| matches_download(t, bvid, cid))
        .filter_map(|t| {
            Some((
                t.created_time.unwrap_or_default(),
                Path::new(t.save_path.as_ref()?),
            ))
        })
        .filter(|(_, p)| usable(p))
        .max_by_key(|(created, _)| *created)
        .map(|(_, p)| p.to_owned())
}

// 仅查设置中已添加的本地音乐目录，沿用音乐库的稳定 ID。多份同名视频可能是不同剪辑，不猜版本。
pub fn companion(dirs: &[String], id: &str) -> Result<(PathBuf, Option<u64>), String> {
    if id.len() != 32 || !id.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err("本地歌曲标识无效，请重新扫描音乐库".into());
    }
    for dir in dirs.iter().map(Path::new).filter(|p| local_path(p)) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if !path
                .extension()
                .and_then(|s| s.to_str())
                .is_some_and(|ext| {
                    local_music::AUDIO_EXTS
                        .iter()
                        .any(|s| s.eq_ignore_ascii_case(ext))
                })
                || !entry.file_type().is_ok_and(|f| f.is_file())
                || local_music::audio_id(&path) != id
            {
                continue;
            }
            let mut candidates = EXTENSIONS
                .iter()
                .map(|ext| path.with_extension(ext))
                .filter(|p| usable(p));
            if let Some(first) = candidates.next() {
                if candidates.next().is_some() {
                    return Err("同目录有多个同名视频，请在「从视频提取歌词」中选择版本".into());
                }
                let duration =
                    local_music::read_duration(&path).map(|s| (s * 1000.).round() as u64);
                return Ok((first, duration));
            }
        }
    }
    Err("没有找到与本地歌曲同目录、同名的视频，可在「从视频提取歌词」中手动选择".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs;

    fn movie(path: &Path, stamp: u64) -> DownloadTask {
        serde_json::from_value(json!({"id":"d","bvid":"BV_test","cid":10,"outputFileType":"video","status":"completed","createdTime":stamp,"savePath":path})).unwrap()
    }

    #[test]
    fn selects_latest_available_completed_part_and_never_a_title_match() {
        let base = std::env::temp_dir().join(format!("biu-match-{:032x}", rand::random::<u128>()));
        fs::create_dir(&base).unwrap();
        let file = base.join("test.mp4");
        fs::write(&file, b"ok").unwrap();
        let alternate = base.join("second.mkv");
        fs::write(&alternate, b"ok").unwrap();
        let mut list = vec![
            movie(&file, 3),
            movie(&alternate, 6),
            movie(&base.join("missing.mp4"), 9),
        ];
        assert_eq!(
            downloaded(&list, "BV_test", "10").as_ref(),
            Some(&alternate)
        );
        for (bv, cid) in [
            ("BV_test", "11"),
            ("BV_other", "10"),
            ("BV_test", ""),
            ("", "10"),
        ] {
            assert!(downloaded(&list, bv, cid).is_none());
        }
        list[1].status = "downloading".into();
        list[0].cid = Some(json!("10"));
        assert_eq!(downloaded(&list, "BV_test", "10").as_ref(), Some(&file));
        list[0].output_file_type = "audio".into();
        assert!(downloaded(&list, "BV_test", "10").is_none());
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn local_music_must_be_in_a_selected_directory_with_one_companion() {
        let base = std::env::temp_dir().join(format!("biu-pair-{:032x}", rand::random::<u128>()));
        fs::create_dir(&base).unwrap();
        let audio = base.join("track.flac");
        fs::write(&audio, b"audio").unwrap();
        let id = local_music::audio_id(&audio);
        let dirs = [base.to_string_lossy().to_string()];
        assert!(companion(&dirs, &id).is_err());
        let video = audio.with_extension("mp4");
        fs::write(&video, b"video").unwrap();
        assert!(companion(&[], &id).is_err());
        assert!(companion(&dirs, "not-a-path").is_err());
        assert_eq!(companion(&dirs, &id).unwrap().0, video);
        fs::write(audio.with_extension("mkv"), b"second version").unwrap();
        assert!(companion(&dirs, &id).is_err());
        fs::remove_dir_all(base).unwrap();
    }
}

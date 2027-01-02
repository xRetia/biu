//! 视频歌词的源文件授权与单任务生命周期。主进程只代理预览、接收进度及文本。
pub mod api_config;
mod auto_region;
mod captions;
mod frames;
mod lines;
mod model;
mod ocr;
pub mod online;
pub mod pack;
mod reader;
mod reading;
mod remote;
pub mod source;
mod transcript;
mod upright;
mod voice;
mod worker;

use std::fs::{File, OpenOptions};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Shutdown, TcpStream};
use std::os::windows::{
    fs::OpenOptionsExt,
    io::{AsRawHandle, FromRawHandle, OwnedHandle},
    process::CommandExt,
};
use std::path::{Component, Path, PathBuf, Prefix};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, MutexGuard, Weak};

pub use worker::{run_worker_if_requested, Analysis, Options, Progress};

pub const EXTENSIONS: &[&str] = &["mp4", "m4v", "mov", "mkv", "webm"];
const CANCELLED: &str = "已取消视频歌词提取";
const BUSY: &str = "正在提取上一段视频，请先取消";
const NO_SOURCE: &str = "视频已切换，请重新选择文件";

#[derive(serde::Serialize)]
pub struct Preview {
    id: String,
    name: String,
    url: String,
    #[serde(rename = "audioDurationMs", skip_serializing_if = "Option::is_none")]
    pub audio_duration_ms: Option<u64>,
}

struct Source {
    id: String,
    path: PathBuf,
    // 选中至校对结束期间不允许其他进程替换文件或改写内容。
    _file: File,
    // 先释放文件句柄再清理临时画面，用户选择的本地文件不会设置此字段。
    _temporary: Option<online::PictureFile>,
    last_job: u32,
    previews: Vec<Weak<TcpStream>>,
}

impl Drop for Source {
    fn drop(&mut self) {
        for stream in self.previews.iter().filter_map(Weak::upgrade) {
            let _ = stream.shutdown(Shutdown::Both);
        }
    }
}

pub(super) struct PreviewStream {
    pub file: File,
    pub mime: &'static str,
    _lease: Arc<TcpStream>,
}

struct Active {
    id: String,
    job: u32,
    child: Child,
    _limit: OwnedHandle,
    /// 已经把看图模型的设置交给识别进程，正在发送或即将发送图片。
    sending: bool,
}

impl Active {
    /// 向识别进程补充一行内容。
    fn tell(&mut self, line: &impl serde::Serialize) -> Result<(), String> {
        let error = "与提取任务的连接已断开";
        let mut text = serde_json::to_vec(line).map_err(|_| error)?;
        text.push(b'\n');
        let pipe = self.child.stdin.as_mut().ok_or(error)?;
        pipe.write_all(&text).map_err(|_| error.into())
    }
}

// 同一 EXE 中只有临时进程加入 Windows 作业对象。即使媒体损坏也不会无限分配，
// 主进程异常退出导致句柄关闭时，系统会一并终止仍在解码的子进程。
fn limits() -> Result<OwnedHandle, String> {
    use windows::Win32::{Foundation::HANDLE, System::JobObjects::*};
    let error = "无法为字幕任务设置资源限制";
    let info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
        BasicLimitInformation: JOBOBJECT_BASIC_LIMIT_INFORMATION {
            LimitFlags: JOB_OBJECT_LIMIT_PROCESS_MEMORY | JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            ..Default::default()
        },
        ProcessMemoryLimit: 384 * 1024 * 1024,
        ..Default::default()
    };
    // SAFETY: 匿名作业对象由当前进程独占，OwnedHandle 在所有错误分支上负责关闭。
    unsafe {
        let handle = CreateJobObjectW(None, None).map_err(|_| error)?;
        let owned = OwnedHandle::from_raw_handle(handle.0);
        SetInformationJobObject(
            HANDLE(owned.as_raw_handle()),
            JobObjectExtendedLimitInformation,
            std::ptr::from_ref(&info).cast(),
            std::mem::size_of_val(&info) as u32,
        )
        .map_err(|_| error)?;
        // 占用上限由系统执行，视频再复杂也不会挤占播放。旧系统或远程桌面策略不支持时，
        // 仍有线程数限制，不影响提取。
        let cpus = std::thread::available_parallelism().map_or(1, |n| n.get() as u32);
        let mut rate = JOBOBJECT_CPU_RATE_CONTROL_INFORMATION {
            ControlFlags: JOB_OBJECT_CPU_RATE_CONTROL_ENABLE | JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP,
            ..Default::default()
        };
        rate.Anonymous.CpuRate = cpu_rate(cpus);
        let _ = SetInformationJobObject(
            HANDLE(owned.as_raw_handle()),
            JobObjectCpuRateControlInformation,
            std::ptr::from_ref(&rate).cast(),
            std::mem::size_of_val(&rate) as u32,
        );
        Ok(owned)
    }
}

// 提取最多占整机处理器的份额，单位万分之一。核心较少的电脑至少给一个核心，否则等待过久。
fn cpu_rate(cpus: u32) -> u32 {
    (10_000 / cpus.max(1)).max(700)
}

impl Drop for Active {
    fn drop(&mut self) {
        // 即使解码器正阻塞，也能在取消或关闭窗口时及时回收。
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

struct Session {
    source: Option<Source>,
    active: Option<Active>,
    generation: u64,
    fetching: Option<u32>,
    last_fetch: u32,
}

static SESSION: Mutex<Session> = Mutex::new(Session {
    source: None,
    active: None,
    generation: 0,
    fetching: None,
    last_fetch: 0,
});

fn session() -> MutexGuard<'static, Session> {
    SESSION.lock().unwrap_or_else(|e| e.into_inner())
}

fn local_path(path: &Path) -> bool {
    path.is_absolute()
        && matches!(path.components().next(),Some(Component::Prefix(p)) if matches!(p.kind(),Prefix::Disk(_)|Prefix::VerbatimDisk(_)))
        && !path
            .components()
            .skip(1)
            .any(|part| part.as_os_str().to_string_lossy().contains(':'))
}

fn local_video(path: &Path) -> bool {
    local_path(path)
        && path
            .extension()
            .and_then(|s| s.to_str())
            .is_some_and(|ext| EXTENSIONS.iter().any(|x| ext.eq_ignore_ascii_case(x)))
}

pub fn begin_selection() -> Result<u64, String> {
    let mut state = session();
    if state.active.is_some() {
        return Err(BUSY.into());
    }
    state.generation = state.generation.wrapping_add(1);
    state.fetching = None;
    Ok(state.generation)
}

pub fn open(path: &Path, generation: u64) -> Result<Preview, String> {
    open_source(path, generation, None)
}

fn open_source(
    path: &Path,
    generation: u64,
    temporary: Option<online::PictureFile>,
) -> Result<Preview, String> {
    if !local_video(path) {
        return Err("请选择本地视频文件".into());
    }
    let path = path.canonicalize().map_err(|_| "视频文件不存在或不可用")?;
    if !local_video(&path) {
        return Err("仅支持本机磁盘上的视频".into());
    }
    let file = OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(&path)
        .map_err(|_| "视频不存在或正在写入，请稍后重试")?;
    if !file.metadata().is_ok_and(|m| m.is_file() && m.len() > 0) {
        return Err("请选择非空的视频文件".into());
    }
    let name = path
        .file_name()
        .ok_or(NO_SOURCE)?
        .to_string_lossy()
        .into_owned();
    let id = format!("{:032x}", rand::random::<u128>());
    let url = super::audio_proxy::video_preview_url(&id)?;
    let mut state = session();
    if state.generation != generation {
        return Err(CANCELLED.into());
    }
    if state.active.is_some() {
        return Err(BUSY.into());
    }
    state.source = Some(Source {
        id: id.clone(),
        path,
        _file: file,
        _temporary: temporary,
        last_job: 0,
        previews: Vec::new(),
    });
    Ok(Preview {
        id,
        name,
        url,
        audio_duration_ms: None,
    })
}

pub(super) fn preview_stream(id: &str, socket: &TcpStream) -> Option<PreviewStream> {
    let mut state = session();
    let source = state.source.as_mut().filter(|s| s.id == id)?;
    source.previews.retain(|s| s.strong_count() > 0);
    if source.previews.len() >= 16 {
        return None;
    }
    let lease = Arc::new(socket.try_clone().ok()?);
    lease
        .set_write_timeout(Some(std::time::Duration::from_secs(15)))
        .ok()?;
    // 各个 Range 请求独立定位，避免共享 Windows 文件指针。切换或释放源时中止旧连接。
    let file = File::open(&source.path).ok()?;
    source.previews.push(Arc::downgrade(&lease));
    let mime = match source
        .path
        .extension()?
        .to_str()?
        .to_ascii_lowercase()
        .as_str()
    {
        "webm" => "video/webm",
        "mkv" => "video/x-matroska",
        "mov" => "video/quicktime",
        _ => "video/mp4",
    };
    Some(PreviewStream {
        file,
        mime,
        _lease: lease,
    })
}

// 安装和提取共用同一个递增任务号。迟到的取消不能影响新视频和下一次安装。
pub fn check_install(id: &str, job: u32) -> Result<(), String> {
    let state = session();
    if !state
        .source
        .as_ref()
        .is_some_and(|s| s.id == id && job > s.last_job)
    {
        return Err(CANCELLED.into());
    }
    if state.active.is_some() {
        return Err(BUSY.into());
    }
    Ok(())
}

pub fn cancel(id: &str, job: u32) {
    let mut state = session();
    if id == "online" {
        state.last_fetch = state.last_fetch.max(job);
        if state.fetching == Some(job) {
            state.generation = state.generation.wrapping_add(1);
            state.fetching = None;
        }
        return;
    }
    if let Some(source) = state.source.as_mut().filter(|s| s.id == id) {
        // cancel 可能早于 spawn_blocking 内实际创建进程。
        source.last_job = source.last_job.max(job);
    }
    if state
        .active
        .as_ref()
        .is_some_and(|a| a.id == id && a.job == job)
    {
        state.active.take();
    }
}

pub fn release(id: &str) {
    let mut state = session();
    if state.source.as_ref().is_some_and(|s| s.id == id) {
        state.active.take();
        state.source.take();
    }
}

/// 启动时调用，此时还没有提取任务。
pub fn sweep(cache: &Path) {
    online::sweep(cache);
}

pub fn shutdown() {
    let mut state = session();
    state.generation = state.generation.wrapping_add(1);
    state.fetching = None;
    state.last_fetch = 0;
    state.active.take();
    state.source.take();
}

/// 用户关闭、删除或更换了看图模型。正在进行的提取不再发送图片，其余字幕用本机读数。
pub(super) fn stop_remote() {
    if let Some(task) = session().active.as_mut().filter(|a| a.sending) {
        // 写入失败说明识别进程已经结束。
        let _ = task.tell(&"stop");
    }
}

struct Run<'a>(&'a str, u32);
impl Drop for Run<'_> {
    fn drop(&mut self) {
        cancel(self.0, self.1)
    }
}

pub fn extract(
    options: Options,
    model_dir: Option<PathBuf>,
    remote: bool,
    choose: impl Fn() -> worker::RemoteChoice,
    mut progress: impl FnMut(Progress) -> Result<(), String>,
) -> Result<Analysis, String> {
    let (pipe, _run) = {
        let mut state = session();
        if state.active.is_some() {
            return Err(BUSY.into());
        }
        let source = state
            .source
            .as_mut()
            .filter(|s| s.id == options.source_id)
            .ok_or(NO_SOURCE)?;
        if options.job_id <= source.last_job {
            return Err(CANCELLED.into());
        }
        source.last_job = options.job_id;
        let mut request = serde_json::to_vec(&(&source.path, &options, model_dir, remote))
            .map_err(|_| "无法生成识别参数")?;
        request.push(b'\n');
        if request.len() as u64 > worker::MAX_REQUEST {
            return Err("文件路径过长".into());
        }
        let mut task = Active {
            id: source.id.clone(),
            job: options.job_id,
            _limit: limits()?,
            sending: false,
            child: Command::new(std::env::current_exe().map_err(|_| "找不到播放器程序")?)
                .arg(worker::ARG)
                // 在繁忙的机器上低优先级进程可能数分钟得不到运行时间。
                // 保持普通调度，限制解码和模型的并行度，保留作业的内存上限。
                .creation_flags(0x08000000) // CREATE_NO_WINDOW
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|_| "无法启动本地提取任务")?,
        };
        // 提供路径前先纳入资源限制，失败时由 Active::drop 回收尚在等输入的子进程。
        unsafe {
            use windows::Win32::{
                Foundation::HANDLE, System::JobObjects::AssignProcessToJobObject,
            };
            AssignProcessToJobObject(
                HANDLE(task._limit.as_raw_handle()),
                HANDLE(task.child.as_raw_handle()),
            )
            .map_err(|_| "系统无法隔离字幕处理任务")?;
        }
        let pipe = task.child.stdout.take().ok_or("无法读取提取进度")?;
        task.child
            .stdin
            .as_mut()
            .ok_or("无法连接提取任务")?
            .write_all(&request)
            .map_err(|_| "无法发送识别参数")?;
        state.active = Some(task);
        (pipe, Run(&options.source_id, options.job_id))
    };
    let mut input = BufReader::new(pipe);
    let mut line = String::new();
    loop {
        line.clear();
        let len = input
            .by_ref()
            .take(worker::MAX_REPLY)
            .read_line(&mut line)
            .map_err(|_| "无法读取识别结果")?;
        if !session()
            .active
            .as_ref()
            .is_some_and(|a| a.id == options.source_id && a.job == options.job_id)
        {
            return Err(CANCELLED.into());
        }
        if len == 0 || !line.ends_with('\n') {
            return Err(
                "提取进程中断，可能是解码不支持或达到内存上限。请尝试较低分辨率的视频。".into(),
            );
        }
        match serde_json::from_str(&line).map_err(|_| "无法解析识别结果")? {
            worker::Reply::Progress(update) => progress(update)?,
            worker::Reply::AskRemote => {
                let mut state = session();
                let task = state.active.as_mut().ok_or(CANCELLED)?;
                let choice = choose();
                task.sending = matches!(choice, Ok(Some(_)));
                task.tell(&choice)?;
            }
            worker::Reply::Finished(result) => return result,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn switching_source_or_reloading_revokes_live_connections_and_pending_dialogs() {
        super::super::audio_proxy::start(None).unwrap();
        let tmp =
            std::env::temp_dir().join(format!("biu-preview-{:032x}.mp4", rand::random::<u128>()));
        std::fs::write(&tmp, b"preview").unwrap();
        let ticket = begin_selection().unwrap();
        let first = open(&tmp, ticket).unwrap();
        assert!(check_install(&first.id, 1).is_ok());
        cancel(&first.id, 1);
        assert!(check_install(&first.id, 1).is_err());
        assert!(check_install(&first.id, 2).is_ok());
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let mut client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        client
            .set_read_timeout(Some(std::time::Duration::from_secs(2)))
            .unwrap();
        let (server, _) = listener.accept().unwrap();
        let pending = preview_stream(&first.id, &server).unwrap();
        let second = open(&tmp, begin_selection().unwrap()).unwrap();
        assert!(check_install(&first.id, 2).is_err());
        assert!(check_install(&second.id, 1).is_ok());
        assert!(preview_stream(&first.id, &server).is_none());
        assert_eq!(client.read(&mut [0]).unwrap(), 0);
        drop(pending);
        release(&first.id);
        assert_eq!(session().source.as_ref().unwrap().id, second.id);
        let old = begin_selection().unwrap();
        shutdown();
        assert!(open(&tmp, old).is_err());
        assert!(session().source.is_none());
        std::fs::remove_file(tmp).unwrap();
    }

    #[test]
    fn only_accepts_absolute_local_videos() {
        for path in [r"C:\test\movie.MP4", r"\\?\D:\视频\测试.mkv"] {
            assert!(local_video(Path::new(path)));
        }
        for path in [
            r"\\host\share\movie.mp4",
            r"\\?\UNC\host\share\movie.mp4",
            r"C:\file.txt",
            r"C:\film.mp4:stream.mp4",
            r"C:\a:b.mp4",
            "https://example.invalid/film.mp4",
            "relative.mp4",
        ] {
            assert!(!local_video(Path::new(path)));
        }
    }
}

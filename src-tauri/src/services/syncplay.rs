use std::io::{BufRead, BufReader, Write};
use std::net::{Shutdown, TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use tauri::{AppHandle, Emitter};

const EVENT_MESSAGE: &str = "syncplay-message";
const EVENT_CLOSED: &str = "syncplay-closed";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/** 写入超时：网络异常时写线程退出，不占住命令线程 */
const WRITE_TIMEOUT: Duration = Duration::from_secs(5);
/** 后台心跳：界面被后台节流导致 JS 定时器停摆时，由 Rust 侧补发 State 保持连接 */
const HEARTBEAT_IDLE: Duration = Duration::from_secs(4);

#[derive(Default)]
struct HeartbeatState {
    playback: Option<(f64, bool, Instant)>,
    server_ignore: Option<u64>,
    last_outgoing: Option<Instant>,
}

struct SyncplayConn {
    writer: Sender<String>,
    stop: Arc<AtomicBool>,
    stream: TcpStream,
    heartbeat: Arc<Mutex<HeartbeatState>>,
}

#[derive(Clone, Default)]
pub struct SyncplayManager {
    conn: Arc<Mutex<Option<SyncplayConn>>>,
    connect_lock: Arc<Mutex<()>>,
}

impl SyncplayManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn connect(&self, app: AppHandle, host: &str, port: u16) -> Result<(), String> {
        let _guard = self
            .connect_lock
            .lock()
            .map_err(|_| "连接状态异常".to_string())?;
        self.disconnect();
        let host = host.trim();
        if host.is_empty() {
            return Err("服务器地址不能为空".to_string());
        }
        let addr = (host, port)
            .to_socket_addrs()
            .map_err(|error| format!("无法解析服务器地址: {error}"))?
            .next()
            .ok_or_else(|| "无法解析服务器地址".to_string())?;
        crate::services::logger::write("INFO", &format!("[syncplay-tcp] connecting {}:{}", host, port));
        let stream = TcpStream::connect_timeout(&addr, CONNECT_TIMEOUT).map_err(|error| {
            crate::services::logger::write(
                "WARN",
                &format!("[syncplay-tcp] connect {}:{} failed: {}", host, port, error),
            );
            format!("连接服务器失败: {error}")
        })?;
        crate::services::logger::write("INFO", &format!("[syncplay-tcp] connected {}:{}", host, port));
        stream.set_nodelay(true).ok();
        let mut writer = stream
            .try_clone()
            .map_err(|error| format!("初始化连接失败: {error}"))?;
        let _ = writer.set_write_timeout(Some(WRITE_TIMEOUT));
        let reader = BufReader::new(stream);
        let shutdown_stream = reader
            .get_ref()
            .try_clone()
            .map_err(|error| format!("初始化连接失败: {error}"))?;
        let stop = Arc::new(AtomicBool::new(false));
        let heartbeat = Arc::new(Mutex::new(HeartbeatState::default()));

        // 单写线程：严格按入队顺序写行
        let (tx, rx) = mpsc::channel::<String>();
        let writer_stop = stop.clone();
        std::thread::spawn(move || {
            while let Ok(line) = rx.recv() {
                if writer_stop.load(Ordering::SeqCst) {
                    break;
                }
                let ok = writer.write_all(line.as_bytes()).is_ok()
                    && writer.write_all(b"\r\n").is_ok()
                    && writer.flush().is_ok();
                if !ok {
                    break;
                }
            }
            let _ = writer.shutdown(Shutdown::Both);
        });

        let stop_flag = stop.clone();
        let emit_app = app.clone();
        let reader_heartbeat = heartbeat.clone();
        std::thread::spawn(move || {
            let mut reason = String::from("连接已断开");
            for line in reader.lines() {
                if stop_flag.load(Ordering::SeqCst) {
                    return;
                }
                match line {
                    Ok(text) => {
                        let text = text.trim();
                        if !text.is_empty() {
                            update_heartbeat_playback(&reader_heartbeat, text);
                            let _ = emit_app.emit_to("main", EVENT_MESSAGE, text.to_string());
                        }
                    }
                    Err(error) => {
                        reason = format!("读取连接失败: {error}");
                        break;
                    }
                }
            }
            if !stop_flag.load(Ordering::SeqCst) {
                crate::services::logger::write("WARN", &format!("[syncplay-tcp] connection closed: {}", reason));
                let _ = emit_app.emit_to("main", EVENT_CLOSED, reason);
            }
        });

        // 后台心跳线程：前端定时器在窗口最小化/遮挡时会被 WebView2 节流，
        // 超过 4 秒没有主动发送就按最近服务端时间线补发一条带 playstate 的 State
        let heartbeat_tx = tx.clone();
        let heartbeat_stop = stop.clone();
        let heartbeat_state = heartbeat.clone();
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_millis(500));
            if heartbeat_stop.load(Ordering::SeqCst) {
                break;
            }
            let line = {
                let Ok(mut guard) = heartbeat_state.lock() else {
                    break;
                };
                let now = Instant::now();
                let idle = guard
                    .last_outgoing
                    .map(|at| now.duration_since(at) >= HEARTBEAT_IDLE)
                    .unwrap_or(true);
                let Some((position, paused, received_at)) = guard.playback else {
                    continue;
                };
                if !idle {
                    continue;
                }
                let elapsed = if paused {
                    0.0
                } else {
                    now.duration_since(received_at).as_secs_f64()
                };
                guard.last_outgoing = Some(now);
                let timestamp = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|duration| duration.as_secs_f64())
                    .unwrap_or(0.0);
                let mut state = serde_json::json!({
                    "ping": {
                        "clientLatencyCalculation": timestamp,
                        "clientRtt": 0.0,
                    },
                    "playstate": {
                        "position": (position + elapsed).max(0.0),
                        "paused": paused,
                    },
                });
                if let Some(server) = guard.server_ignore {
                    state["ignoringOnTheFly"] = serde_json::json!({ "server": server });
                }
                serde_json::json!({ "State": state }).to_string()
            };
            if heartbeat_tx.send(line).is_err() {
                break;
            }
        });

        *self.conn.lock().map_err(|_| "连接状态异常".to_string())? = Some(SyncplayConn {
            writer: tx,
            stop,
            stream: shutdown_stream,
            heartbeat,
        });
        Ok(())
    }

    /// 仅入队，不阻塞；顺序由单写线程保证
    pub fn send(&self, line: &str) -> Result<(), String> {
        if line.contains('\n') || line.contains('\r') {
            return Err("消息不能包含换行".to_string());
        }
        let guard = self.conn.lock().map_err(|_| "连接状态异常".to_string())?;
        let conn = guard.as_ref().ok_or_else(|| "尚未连接服务器".to_string())?;
        let result = conn
            .writer
            .send(line.to_string())
            .map_err(|_| "连接已关闭".to_string());
        if result.is_ok() {
            if let Ok(mut heartbeat) = conn.heartbeat.lock() {
                heartbeat.last_outgoing = Some(Instant::now());
            }
        }
        result
    }

    pub fn disconnect(&self) {
        let conn = match self.conn.lock() {
            Ok(mut guard) => guard.take(),
            Err(_) => None,
        };
        if let Some(conn) = conn {
            crate::services::logger::write("INFO", "[syncplay-tcp] disconnect requested by client");
            conn.stop.store(true, Ordering::SeqCst);
            let _ = conn.stream.shutdown(Shutdown::Both);
        }
    }
}

/// 从服务端广播的 State 中提取房间播放进度，供后台心跳按时间线补发 State
fn update_heartbeat_playback(heartbeat: &Arc<Mutex<HeartbeatState>>, line: &str) {
    if !line.contains("\"State\"") {
        return;
    }
    let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
        return;
    };
    let Some(playstate) = value.get("State").and_then(|state| state.get("playstate")) else {
        return;
    };
    let position = playstate.get("position").and_then(|value| value.as_f64());
    let paused = playstate.get("paused").and_then(|value| value.as_bool());
    let server_ignore = value
        .get("State")
        .and_then(|state| state.get("ignoringOnTheFly"))
        .and_then(|ignore| ignore.get("server"))
        .and_then(|value| value.as_u64());
    if let Ok(mut guard) = heartbeat.lock() {
        if let (Some(position), Some(paused)) = (position, paused) {
            guard.playback = Some((position, paused, Instant::now()));
        }
        guard.server_ignore = server_ignore;
    }
}

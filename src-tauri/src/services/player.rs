use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use serde::Serialize;

use crate::services::audio::AudioEngine;

#[derive(Clone, Default, Serialize)]
pub struct PlayerStatus {
    pub position: f64,
    pub duration: f64,
    pub is_playing: bool,
    pub is_finished: bool,
    pub error: Option<String>,
}

enum PlayerCommand {
    Load {
        path: String,
        reply: Sender<Result<(), String>>,
    },
    Pause,
    Resume,
    Seek {
        seconds: f64,
    },
    SetVolume {
        volume: f32,
    },
    Stop,
    Status {
        reply: Sender<PlayerStatus>,
    },
}

#[derive(Clone)]
pub struct PlayerHandle {
    tx: Sender<PlayerCommand>,
    shared: Arc<Mutex<PlayerStatus>>,
}

impl PlayerHandle {
    pub fn new(initial_volume: f32) -> Self {
        let (tx, rx) = mpsc::channel::<PlayerCommand>();
        let shared = Arc::new(Mutex::new(PlayerStatus::default()));
        let shared_thread = shared.clone();

        thread::spawn(move || {
            let mut engine: Option<AudioEngine> = None;
            let mut volume = initial_volume;
            let mut status = PlayerStatus::default();

            loop {
                let command = rx.recv_timeout(Duration::from_millis(100));
                match command {
                    Ok(PlayerCommand::Load { path, reply }) => {
                        if engine.is_none() {
                            match AudioEngine::new(volume) {
                                Ok(created) => engine = Some(created),
                                Err(error) => {
                                    status.error = Some(error.clone());
                                    status.is_playing = false;
                                    status.is_finished = false;
                                    let _ = reply.send(Err(error));
                                    refresh_and_store(&engine, &mut status, &shared_thread);
                                    continue;
                                }
                            }
                        }
                        let result = match engine.as_mut() {
                            Some(audio) => {
                                audio.set_volume(volume);
                                audio.play_file(&path)
                            }
                            None => Err(String::from("音频引擎不可用")),
                        };
                        match &result {
                            Ok(()) => {
                                status.position = 0.0;
                                status.is_playing = true;
                                status.is_finished = false;
                                status.error = None;
                            }
                            Err(error) => {
                                status.error = Some(error.clone());
                                status.is_playing = false;
                                status.is_finished = false;
                            }
                        }
                        let _ = reply.send(result);
                    }
                    Ok(PlayerCommand::Pause) => {
                        if let Some(audio) = &engine {
                            audio.pause();
                        }
                        status.is_playing = false;
                    }
                    Ok(PlayerCommand::Resume) => {
                        if !status.is_finished {
                            if let Some(audio) = &engine {
                                audio.resume();
                            }
                            status.is_playing = true;
                        }
                    }
                    Ok(PlayerCommand::Seek { seconds }) => {
                        if let Some(audio) = &engine {
                            let _ = audio.seek(seconds);
                        }
                        if status.is_finished {
                            status.is_finished = false;
                            status.is_playing = true;
                            if let Some(audio) = &engine {
                                audio.resume();
                            }
                        }
                        status.position = seconds;
                    }
                    Ok(PlayerCommand::SetVolume { volume: next }) => {
                        volume = next;
                        if let Some(audio) = &mut engine {
                            audio.set_volume(next);
                        }
                    }
                    Ok(PlayerCommand::Stop) => {
                        if let Some(audio) = &mut engine {
                            audio.stop();
                        }
                        status.is_playing = false;
                        status.is_finished = false;
                        status.position = 0.0;
                    }
                    Ok(PlayerCommand::Status { reply }) => {
                        refresh_status(&engine, &mut status);
                        let _ = reply.send(status.clone());
                    }
                    Err(RecvTimeoutError::Timeout) => {}
                    Err(RecvTimeoutError::Disconnected) => break,
                }

                refresh_and_store(&engine, &mut status, &shared_thread);
            }
        });

        Self { tx, shared }
    }

    pub fn load(&self, path: String) -> Result<(), String> {
        let (reply_tx, reply_rx) = mpsc::channel();
        if self
            .tx
            .send(PlayerCommand::Load {
                path,
                reply: reply_tx,
            })
            .is_err()
        {
            return Err(String::from("音频线程已退出"));
        }
        match reply_rx.recv_timeout(Duration::from_secs(15)) {
            Ok(result) => result,
            Err(RecvTimeoutError::Timeout) => Err(String::from("音频线程响应超时")),
            Err(_) => Err(String::from("音频线程已退出")),
        }
    }

    pub fn pause(&self) {
        let _ = self.tx.send(PlayerCommand::Pause);
    }

    pub fn resume(&self) {
        let _ = self.tx.send(PlayerCommand::Resume);
    }

    pub fn seek(&self, seconds: f64) {
        let _ = self.tx.send(PlayerCommand::Seek { seconds });
    }

    pub fn set_volume(&self, volume: f32) {
        let _ = self.tx.send(PlayerCommand::SetVolume { volume });
    }

    pub fn stop(&self) {
        let _ = self.tx.send(PlayerCommand::Stop);
    }

    pub fn status(&self) -> PlayerStatus {
        let (reply_tx, reply_rx) = mpsc::channel();
        if self
            .tx
            .send(PlayerCommand::Status { reply: reply_tx })
            .is_err()
        {
            return match self.shared.lock() {
                Ok(guard) => guard.clone(),
                Err(_) => PlayerStatus::default(),
            };
        }
        match reply_rx.recv_timeout(Duration::from_secs(3)) {
            Ok(status) => status,
            Err(_) => match self.shared.lock() {
                Ok(guard) => guard.clone(),
                Err(_) => PlayerStatus::default(),
            },
        }
    }
}

fn refresh_status(engine: &Option<AudioEngine>, status: &mut PlayerStatus) {
    if let Some(audio) = engine {
        if status.is_playing {
            if audio.is_finished() {
                status.is_playing = false;
                status.is_finished = true;
            } else {
                status.position = audio.position_secs();
            }
        }
    }
}

fn refresh_and_store(
    engine: &Option<AudioEngine>,
    status: &mut PlayerStatus,
    shared: &Arc<Mutex<PlayerStatus>>,
) {
    refresh_status(engine, status);
    if let Ok(mut guard) = shared.lock() {
        *guard = status.clone();
    }
}

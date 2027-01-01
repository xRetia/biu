use std::fs::File;

use rodio::{Decoder, DeviceSinkBuilder, MixerDeviceSink, Player};

pub struct AudioEngine {
    sink: MixerDeviceSink,
    player: Option<Player>,
    volume: f32,
}

impl AudioEngine {
    pub fn new(volume: f32) -> Result<Self, String> {
        let sink = match DeviceSinkBuilder::open_default_sink() {
            Ok(sink) => sink,
            Err(error) => return Err(format!("无法打开音频输出设备: {:?}", error)),
        };
        Ok(Self {
            sink,
            player: None,
            volume,
        })
    }

    pub fn play_file(&mut self, path: &str) -> Result<(), String> {
        self.player = None;

        let file = match File::open(path) {
            Ok(file) => file,
            Err(error) => return Err(format!("打开音频文件失败: {:?}", error)),
        };
        let decoder = match Decoder::try_from(file) {
            Ok(decoder) => decoder,
            Err(error) => return Err(format!("音频解码失败: {:?}", error)),
        };

        let player = Player::connect_new(self.sink.mixer());
        player.set_volume(self.volume);
        player.append(decoder);
        player.play();
        self.player = Some(player);
        Ok(())
    }

    pub fn pause(&self) {
        if let Some(player) = &self.player {
            player.pause();
        }
    }

    pub fn resume(&self) {
        if let Some(player) = &self.player {
            player.play();
        }
    }

    pub fn stop(&mut self) {
        self.player = None;
    }

    pub fn set_volume(&mut self, volume: f32) {
        self.volume = volume;
        if let Some(player) = &self.player {
            player.set_volume(volume);
        }
    }

    pub fn seek(&self, seconds: f64) -> Result<(), String> {
        match &self.player {
            Some(player) => player
                .try_seek(std::time::Duration::from_secs_f64(seconds))
                .map_err(|error| format!("跳转失败: {:?}", error)),
            None => Ok(()),
        }
    }

    pub fn position_secs(&self) -> f64 {
        match &self.player {
            Some(player) => player.get_pos().as_secs_f32() as f64,
            None => 0.0,
        }
    }

    pub fn is_finished(&self) -> bool {
        match &self.player {
            Some(player) => player.empty(),
            None => true,
        }
    }
}

pub fn fetch_audio_bytes(url: &str) -> Result<Vec<u8>, String> {
    if !crate::services::bili::is_bilibili_url(url) {
        return Err(String::from("不支持的音频地址"));
    }
    let result = crate::services::proxy::agent().get(url)
        .header("User-Agent", crate::services::bili::USER_AGENT)
        .header("Referer", "https://www.bilibili.com/")
        .header("Origin", "https://www.bilibili.com")
        .call();
    let mut response = result.map_err(|error| format!("音频请求失败: {:?}", error))?;
    if response.status().as_u16() >= 400 {
        return Err(format!("音频请求失败: HTTP {}", response.status().as_u16()));
    }
    response
        .body_mut()
        .with_config()
        .limit(300 * 1024 * 1024)
        .read_to_vec()
        .map_err(|error| format!("读取音频失败: {:?}", error))
}

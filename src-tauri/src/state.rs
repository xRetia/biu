use std::sync::atomic::AtomicU64;
use std::sync::Arc;

use crate::services::player::PlayerHandle;

pub struct AppState {
    pub player: PlayerHandle,
    pub latest_token: Arc<AtomicU64>,
}

impl AppState {
    pub fn new(initial_volume: f32) -> Self {
        Self {
            player: PlayerHandle::new(initial_volume),
            latest_token: Arc::new(AtomicU64::new(0)),
        }
    }
}

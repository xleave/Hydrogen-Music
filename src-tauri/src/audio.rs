use rodio::{Decoder, DeviceSinkBuilder, MixerDeviceSink, Player, Source};
use serde::Serialize;
use std::{
    fs::File,
    path::Path,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

const STALE_LOAD: &str = "stale audio load";
const DEVICE_FAULT: &str = "audio output device faulted";

// A decoder without a known duration reports zero. It still has a clock.
fn bound_position(position: Duration, duration: Duration) -> Duration {
    if duration.is_zero() {
        position
    } else {
        position.min(duration)
    }
}

#[derive(Clone)]
pub struct AudioState {
    core: Arc<Mutex<AudioCore>>,
    load_generation: Arc<AtomicU64>,
    device_faulted: Arc<AtomicBool>,
}

#[derive(Default)]
struct AudioCore {
    output: Option<AudioOutput>,
}

struct AudioOutput {
    _device: MixerDeviceSink,
    player: Player,
    duration: Duration,
    loaded: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioStatus {
    position: f64,
    duration: f64,
    playing: bool,
    ended: bool,
}

impl Default for AudioState {
    fn default() -> Self {
        Self {
            core: Arc::new(Mutex::new(AudioCore::default())),
            load_generation: Arc::new(AtomicU64::new(0)),
            device_faulted: Arc::new(AtomicBool::new(false)),
        }
    }
}

impl AudioState {
    /// Reserve a native generation before any blocking decode work starts.
    /// The renderer never owns this counter, so WebView reloads cannot make
    /// otherwise valid loads look stale to the long-lived Rust process.
    pub fn reserve_load(&self) -> u64 {
        self.load_generation.fetch_add(1, Ordering::AcqRel) + 1
    }

    pub fn invalidate_pending_loads(&self) {
        self.load_generation.fetch_add(1, Ordering::AcqRel);
    }

    fn rebuild_output_if_needed(
        &self,
        core: &mut AudioCore,
        duration: Duration,
    ) -> Result<(), String> {
        if core.output.is_some() && !self.device_faulted.load(Ordering::Acquire) {
            return Ok(());
        }

        core.output = None;
        // Clear first; the error callback can set the bit again immediately if
        // the newly opened stream itself is already unhealthy.
        self.device_faulted.store(false, Ordering::Release);
        let faulted = self.device_faulted.clone();
        let device = DeviceSinkBuilder::from_default_device()
            .map_err(|error| error.to_string())?
            .with_buffer_size(rodio::cpal::BufferSize::Fixed(4096))
            .with_error_callback(move |error| {
                faulted.store(true, Ordering::Release);
                eprintln!("[native audio] {error}");
            })
            .open_sink_or_fallback()
            .map_err(|error| error.to_string())?;
        let player = Player::connect_new(device.mixer());
        core.output = Some(AudioOutput {
            _device: device,
            player,
            duration,
            loaded: false,
        });
        Ok(())
    }

    pub fn load_reserved(
        &self,
        file_path: &Path,
        autoplay: bool,
        volume: f32,
        generation: u64,
    ) -> Result<AudioStatus, String> {
        if generation != self.load_generation.load(Ordering::Acquire) {
            return Err(STALE_LOAD.to_string());
        }

        let file = File::open(file_path).map_err(|error| error.to_string())?;
        let decoder = Decoder::try_from(file).map_err(|error| error.to_string())?;
        let duration = decoder.total_duration().unwrap_or_default();

        let mut core = self.core.lock().map_err(|error| error.to_string())?;
        if generation != self.load_generation.load(Ordering::Acquire) {
            return Err(STALE_LOAD.to_string());
        }

        self.rebuild_output_if_needed(&mut core, duration)?;
        if generation != self.load_generation.load(Ordering::Acquire) {
            return Err(STALE_LOAD.to_string());
        }

        let output = core.output.as_mut().expect("audio output was initialized");
        output.player.pause();
        output.player.stop();
        output.player.set_volume(volume.clamp(0.0, 1.0));
        output.player.append(decoder);
        // Rodio resets its shared position from the audio thread. Without a
        // synchronous zero seek, the first status after replacing a source can
        // still report the previous track's position for a few milliseconds.
        // The source is already at zero, so a format-specific seek error does
        // not prevent playback; the Player still updates its position snapshot.
        let _ = output.player.try_seek(Duration::ZERO);
        output.duration = duration;
        output.loaded = true;
        if autoplay {
            output.player.play();
        }
        Ok(output.status())
    }

    pub fn play(&self) -> Result<AudioStatus, String> {
        if self.device_faulted.load(Ordering::Acquire) {
            return Err(DEVICE_FAULT.to_string());
        }
        self.with_output(|output| {
            output.player.play();
            Ok(output.status())
        })
    }

    pub fn pause(&self) -> Result<AudioStatus, String> {
        self.invalidate_pending_loads();
        self.with_output(|output| {
            output.player.pause();
            Ok(output.status())
        })
    }

    pub fn seek(&self, position: f64) -> Result<AudioStatus, String> {
        self.with_output(|output| {
            // Rodio waits for the audio callback to acknowledge a seek. A
            // disconnected device may no longer run that callback.
            if self.device_faulted.load(Ordering::Acquire) {
                return Err(DEVICE_FAULT.to_string());
            }
            let position = Duration::from_secs_f64(position.max(0.0));
            let target = bound_position(position, output.duration);
            output
                .player
                .try_seek(target)
                .map_err(|error| error.to_string())?;
            Ok(output.status())
        })
    }

    pub fn set_volume(&self, volume: f32) -> Result<(), String> {
        self.with_output(|output| {
            output.player.set_volume(volume.clamp(0.0, 1.0));
            Ok(())
        })
    }

    pub fn status(&self) -> Result<AudioStatus, String> {
        if self.device_faulted.load(Ordering::Acquire) {
            return Err(DEVICE_FAULT.to_string());
        }
        self.with_output(|output| Ok(output.status()))
    }

    pub fn position(&self) -> Option<f64> {
        // Exit must not block on an in-flight load or seek. The saved
        // checkpoint is the fallback until a source is available.
        let core = self.core.try_lock().ok()?;
        core.output
            .as_ref()
            .filter(|output| output.loaded)
            .map(|output| bound_position(output.player.get_pos(), output.duration).as_secs_f64())
    }

    pub fn stop(&self) -> Result<(), String> {
        self.invalidate_pending_loads();
        let mut core = self.core.lock().map_err(|error| error.to_string())?;
        if let Some(output) = core.output.as_mut() {
            output.player.stop();
            output.loaded = false;
        }
        Ok(())
    }

    fn with_output<T>(
        &self,
        operation: impl FnOnce(&mut AudioOutput) -> Result<T, String>,
    ) -> Result<T, String> {
        let mut core = self.core.lock().map_err(|error| error.to_string())?;
        let output = core
            .output
            .as_mut()
            .filter(|output| output.loaded)
            .ok_or_else(|| "no audio is loaded".to_string())?;
        operation(output)
    }
}

impl AudioOutput {
    fn status(&self) -> AudioStatus {
        let ended = self.loaded && self.player.empty();
        let position = if ended && !self.duration.is_zero() {
            self.duration
        } else {
            bound_position(self.player.get_pos(), self.duration)
        };
        AudioStatus {
            position: position.as_secs_f64(),
            duration: self.duration.as_secs_f64(),
            playing: self.loaded && !ended && !self.player.is_paused(),
            ended,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{bound_position, Duration};

    #[test]
    fn only_a_known_duration_limits_seeks_and_checkpoints() {
        let position = Duration::from_secs(32);
        let duration = Duration::from_secs(30);
        assert_eq!(bound_position(position, Duration::ZERO), position);
        assert_eq!(bound_position(position, duration), duration);
        assert_eq!(bound_position(duration, position), duration);
    }
}

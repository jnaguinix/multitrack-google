use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use tokio::sync::Mutex;
use crate::audio::instrument_routing::InstrumentRoutingStore;
use crate::audio::loudness::LoudnessQueue;
use crate::audio::output_ceiling::OutputLevelStore;
use crate::audio::playback::PlaybackEngine;

/// Elige la configuración de salida del dispositivo.
///
/// La caché PCM de un proyecto está a una frecuencia concreta (`required_rate`) y los feeders producen
/// audio a esa frecuencia: si la salida abre a otra, todo suena con otra velocidad y tono. Por eso, con un
/// proyecto cargado, la salida debe abrirse exactamente a esa frecuencia; si el dispositivo no la admite
/// se devuelve un error explícito en lugar de reproducir mal (A08). Sin proyecto cargado
/// (`required_rate == None`) vale la configuración por defecto del dispositivo.
pub fn resolve_output_config(
    default: cpal::SupportedStreamConfig,
    ranges: &[cpal::SupportedStreamConfigRange],
    required_rate: Option<u32>,
) -> Result<cpal::SupportedStreamConfig, String> {
    let Some(required) = required_rate else {
        return Ok(default);
    };
    if default.sample_rate() == required {
        return Ok(default);
    }
    // Primero una configuración con el mismo número de canales y formato que la predeterminada.
    let same_shape = ranges
        .iter()
        .filter(|r| r.channels() == default.channels() && r.sample_format() == default.sample_format())
        .find_map(|r| r.clone().try_with_sample_rate(required));
    if let Some(cfg) = same_shape {
        return Ok(cfg);
    }
    if let Some(cfg) = ranges
        .iter()
        .filter(|r| r.channels() == default.channels())
        .find_map(|r| r.clone().try_with_sample_rate(required))
    {
        return Ok(cfg);
    }
    Err(format!(
        "La caché del proyecto está a {required} Hz pero el dispositivo de salida opera a {} Hz y no admite {required} Hz. \
         Cambia la frecuencia en Ajustes de audio y regenera la caché nativa, o elige otro dispositivo.",
        default.sample_rate()
    ))
}

/// Frecuencia mínima aceptable para una caché PCM. Windows puede dejar la salida en un formato de teléfono
/// (8 000 o 16 000 Hz) cuando algo usa el micrófono de unos auriculares; una caché generada así suena sin
/// agudos y, si el stream queda abierto a otra frecuencia, en cámara lenta.
pub const MIN_CACHE_RATE: u32 = 44_100;
/// Frecuencia máxima aceptable (hardware de estudio).
pub const MAX_CACHE_RATE: u32 = 192_000;
/// Frecuencia de la caché cuando no se pide ninguna o la pedida no es razonable.
pub const FALLBACK_CACHE_RATE: u32 = 48_000;

/// La frecuencia a la que se genera y se busca la caché: la pedida si es razonable, y si no 48 000 Hz.
pub fn effective_cache_rate(requested: Option<u32>) -> u32 {
    match requested {
        Some(r) if (MIN_CACHE_RATE..=MAX_CACHE_RATE).contains(&r) => r,
        _ => FALLBACK_CACHE_RATE,
    }
}

/// ¿El controlador o dispositivo pedido difiere del abierto? (`None` = predeterminado de Windows.)
/// Sin stream abierto no hay nada que reabrir: se abrirá con los ajustes nuevos al reproducir.
pub fn device_change_needs_reopen(
    open: Option<&crate::audio::playback::OpenDeviceInfo>,
    requested_host: &str,
    requested_name: Option<&str>,
) -> bool {
    open.is_some_and(|o| {
        !o.requested_host.eq_ignore_ascii_case(requested_host.trim())
            || o.requested_name.as_deref() != requested_name
    })
}

/// ¿Hay que reabrir el stream? Sí si hay uno abierto a una frecuencia distinta de la de la caché cargada: los
/// feeders producen a la frecuencia de la caché y el callback consumiría a otra velocidad.
pub fn stream_needs_reopen(open_rate: Option<u32>, cache_rate: Option<u32>) -> bool {
    matches!((open_rate, cache_rate), (Some(open), Some(cache)) if open != cache)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AudioSettings {
    pub host: String,
    pub device_name: Option<String>,
    pub sample_rate: Option<u32>,
    pub buffer_size: Option<u32>,
    pub test_channel: Option<u16>,
}

impl AudioSettings {
    /// Frecuencia de la caché PCM según los ajustes (ver `effective_cache_rate`).
    pub fn cache_rate(&self) -> u32 {
        effective_cache_rate(self.sample_rate)
    }
}

impl Default for AudioSettings {
    fn default() -> Self {
        Self {
            host: "WASAPI".to_string(),
            device_name: None,
            sample_rate: None,
            buffer_size: None,
            test_channel: Some(0),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioDeviceInfo {
    pub id: String,
    pub name: String,
    pub host: String,
    pub is_default: bool,
    pub channels: u16,
    pub default_sample_rate: u32,
    pub supported_sample_rates: Vec<u32>,
    pub min_buffer_size: Option<u32>,
    pub max_buffer_size: Option<u32>,
    pub sample_format: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestToneResult {
    pub success: bool,
    pub channel: u16,
    pub channels: u16,
    pub sample_rate: u32,
    pub duration_ms: u64,
}

#[derive(Debug)]
pub struct AudioStreamStats {
    pub underruns: AtomicU64,
    pub callbacks: AtomicU64,
    pub max_callback_duration_us: AtomicU64,
    pub min_ring_buffer_level_ms: AtomicU64,
    pub max_feeder_block_duration_us: AtomicU64,
    /// Muestras de salida que pasaron del umbral del limitador (`routing::LIMITER_KNEE`) y se suavizaron.
    pub limited_samples: AtomicU64,
    /// Muestras de salida escritas en total (para dar el porcentaje del limitador).
    pub output_samples: AtomicU64,
    /// Veces que el callback no pudo tomar un recurso (`try_lock`) y omitió trabajo, por causa. Debe quedar en 0:
    /// si sube, algún hilo del motor retiene un bloqueo que el callback necesita.
    /// Lista de pistas ocupada: el bloque entero salió en silencio.
    pub lock_miss_tracks: AtomicU64,
    /// Envolvente de fundidos ocupada: el bloque entero salió en silencio.
    pub lock_miss_fade: AtomicU64,
    /// Anillo de una pista ocupado: esa pista se saltó un bloque (se resincroniza después).
    pub lock_miss_consumer: AtomicU64,
    /// Metrónomo ocupado: ese bloque salió sin click.
    pub lock_miss_metronome: AtomicU64,
}

impl Default for AudioStreamStats {
    fn default() -> Self {
        Self {
            underruns: AtomicU64::new(0),
            callbacks: AtomicU64::new(0),
            max_callback_duration_us: AtomicU64::new(0),
            min_ring_buffer_level_ms: AtomicU64::new(u64::MAX),
            max_feeder_block_duration_us: AtomicU64::new(0),
            limited_samples: AtomicU64::new(0),
            output_samples: AtomicU64::new(0),
            lock_miss_tracks: AtomicU64::new(0),
            lock_miss_fade: AtomicU64::new(0),
            lock_miss_consumer: AtomicU64::new(0),
            lock_miss_metronome: AtomicU64::new(0),
        }
    }
}

impl AudioStreamStats {
    pub fn reset(&self) {
        self.underruns.store(0, Ordering::Relaxed);
        self.callbacks.store(0, Ordering::Relaxed);
        self.max_callback_duration_us.store(0, Ordering::Relaxed);
        self.min_ring_buffer_level_ms.store(u64::MAX, Ordering::Relaxed);
        self.max_feeder_block_duration_us.store(0, Ordering::Relaxed);
        self.limited_samples.store(0, Ordering::Relaxed);
        self.output_samples.store(0, Ordering::Relaxed);
        self.lock_miss_tracks.store(0, Ordering::Relaxed);
        self.lock_miss_fade.store(0, Ordering::Relaxed);
        self.lock_miss_consumer.store(0, Ordering::Relaxed);
        self.lock_miss_metronome.store(0, Ordering::Relaxed);
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioStreamStatsSnapshot {
    pub underruns: u64,
    pub callbacks: u64,
    pub max_callback_duration_us: u64,
    pub min_ring_buffer_level_ms: Option<u64>,
    pub max_feeder_block_duration_us: u64,
    pub limited_samples: u64,
    pub output_samples: u64,
    /// Bloques omitidos por causa: lista de pistas ocupada (el bloque sale en silencio).
    #[serde(default)]
    pub lock_miss_tracks: u64,
    /// Bloques omitidos por causa: envolvente de fundidos ocupada (silencio).
    #[serde(default)]
    pub lock_miss_fade: u64,
    /// Pistas que se saltaron un bloque por tener su anillo ocupado.
    #[serde(default)]
    pub lock_miss_consumer: u64,
    /// Bloques sin click por tener el metrónomo ocupado.
    #[serde(default)]
    pub lock_miss_metronome: u64,
}

pub struct AudioEngineState {
    pub active_test_stream: Arc<Mutex<Option<cpal::Stream>>>,
    pub test_tone_gen: Arc<AtomicU64>,
    pub settings_path: PathBuf,
    pub current_settings: Mutex<AudioSettings>,
    pub stats: Arc<AudioStreamStats>,
    pub import_cancellation: Mutex<std::collections::HashMap<String, Arc<AtomicBool>>>,
    pub playback: Arc<PlaybackEngine>,
    /// Cola de análisis de sonoridad (un hilo, en segundo plano; se detiene mientras suena algo).
    pub loudness: Arc<LoudnessQueue>,
    /// Ruteo de salidas y perfiles por dispositivo (`audio_routing.json`, v2 con migración desde v1).
    pub routing_store: std::sync::Mutex<InstrumentRoutingStore>,
    /// Ventana de salida (piso y techo para música, `output_level.json`).
    pub output_level_store: std::sync::Mutex<OutputLevelStore>,
    /// Última lista conocida de dispositivos ASIO (para conservar metadatos mientras un stream ASIO está abierto).
    pub cached_asio_devices: std::sync::Mutex<Vec<AudioDeviceInfo>>,
}

impl AudioEngineState {
    pub fn new(settings_path: PathBuf) -> Self {
        let initial_settings = load_settings_from_disk(&settings_path).unwrap_or_default();
        let routing_store = InstrumentRoutingStore::load(&settings_path.with_file_name("audio_routing.json"));
        let output_level_store = OutputLevelStore::load(&settings_path.with_file_name("output_level.json"));
        let stats = Arc::new(AudioStreamStats::default());
        let playback = Arc::new(PlaybackEngine::new(Arc::clone(&stats)));
        playback.music_ceiling.apply(&output_level_store.get());
        let loudness = Arc::new(LoudnessQueue::new(Arc::clone(&playback.is_playing)));
        Self {
            active_test_stream: Arc::new(Mutex::new(None)),
            test_tone_gen: Arc::new(AtomicU64::new(0)),
            settings_path,
            current_settings: Mutex::new(initial_settings),
            stats: Arc::clone(&stats),
            import_cancellation: Mutex::new(std::collections::HashMap::new()),
            playback,
            loudness,
            routing_store: std::sync::Mutex::new(routing_store),
            output_level_store: std::sync::Mutex::new(output_level_store),
            cached_asio_devices: std::sync::Mutex::new(Vec::new()),
        }
    }

    pub async fn create_import_cancel_flag(&self, project_id: &str) -> Arc<AtomicBool> {
        let flag = Arc::new(AtomicBool::new(false));
        let mut map = self.import_cancellation.lock().await;
        map.insert(project_id.to_string(), Arc::clone(&flag));
        flag
    }

    pub async fn cancel_import(&self, project_id: &str) {
        let map = self.import_cancellation.lock().await;
        if let Some(flag) = map.get(project_id) {
            flag.store(true, Ordering::Relaxed);
        }
    }

    pub async fn clear_import_cancel_flag(&self, project_id: &str) {
        let mut map = self.import_cancellation.lock().await;
        map.remove(project_id);
    }

    pub fn get_stats(&self) -> AudioStreamStatsSnapshot {
        let min_buf = self.stats.min_ring_buffer_level_ms.load(Ordering::Relaxed);
        let min_ring_buffer_level_ms = if min_buf == u64::MAX {
            None
        } else {
            Some(min_buf)
        };

        AudioStreamStatsSnapshot {
            underruns: self.stats.underruns.load(Ordering::Relaxed),
            callbacks: self.stats.callbacks.load(Ordering::Relaxed),
            max_callback_duration_us: self.stats.max_callback_duration_us.load(Ordering::Relaxed),
            min_ring_buffer_level_ms,
            max_feeder_block_duration_us: self.stats.max_feeder_block_duration_us.load(Ordering::Relaxed),
            limited_samples: self.stats.limited_samples.load(Ordering::Relaxed),
            output_samples: self.stats.output_samples.load(Ordering::Relaxed),
            lock_miss_tracks: self.stats.lock_miss_tracks.load(Ordering::Relaxed),
            lock_miss_fade: self.stats.lock_miss_fade.load(Ordering::Relaxed),
            lock_miss_consumer: self.stats.lock_miss_consumer.load(Ordering::Relaxed),
            lock_miss_metronome: self.stats.lock_miss_metronome.load(Ordering::Relaxed),
        }
    }

    pub fn reset_stats(&self) {
        self.stats.reset();
    }
}

pub fn load_settings_from_disk(path: &Path) -> Result<AudioSettings, String> {
    if !path.exists() {
        return Ok(AudioSettings::default());
    }
    let data = std::fs::read_to_string(path).map_err(|e| e.to_string())?;
    serde_json::from_str(&data).map_err(|e| e.to_string())
}

pub fn save_settings_to_disk(path: &Path, settings: &AudioSettings) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let json = serde_json::to_string_pretty(settings).map_err(|e| e.to_string())?;
    let tmp_path = path.with_extension("tmp");
    std::fs::write(&tmp_path, json).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp_path, path).map_err(|e| e.to_string())?;
    Ok(())
}

pub fn get_device_name<D: DeviceTrait>(device: &D) -> String {
    device
        .description()
        .map(|desc| desc.name().to_string())
        .unwrap_or_else(|_| device.to_string())
}

pub fn list_hosts() -> Vec<String> {
    let mut hosts = Vec::new();
    for host_id in cpal::available_hosts() {
        hosts.push(host_id.name().to_string());
    }
    if hosts.is_empty() {
        hosts.push("WASAPI".to_string());
    }
    hosts
}

pub fn list_devices(host_name: Option<&str>) -> Result<Vec<AudioDeviceInfo>, String> {
    let host = crate::audio::host::resolve_host(host_name)?;
    let _asio_guard = crate::audio::host::is_asio_host(host.id().name())
        .then(crate::audio::host::lock_asio_probe);

    let default_device_name = host.default_output_device().map(|d| get_device_name(&d));
    let devices = host.output_devices().map_err(|e| e.to_string())?;

    let mut result = Vec::new();
    for dev in devices {
        let name = get_device_name(&dev);
        let is_default = default_device_name.as_deref() == Some(&name);

        let default_config = match dev.default_output_config() {
            Ok(c) => c,
            Err(_) => continue,
        };

        let channels = default_config.channels();
        let default_sample_rate = default_config.sample_rate();
        let sample_format = crate::audio::host::sample_format_label(default_config.sample_format());

        let mut rates = Vec::new();
        if let Ok(supported) = dev.supported_output_configs() {
            for range in supported {
                let min_r = range.min_sample_rate();
                let max_r = range.max_sample_rate();
                if min_r == max_r {
                    if !rates.contains(&min_r) {
                        rates.push(min_r);
                    }
                } else {
                    for &std_rate in &[44100, 48000, 88200, 96000, 176400, 192000] {
                        if std_rate >= min_r && std_rate <= max_r && !rates.contains(&std_rate) {
                            rates.push(std_rate);
                        }
                    }
                }
            }
        }
        if rates.is_empty() {
            rates.push(default_sample_rate);
        }
        rates.sort_unstable();

        let (min_buf, max_buf) = match default_config.buffer_size() {
            cpal::SupportedBufferSize::Range { min, max } => (Some(*min), Some(*max)),
            cpal::SupportedBufferSize::Unknown => (None, None),
        };

        result.push(AudioDeviceInfo {
            id: name.clone(),
            name,
            host: host.id().name().to_string(),
            is_default,
            channels,
            default_sample_rate,
            supported_sample_rates: rates,
            min_buffer_size: min_buf,
            max_buffer_size: max_buf,
            sample_format,
        });
    }

    Ok(result)
}

pub fn play_test_tone(
    host_name: Option<&str>,
    device_name: Option<&str>,
    channel: u16,
    frequency: f32,
    duration_ms: u64,
    stats: Option<Arc<AudioStreamStats>>,
) -> Result<(cpal::Stream, TestToneResult), String> {
    let host = crate::audio::host::resolve_host(host_name)?;
    let resolved_host = host.id().name().to_string();
    let (device, resolved_name) = crate::audio::host::find_output_device(&host, device_name)?;

    let supported_config = device
        .default_output_config()
        .map_err(|e| crate::audio::host::format_audio_open_error(&resolved_host, &resolved_name, &e.to_string()))?;
    let sample_rate = supported_config.sample_rate();
    let channels = supported_config.channels();
    let target_channel = channel as usize;

    if target_channel >= channels as usize {
        return Err(format!(
            "Canal {} fuera de rango (el dispositivo sólo dispone de {} salidas)",
            channel + 1,
            channels
        ));
    }

    let sample_format = supported_config.sample_format();
    let supported_buf = *supported_config.buffer_size();
    let mut config: cpal::StreamConfig = supported_config.into();
    config.buffer_size = crate::audio::host::resolve_test_tone_buffer_size(
        &supported_buf,
        crate::audio::host::is_asio_host(&resolved_host),
    );

    let err_fn = |err| {
        tracing::error!("CPAL test tone stream error: {}", err);
    };

    let stream = crate::audio::host::build_test_tone_stream(
        &device,
        sample_format,
        config,
        channels as usize,
        sample_rate,
        target_channel,
        frequency,
        duration_ms,
        stats,
        err_fn,
    )
    .map_err(|e| crate::audio::host::format_audio_open_error(&resolved_host, &resolved_name, &e))?;

    stream
        .play()
        .map_err(|e| crate::audio::host::format_audio_open_error(&resolved_host, &resolved_name, &e.to_string()))?;

    Ok((
        stream,
        TestToneResult {
            success: true,
            channel,
            channels,
            sample_rate,
            duration_ms,
        },
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg(rate: u32) -> cpal::SupportedStreamConfig {
        cpal::SupportedStreamConfig::new(2, rate, cpal::SupportedBufferSize::Unknown, cpal::SampleFormat::F32)
    }

    fn rango(min: u32, max: u32) -> cpal::SupportedStreamConfigRange {
        cpal::SupportedStreamConfigRange::new(2, min, max, cpal::SupportedBufferSize::Unknown, cpal::SampleFormat::F32)
    }

    #[test]
    fn test_a08_sin_proyecto_cargado_vale_la_configuracion_por_defecto() {
        let c = resolve_output_config(cfg(44_100), &[rango(44_100, 44_100)], None).unwrap();
        assert_eq!(c.sample_rate(), 44_100);
    }

    #[test]
    fn test_a08_misma_frecuencia_que_la_cache_usa_la_por_defecto() {
        let c = resolve_output_config(cfg(48_000), &[], Some(48_000)).unwrap();
        assert_eq!(c.sample_rate(), 48_000);
    }

    #[test]
    fn test_a08_abre_la_salida_a_la_frecuencia_de_la_cache_si_el_dispositivo_la_admite() {
        let c = resolve_output_config(cfg(44_100), &[rango(44_100, 96_000)], Some(48_000)).unwrap();
        assert_eq!(c.sample_rate(), 48_000, "la salida debe abrirse a la frecuencia de la caché");
        assert_eq!(c.channels(), 2);
    }

    #[test]
    fn test_a08_error_explicito_si_el_dispositivo_no_admite_la_frecuencia_de_la_cache() {
        let e = resolve_output_config(cfg(44_100), &[rango(44_100, 44_100)], Some(48_000)).unwrap_err();
        assert!(e.contains("48000") && e.contains("44100"), "el mensaje debe nombrar ambas frecuencias: {e}");
    }

    #[test]
    fn test_audio_settings_default_and_serialization() {
        let settings = AudioSettings::default();
        assert_eq!(settings.host, "WASAPI");
        assert_eq!(settings.device_name, None);
        assert_eq!(settings.test_channel, Some(0));

        let json = serde_json::to_string(&settings).unwrap();
        let deserialized: AudioSettings = serde_json::from_str(&json).unwrap();
        assert_eq!(settings, deserialized);
    }

    #[test]
    fn test_save_and_load_settings() {
        let temp_dir = std::env::temp_dir().join(format!("omnitracks_test_{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        let file_path = temp_dir.join("audio_settings.json");

        let mut settings = AudioSettings::default();
        settings.device_name = Some("Test Audio Device".to_string());
        settings.sample_rate = Some(48000);
        settings.test_channel = Some(2);

        save_settings_to_disk(&file_path, &settings).unwrap();
        let loaded = load_settings_from_disk(&file_path).unwrap();
        assert_eq!(settings, loaded);

        let _ = std::fs::remove_dir_all(temp_dir);
    }

    #[test]
    fn test_list_hosts_contains_wasapi() {
        let hosts = list_hosts();
        assert!(!hosts.is_empty());
        assert!(hosts.iter().any(|h| h.eq_ignore_ascii_case("wasapi")));
    }

    #[test]
    fn test_audio_engine_state_and_stats() {
        let temp_dir = std::env::temp_dir().join(format!("omnitracks_test_stats_{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        let file_path = temp_dir.join("audio_settings.json");
        let state = AudioEngineState::new(file_path);

        let initial_stats = state.get_stats();
        assert_eq!(initial_stats.callbacks, 0);
        assert_eq!(initial_stats.underruns, 0);
        assert_eq!(initial_stats.max_callback_duration_us, 0);
        assert_eq!(initial_stats.min_ring_buffer_level_ms, None);

        state.stats.callbacks.fetch_add(42, Ordering::Relaxed);
        state.stats.underruns.fetch_add(1, Ordering::Relaxed);
        state.stats.max_callback_duration_us.store(150, Ordering::Relaxed);
        state.stats.min_ring_buffer_level_ms.store(320, Ordering::Relaxed);

        let updated_stats = state.get_stats();
        assert_eq!(updated_stats.callbacks, 42);
        assert_eq!(updated_stats.underruns, 1);
        assert_eq!(updated_stats.max_callback_duration_us, 150);
        assert_eq!(updated_stats.min_ring_buffer_level_ms, Some(320));

        state.reset_stats();
        let reset_stats = state.get_stats();
        assert_eq!(reset_stats.callbacks, 0);
        assert_eq!(reset_stats.underruns, 0);
        assert_eq!(reset_stats.max_callback_duration_us, 0);
        assert_eq!(reset_stats.min_ring_buffer_level_ms, None);

        let _ = std::fs::remove_dir_all(temp_dir);
    }

    #[test]
    fn test_una_frecuencia_de_telefono_no_se_usa_para_la_cache() {
        // Caso real (2026-11-20): Windows dejó los auriculares a 8 000 Hz y se generó la caché a esa frecuencia.
        assert_eq!(effective_cache_rate(Some(8_000)), 48_000);
        assert_eq!(effective_cache_rate(Some(16_000)), 48_000);
        assert_eq!(effective_cache_rate(Some(0)), 48_000);
        assert_eq!(effective_cache_rate(Some(10_000_000)), 48_000);
        assert_eq!(effective_cache_rate(None), 48_000);
    }

    #[test]
    fn test_las_frecuencias_normales_se_respetan() {
        for r in [44_100, 48_000, 88_200, 96_000, 192_000] {
            assert_eq!(effective_cache_rate(Some(r)), r);
        }
        let ajustes = AudioSettings { sample_rate: Some(8_000), ..AudioSettings::default() };
        assert_eq!(ajustes.cache_rate(), 48_000);
        let ajustes = AudioSettings { sample_rate: Some(44_100), ..AudioSettings::default() };
        assert_eq!(ajustes.cache_rate(), 44_100);
    }

    #[test]
    fn test_un_stream_a_otra_frecuencia_que_la_cache_se_reabre() {
        // Stream abierto a 8 000 Hz y caché a 48 000 Hz: sonaría 6 veces más lento.
        assert!(stream_needs_reopen(Some(8_000), Some(48_000)));
        assert!(stream_needs_reopen(Some(48_000), Some(44_100)));
        // Misma frecuencia, sin stream o sin proyecto cargado: no hay nada que reabrir.
        assert!(!stream_needs_reopen(Some(48_000), Some(48_000)));
        assert!(!stream_needs_reopen(None, Some(48_000)));
        assert!(!stream_needs_reopen(Some(48_000), None));
    }
}

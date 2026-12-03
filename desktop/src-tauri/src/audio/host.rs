//! Selección de controlador de audio (WASAPI / ASIO), resolución de dispositivos y conversión de formato.
//!
//! Mantiene la lógica específica multi-host y de formatos enteros (`i32`, `i24`, `i16`, `u16`) separada de
//! `output.rs` y `playback/`, garantizando cero asignaciones dinámicas dentro del callback de audio en tiempo real.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Instant;

use cpal::traits::{DeviceTrait, HostTrait};

use crate::audio::output::{get_device_name, AudioDeviceInfo, AudioStreamStats};
use crate::audio::playback::callback::BlockMixer;
use crate::audio::playback::OpenDeviceInfo;

/// Serializa las enumeraciones ASIO: `cpal`/ASIO carga un único driver global a la vez y dos consultas
/// simultáneas (p. ej. `audio_list_devices` + `audio_get_routing` al abrir Ajustes de audio) chocan con
/// `DriverAlreadyExists`. Nunca se toma en el callback de audio ni se retiene a través de un `.await`.
static ASIO_PROBE_LOCK: Mutex<()> = Mutex::new(());

pub fn lock_asio_probe() -> MutexGuard<'static, ()> {
    ASIO_PROBE_LOCK.lock().unwrap_or_else(|p| p.into_inner())
}

/// En ASIO, mientras nuestra propia reproducción está sonando con un stream abierto, NO se sondea COM/ASIO
/// (el driver activo ya ocupa la única instancia global y `cpal` devolvería una lista vacía por
/// `DriverAlreadyExists`, además de evitar perturbar un directo).
pub fn should_skip_asio_probe(
    target_host: &str,
    open: Option<&OpenDeviceInfo>,
    is_playing: bool,
    disconnected: bool,
) -> bool {
    is_asio_host(target_host)
        && is_playing
        && !disconnected
        && open.is_some_and(|o| is_asio_host(&o.host))
}

/// Construye un `AudioDeviceInfo` a partir del dispositivo realmente abierto (enriquecido con la caché si existe).
pub fn open_device_to_info(open: &OpenDeviceInfo, cached: Option<&AudioDeviceInfo>) -> AudioDeviceInfo {
    let mut rates = cached
        .map(|c| c.supported_sample_rates.clone())
        .unwrap_or_default();
    if !rates.contains(&open.sample_rate) {
        rates.push(open.sample_rate);
        rates.sort_unstable();
    }
    AudioDeviceInfo {
        id: open.name.clone(),
        name: open.name.clone(),
        host: open.host.clone(),
        is_default: cached.map_or(true, |c| c.is_default),
        channels: open.channels,
        default_sample_rate: open.sample_rate,
        supported_sample_rates: rates,
        min_buffer_size: cached.and_then(|c| c.min_buffer_size),
        max_buffer_size: cached.and_then(|c| c.max_buffer_size),
        sample_format: cached
            .map(|c| c.sample_format.clone())
            .unwrap_or_else(|| "ASIO".to_string()),
    }
}

/// Garantiza que un dispositivo ASIO abierto y sano siga figurando como conectado aunque `cpal` omita
/// listarlo por `DriverAlreadyExists`.
pub fn merge_open_asio_device(
    mut listed: Vec<AudioDeviceInfo>,
    target_host: &str,
    open: Option<&OpenDeviceInfo>,
    disconnected: bool,
    cached: &[AudioDeviceInfo],
) -> Vec<AudioDeviceInfo> {
    if !is_asio_host(target_host) || disconnected {
        return listed;
    }
    let Some(open_dev) = open.filter(|o| is_asio_host(&o.host)) else {
        return listed;
    };
    if !listed.iter().any(|d| d.name == open_dev.name) {
        let cached_match = cached.iter().find(|d| d.name == open_dev.name);
        listed.insert(0, open_device_to_info(open_dev, cached_match));
    }
    listed
}

/// Resuelve los canales de un dispositivo consultado para ruteo: si el sondeo de `cpal` no lo vio porque ya
/// está abierto en nuestro propio stream (típico en ASIO), usa los canales reales del stream abierto.
pub fn resolve_probed_channels(
    probed: Option<u16>,
    target_host: &str,
    requested_name: Option<&str>,
    open: Option<&OpenDeviceInfo>,
    disconnected: bool,
) -> Option<u16> {
    if probed.is_some() {
        return probed;
    }
    if disconnected {
        return None;
    }
    let open_dev = open?;
    if !open_dev.host.eq_ignore_ascii_case(target_host.trim()) {
        return None;
    }
    let matches_name = match requested_name {
        Some(name) => open_dev.name == name,
        None => true,
    };
    matches_name.then_some(open_dev.channels)
}

/// Fotogramas por trozo del búfer auxiliar preasignado al convertir `f32` a `i32`/`i24`/`i16`/`u16`/`f64`.
const CONVERT_CHUNK_FRAMES: usize = 4096;

/// Límite seguro por defecto para interfaces ASIO si el driver no fija un tamaño de búfer concreto.
const DEFAULT_ASIO_BUFFER_FRAMES: u32 = 256;

/// Indica si el nombre de host corresponde al controlador ASIO.
#[inline]
pub fn is_asio_host(host_name: &str) -> bool {
    host_name.trim().eq_ignore_ascii_case("asio")
}

/// Normaliza un nombre de host opcional (`"WASAPI"` por defecto, `"ASIO"`, etc.).
pub fn normalize_host_name(host_name: Option<&str>) -> String {
    match host_name.map(str::trim).filter(|s| !s.is_empty()) {
        Some(s) if s.eq_ignore_ascii_case("asio") => "ASIO".to_string(),
        Some(s) if s.eq_ignore_ascii_case("wasapi") => "WASAPI".to_string(),
        Some(s) => s.to_string(),
        None => "WASAPI".to_string(),
    }
}

/// Resuelve el host de CPAL solicitado o el predeterminado del sistema si no se indica ninguno.
pub fn resolve_host(host_name: Option<&str>) -> Result<cpal::Host, String> {
    let Some(trimmed) = host_name.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(cpal::default_host());
    };
    if let Some(host_id) = cpal::available_hosts()
        .into_iter()
        .find(|h| h.name().eq_ignore_ascii_case(trimmed))
    {
        return cpal::host_from_id(host_id).map_err(|e| e.to_string());
    }
    if is_asio_host(trimmed) {
        return Err(
            "El controlador ASIO no está disponible en esta compilación o no hay drivers ASIO instalados en Windows. \
             Usa WASAPI o compila con la característica `asio`."
                .to_string(),
        );
    }
    Err(format!("Host de audio '{trimmed}' no disponible."))
}

/// Busca el dispositivo de salida elegido dentro del host sin sustituirlo nunca por el predeterminado si falta.
pub fn find_output_device(host: &cpal::Host, device_name: Option<&str>) -> Result<(cpal::Device, String), String> {
    let host_label = host.id().name();
    let _asio_guard = is_asio_host(host_label).then(lock_asio_probe);
    match device_name.map(str::trim).filter(|s| !s.is_empty()) {
        Some(name) => {
            let devices = host.output_devices().map_err(|e| e.to_string())?;
            for dev in devices {
                let dev_name = get_device_name(&dev);
                if dev_name == name {
                    return Ok((dev, dev_name));
                }
            }
            Err(format!(
                "El dispositivo de salida «{name}» ({host_label}) no está disponible. Conéctalo o elige otro en Ajustes de audio: \
                 OmniTracks no usa otra salida en su lugar para que el click y la guía no lleguen al público."
            ))
        }
        None => {
            let dev = host.default_output_device().ok_or_else(|| {
                if is_asio_host(host_label) {
                    "No hay interfaz ASIO seleccionada o predeterminada. Elige tu interfaz USB en Ajustes de audio."
                        .to_string()
                } else {
                    "No hay dispositivo de salida predeterminado en Windows".to_string()
                }
            })?;
            let dev_name = get_device_name(&dev);
            Ok((dev, dev_name))
        }
    }
}

/// Etiqueta legible para mostrar en Ajustes de audio el formato nativo del controlador.
pub fn sample_format_label(fmt: cpal::SampleFormat) -> String {
    match fmt {
        cpal::SampleFormat::F32 => "f32".to_string(),
        cpal::SampleFormat::I32 => "i32".to_string(),
        cpal::SampleFormat::I24 => "i24".to_string(),
        cpal::SampleFormat::I16 => "i16".to_string(),
        cpal::SampleFormat::U16 => "u16".to_string(),
        cpal::SampleFormat::F64 => "f64".to_string(),
        other => format!("{other:?}"),
    }
}

/// Traduce errores crudos al abrir un stream, dando orientación clara cuando ASIO está ocupado o ausente.
pub fn format_audio_open_error(host_name: &str, device_name: &str, raw: &str) -> String {
    if is_asio_host(host_name) {
        let lower = raw.to_ascii_lowercase();
        if lower.contains("busy")
            || lower.contains("in use")
            || lower.contains("already")
            || lower.contains("occupied")
            || lower.contains("not present")
            || lower.contains("no hardware")
            || lower.contains("exclusive")
            || lower.contains("open")
        {
            return format!(
                "No se pudo abrir «{device_name}» en modo ASIO (driver ocupado o interfaz ausente). ASIO es exclusivo: \
                 cierra otro DAW o programa que esté usando la interfaz y verifica la conexión USB o su frecuencia. Detalle: {raw}"
            );
        }
    }
    format!("Error abriendo «{device_name}» ({host_name}): {raw}")
}

/// Elige el tamaño de búfer de salida seguro según el controlador (WASAPI conserva `Default`).
pub fn resolve_buffer_size(
    supported: &cpal::SupportedBufferSize,
    requested: Option<u32>,
    is_asio: bool,
) -> cpal::BufferSize {
    if !is_asio {
        return cpal::BufferSize::Default;
    }
    match supported {
        cpal::SupportedBufferSize::Range { min, max } => {
            let (lo, hi) = ((*min).min(*max), (*min).max(*max));
            let target = requested.unwrap_or(DEFAULT_ASIO_BUFFER_FRAMES).clamp(lo, hi);
            cpal::BufferSize::Fixed(target)
        }
        cpal::SupportedBufferSize::Unknown => cpal::BufferSize::Default,
    }
}

/// Elige el tamaño de búfer del tono de prueba (en ASIO respeta el búfer del panel del driver).
pub fn resolve_test_tone_buffer_size(_supported: &cpal::SupportedBufferSize, is_asio: bool) -> cpal::BufferSize {
    if is_asio {
        cpal::BufferSize::Default
    } else {
        cpal::BufferSize::Fixed(512)
    }
}

#[inline]
fn sanitize_unit(x: f32) -> f32 {
    if x.is_finite() {
        x.clamp(-1.0, 1.0)
    } else {
        0.0
    }
}

#[inline]
pub fn f32_to_i32_sample(x: f32) -> i32 {
    let v = sanitize_unit(x) as f64;
    (v * i32::MAX as f64)
        .round()
        .clamp(i32::MIN as f64, i32::MAX as f64) as i32
}

#[inline]
pub fn f32_to_i24_sample(x: f32) -> cpal::I24 {
    let v = sanitize_unit(x) as f64;
    let scaled = (v * 8_388_607.0)
        .round()
        .clamp(-8_388_608.0, 8_388_607.0) as i32;
    cpal::I24::new_unchecked(scaled)
}

#[inline]
pub fn f32_to_i16_sample(x: f32) -> i16 {
    let v = sanitize_unit(x);
    (v * i16::MAX as f32)
        .round()
        .clamp(i16::MIN as f32, i16::MAX as f32) as i16
}

#[inline]
pub fn f32_to_u16_sample(x: f32) -> u16 {
    let v = sanitize_unit(x) * 0.5 + 0.5;
    (v * u16::MAX as f32).round().clamp(0.0, u16::MAX as f32) as u16
}

#[inline]
pub fn f32_to_f64_sample(x: f32) -> f64 {
    sanitize_unit(x) as f64
}

/// Rellena `out` por trozos usando un búfer `scratch: &mut [f32]` preasignado, sin asignar memoria.
pub fn render_chunked_into<T, F, C>(
    out: &mut [T],
    scratch: &mut [f32],
    channels: usize,
    mut fill_f32: F,
    mut convert: C,
) where
    F: FnMut(&mut [f32]),
    C: FnMut(f32) -> T,
{
    if out.is_empty() {
        return;
    }
    let ch = channels.max(1);
    let max_samples = if scratch.len() >= ch {
        (scratch.len() / ch) * ch
    } else {
        scratch.len()
    };
    if max_samples == 0 {
        return;
    }
    let mut offset = 0;
    while offset < out.len() {
        let n = (out.len() - offset).min(max_samples);
        let buf = &mut scratch[..n];
        fill_f32(buf);
        for (dst, &src) in out[offset..offset + n].iter_mut().zip(buf.iter()) {
            *dst = convert(src);
        }
        offset += n;
    }
}

fn open_converted_mixer_stream<T, E, C>(
    device: &cpal::Device,
    stream_config: cpal::StreamConfig,
    channels: usize,
    sample_rate: u32,
    mut mixer: BlockMixer,
    err_fn: E,
    mut convert: C,
) -> Result<cpal::Stream, String>
where
    T: cpal::SizedSample,
    E: FnMut(cpal::Error) + Send + 'static,
    C: FnMut(f32) -> T + Send + 'static,
{
    let mut scratch = vec![0.0f32; CONVERT_CHUNK_FRAMES * channels.max(1)];
    device
        .build_output_stream(
            stream_config,
            move |data: &mut [T], _: &cpal::OutputCallbackInfo| {
                render_chunked_into(
                    data,
                    &mut scratch,
                    channels,
                    |buf| mixer.process(buf, channels, sample_rate),
                    &mut convert,
                );
            },
            err_fn,
            None,
        )
        .map_err(|e| format!("Error construyendo corriente de salida CPAL: {e}"))
}

/// Abre el stream principal del mezclador soportando todos los formatos nativos de WASAPI y ASIO sin asignaciones.
pub fn build_mixer_output_stream<E>(
    device: &cpal::Device,
    sample_format: cpal::SampleFormat,
    stream_config: cpal::StreamConfig,
    channels: usize,
    sample_rate: u32,
    mut mixer: BlockMixer,
    err_fn: E,
) -> Result<cpal::Stream, String>
where
    E: FnMut(cpal::Error) + Send + 'static,
{
    match sample_format {
        cpal::SampleFormat::F32 => device
            .build_output_stream(
                stream_config,
                move |data: &mut [f32], _: &cpal::OutputCallbackInfo| {
                    mixer.process(data, channels, sample_rate);
                },
                err_fn,
                None,
            )
            .map_err(|e| format!("Error construyendo corriente de salida CPAL: {e}")),
        cpal::SampleFormat::I32 => {
            open_converted_mixer_stream(device, stream_config, channels, sample_rate, mixer, err_fn, f32_to_i32_sample)
        }
        cpal::SampleFormat::I24 => {
            open_converted_mixer_stream(device, stream_config, channels, sample_rate, mixer, err_fn, f32_to_i24_sample)
        }
        cpal::SampleFormat::I16 => {
            open_converted_mixer_stream(device, stream_config, channels, sample_rate, mixer, err_fn, f32_to_i16_sample)
        }
        cpal::SampleFormat::U16 => {
            open_converted_mixer_stream(device, stream_config, channels, sample_rate, mixer, err_fn, f32_to_u16_sample)
        }
        cpal::SampleFormat::F64 => {
            open_converted_mixer_stream(device, stream_config, channels, sample_rate, mixer, err_fn, f32_to_f64_sample)
        }
        other => Err(format!(
            "Formato de muestra '{other:?}' no soportado por el motor (solo f32/i32/i24/i16/u16/f64)."
        )),
    }
}

fn record_max_callback_us(stats: &Option<Arc<AudioStreamStats>>, start_time: Instant) {
    let Some(ref st) = stats else { return };
    let elapsed_us = start_time.elapsed().as_micros() as u64;
    let mut current_max = st.max_callback_duration_us.load(Ordering::Relaxed);
    while elapsed_us > current_max {
        match st.max_callback_duration_us.compare_exchange_weak(
            current_max,
            elapsed_us,
            Ordering::Relaxed,
            Ordering::Relaxed,
        ) {
            Ok(_) => break,
            Err(actual) => current_max = actual,
        }
    }
}

fn open_test_tone_typed<T, E, C>(
    device: &cpal::Device,
    config: cpal::StreamConfig,
    channels: usize,
    sample_rate: u32,
    target_channel: usize,
    frequency: f32,
    duration_ms: u64,
    stats: Option<Arc<AudioStreamStats>>,
    err_fn: E,
    mut convert: C,
) -> Result<cpal::Stream, String>
where
    T: cpal::SizedSample,
    E: FnMut(cpal::Error) + Send + 'static,
    C: FnMut(f32) -> T + Send + 'static,
{
    let total_samples = ((duration_ms as f64 / 1000.0) * (sample_rate as f64)) as u64;
    let fade_samples = ((0.010 * sample_rate as f32) as u64).max(1);
    let samples_rendered = Arc::new(AtomicU64::new(0));
    let mut phase: f32 = 0.0;
    let phase_inc = std::f32::consts::TAU * frequency / (sample_rate.max(1) as f32);
    let num_channels = channels.max(1);

    device
        .build_output_stream(
            config,
            move |data: &mut [T], _: &cpal::OutputCallbackInfo| {
                let start_time = Instant::now();
                if let Some(ref st) = stats {
                    st.callbacks.fetch_add(1, Ordering::Relaxed);
                }

                let zero = convert(0.0);
                let mut idx = 0;
                while idx < data.len() {
                    let current_sample_idx = samples_rendered.fetch_add(1, Ordering::Relaxed);
                    if current_sample_idx >= total_samples {
                        for c in 0..num_channels {
                            if idx + c < data.len() {
                                data[idx + c] = zero;
                            }
                        }
                    } else {
                        let env = if current_sample_idx < fade_samples {
                            current_sample_idx as f32 / fade_samples as f32
                        } else if current_sample_idx + fade_samples >= total_samples {
                            (total_samples - current_sample_idx) as f32 / fade_samples as f32
                        } else {
                            1.0
                        };
                        let sample_val = convert((phase.sin() * 0.28) * env);
                        phase += phase_inc;
                        if phase >= std::f32::consts::TAU {
                            phase -= std::f32::consts::TAU;
                        }
                        for c in 0..num_channels {
                            if idx + c < data.len() {
                                data[idx + c] = if c == target_channel { sample_val } else { zero };
                            }
                        }
                    }
                    idx += num_channels;
                }

                record_max_callback_us(&stats, start_time);
            },
            err_fn,
            None,
        )
        .map_err(|e| e.to_string())
}

/// Abre un stream para el tono de prueba de un solo canal soportando todos los formatos WASAPI y ASIO.
#[allow(clippy::too_many_arguments)]
pub fn build_test_tone_stream<E>(
    device: &cpal::Device,
    sample_format: cpal::SampleFormat,
    config: cpal::StreamConfig,
    channels: usize,
    sample_rate: u32,
    target_channel: usize,
    frequency: f32,
    duration_ms: u64,
    stats: Option<Arc<AudioStreamStats>>,
    err_fn: E,
) -> Result<cpal::Stream, String>
where
    E: FnMut(cpal::Error) + Send + 'static,
{
    match sample_format {
        cpal::SampleFormat::F32 => open_test_tone_typed(
            device, config, channels, sample_rate, target_channel, frequency, duration_ms, stats, err_fn,
            std::convert::identity,
        ),
        cpal::SampleFormat::I32 => open_test_tone_typed(
            device, config, channels, sample_rate, target_channel, frequency, duration_ms, stats, err_fn,
            f32_to_i32_sample,
        ),
        cpal::SampleFormat::I24 => open_test_tone_typed(
            device, config, channels, sample_rate, target_channel, frequency, duration_ms, stats, err_fn,
            f32_to_i24_sample,
        ),
        cpal::SampleFormat::I16 => open_test_tone_typed(
            device, config, channels, sample_rate, target_channel, frequency, duration_ms, stats, err_fn,
            f32_to_i16_sample,
        ),
        cpal::SampleFormat::U16 => open_test_tone_typed(
            device, config, channels, sample_rate, target_channel, frequency, duration_ms, stats, err_fn,
            f32_to_u16_sample,
        ),
        cpal::SampleFormat::F64 => open_test_tone_typed(
            device, config, channels, sample_rate, target_channel, frequency, duration_ms, stats, err_fn,
            f32_to_f64_sample,
        ),
        other => Err(format!("Formato de muestra '{other:?}' no soportado para tono de prueba")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_normalize_y_deteccion_asio() {
        assert!(is_asio_host("ASIO"));
        assert!(is_asio_host(" asio "));
        assert!(!is_asio_host("WASAPI"));
        assert_eq!(normalize_host_name(None), "WASAPI");
        assert_eq!(normalize_host_name(Some("")), "WASAPI");
        assert_eq!(normalize_host_name(Some("asio")), "ASIO");
        assert_eq!(normalize_host_name(Some("wasapi")), "WASAPI");
        assert_eq!(normalize_host_name(Some(" JACK ")), "JACK");
    }

    #[test]
    fn test_resolve_buffer_size_wasapi_y_asio() {
        let range = cpal::SupportedBufferSize::Range { min: 32, max: 1024 };
        assert!(matches!(resolve_buffer_size(&range, Some(512), false), cpal::BufferSize::Default));
        assert!(matches!(resolve_buffer_size(&range, None, true), cpal::BufferSize::Fixed(256)));
        assert!(matches!(resolve_buffer_size(&range, Some(16), true), cpal::BufferSize::Fixed(32)));
        assert!(matches!(resolve_buffer_size(&range, Some(4096), true), cpal::BufferSize::Fixed(1024)));
        assert!(matches!(
            resolve_buffer_size(&cpal::SupportedBufferSize::Unknown, Some(128), true),
            cpal::BufferSize::Default
        ));
        assert!(matches!(resolve_test_tone_buffer_size(&range, true), cpal::BufferSize::Default));
        assert!(matches!(resolve_test_tone_buffer_size(&range, false), cpal::BufferSize::Fixed(512)));
    }

    #[test]
    fn test_conversion_muestras_limites_y_nan() {
        assert_eq!(f32_to_i32_sample(0.0), 0);
        assert_eq!(f32_to_i32_sample(1.0), i32::MAX);
        assert_eq!(f32_to_i32_sample(2.5), i32::MAX);
        assert_eq!(f32_to_i32_sample(-1.0), -i32::MAX);
        assert_eq!(f32_to_i32_sample(-3.0), -i32::MAX);
        assert_eq!(f32_to_i32_sample(f32::NAN), 0);
        assert_eq!(f32_to_i32_sample(f32::INFINITY), 0);

        assert_eq!(f32_to_i24_sample(0.0).inner(), 0);
        assert_eq!(f32_to_i24_sample(1.0).inner(), 8_388_607);
        assert_eq!(f32_to_i24_sample(2.0).inner(), 8_388_607);
        assert_eq!(f32_to_i24_sample(-1.0).inner(), -8_388_607);
        assert_eq!(f32_to_i24_sample(f32::NAN).inner(), 0);

        assert_eq!(f32_to_i16_sample(0.0), 0);
        assert_eq!(f32_to_i16_sample(1.0), i16::MAX);
        assert_eq!(f32_to_i16_sample(-1.0), -i16::MAX);
        assert_eq!(f32_to_i16_sample(f32::NEG_INFINITY), 0);

        assert_eq!(f32_to_u16_sample(-1.0), 0);
        assert_eq!(f32_to_u16_sample(1.0), u16::MAX);
        assert!((f32_to_u16_sample(0.0) as i32 - 32768).abs() <= 1);
        assert!((f32_to_u16_sample(f32::NAN) as i32 - 32768).abs() <= 1);

        assert_eq!(f32_to_f64_sample(0.5), 0.5);
        assert_eq!(f32_to_f64_sample(2.0), 1.0);
        assert_eq!(f32_to_f64_sample(-2.0), -1.0);
        assert_eq!(f32_to_f64_sample(f32::NAN), 0.0);
    }

    #[test]
    fn test_render_chunked_sin_asignaciones_y_trozos_grandes() {
        let mut out = vec![0i32; 500];
        let mut scratch = vec![0.0f32; 64]; // 16 frames × 4 canales, mucho menor que out (125 frames × 4)
        let mut cursor = 0usize;

        let asignaciones = crate::alloc_probe::count_allocs(|| {
            render_chunked_into(
                &mut out,
                &mut scratch,
                4,
                |buf| {
                    for s in buf.iter_mut() {
                        *s = ((cursor % 10) as f32 - 5.0) * 0.1;
                        cursor += 1;
                    }
                },
                f32_to_i32_sample,
            );
        });

        assert_eq!(asignaciones, 0, "la conversión de formato en callback no puede asignar memoria");
        assert_eq!(out[0], f32_to_i32_sample(-0.5));
        assert_eq!(out[9], f32_to_i32_sample(0.4));
        assert_eq!(out[499], f32_to_i32_sample(((499 % 10) as f32 - 5.0) * 0.1));
    }

    #[test]
    fn test_error_asio_exclusivo_en_espanol() {
        let msg = format_audio_open_error("ASIO", "Focusrite USB ASIO", "Device is busy");
        assert!(msg.contains("ASIO es exclusivo") && msg.contains("Focusrite USB ASIO"), "{msg}");
        let msg_other = format_audio_open_error("WASAPI", "Altavoces", "Device disconnected");
        assert!(msg_other.contains("Altavoces") && msg_other.contains("WASAPI"), "{msg_other}");
    }

    #[test]
    fn test_resolve_host_wasapi_y_desconocido() {
        let host = resolve_host(Some("wasapi")).expect("WASAPI debe estar disponible");
        assert!(host.id().name().eq_ignore_ascii_case("wasapi"));
        let Err(err) = resolve_host(Some("HostInventado")) else {
            panic!("un host inexistente debe fallar");
        };
        assert!(err.contains("no disponible"), "{err}");
        if !cpal::available_hosts()
            .into_iter()
            .any(|h| h.name().eq_ignore_ascii_case("asio"))
        {
            let Err(err_asio) = resolve_host(Some("ASIO")) else {
                panic!("sin característica asio ni drivers debe devolver error claro");
            };
            assert!(err_asio.contains("ASIO") && err_asio.contains("asio"), "{err_asio}");
        }
    }

    #[cfg(feature = "asio")]
    #[test]
    fn test_host_asio_disponible_con_feature() {
        let hosts = crate::audio::output::list_hosts();
        assert!(
            hosts.iter().any(|h| h.eq_ignore_ascii_case("asio")),
            "con la característica `asio` activa debe listar ASIO: {hosts:?}"
        );
        let asio = resolve_host(Some("ASIO")).expect("ASIO debe resolverse con la característica `asio`");
        assert!(asio.id().name().eq_ignore_ascii_case("asio"));
    }

    #[test]
    fn test_asio_abierto_no_aparece_desconectado_al_reproducir() {
        let open = OpenDeviceInfo {
            host: "ASIO".to_string(),
            name: "UMC ASIO Driver".to_string(),
            sample_rate: 44_100,
            channels: 4,
            requested_host: "ASIO".to_string(),
            requested_name: Some("UMC ASIO Driver".to_string()),
        };
        let cached = vec![AudioDeviceInfo {
            id: "UMC ASIO Driver".to_string(),
            name: "UMC ASIO Driver".to_string(),
            host: "ASIO".to_string(),
            is_default: true,
            channels: 4,
            default_sample_rate: 44_100,
            supported_sample_rates: vec![44_100, 48_000, 96_000],
            min_buffer_size: Some(64),
            max_buffer_size: Some(2048),
            sample_format: "i32".to_string(),
        }];

        // Mientras reproduce en ASIO, se omite el sondeo COM/ASIO y se mantiene el dispositivo abierto.
        assert!(should_skip_asio_probe("ASIO", Some(&open), true, false));
        assert!(!should_skip_asio_probe("ASIO", Some(&open), false, false));
        assert!(!should_skip_asio_probe("ASIO", Some(&open), true, true));
        assert!(!should_skip_asio_probe("WASAPI", Some(&open), true, false));

        // Aunque `cpal` devuelva lista vacía por DriverAlreadyExists, el dispositivo abierto aparece conectado con sus 4 salidas.
        let merged = merge_open_asio_device(Vec::new(), "ASIO", Some(&open), false, &cached);
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].name, "UMC ASIO Driver");
        assert_eq!(merged[0].channels, 4);
        assert_eq!(merged[0].default_sample_rate, 44_100);
        assert_eq!(merged[0].supported_sample_rates, vec![44_100, 48_000, 96_000]);
        assert_eq!(merged[0].sample_format, "i32");

        // Si realmente se desconectó físicamente, NO se finge conectado.
        let when_unplugged = merge_open_asio_device(Vec::new(), "ASIO", Some(&open), true, &cached);
        assert!(when_unplugged.is_empty());

        // El ruteo también reconoce las 4 salidas del dispositivo ASIO abierto.
        assert_eq!(resolve_probed_channels(None, "ASIO", Some("UMC ASIO Driver"), Some(&open), false), Some(4));
        assert_eq!(resolve_probed_channels(None, "ASIO", Some("Otro ASIO"), Some(&open), false), None);
        assert_eq!(resolve_probed_channels(None, "ASIO", Some("UMC ASIO Driver"), Some(&open), true), None);
        assert_eq!(resolve_probed_channels(Some(2), "WASAPI", Some("Altavoces"), Some(&open), false), Some(2));
    }
}

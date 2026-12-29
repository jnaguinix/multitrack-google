use super::cache::{
    delete_track_cache, extract_waveform_peaks, is_effectively_mono,
    read_track_metadata, should_reconvert_track, write_track_pcm_and_metadata,
    CACHE_FORMAT_VERSION,
};
pub use super::cache::{ImportProgressEvent, ProjectCacheStatus, TrackPcmMetadata};
use rubato::{FftFixedInOut, Resampler};
use serde::{Deserialize, Serialize};
use std::fs::File;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportTrackFile {
    pub file_path: String,
    pub track_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportResult {
    pub tracks: Vec<TrackPcmMetadata>,
    pub errors: Vec<String>,
}

/// Fases por las que pasa cada pista durante la generación de la caché. Cada una cuenta como una
/// «unidad» de progreso, así el porcentaje avanza 4 veces por pista en vez de saltar por pista.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImportPhase {
    Decoded,
    Resampled,
    Quantized,
    Written,
}

impl ImportPhase {
    pub const ALL: [ImportPhase; 4] = [
        ImportPhase::Decoded,
        ImportPhase::Resampled,
        ImportPhase::Quantized,
        ImportPhase::Written,
    ];
}

/// Contador de progreso compartido entre los hilos de importación (sin dependencias de Tauri).
/// El porcentaje nunca llega a 100: ese valor lo marca el evento final de «completado».
pub struct ImportProgressTracker {
    total_units: usize,
    units: std::sync::atomic::AtomicUsize,
    finished_tracks: std::sync::atomic::AtomicUsize,
}

impl ImportProgressTracker {
    pub const UNITS_PER_TRACK: usize = ImportPhase::ALL.len();
    /// Tope mientras queden pistas por terminar.
    pub const MAX_PERCENT_BEFORE_DONE: f32 = 99.0;

    pub fn new(total_tracks: usize) -> Self {
        Self {
            total_units: total_tracks * Self::UNITS_PER_TRACK,
            units: std::sync::atomic::AtomicUsize::new(0),
            finished_tracks: std::sync::atomic::AtomicUsize::new(0),
        }
    }

    /// Registra una fase terminada. Devuelve `(porcentaje, pistas_terminadas)` tras contarla.
    pub fn advance(&self, phase: ImportPhase) -> (f32, usize) {
        let units = self.units.fetch_add(1, Ordering::SeqCst) + 1;
        let finished = if phase == ImportPhase::Written {
            self.finished_tracks.fetch_add(1, Ordering::SeqCst) + 1
        } else {
            self.finished_tracks.load(Ordering::SeqCst)
        };
        let percent = if self.total_units == 0 {
            0.0
        } else {
            (units as f32 / self.total_units as f32 * 100.0).min(Self::MAX_PERCENT_BEFORE_DONE)
        };
        (percent, finished)
    }
}

/// Fast pseudo-random number generator for TPDF dither (xorshift64star).
pub struct TpdfDitherRng(u64);

impl TpdfDitherRng {
    pub fn new(seed: u64) -> Self {
        Self(if seed == 0 { 0x9e3779b97f4a7c15 } else { seed })
    }

    #[inline]
    fn next_u32(&mut self) -> u32 {
        self.0 = self.0.wrapping_mul(6364136223846793005).wrapping_add(1);
        (self.0 >> 32) as u32
    }

    #[inline]
    fn next_f32(&mut self) -> f32 {
        (self.next_u32() as f32) / (u32::MAX as f32)
    }

    /// Generates Triangular Probability Density Function (TPDF) dither noise
    /// in the range (-1.0, 1.0) LSB for 16-bit PCM quantization (-96 dBFS noise floor).
    #[inline]
    pub fn dither_16(&mut self) -> f32 {
        (self.next_f32() - self.next_f32()) / 32768.0
    }
}

/// Equivale a `x.round()` (mitades lejos de cero) para |x| <= 32768, sin llamar a `roundf`.
/// 0.49999997 es el mayor f32 menor que 0.5. Equivalencia comprobada en la prueba
/// `test_round_half_away_fast_equivale_a_round` y exhaustivamente en la medición previa.
#[inline]
fn round_half_away_fast(x: f32) -> i32 {
    (x + 0.49999997f32.copysign(x)) as i32
}

#[inline]
pub fn quantize_f32_to_i16_with_dither(sample: f32, rng: &mut TpdfDitherRng) -> i16 {
    let dithered = sample + rng.dither_16();
    let clamped = dithered.clamp(-1.0, 1.0);
    if clamped >= 1.0 {
        32767
    } else if clamped <= -1.0 {
        -32768
    } else {
        round_half_away_fast(clamped * 32767.0) as i16
    }
}

#[inline]
pub fn quantize_f32_to_i16_exact(sample: f32) -> i16 {
    let clamped = sample.clamp(-1.0, 1.0);
    if clamped >= 1.0 {
        32767
    } else if clamped <= -1.0 {
        -32768
    } else if clamped >= 0.0 {
        round_half_away_fast((clamped * 32768.0).min(32767.0)) as i16
    } else {
        round_half_away_fast((clamped * 32768.0).max(-32768.0)) as i16
    }
}

/// Resamples multiple channels of audio from `from_rate` to `to_rate` using sinc interpolation (`rubato`).
pub fn resample_channels(
    channels: &[Vec<f32>],
    from_rate: usize,
    to_rate: usize,
) -> Result<Vec<Vec<f32>>, String> {
    if from_rate == to_rate || channels.is_empty() || channels[0].is_empty() {
        return Ok(channels.to_vec());
    }

    let n_channels = channels.len();
    let chunk_size = 1024;
    let mut resampler = FftFixedInOut::<f32>::new(from_rate, to_rate, chunk_size, n_channels)
        .map_err(|e| format!("Error creando resampler: {e}"))?;

    let in_frames = channels[0].len();
    // Longitud exacta que debe tener el resultado y retardo del filtro: la salida válida empieza
    // `delay` fotogramas después del inicio de lo que produce rubato, y la cola final se obtiene
    // alimentando ceros hasta completar la longitud (A11).
    let target_len = ((in_frames as f64) * (to_rate as f64) / (from_rate as f64)).round() as usize;
    let delay = resampler.output_delay();
    let needed_out = delay + target_len;
    let mut out_channels: Vec<Vec<f32>> =
        (0..n_channels).map(|_| Vec::with_capacity(needed_out + chunk_size * 2)).collect();

    // Búferes de entrada y salida reutilizados en cada bloque.
    let mut in_chunk: Vec<Vec<f32>> = Vec::new();
    let mut out_chunk = resampler.output_buffer_allocate(true);

    let mut pos = 0;
    while out_channels[0].len() < needed_out {
        let needed = resampler.input_frames_next();
        if in_chunk.len() != n_channels || in_chunk[0].len() != needed {
            in_chunk = vec![vec![0.0f32; needed]; n_channels];
        }
        let take = in_frames.saturating_sub(pos).min(needed);

        // Pasado el final de la entrada se alimentan ceros para vaciar la cola del filtro.
        for ch in 0..n_channels {
            in_chunk[ch][..take].copy_from_slice(&channels[ch][pos..pos + take]);
            in_chunk[ch][take..].fill(0.0);
        }

        let (_, produced) = resampler
            .process_into_buffer(&in_chunk, &mut out_chunk, None)
            .map_err(|e| format!("Error en remuestreo: {e}"))?;
        if produced == 0 && take == 0 {
            return Err("El remuestreador dejó de producir audio antes de completar la cola".to_string());
        }

        for ch in 0..n_channels {
            out_channels[ch].extend_from_slice(&out_chunk[ch][..produced]);
        }

        pos += take;
    }

    for ch in out_channels.iter_mut() {
        ch.drain(..delay);
        ch.truncate(target_len);
    }

    Ok(out_channels)
}

pub struct DecodedAudioInfo {
    pub channels: Vec<Vec<f32>>,
    pub sample_rate: u32,
    pub original_channels: u16,
    pub bits_per_sample: Option<u32>,
}

/// Añade `frames` fotogramas de silencio a todos los canales.
fn push_silence(channels: &mut [Vec<f32>], frames: usize) {
    for ch in channels.iter_mut() {
        ch.resize(ch.len() + frames, 0.0);
    }
}

/// Lee `bit_len` bits (1..=16) big-endian desde `buf` a partir del desplazamiento `bit_pos`.
fn read_bits_be(buf: &[u8], bit_pos: usize, bit_len: usize) -> u32 {
    let mut val = 0u32;
    for i in 0..bit_len {
        let pos = bit_pos + i;
        let byte = buf[pos >> 3];
        let bit = (byte >> (7 - (pos & 7))) & 1;
        val = (val << 1) | u32::from(bit);
    }
    val
}

/// Escribe `bit_len` bits (1..=16) big-endian en `buf` a partir del desplazamiento `bit_pos`.
fn write_bits_be(buf: &mut [u8], bit_pos: usize, bit_len: usize, val: u32) {
    for i in 0..bit_len {
        let pos = bit_pos + i;
        let shift = bit_len - 1 - i;
        let bit = ((val >> shift) & 1) as u8;
        let mask = 1u8 << (7 - (pos & 7));
        if bit != 0 {
            buf[pos >> 3] |= mask;
        } else {
            buf[pos >> 3] &= !mask;
        }
    }
}

/// Corrige un bug conocido de `symphonia-bundle-mp3 0.5.5` (`mpa: invalid main_data offset`) en tramas MP3
/// válidas (muy frecuente en MP3 exportados con Adobe Audition / Fraunhofer FhG 320 kbps):
///
/// Cuando los primeros gránulos rellenan EXACTAMENTE el 100 % de `main_data` (p. ej. `4092 + 3300 = 7392 bits =
/// 924 bytes`) y el siguiente gránulo es silencio puro (`part2_3_length == 0`), Symphonia comprueba
/// `byte_index < main_data.len()` (`924 < 924`, falso) antes de ver que `part2_3_length == 0`, y aborta la trama.
///
/// Reducir en 1 bit de relleno el último gránulo no vacío deja `byte_index = main_data.len() - 1 < main_data.len()`,
/// permitiendo a Symphonia decodificar ambos gránulos con su overlap-add IMDCT intacto y sin vaciar el bit reservoir.
fn patch_mp3_exact_boundary_packet(buf: &[u8]) -> Option<Vec<u8>> {
    if buf.len() < 13 {
        return None;
    }
    let header = u32::from_be_bytes([buf[0], buf[1], buf[2], buf[3]]);
    // Sincronía MPEG (11 bits en 1) + Layer 3 (0b01).
    if (header & 0xFFE0_0000) != 0xFFE0_0000 || ((header >> 17) & 0x3) != 0b01 {
        return None;
    }
    let is_mpeg1 = match (header >> 19) & 0x3 {
        0b11 => true,
        0b10 | 0b00 => false,
        _ => return None,
    };
    let has_crc = ((header >> 16) & 0x1) == 0;
    let mono = ((header >> 6) & 0x3) == 0b11;
    let side_offset = 4 + if has_crc { 2 } else { 0 };
    let (side_len, mdb_bits, prefix_bits, gr_ch_count, stride_bits) = match (is_mpeg1, mono) {
        (true, false) => (32usize, 9usize, 20usize, 4usize, 59usize),
        (true, true) => (17, 9, 18, 2, 59),
        (false, false) => (17, 8, 10, 2, 63),
        (false, true) => (9, 8, 9, 1, 63),
    };
    if buf.len() < side_offset + side_len {
        return None;
    }
    let main_data_bytes = buf.len() - side_offset - side_len;
    if main_data_bytes == 0 {
        return None;
    }
    let side = &buf[side_offset..side_offset + side_len];
    // Solo tramas autosuficientes (`main_data_begin == 0`) para no depender de bytes de tramas anteriores.
    if read_bits_be(side, 0, mdb_bits) != 0 {
        return None;
    }
    let mut lengths = [0u32; 4];
    for (i, slot) in lengths.iter_mut().take(gr_ch_count).enumerate() {
        *slot = read_bits_be(side, prefix_bits + i * stride_bits, 12);
    }

    let main_data_bits = (main_data_bytes * 8) as u32;
    let mut sum = 0u32;
    let mut last_nonzero: Option<usize> = None;
    let mut hits_zero_at_boundary = false;
    for (i, &len) in lengths.iter().take(gr_ch_count).enumerate() {
        if len == 0 {
            if sum == main_data_bits && last_nonzero.is_some() {
                hits_zero_at_boundary = true;
                break;
            }
        } else {
            sum = sum.saturating_add(len);
            last_nonzero = Some(i);
        }
    }
    if !hits_zero_at_boundary {
        return None;
    }
    let fix_idx = last_nonzero?;
    let prev_len = lengths[fix_idx];
    if prev_len == 0 {
        return None;
    }
    let mut patched = buf.to_vec();
    write_bits_be(
        &mut patched[side_offset..side_offset + side_len],
        prefix_bits + fix_idx * stride_bits,
        12,
        prev_len - 1,
    );
    Some(patched)
}

/// Vuelca un bloque decodificado en `channels`, manteniendo alineados L/R incluso si un MP3 VBR cambia
/// entre mono y estéreo en medio del archivo.
fn push_decoded_audio(
    channels: &mut Vec<Vec<f32>>,
    sample_buf: &mut Option<symphonia::core::audio::SampleBuffer<f32>>,
    audio_buf: symphonia::core::audio::AudioBufferRef<'_>,
) {
    let spec = *audio_buf.spec();
    let duration = audio_buf.capacity() as u64;
    let needs_new = match sample_buf.as_ref() {
        Some(sb) => sb.capacity() < audio_buf.frames() * spec.channels.count(),
        None => true,
    };
    if needs_new {
        *sample_buf = Some(symphonia::core::audio::SampleBuffer::new(duration, spec));
    }
    let sbuf = sample_buf.as_mut().unwrap();
    sbuf.copy_interleaved_ref(audio_buf);

    let samples = sbuf.samples();
    let actual_channels = spec.channels.count();
    if actual_channels == 1 {
        channels[0].extend_from_slice(samples);
        if channels.len() >= 2 {
            channels[1].extend_from_slice(samples);
        }
    } else if actual_channels >= 2 {
        if channels.len() < 2 {
            let prev_mono = channels[0].clone();
            channels.push(prev_mono);
        }
        for chunk in samples.chunks_exact(actual_channels) {
            channels[0].push(chunk[0]);
            channels[1].push(chunk[1]);
        }
    }
}

/// Decodes an audio stream from any `MediaSourceStream` using `symphonia`.
/// Supports cooperative cancellation via `cancel_flag`.
pub fn decode_audio_stream(
    mss: symphonia::core::io::MediaSourceStream,
    hint_ext: Option<&str>,
    file_label: &str,
    cancel_flag: Option<&AtomicBool>,
) -> Result<DecodedAudioInfo, String> {
    let mut hint = symphonia::core::probe::Hint::new();
    if let Some(ext) = hint_ext {
        hint.with_extension(ext);
    }

    let meta_opts: symphonia::core::meta::MetadataOptions = Default::default();
    let fmt_opts: symphonia::core::formats::FormatOptions = Default::default();

    let probed = symphonia::default::get_probe()
        .format(&hint, mss, &fmt_opts, &meta_opts)
        .map_err(|e| format!("Formato de archivo no soportado para '{file_label}': {e}"))?;

    let mut format = probed.format;
    let track = format
        .tracks()
        .iter()
        .find(|t| t.codec_params.codec != symphonia::core::codecs::CODEC_TYPE_NULL)
        .ok_or_else(|| format!("No se encontró pista de audio válida en '{file_label}'"))?;

    let track_id = track.id;
    let codec_params = track.codec_params.clone();
    let is_mp3 = codec_params.codec == symphonia::core::codecs::CODEC_TYPE_MP3;
    // Duración declarada por el contenedor: sirve para detectar archivos truncados (A13).
    let declared_frames = codec_params.n_frames;
    let original_sample_rate = codec_params.sample_rate.unwrap_or(44100);
    let original_channels = codec_params.channels.map(|c| c.count() as u16).unwrap_or(2);
    if original_channels > 2 {
        return Err(format!(
            "'{file_label}' tiene {original_channels} canales. Solo se admiten pistas mono (1) o estéreo (2); expórtala en estéreo o mono."
        ));
    }
    let bits_per_sample = codec_params.bits_per_sample;

    let dec_opts: symphonia::core::codecs::DecoderOptions = Default::default();
    let mut decoder = symphonia::default::get_codecs()
        .make(&codec_params, &dec_opts)
        .map_err(|e| format!("Códec de audio no soportado en '{file_label}': {e}"))?;

    let mut channels: Vec<Vec<f32>> = vec![Vec::new(); (original_channels as usize).max(1)];
    let mut sample_buf: Option<symphonia::core::audio::SampleBuffer<f32>> = None;
    // Fotogramas de paquetes corruptos que se sustituyeron por silencio para no desplazar el resto.
    let mut damaged_frames: u64 = 0;
    let mut last_decode_error: Option<&'static str> = None;

    loop {
        if let Some(flag) = cancel_flag {
            if flag.load(Ordering::Relaxed) {
                return Err("Importación cancelada por el usuario".to_string());
            }
        }

        let packet = match format.next_packet() {
            Ok(p) => p,
            Err(symphonia::core::errors::Error::IoError(e))
                if e.kind() == std::io::ErrorKind::UnexpectedEof =>
            {
                break;
            }
            Err(symphonia::core::errors::Error::ResetRequired) => {
                decoder.reset();
                continue;
            }
            Err(e) => {
                // Un error de lectura que no es el fin normal del archivo: si ya llegó casi todo el
                // audio declarado se acepta con un aviso; en cualquier otro caso la caché quedaría
                // truncada, así que se rechaza la importación (A13).
                let decoded = channels[0].len() as u64;
                let casi_completo = declared_frames.map(|n| decoded * 1000 >= n * 995).unwrap_or(false);
                if casi_completo {
                    tracing::warn!("Lectura interrumpida al final de {file_label}: {e}");
                    break;
                }
                return Err(format!(
                    "Error leyendo '{file_label}' tras {decoded} fotogramas: {e}. El archivo está dañado o incompleto."
                ));
            }
        };

        if packet.track_id() != track_id {
            continue;
        }

        // Parche preventivo para tramas MP3 FhG/Audition en el límite exacto de `main_data` (evita fallo de Symphonia).
        let patched_packet = if is_mp3 {
            patch_mp3_exact_boundary_packet(packet.buf()).map(|buf| {
                symphonia::core::formats::Packet::new_trimmed_from_boxed_slice(
                    packet.track_id(),
                    packet.ts(),
                    packet.dur(),
                    packet.trim_start(),
                    packet.trim_end(),
                    buf.into_boxed_slice(),
                )
            })
        } else {
            None
        };
        let active_packet = patched_packet.as_ref().unwrap_or(&packet);

        let decode_result = match decoder.decode(active_packet) {
            Ok(audio_buf) => Ok(audio_buf),
            // En MP3 VBR con cambios mono↔estéreo entre tramas, Symphonia rechaza reutilizar el búfer:
            // recrear el decodificador sobre el mismo paquete permite decodificar la trama real sin pérdida.
            Err(symphonia::core::errors::Error::DecodeError(msg))
                if is_mp3 && msg.contains("invalid audio buffer signal spec") =>
            {
                if let Ok(fresh) = symphonia::default::get_codecs().make(&codec_params, &dec_opts) {
                    decoder = fresh;
                    decoder.decode(active_packet)
                } else {
                    Err(symphonia::core::errors::Error::DecodeError(msg))
                }
            }
            Err(e) => Err(e),
        };

        match decode_result {
            Ok(audio_buf) => {
                push_decoded_audio(&mut channels, &mut sample_buf, audio_buf);
            }
            Err(symphonia::core::errors::Error::DecodeError(msg)) => {
                // Paquete corrupto: se conserva la línea temporal rellenando su duración con silencio.
                // Sin la duración del paquete no se puede conservar, y se rechaza el archivo.
                let dur = packet.dur();
                if dur == 0 {
                    return Err(format!(
                        "Paquete corrupto en '{file_label}' ({msg}) y sin duración conocida: no se puede conservar la sincronía"
                    ));
                }
                if last_decode_error.is_none() {
                    tracing::warn!("Paquete corrupto en {file_label} ({msg}): se sustituyen {dur} fotogramas por silencio");
                }
                last_decode_error = Some(msg);
                push_silence(&mut channels, dur as usize);
                damaged_frames += dur;
            }
            Err(symphonia::core::errors::Error::IoError(e))
                if e.kind() == std::io::ErrorKind::UnexpectedEof =>
            {
                tracing::warn!("Fin de archivo inesperado al decodificar {file_label}");
                break;
            }
            Err(e) => {
                return Err(format!("Error al decodificar '{file_label}': {e}"));
            }
        }
    }

    let decoded_frames = channels[0].len() as u64;
    if let Some(declared) = declared_frames {
        // Margen del 1 %: retardos de codificador y paquetes finales incompletos.
        if decoded_frames * 100 < declared * 99 {
            return Err(format!(
                "'{file_label}' está incompleto: se decodificaron {decoded_frames} de {declared} fotogramas declarados"
            ));
        }
    }
    if decoded_frames > 0 && damaged_frames * 100 > decoded_frames {
        let detail = last_decode_error.map(|m| format!(" ({m})")).unwrap_or_default();
        return Err(format!(
            "'{file_label}' tiene demasiado audio dañado: {damaged_frames} de {decoded_frames} fotogramas{detail}"
        ));
    }

    Ok(DecodedAudioInfo {
        channels,
        sample_rate: original_sample_rate,
        original_channels,
        bits_per_sample,
    })
}

/// Decodes any audio file (WAV, FLAC, MP3, OGG, AAC/M4A) into `Vec<Vec<f32>>` using `symphonia`.
/// Supports cooperative cancellation via `cancel_flag`.
pub fn decode_audio_file(
    file_path: &Path,
    cancel_flag: Option<&AtomicBool>,
) -> Result<DecodedAudioInfo, String> {
    let file = File::open(file_path).map_err(|e| format!("No se pudo abrir el archivo {:?}: {e}", file_path))?;
    let mss = symphonia::core::io::MediaSourceStream::new(Box::new(file), Default::default());
    let ext = file_path.extension().and_then(|e| e.to_str());
    decode_audio_stream(mss, ext, &file_path.to_string_lossy(), cancel_flag)
}

/// Decodes any in-memory audio byte buffer (WAV, MP3, FLAC, OGG, AAC/M4A) into `Vec<Vec<f32>>` using `symphonia`.
pub fn decode_audio_bytes(
    bytes: Vec<u8>,
    file_name: &str,
    cancel_flag: Option<&AtomicBool>,
) -> Result<DecodedAudioInfo, String> {
    let cursor = std::io::Cursor::new(bytes);
    let mss = symphonia::core::io::MediaSourceStream::new(Box::new(cursor), Default::default());
    let ext = Path::new(file_name).extension().and_then(|e| e.to_str());
    decode_audio_stream(mss, ext, file_name, cancel_flag)
}

/// Decodes an audio file, detects mono/effectively-mono, resamples to `target_sample_rate`,
/// extracts 320 peaks, applies TPDF dither, and writes PCM + JSON atomically to disk.
/// Respects `cancel_flag` and reuses cache if source file size/mtime match.
pub fn decode_and_cache_track(
    base_dir: &Path,
    project_id: &str,
    track_id: &str,
    input_file_path: &Path,
    target_sample_rate: u32,
    cancel_flag: Option<&AtomicBool>,
) -> Result<TrackPcmMetadata, String> {
    decode_and_cache_track_with_progress(
        base_dir,
        project_id,
        track_id,
        input_file_path,
        target_sample_rate,
        cancel_flag,
        &|_| {},
    )
}

/// Igual que [`decode_and_cache_track`], pero avisa con `on_phase` cada vez que termina una fase.
/// Un acierto de caché emite las cuatro fases de golpe.
pub fn decode_and_cache_track_with_progress(
    base_dir: &Path,
    project_id: &str,
    track_id: &str,
    input_file_path: &Path,
    target_sample_rate: u32,
    cancel_flag: Option<&AtomicBool>,
    on_phase: &dyn Fn(ImportPhase),
) -> Result<TrackPcmMetadata, String> {
    let t_total_start = std::time::Instant::now();

    // 0. Cache hit check: if file is already converted and original file hasn't changed, reuse!
    if !should_reconvert_track(base_dir, project_id, target_sample_rate, track_id, input_file_path) {
        if let Ok(cached_meta) = read_track_metadata(base_dir, project_id, target_sample_rate, track_id) {
            tracing::info!(
                "[Import Perf] Pista '{}' ({}): CACHE HIT en {:.2?}",
                track_id,
                input_file_path.file_name().unwrap_or_default().to_string_lossy(),
                t_total_start.elapsed()
            );
            for phase in ImportPhase::ALL {
                on_phase(phase);
            }
            return Ok(cached_meta);
        }
    }

    let t_read_start = std::time::Instant::now();
    let fs_meta = std::fs::metadata(input_file_path)
        .map_err(|e| format!("No se pudo leer metadatos de archivo fuente {:?}: {e}", input_file_path))?;
    let original_file_size = fs_meta.len();
    let original_modified_ms = fs_meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let original_path = input_file_path.to_string_lossy().to_string();
    let dur_read = t_read_start.elapsed();

    let t_decode_start = std::time::Instant::now();
    let decoded_info = decode_audio_file(input_file_path, cancel_flag)?;
    let dur_decode = t_decode_start.elapsed();
    let decoded_channels = decoded_info.channels;
    let original_sample_rate = decoded_info.sample_rate;
    let original_channels = decoded_info.original_channels;
    let bits_per_sample = decoded_info.bits_per_sample.unwrap_or(16);

    if decoded_channels.is_empty() || decoded_channels[0].is_empty() {
        return Err(format!("El archivo de audio {:?} no contiene muestras audibles", input_file_path));
    }
    on_phase(ImportPhase::Decoded);

    if let Some(flag) = cancel_flag {
        if flag.load(Ordering::Relaxed) {
            delete_track_cache(base_dir, project_id, target_sample_rate, track_id);
            return Err("Importación cancelada por el usuario".to_string());
        }
    }

    let (metadata, timings) = finish_decoded_track(
        base_dir,
        project_id,
        track_id,
        DecodedSource {
            channels: decoded_channels,
            sample_rate: original_sample_rate,
            original_channels,
            bits_per_sample,
            original_path,
            original_file_size,
            original_modified_ms,
        },
        target_sample_rate,
        cancel_flag,
        on_phase,
    )?;
    let dur_total = t_total_start.elapsed();

    tracing::info!(
        "[Import Perf] Pista '{}' ({}): lectura={:?}, decodificación={:?}, remuestreo={:?}, escritura={:?}, total={:?}",
        track_id,
        input_file_path.file_name().unwrap_or_default().to_string_lossy(),
        dur_read,
        dur_decode,
        timings.resample,
        timings.write,
        dur_total
    );

    Ok(metadata)
}

/// Decodes in-memory audio bytes, resamples to `target_sample_rate`, detects mono,
/// extracts peaks, applies TPDF dither, and writes PCM + JSON atomically to disk.
pub fn decode_and_cache_track_bytes(
    base_dir: &Path,
    project_id: &str,
    track_id: &str,
    file_name: &str,
    bytes: Vec<u8>,
    target_sample_rate: u32,
    cancel_flag: Option<&AtomicBool>,
) -> Result<TrackPcmMetadata, String> {
    let t_total_start = std::time::Instant::now();
    let original_file_size = bytes.len() as u64;
    let original_path = format!("memory://{file_name}");
    let original_modified_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;

    let t_decode_start = std::time::Instant::now();
    let decoded_info = decode_audio_bytes(bytes, file_name, cancel_flag)?;
    let dur_decode = t_decode_start.elapsed();
    let decoded_channels = decoded_info.channels;
    let original_sample_rate = decoded_info.sample_rate;
    let original_channels = decoded_info.original_channels;
    let bits_per_sample = decoded_info.bits_per_sample.unwrap_or(16);

    if decoded_channels.is_empty() || decoded_channels[0].is_empty() {
        return Err(format!("El audio '{file_name}' no contiene muestras audibles"));
    }

    if let Some(flag) = cancel_flag {
        if flag.load(Ordering::Relaxed) {
            delete_track_cache(base_dir, project_id, target_sample_rate, track_id);
            return Err("Importación cancelada por el usuario".to_string());
        }
    }

    let (metadata, timings) = finish_decoded_track(
        base_dir,
        project_id,
        track_id,
        DecodedSource {
            channels: decoded_channels,
            sample_rate: original_sample_rate,
            original_channels,
            bits_per_sample,
            original_path,
            original_file_size,
            original_modified_ms,
        },
        target_sample_rate,
        cancel_flag,
        &|_| {},
    )?;
    let dur_total = t_total_start.elapsed();

    tracing::info!(
        "[Import Perf] Pista bytes '{}' ({}): lectura=0ms, decodificación={:?}, remuestreo={:?}, escritura={:?}, total={:?}",
        track_id,
        file_name,
        dur_decode,
        timings.resample,
        timings.write,
        dur_total
    );

    Ok(metadata)
}

/// Cuantiza los canales a i16 intercalado. Una sola comprobación de modo por pista (no por muestra) y
/// escritura directa sobre un búfer ya dimensionado. El generador de dither se consume siempre en el
/// mismo orden (canal 0 y luego canal 1 por frame) para que el resultado no cambie ni un bit.
fn quantize_channels_to_pcm(channels: &[Vec<f32>], rng: &mut TpdfDitherRng, is_exact_16bit: bool) -> Vec<i16> {
    if channels.len() == 1 {
        let src = &channels[0];
        let mut out = vec![0i16; src.len()];
        if is_exact_16bit {
            for (o, &x) in out.iter_mut().zip(src.iter()) {
                *o = quantize_f32_to_i16_exact(x);
            }
        } else {
            for (o, &x) in out.iter_mut().zip(src.iter()) {
                *o = quantize_f32_to_i16_with_dither(x, rng);
            }
        }
        out
    } else {
        let len = channels[0].len().min(channels[1].len());
        let mut out = vec![0i16; len * 2];
        let (left, right) = (&channels[0][..len], &channels[1][..len]);
        if is_exact_16bit {
            for ((o, &l), &r) in out.chunks_exact_mut(2).zip(left.iter()).zip(right.iter()) {
                o[0] = quantize_f32_to_i16_exact(l);
                o[1] = quantize_f32_to_i16_exact(r);
            }
        } else {
            for ((o, &l), &r) in out.chunks_exact_mut(2).zip(left.iter()).zip(right.iter()) {
                o[0] = quantize_f32_to_i16_with_dither(l, rng);
                o[1] = quantize_f32_to_i16_with_dither(r, rng);
            }
        }
        out
    }
}

/// Datos de origen ya decodificados que necesita la cola común de la importación.
struct DecodedSource {
    channels: Vec<Vec<f32>>,
    sample_rate: u32,
    original_channels: u16,
    bits_per_sample: u32,
    original_path: String,
    original_file_size: u64,
    original_modified_ms: u64,
}

/// Tiempos de la cola común, para los registros de rendimiento de cada llamador.
struct TailTimings {
    resample: std::time::Duration,
    write: std::time::Duration,
}

/// Cola común de `decode_and_cache_track*`: detección mono, remuestreo, picos, cuantización y
/// escritura atómica. `on_phase` recibe Resampled, Quantized y Written (Decoded lo emite el llamador).
fn finish_decoded_track(
    base_dir: &Path,
    project_id: &str,
    track_id: &str,
    source: DecodedSource,
    target_sample_rate: u32,
    cancel_flag: Option<&AtomicBool>,
    on_phase: &dyn Fn(ImportPhase),
) -> Result<(TrackPcmMetadata, TailTimings), String> {
    let DecodedSource {
        channels: decoded_channels,
        sample_rate: original_sample_rate,
        original_channels,
        bits_per_sample,
        original_path,
        original_file_size,
        original_modified_ms,
    } = source;

    let t_resample_start = std::time::Instant::now();
    // 1. Mono / Effectively-Mono detection
    let (is_eff_mono, working_channels) = if decoded_channels.len() >= 2 {
        let eff_mono = is_effectively_mono(&decoded_channels[0], &decoded_channels[1]);
        if eff_mono {
            // Mix L + R into single mono channel
            let len = decoded_channels[0].len().min(decoded_channels[1].len());
            let mut mono = Vec::with_capacity(len);
            for i in 0..len {
                mono.push((decoded_channels[0][i] + decoded_channels[1][i]) * 0.5);
            }
            // La copia estéreo ya no hace falta: se libera antes del remuestreo.
            drop(decoded_channels);
            (true, vec![mono])
        } else {
            (false, decoded_channels)
        }
    } else {
        (true, decoded_channels)
    };

    let dur_mono = t_resample_start.elapsed();

    // 2. Resampling to target_sample_rate (if different)
    let resampled = if original_sample_rate != target_sample_rate {
        let out = resample_channels(
            &working_channels,
            original_sample_rate as usize,
            target_sample_rate as usize,
        )?;
        // El audio a la frecuencia original ya no hace falta: se libera antes de cuantizar y escribir.
        drop(working_channels);
        out
    } else {
        working_channels
    };
    let dur_resample = t_resample_start.elapsed();
    on_phase(ImportPhase::Resampled);

    if let Some(flag) = cancel_flag {
        if flag.load(Ordering::Relaxed) {
            delete_track_cache(base_dir, project_id, target_sample_rate, track_id);
            return Err("Importación cancelada por el usuario".to_string());
        }
    }

    let t_write_start = std::time::Instant::now();
    let channels_count = resampled.len() as u16;
    let frame_count = resampled[0].len() as u64;
    let duration_sec = frame_count as f64 / target_sample_rate as f64;

    // 3. Extract 320 waveform peaks
    let peaks = extract_waveform_peaks(&resampled[0], 320);
    let dur_peaks = t_write_start.elapsed();

    // 4. Quantize to i16 (exact copy if source is 16-bit and sample rates match, else TPDF dither)
    let is_exact_16bit = bits_per_sample <= 16 && original_sample_rate == target_sample_rate;
    let mut rng = TpdfDitherRng::new(frame_count ^ (target_sample_rate as u64));
    let pcm_samples = quantize_channels_to_pcm(&resampled, &mut rng, is_exact_16bit);
    // Ya cuantizado: el audio en f32 no se usa más, así no coexiste con el búfer de escritura.
    drop(resampled);

    if let Some(flag) = cancel_flag {
        if flag.load(Ordering::Relaxed) {
            delete_track_cache(base_dir, project_id, target_sample_rate, track_id);
            return Err("Importación cancelada por el usuario".to_string());
        }
    }

    on_phase(ImportPhase::Quantized);

    let now_iso = {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        format!("{now}")
    };

    let metadata = TrackPcmMetadata {
        format_version: CACHE_FORMAT_VERSION,
        track_id: track_id.to_string(),
        target_sample_rate,
        original_sample_rate,
        original_channels,
        original_path,
        original_file_size,
        original_modified_ms,
        channels: channels_count,
        is_effectively_mono: is_eff_mono,
        frame_count,
        duration_sec,
        peaks,
        created_at: now_iso,
    };

    // 5. Verificar espacio exacto para los bytes reales de PCM antes de escribir el temporal (cubre la ruta por bytes
    //    donde la cabecera comprimida puede subestimar el tamaño decodificado).
    let pcm_bytes = (pcm_samples.len() as u64).saturating_mul(std::mem::size_of::<i16>() as u64);
    super::cache::check_free_disk_space(base_dir, pcm_bytes)?;

    // 6. Atomic write to disk
    let dur_quant_end = t_write_start.elapsed();
    write_track_pcm_and_metadata(base_dir, project_id, &metadata, &pcm_samples)?;
    let dur_write = t_write_start.elapsed();
    on_phase(ImportPhase::Written);

    log_phase_breakdown(
        track_id,
        original_sample_rate,
        target_sample_rate,
        channels_count,
        frame_count,
        dur_mono,
        dur_resample,
        dur_peaks,
        dur_quant_end,
        dur_write,
    );

    Ok((metadata, TailTimings { resample: dur_resample, write: dur_write }))
}

/// Diagnóstico: desglosa las fases agregadas de `[Import Perf]` (remuestreo incluye detección
/// mono; escritura incluye picos + cuantización + disco). Solo registra, no cambia comportamiento.
#[allow(clippy::too_many_arguments)]
fn log_phase_breakdown(
    track_id: &str,
    original_sample_rate: u32,
    target_sample_rate: u32,
    channels: u16,
    frames: u64,
    dur_mono: std::time::Duration,
    dur_mono_plus_resample: std::time::Duration,
    dur_peaks: std::time::Duration,
    dur_peaks_plus_quant: std::time::Duration,
    dur_write_total: std::time::Duration,
) {
    tracing::info!(
        "[Import Perf Fases] Pista '{}': {} Hz -> {} Hz, canales={}, frames={}, mono={:?}, remuestreo_puro={:?}, picos={:?}, cuantización={:?}, disco={:?}",
        track_id,
        original_sample_rate,
        target_sample_rate,
        channels,
        frames,
        dur_mono,
        dur_mono_plus_resample.saturating_sub(dur_mono),
        dur_peaks,
        dur_peaks_plus_quant.saturating_sub(dur_peaks),
        dur_write_total.saturating_sub(dur_peaks_plus_quant),
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::cache;

    fn write_test_wav_16bit(path: &Path, sample_rate: u32, channels: u16, samples_per_channel: &[i16]) {
        use std::io::Write;
        let mut f = File::create(path).unwrap();
        let bytes_per_sample = 2u16;
        let block_align = channels * bytes_per_sample;
        let byte_rate = sample_rate * block_align as u32;
        let frames = samples_per_channel.len();
        let data_len = frames as u32 * block_align as u32;
        let total_len = 36 + data_len;

        f.write_all(b"RIFF").unwrap();
        f.write_all(&(total_len.to_le_bytes())).unwrap();
        f.write_all(b"WAVE").unwrap();

        f.write_all(b"fmt ").unwrap();
        f.write_all(&(16u32.to_le_bytes())).unwrap();
        f.write_all(&(1u16.to_le_bytes())).unwrap();
        f.write_all(&(channels.to_le_bytes())).unwrap();
        f.write_all(&(sample_rate.to_le_bytes())).unwrap();
        f.write_all(&(byte_rate.to_le_bytes())).unwrap();
        f.write_all(&(block_align.to_le_bytes())).unwrap();
        f.write_all(&(16u16.to_le_bytes())).unwrap();

        f.write_all(b"data").unwrap();
        f.write_all(&(data_len.to_le_bytes())).unwrap();

        for &val in samples_per_channel {
            for _ in 0..channels {
                f.write_all(&val.to_le_bytes()).unwrap();
            }
        }
    }

    fn write_test_wav_24bit(path: &Path, sample_rate: u32, channels: u16, frames: usize) {
        use std::io::Write;
        let mut f = File::create(path).unwrap();
        let bytes_per_sample = 3u16;
        let block_align = channels * bytes_per_sample;
        let byte_rate = sample_rate * block_align as u32;
        let data_len = frames as u32 * block_align as u32;
        let total_len = 36 + data_len;

        f.write_all(b"RIFF").unwrap();
        f.write_all(&(total_len.to_le_bytes())).unwrap();
        f.write_all(b"WAVE").unwrap();

        f.write_all(b"fmt ").unwrap();
        f.write_all(&(16u32.to_le_bytes())).unwrap();
        f.write_all(&(1u16.to_le_bytes())).unwrap();
        f.write_all(&(channels.to_le_bytes())).unwrap();
        f.write_all(&(sample_rate.to_le_bytes())).unwrap();
        f.write_all(&(byte_rate.to_le_bytes())).unwrap();
        f.write_all(&(block_align.to_le_bytes())).unwrap();
        f.write_all(&(24u16.to_le_bytes())).unwrap();

        f.write_all(b"data").unwrap();
        f.write_all(&(data_len.to_le_bytes())).unwrap();

        for i in 0..frames {
            let t = i as f32 / sample_rate as f32;
            let val = ((2.0 * std::f32::consts::PI * 440.0 * t).sin() * 8000000.0) as i32;
            let bytes = val.to_le_bytes(); // 24-bit PCM takes first 3 bytes little-endian
            for _ in 0..channels {
                f.write_all(&bytes[0..3]).unwrap();
            }
        }
    }

    #[test]
    fn test_wav_16bit_exact_copy_no_dither() {
        let temp_dir = std::env::temp_dir().join(format!("omnitracks_exact_16_{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        std::fs::create_dir_all(&temp_dir).unwrap();

        let wav_path = temp_dir.join("test_exact_16.wav");
        let test_samples: Vec<i16> = vec![0, 1000, -2000, 15000, -32000, 32767, -32768, 555, -999];
        // Mono 16-bit at 48000 Hz, matching device 48000 Hz
        write_test_wav_16bit(&wav_path, 48000, 1, &test_samples);

        let meta = decode_and_cache_track(&temp_dir, "test_proj", "stem_exact", &wav_path, 48000, None).unwrap();
        assert_eq!(meta.frame_count, test_samples.len() as u64);

        let pcm_path = cache::get_track_pcm_path(&temp_dir, "test_proj", 48000, "stem_exact");
        let pcm_bytes = std::fs::read(&pcm_path).unwrap();
        let mut loaded_samples = Vec::new();
        for chunk in pcm_bytes.chunks_exact(2) {
            loaded_samples.push(i16::from_le_bytes([chunk[0], chunk[1]]));
        }

        // Compare sample by sample: must be 100% exact identical
        for (i, (&orig, &loaded)) in test_samples.iter().zip(loaded_samples.iter()).enumerate() {
            assert_eq!(orig, loaded, "Muestra diferenció en índice {i}: original {orig} vs cargada {loaded}");
        }

        let _ = std::fs::remove_dir_all(temp_dir);
    }

    #[test]
    fn test_wav_24bit_dither_and_duration() {
        let temp_dir = std::env::temp_dir().join(format!("omnitracks_dither_24_{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        std::fs::create_dir_all(&temp_dir).unwrap();

        let wav_path = temp_dir.join("test_24bit.wav");
        let frames = 48000; // 1 second
        write_test_wav_24bit(&wav_path, 48000, 2, frames);

        let meta = decode_and_cache_track(&temp_dir, "test_proj", "stem_24", &wav_path, 48000, None).unwrap();
        assert_eq!(meta.frame_count, frames as u64);
        assert!((meta.duration_sec - 1.0).abs() < 0.001);

        let pcm_path = cache::get_track_pcm_path(&temp_dir, "test_proj", 48000, "stem_24");
        assert!(pcm_path.exists());
        // Since L/R are identical, is_effectively_mono reduces to 1 channel:
        assert_eq!(meta.channels, 1);
        assert_eq!(pcm_path.metadata().unwrap().len(), (frames * 2) as u64);

        let _ = std::fs::remove_dir_all(temp_dir);
    }

    #[test]
    fn test_cancelled_import_leaves_no_files() {
        let temp_dir = std::env::temp_dir().join(format!("omnitracks_cancel_test_{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        std::fs::create_dir_all(&temp_dir).unwrap();

        let wav_path = temp_dir.join("test_cancel.wav");
        write_test_wav_16bit(&wav_path, 48000, 1, &[100, 200, 300, 400]);

        let cancel_flag = AtomicBool::new(true); // cancelled immediately
        let res = decode_and_cache_track(&temp_dir, "test_proj", "stem_cancel", &wav_path, 48000, Some(&cancel_flag));
        assert!(res.is_err());

        let pcm_path = cache::get_track_pcm_path(&temp_dir, "test_proj", 48000, "stem_cancel");
        let json_path = cache::get_track_json_path(&temp_dir, "test_proj", 48000, "stem_cancel");
        assert!(!pcm_path.exists());
        assert!(!json_path.exists());

        let _ = std::fs::remove_dir_all(temp_dir);
    }

    #[test]
    fn test_decode_and_cache_track_wav() {
        let temp_dir = std::env::temp_dir().join(format!("omnitracks_import_test_{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        std::fs::create_dir_all(&temp_dir).unwrap();

        let wav_path = temp_dir.join("test_stem.wav");
        let samples: Vec<i16> = (0..44100).map(|i| ((i % 1000) as i16) * 10).collect();
        write_test_wav_16bit(&wav_path, 44100, 2, &samples);

        let meta = decode_and_cache_track(&temp_dir, "test_proj", "stem_01", &wav_path, 48000, None).unwrap();

        assert_eq!(meta.track_id, "stem_01");
        assert_eq!(meta.original_sample_rate, 44100);
        assert_eq!(meta.target_sample_rate, 48000);
        assert_eq!(meta.original_channels, 2);
        assert!(meta.is_effectively_mono);
        assert_eq!(meta.channels, 1);
        assert_eq!(meta.peaks.len(), 320);
        assert!((meta.duration_sec - 1.0).abs() < 0.05);

        let _ = std::fs::remove_dir_all(temp_dir);
    }

    #[test]
    fn test_a13_un_wav_truncado_no_se_publica_como_cache_valida() {
        let temp_dir = std::env::temp_dir().join(format!("omnitracks_a13_{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        std::fs::create_dir_all(&temp_dir).unwrap();
        let wav_path = temp_dir.join("completo.wav");
        let samples: Vec<i16> = (0..48000).map(|i| ((i % 500) as i16) * 20).collect();
        write_test_wav_16bit(&wav_path, 48000, 1, &samples);
        let completo = std::fs::read(&wav_path).unwrap();

        // El archivo completo se decodifica entero.
        let ok = decode_audio_bytes(completo.clone(), "completo.wav", None).expect("el archivo completo debe decodificar");
        assert_eq!(ok.channels[0].len(), 48000);

        // La cabecera declara 48000 fotogramas, pero faltan los últimos 24000 (copia cortada).
        let mitad = completo[..completo.len() - 48000].to_vec();
        let truncado = decode_audio_bytes(mitad.clone(), "truncado.wav", None);
        assert!(truncado.is_err(), "un archivo truncado no debe darse por válido: {:?}", truncado.map(|d| d.channels[0].len()));

        // Y la importación a caché tampoco debe publicar nada.
        let res = decode_and_cache_track_bytes(&temp_dir, "a13", "stem-01", "truncado.wav", mitad, 48000, None);
        assert!(res.is_err());
        let pcm = cache::get_track_pcm_path(&temp_dir, "a13", 48000, "stem-01");
        assert!(!pcm.exists(), "no debe quedar PCM publicado");

        let _ = std::fs::remove_dir_all(temp_dir);
    }

    #[test]
    fn test_a13_push_silence_conserva_la_longitud_de_todos_los_canales() {
        let mut canales = vec![vec![1.0f32; 10], vec![1.0f32; 10]];
        push_silence(&mut canales, 5);
        assert_eq!(canales[0].len(), 15);
        assert_eq!(canales[1].len(), 15);
        assert!(canales[0][10..].iter().all(|v| *v == 0.0));
    }

    /// Posición del pico más alto de un canal.
    fn posicion_pico(canal: &[f32]) -> usize {
        let mut mejor = 0;
        for (i, v) in canal.iter().enumerate() {
            if v.abs() > canal[mejor].abs() {
                mejor = i;
            }
        }
        mejor
    }

    #[test]
    fn test_a11_el_remuestreo_conserva_la_alineacion_y_la_longitud() {
        // Impulsos al inicio, en el centro y cerca del final de un stem de 44,1 kHz que se pasa a 48 kHz.
        let n_in = 44_100 * 3;
        let casos = [100usize, 66_000, n_in - 300];
        for &pos_in in &casos {
            let mut x = vec![0.0f32; n_in];
            x[pos_in] = 1.0;
            let y = resample_channels(&[x], 44_100, 48_000).unwrap();
            let esperado_len = (n_in as f64 * 48_000.0 / 44_100.0).round() as usize;
            assert_eq!(y[0].len(), esperado_len, "la longitud debe ser exactamente la objetivo");
            let esperado_pos = (pos_in as f64 * 48_000.0 / 44_100.0).round() as i64;
            let pos_out = posicion_pico(&y[0]) as i64;
            assert!(
                (pos_out - esperado_pos).abs() <= 1,
                "impulso en {pos_in}: salió en {pos_out}, esperado {esperado_pos} (retardo del filtro sin compensar)"
            );
            assert!(y[0][pos_out as usize].abs() > 0.5, "el impulso cerca del final no debe perderse");
        }
    }

    #[test]
    fn test_a11_el_remuestreo_a_la_baja_tambien_queda_alineado() {
        let n_in = 48_000 * 2;
        let mut x = vec![0.0f32; n_in];
        x[30_000] = 1.0;
        let y = resample_channels(&[x], 48_000, 44_100).unwrap();
        assert_eq!(y[0].len(), (n_in as f64 * 44_100.0 / 48_000.0).round() as usize);
        let esperado = (30_000f64 * 44_100.0 / 48_000.0).round() as i64;
        assert!((posicion_pico(&y[0]) as i64 - esperado).abs() <= 1);
    }

    #[test]
    fn test_decode_and_cache_track_bytes() {
        let temp_dir = std::env::temp_dir().join(format!("omnitracks_bytes_test_{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        std::fs::create_dir_all(&temp_dir).unwrap();

        let wav_path = temp_dir.join("test_stem_bytes.wav");
        let samples: Vec<i16> = (0..48000).map(|i| ((i % 500) as i16) * 20).collect();
        write_test_wav_16bit(&wav_path, 48000, 1, &samples);
        let wav_bytes = std::fs::read(&wav_path).unwrap();

        let meta = decode_and_cache_track_bytes(&temp_dir, "test_proj_bytes", "stem_bytes_01", "test_stem_bytes.wav", wav_bytes, 48000, None).unwrap();

        assert_eq!(meta.track_id, "stem_bytes_01");
        assert_eq!(meta.original_sample_rate, 48000);
        assert_eq!(meta.target_sample_rate, 48000);
        assert_eq!(meta.frame_count, 48000);
        assert_eq!(meta.peaks.len(), 320);

        let pcm_path = cache::get_track_pcm_path(&temp_dir, "test_proj_bytes", 48000, "stem_bytes_01");
        assert!(pcm_path.exists());
        assert_eq!(pcm_path.metadata().unwrap().len(), 48000 * 2);

        let _ = std::fs::remove_dir_all(temp_dir);
    }

    #[test]
    fn test_mp3_decoding_and_load_if_downloaded() {
        let mp3_path = std::path::PathBuf::from(r"C:\Users\jpuerta\Downloads\Multitrack _ERES BENDITO_ ORIGINAL Jaime Murrel-G major-108bpm-440hz\Multitrack _ERES BENDITO_ ORIGINAL Jaime Murrel-Guitars-G major-108bpm-440hz.mp3");
        if mp3_path.exists() {
            let temp_dir = std::env::temp_dir().join(format!("omnitracks_mp3_test_{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
            std::fs::create_dir_all(&temp_dir).unwrap();

            let meta = decode_and_cache_track(&temp_dir, "test_mp3_proj", "stem_guitars", &mp3_path, 48000, None).expect("Debe decodificar MP3 real sin errores");
            assert_eq!(meta.track_id, "stem_guitars");
            assert_eq!(meta.target_sample_rate, 48000);
            assert!(meta.frame_count > 0);
            assert!(meta.duration_sec > 10.0);
            assert_eq!(meta.peaks.len(), 320);

            let pcm_path = cache::get_track_pcm_path(&temp_dir, "test_mp3_proj", 48000, "stem_guitars");
            assert!(pcm_path.exists());
            assert!(pcm_path.metadata().unwrap().len() > 0);

            let _ = std::fs::remove_dir_all(temp_dir);
        }
    }


    // ---- Huellas del PCM generado (red de seguridad para las optimizaciones de rendimiento) ----

    /// FNV-1a de 64 bits, igual que el de `examples/medir_cache.rs`.
    fn fnv1a64(bytes: &[u8]) -> u64 {
        let mut h: u64 = 0xcbf29ce484222325;
        for &b in bytes {
            h ^= b as u64;
            h = h.wrapping_mul(0x100000001b3);
        }
        h
    }

    /// Escribe un WAV PCM entero (16 o 24 bit) con canales distintos. `frames[i]` es la lista de
    /// canales del frame i, en el rango del tipo (±32767 para 16 bit, ±8388607 para 24 bit).
    fn write_test_wav_interleaved(path: &Path, sample_rate: u32, bits: u16, frames: &[Vec<i32>]) {
        use std::io::Write;
        let channels = frames[0].len() as u16;
        let bytes_per_sample = bits / 8;
        let block_align = channels * bytes_per_sample;
        let data_len = frames.len() as u32 * block_align as u32;
        let mut f = File::create(path).unwrap();
        f.write_all(b"RIFF").unwrap();
        f.write_all(&(36 + data_len).to_le_bytes()).unwrap();
        f.write_all(b"WAVEfmt ").unwrap();
        f.write_all(&16u32.to_le_bytes()).unwrap();
        f.write_all(&1u16.to_le_bytes()).unwrap();
        f.write_all(&channels.to_le_bytes()).unwrap();
        f.write_all(&sample_rate.to_le_bytes()).unwrap();
        f.write_all(&(sample_rate * block_align as u32).to_le_bytes()).unwrap();
        f.write_all(&block_align.to_le_bytes()).unwrap();
        f.write_all(&bits.to_le_bytes()).unwrap();
        f.write_all(b"data").unwrap();
        f.write_all(&data_len.to_le_bytes()).unwrap();
        for frame in frames {
            for &v in frame {
                f.write_all(&v.to_le_bytes()[..bytes_per_sample as usize]).unwrap();
            }
        }
    }

    /// Señal determinista sin funciones trigonométricas: dos ondas triangulares más ruido de un LCG.
    fn synth_frames(n: usize, amp: i32, same_channels: bool) -> Vec<Vec<i32>> {
        let mut state: u64 = 0x1234_5678_9abc_def0;
        let mut noise = move || {
            state = state.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            ((state >> 40) as i32 & 0xff) - 128
        };
        let tri = |i: usize, period: usize| -> i32 {
            let ph = (i % period) as i64;
            let half = (period / 2) as i64;
            let v = if ph < half { ph } else { period as i64 - ph };
            (((v * 2 - half) * amp as i64) / (half.max(1) * 2)) as i32
        };
        (0..n)
            .map(|i| {
                let l = tri(i, 109) + tri(i, 37) / 3 + noise() * amp / 32768;
                let r = if same_channels { l } else { tri(i, 151) + tri(i, 53) / 3 + noise() * amp / 32768 };
                vec![l.clamp(-amp, amp), r.clamp(-amp, amp)]
            })
            .collect()
    }

    fn pcm_fingerprint(case: &str, sample_rate: u32, bits: u16, frames: &[Vec<i32>]) -> (u64, u16, u64) {
        let temp_dir = std::env::temp_dir().join(format!(
            "omnitracks_golden_{case}_{}",
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        std::fs::create_dir_all(&temp_dir).unwrap();
        let wav_path = temp_dir.join("in.wav");
        write_test_wav_interleaved(&wav_path, sample_rate, bits, frames);
        let meta = decode_and_cache_track(&temp_dir, "golden", "stem", &wav_path, 48000, None).unwrap();
        let pcm = std::fs::read(cache::get_track_pcm_path(&temp_dir, "golden", 48000, "stem")).unwrap();
        let _ = std::fs::remove_dir_all(&temp_dir);
        (fnv1a64(&pcm), meta.channels, meta.frame_count)
    }

    /// Fija byte a byte el PCM que producen las rutas de importación. Si una optimización cambia
    /// UN solo byte (dither, redondeo, remuestreo, mezcla mono), esta prueba falla.
    /// Las constantes se capturaron sobre el código sin optimizar (ver docs/PLAN_TIEMPO_CACHE.md).
    #[test]
    fn test_pcm_golden_hashes() {
        // (nombre, hz, bits, frames, canales iguales, amplitud, huella, canales esperados, frames esperados)
        let cases: Vec<(&str, u32, u16, usize, bool, i32, u64, u16, u64)> = vec![
            ("44k_estereo_16", 44100, 16, 44100, false, 20000, 0x6d1dd4f022454e09, 2, 48000),
            ("44k_estereo_24", 44100, 24, 44100, false, 6_000_000, 0xca4c5072c1c9af4d, 2, 48000),
            ("48k_estereo_16_exacto", 48000, 16, 48000, false, 20000, 0xdc25187a43e76cd7, 2, 48000),
            ("44k_mono_efectivo", 44100, 16, 44100, true, 20000, 0x1d916035bdc48f81, 1, 48000),
            ("44k_recorte", 44100, 16, 44100, false, 32767, 0xd4f213cbb8999448, 2, 48000),
        ];
        let mut fallos = Vec::new();
        for (name, hz, bits, n, same, amp, want_hash, want_ch, want_frames) in cases {
            let frames = synth_frames(n, amp, same);
            let (hash, ch, fc) = pcm_fingerprint(name, hz, bits, &frames);
            println!("GOLDEN {name}: hash={hash:#018x} canales={ch} frames={fc}");
            if hash != want_hash || ch != want_ch || fc != want_frames {
                fallos.push(format!("{name}: obtenido hash={hash:#018x} canales={ch} frames={fc}"));
            }
        }
        assert!(fallos.is_empty(), "El PCM cambió:
{}", fallos.join("
"));
    }


    #[test]
    fn test_progress_tracker_monotono_y_40_pasos_para_10_pistas() {
        let t = ImportProgressTracker::new(10);
        let mut last = 0.0f32;
        let mut pasos = 0;
        for _ in 0..10 {
            for phase in ImportPhase::ALL {
                let (p, _) = t.advance(phase);
                assert!(p >= last, "el porcentaje retrocedió: {last} -> {p}");
                last = p;
                pasos += 1;
            }
        }
        assert_eq!(pasos, 40);
        assert_eq!(last, ImportProgressTracker::MAX_PERCENT_BEFORE_DONE);
    }

    #[test]
    fn test_progress_tracker_tope_en_99_y_pistas_terminadas() {
        let t = ImportProgressTracker::new(2);
        let mut ultimo = (0.0, 0);
        for _ in 0..2 {
            for phase in ImportPhase::ALL {
                ultimo = t.advance(phase);
                assert!(ultimo.0 <= 99.0);
            }
        }
        assert_eq!(ultimo, (99.0, 2));
        // Pasarse de unidades tampoco supera el tope.
        assert_eq!(t.advance(ImportPhase::Decoded).0, 99.0);
    }

    #[test]
    fn test_progress_tracker_sin_pistas_no_divide_por_cero() {
        let t = ImportProgressTracker::new(0);
        let (p, f) = t.advance(ImportPhase::Decoded);
        assert_eq!((p, f), (0.0, 0));
    }

    #[test]
    fn test_progress_tracker_desde_varios_hilos() {
        let t = std::sync::Arc::new(ImportProgressTracker::new(8));
        let handles: Vec<_> = (0..4)
            .map(|_| {
                let t = std::sync::Arc::clone(&t);
                std::thread::spawn(move || {
                    for _ in 0..2 {
                        for phase in ImportPhase::ALL {
                            t.advance(phase);
                        }
                    }
                })
            })
            .collect();
        for h in handles {
            h.join().unwrap();
        }
        let (_, finished) = t.advance(ImportPhase::Decoded);
        assert_eq!(finished, 8);
    }

    #[test]
    fn test_with_progress_emite_las_cuatro_fases_en_orden() {
        let temp_dir = std::env::temp_dir().join(format!("omnitracks_phase_test_{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        std::fs::create_dir_all(&temp_dir).unwrap();
        let wav_path = temp_dir.join("fases.wav");
        let samples: Vec<i16> = (0..4410).map(|i| ((i % 300) as i16) * 30).collect();
        write_test_wav_16bit(&wav_path, 44100, 2, &samples);

        let vistas = std::cell::RefCell::new(Vec::new());
        decode_and_cache_track_with_progress(&temp_dir, "p", "t", &wav_path, 48000, None, &|f| vistas.borrow_mut().push(f)).unwrap();
        assert_eq!(*vistas.borrow(), ImportPhase::ALL.to_vec());

        // Segunda vez: acierto de caché, también emite las cuatro.
        vistas.borrow_mut().clear();
        decode_and_cache_track_with_progress(&temp_dir, "p", "t", &wav_path, 48000, None, &|f| vistas.borrow_mut().push(f)).unwrap();
        assert_eq!(*vistas.borrow(), ImportPhase::ALL.to_vec());

        let _ = std::fs::remove_dir_all(temp_dir);
    }


    /// La ruta por bytes (IndexedDB) y la de archivo comparten la lógica de cola: deben producir
    /// exactamente el mismo PCM para la misma señal.
    #[test]
    fn test_pcm_bytes_path_igual_a_ruta_de_archivo() {
        let casos: Vec<(&str, u32, u16, bool, i32)> = vec![
            ("bytes_44k_16", 44100, 16, false, 20000),
            ("bytes_44k_24", 44100, 24, false, 6_000_000),
            ("bytes_48k_exacto", 48000, 16, false, 20000),
            ("bytes_mono_efectivo", 44100, 16, true, 20000),
        ];
        for (name, hz, bits, same, amp) in casos {
            let frames = synth_frames(hz as usize / 2, amp, same);
            let (hash_archivo, ch_a, fc_a) = pcm_fingerprint(name, hz, bits, &frames);

            let temp_dir = std::env::temp_dir().join(format!(
                "omnitracks_bytes_{name}_{}",
                std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
            ));
            std::fs::create_dir_all(&temp_dir).unwrap();
            let wav_path = temp_dir.join("in.wav");
            write_test_wav_interleaved(&wav_path, hz, bits, &frames);
            let bytes = std::fs::read(&wav_path).unwrap();
            let meta = decode_and_cache_track_bytes(&temp_dir, "golden", "stem", "in.wav", bytes, 48000, None).unwrap();
            let pcm = std::fs::read(cache::get_track_pcm_path(&temp_dir, "golden", 48000, "stem")).unwrap();
            let _ = std::fs::remove_dir_all(&temp_dir);

            assert_eq!(
                (fnv1a64(&pcm), meta.channels, meta.frame_count),
                (hash_archivo, ch_a, fc_a),
                "la ruta por bytes difiere de la de archivo en el caso {name}"
            );
        }
    }


    #[test]
    fn test_round_half_away_fast_equivale_a_round() {
        // Patrones de bits de 0 a 32768.0 con paso 97, en positivo y negativo.
        let mut bits = 0u32;
        while bits <= 0x4700_0000 {
            let x = f32::from_bits(bits);
            for v in [x, -x] {
                assert_eq!(v.round() as i32, round_half_away_fast(v), "difiere en {v} ({bits:#x})");
            }
            bits += 97;
        }
        // Límites y empates.
        for v in [0.0f32, -0.0, 0.5, -0.5, 1.5, -1.5, 2.5, -2.5, 0.49999997, -0.49999997, 0.50000006,
                  32766.5, -32766.5, 32767.0, -32767.0, 32767.5, -32767.5, 32768.0, -32768.0, f32::NAN] {
            assert_eq!(v.round() as i32, round_half_away_fast(v), "difiere en el límite {v}");
        }
    }

    /// Trama MP3 real de 960 bytes (MPEG-1 Layer III, 320 kbps, 48 kHz, Joint Stereo, Adobe Audition CS6 / FhG)
    /// donde Gr0 llena exactamente los 924 bytes de `main_data` (`4092 + 3300 = 7392 bits`) y Gr1 tiene 0 bits.
    /// `symphonia-bundle-mp3 0.5.5` falla con `mpa: invalid main_data offset` sin el parche preventivo.
    fn make_fhg_boundary_mp3_frame() -> Vec<u8> {
        let mut frame = vec![0xFFu8; 960];
        let prefix: [u8; 36] = [
            255, 251, 228, 64, // header MPEG-1 L3 320 kbps 48 kHz Joint Stereo
            0, 0, 15, 252, 0, 75, 128, 0, 0, 9, 156, 128, 9, 112, 0, 0, 1, 0, 0, 1, 46, 0, 0, 0, 32, 0, 0, 37, 192, 0,
            0, 4,
        ];
        frame[..36].copy_from_slice(&prefix);
        frame
    }

    #[test]
    fn test_mp3_fhg_boundary_frame_se_parchea_y_decodifica_sin_error() {
        let frame = make_fhg_boundary_mp3_frame();
        // El parche reduce en 1 bit el último gránulo no vacío (3300 -> 3299) y deja intacto el resto.
        let patched = patch_mp3_exact_boundary_packet(&frame).expect("debe detectar trama en el límite de 924 bytes");
        assert_eq!(read_bits_be(&patched[4..36], 20, 12), 4092);
        assert_eq!(read_bits_be(&patched[4..36], 20 + 59, 12), 3299);
        assert_eq!(read_bits_be(&patched[4..36], 20 + 118, 12), 0);
        assert_eq!(read_bits_be(&patched[4..36], 20 + 177, 12), 0);
        // Una trama ya parcheada (o con main_data_begin != 0) no se vuelve a tocar.
        assert!(patch_mp3_exact_boundary_packet(&patched).is_none());

        // Varias tramas seguidas deben decodificarse limpias con 0 fotogramas dañados.
        let mut mp3_bytes = Vec::with_capacity(960 * 12);
        for _ in 0..12 {
            mp3_bytes.extend_from_slice(&frame);
        }
        let info = decode_audio_bytes(mp3_bytes, "fhg_silencio.mp3", None)
            .expect("debe decodificar sin error las tramas FhG en límite exacto");
        assert_eq!(info.sample_rate, 48_000);
        assert_eq!(info.channels.len(), 2);
        assert_eq!(info.channels[0].len(), 12 * 1152);
        assert_eq!(info.channels[1].len(), 12 * 1152);
    }
}

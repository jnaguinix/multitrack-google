use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

pub const CACHE_FORMAT_VERSION: u32 = 1;
pub const MONO_SIDE_THRESHOLD_DB: f64 = -40.0;
static TMP_WRITE_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TrackPcmMetadata {
    pub format_version: u32,
    pub track_id: String,
    pub target_sample_rate: u32,
    pub original_sample_rate: u32,
    pub original_channels: u16,
    pub original_path: String,
    pub original_file_size: u64,
    pub original_modified_ms: u64,
    pub channels: u16,
    pub is_effectively_mono: bool,
    pub frame_count: u64,
    pub duration_sec: f64,
    pub peaks: Vec<f32>,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectCacheStatus {
    pub project_id: String,
    pub sample_rate: u32,
    pub is_ready: bool,
    pub cached_tracks_count: usize,
    pub total_tracks_count: usize,
    pub tracks: Vec<TrackPcmMetadata>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportProgressEvent {
    pub project_id: String,
    pub track_index: usize,
    pub total_tracks: usize,
    pub track_name: String,
    pub percent: f32,
    pub completed: bool,
}

/// Computes whether a stereo channel pair carries practically identical signals.
/// Matches `src/audio/monoDetect.ts` using side-vs-mid energy in dB:
/// 10 * log10(side / mid) < -40 dB
pub fn is_effectively_mono(left: &[f32], right: &[f32]) -> bool {
    if left.len() != right.len() || left.is_empty() {
        return false;
    }
    let mut mid: f64 = 0.0;
    let mut side: f64 = 0.0;
    for (&l, &r) in left.iter().zip(right.iter()) {
        let lf = l as f64;
        let rf = r as f64;
        let m = lf + rf;
        let s = lf - rf;
        mid += m * m;
        side += s * s;
    }
    if side == 0.0 {
        return true;
    }
    if mid == 0.0 {
        return false; // pure out-of-phase signal: keep stereo
    }
    let ratio_db = 10.0 * (side / mid).log10();
    ratio_db < MONO_SIDE_THRESHOLD_DB
}

/// Extracts normalized peak values from single-channel audio data.
/// Matches `src/audio/demoSynthesizer.ts:extractWaveformPeaks`.
pub fn extract_waveform_peaks(channel_data: &[f32], num_buckets: usize) -> Vec<f32> {
    let total_samples = channel_data.len();
    if total_samples == 0 || num_buckets == 0 {
        return vec![0.0; num_buckets];
    }
    let samples_per_bucket = (total_samples / num_buckets).max(1);
    let mut peaks = Vec::with_capacity(num_buckets);

    for i in 0..num_buckets {
        let start = (i * samples_per_bucket).min(total_samples);
        let end = (start + samples_per_bucket).min(total_samples);
        let mut max_abs: f32 = 0.0;
        if end > start {
            let step = ((end - start) / 64).max(1);
            let mut j = start;
            while j < end {
                let val = channel_data[j].abs();
                if val > max_abs {
                    max_abs = val;
                }
                j += step;
            }
        }
        let rounded = ((max_abs * 1000.0).round() / 1000.0).min(1.0);
        peaks.push(rounded);
    }

    peaks
}

/// Un ID de canción o de pista que se va a unir a una ruta (`pcm/<id>`, `peaks/<id>`) no puede salir de su carpeta:
/// sin vacío, `.`, `..`, separadores de ruta, unidad (`:`) ni caracteres de control. Un sidecar ajeno con un ID como
/// `..` borraría fuera de `pcm/` al eliminar la canción. No restringe el resto de caracteres (los IDs viejos pueden
/// llevar acentos o espacios).
pub fn validate_path_id(id: &str) -> Result<(), String> {
    let invalid = id.is_empty()
        || id == "."
        || id == ".."
        || id.chars().any(|c| matches!(c, '/' | '\\' | ':') || c.is_control());
    if invalid {
        return Err(format!("Identificador no válido para usarlo en una ruta: {id:?}"));
    }
    Ok(())
}

/// Returns the cache directory for a given project and sample rate:
/// `{base_dir}/pcm/{project_id}/{sample_rate}`
pub fn get_project_cache_dir(base_dir: &Path, project_id: &str, sample_rate: u32) -> PathBuf {
    base_dir.join("pcm").join(project_id).join(sample_rate.to_string())
}

/// Returns the raw PCM file path:
/// `{base_dir}/pcm/{project_id}/{sample_rate}/{track_id}.pcm`
pub fn get_track_pcm_path(base_dir: &Path, project_id: &str, sample_rate: u32, track_id: &str) -> PathBuf {
    get_project_cache_dir(base_dir, project_id, sample_rate).join(format!("{track_id}.pcm"))
}

/// Returns the track metadata JSON path:
/// `{base_dir}/pcm/{project_id}/{sample_rate}/{track_id}.json`
pub fn get_track_json_path(base_dir: &Path, project_id: &str, sample_rate: u32, track_id: &str) -> PathBuf {
    get_project_cache_dir(base_dir, project_id, sample_rate).join(format!("{track_id}.json"))
}

/// Comprueba que los metadatos de caché son válidos (versión, canales 1/2 y `frame_count > 0`) y que el `.pcm`
/// contiene al menos los bytes declarados. Un JSON dañado con `frame_count: 0` no puede darse por caché válida.
pub fn is_valid_cached_meta_and_pcm(meta: &TrackPcmMetadata, pcm_path: &Path) -> bool {
    if meta.format_version != CACHE_FORMAT_VERSION || meta.frame_count == 0 {
        return false;
    }
    let bytes_per_frame: u64 = match meta.channels {
        1 => 2,
        2 => 4,
        _ => return false,
    };
    let Some(expected_bytes) = meta.frame_count.checked_mul(bytes_per_frame) else {
        return false;
    };
    let Ok(pcm_len) = fs::metadata(pcm_path).map(|m| m.len()) else {
        return false;
    };
    pcm_len >= expected_bytes
}

/// Returns true if the track PCM cache needs to be (re)converted, because
/// it does not exist or the original file size/modification date changed.
pub fn should_reconvert_track(
    base_dir: &Path,
    project_id: &str,
    target_sample_rate: u32,
    track_id: &str,
    input_file_path: &Path,
) -> bool {
    let pcm_path = get_track_pcm_path(base_dir, project_id, target_sample_rate, track_id);
    let json_path = get_track_json_path(base_dir, project_id, target_sample_rate, track_id);

    if !pcm_path.exists() || !json_path.exists() {
        return true;
    }

    let meta = match read_track_metadata(base_dir, project_id, target_sample_rate, track_id) {
        Ok(m) => m,
        Err(_) => return true,
    };

    let fs_meta = match fs::metadata(input_file_path) {
        Ok(m) => m,
        Err(_) => return true,
    };

    let file_size = fs_meta.len();
    let mod_ms = fs_meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);

    // Un PCM truncado o un JSON corrupto (0 fotogramas, versión distinta o canales inválidos) debe regenerarse.
    if !is_valid_cached_meta_and_pcm(&meta, &pcm_path) {
        return true;
    }

    file_size != meta.original_file_size
        || mod_ms != meta.original_modified_ms
        || target_sample_rate != meta.target_sample_rate
}

/// Las pistas de `track_ids` cuya caché está COMPLETA: metadatos válidos y un PCM al menos tan grande como dicen.
pub fn collect_cached_tracks(base_dir: &Path, project_id: &str, sample_rate: u32, track_ids: &[String]) -> Vec<TrackPcmMetadata> {
    let mut out = Vec::new();
    for track_id in track_ids {
        let Ok(meta) = read_track_metadata(base_dir, project_id, sample_rate, track_id) else { continue };
        let pcm_path = get_track_pcm_path(base_dir, project_id, sample_rate, track_id);
        if is_valid_cached_meta_and_pcm(&meta, &pcm_path) {
            out.push(meta);
        }
    }
    out
}

/// Deletes both `.pcm` and `.json` cache files for a given track if they exist.
pub fn delete_track_cache(
    base_dir: &Path,
    project_id: &str,
    sample_rate: u32,
    track_id: &str,
) {
    let pcm_path = get_track_pcm_path(base_dir, project_id, sample_rate, track_id);
    let json_path = get_track_json_path(base_dir, project_id, sample_rate, track_id);
    let _ = fs::remove_file(pcm_path);
    let _ = fs::remove_file(json_path);
}

/// Checks that the drive hosting `target_dir` has at least `required_bytes * 1.2` free space.
pub fn check_free_disk_space(target_dir: &Path, estimated_needed_bytes: u64) -> Result<(), String> {
    let required_with_margin = ((estimated_needed_bytes as f64) * 1.2) as u64;

    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        let mut probe_dir = target_dir.to_path_buf();
        while probe_dir.parent().is_some() && !probe_dir.exists() {
            probe_dir.pop();
        }

        let mut wide: Vec<u16> = probe_dir.as_os_str().encode_wide().collect();
        wide.push(0);

        let mut free_available: u64 = 0;
        let mut total_bytes: u64 = 0;
        let mut total_free: u64 = 0;

        extern "system" {
            fn GetDiskFreeSpaceExW(
                lpDirectoryName: *const u16,
                lpFreeBytesAvailableToCaller: *mut u64,
                lpTotalNumberOfBytes: *mut u64,
                lpTotalNumberOfFreeBytes: *mut u64,
            ) -> i32;
        }

        let ret = unsafe {
            GetDiskFreeSpaceExW(
                wide.as_ptr(),
                &mut free_available,
                &mut total_bytes,
                &mut total_free,
            )
        };

        if ret != 0 {
            if free_available < required_with_margin {
                let req_mb = required_with_margin as f64 / (1024.0 * 1024.0);
                let avail_mb = free_available as f64 / (1024.0 * 1024.0);
                return Err(format!(
                    "Espacio en disco insuficiente: se requieren al menos {:.1} MB libres (con margen de 1.2x) y solo hay {:.1} MB disponibles",
                    req_mb, avail_mb
                ));
            }
        }
    }

    Ok(())
}

/// Atomically writes PCM samples (`i16` little-endian) and metadata JSON to disk.
pub fn write_track_pcm_and_metadata(
    base_dir: &Path,
    project_id: &str,
    metadata: &TrackPcmMetadata,
    pcm_samples: &[i16],
) -> Result<(), String> {
    let cache_dir = get_project_cache_dir(base_dir, project_id, metadata.target_sample_rate);
    fs::create_dir_all(&cache_dir).map_err(|e| format!("No se pudo crear carpeta de caché: {e}"))?;

    let pcm_path = get_track_pcm_path(base_dir, project_id, metadata.target_sample_rate, &metadata.track_id);
    let json_path = get_track_json_path(base_dir, project_id, metadata.target_sample_rate, &metadata.track_id);

    let seq = TMP_WRITE_SEQ.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let tmp_pcm = cache_dir.join(format!("{}.tmp.{pid}.{seq}.pcm", metadata.track_id));
    let tmp_json = cache_dir.join(format!("{}.tmp.{pid}.{seq}.json", metadata.track_id));

    let write_res = (|| -> Result<(), String> {
        // 1. Write PCM file via large 4MB buffer and fast chunked/direct slice
        {
            let file = File::create(&tmp_pcm).map_err(|e| format!("Error creando archivo PCM temporal: {e}"))?;
            let mut writer = BufWriter::with_capacity(4 * 1024 * 1024, file);

            #[cfg(target_endian = "little")]
            {
                let byte_slice = unsafe {
                    std::slice::from_raw_parts(
                        pcm_samples.as_ptr() as *const u8,
                        pcm_samples.len() * std::mem::size_of::<i16>(),
                    )
                };
                writer
                    .write_all(byte_slice)
                    .map_err(|e| format!("Error escribiendo PCM: {e}"))?;
            }

            #[cfg(not(target_endian = "little"))]
            {
                let mut chunk_buf = Vec::with_capacity(65536 * 2);
                for chunk in pcm_samples.chunks(65536) {
                    chunk_buf.clear();
                    for &sample in chunk {
                        chunk_buf.extend_from_slice(&sample.to_le_bytes());
                    }
                    writer
                        .write_all(&chunk_buf)
                        .map_err(|e| format!("Error escribiendo PCM: {e}"))?;
                }
            }

            writer.flush().map_err(|e| format!("Error en flush de PCM: {e}"))?;
        }

        // 2. Write JSON metadata
        {
            let json_str = serde_json::to_string_pretty(metadata)
                .map_err(|e| format!("Error serializando metadatos JSON: {e}"))?;
            fs::write(&tmp_json, json_str).map_err(|e| format!("Error escribiendo JSON temporal: {e}"))?;
        }

        // 3. Atomic rename
        fs::rename(&tmp_pcm, &pcm_path).map_err(|e| format!("Error al renombrar archivo PCM definitivo: {e}"))?;
        fs::rename(&tmp_json, &json_path).map_err(|e| format!("Error al renombrar archivo JSON definitivo: {e}"))?;

        Ok(())
    })();

    if write_res.is_err() {
        let _ = fs::remove_file(&tmp_pcm);
        let _ = fs::remove_file(&tmp_json);
    }

    write_res
}

/// Reads the metadata JSON for a track from disk.
pub fn read_track_metadata(
    base_dir: &Path,
    project_id: &str,
    sample_rate: u32,
    track_id: &str,
) -> Result<TrackPcmMetadata, String> {
    let json_path = get_track_json_path(base_dir, project_id, sample_rate, track_id);
    if !json_path.exists() {
        return Err(format!("Metadatos no encontrados: {:?}", json_path));
    }
    let data = fs::read_to_string(&json_path).map_err(|e| e.to_string())?;
    serde_json::from_str(&data).map_err(|e| format!("JSON corrupto en {:?}: {e}", json_path))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_is_effectively_mono_identical() {
        let left = vec![0.1, 0.5, -0.3, 0.8, -0.2];
        let right = left.clone();
        assert!(is_effectively_mono(&left, &right));
    }

    #[test]
    fn test_is_effectively_mono_true_stereo() {
        let left = vec![0.5, 0.4, 0.6, 0.5, 0.5];
        let right = vec![-0.5, -0.4, -0.6, -0.5, -0.5]; // completely out of phase
        assert!(!is_effectively_mono(&left, &right));
    }

    #[test]
    fn test_extract_waveform_peaks_buckets() {
        let data: Vec<f32> = (0..3200).map(|i| (i as f32 / 3200.0) * 0.9).collect();
        let peaks = extract_waveform_peaks(&data, 320);
        assert_eq!(peaks.len(), 320);
        assert!(peaks[0] <= peaks[319]);
        assert!(peaks[319] <= 1.0);
    }

    #[test]
    fn test_pcm_and_metadata_write_and_read() {
        let temp_dir = std::env::temp_dir().join(format!("omnitracks_cache_test_{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        let project_id = "proj_test_1";
        let track_id = "track_drums";
        let sample_rate = 48000;

        let meta = TrackPcmMetadata {
            format_version: CACHE_FORMAT_VERSION,
            track_id: track_id.to_string(),
            target_sample_rate: sample_rate,
            original_sample_rate: 44100,
            original_channels: 2,
            original_path: "C:\\Music\\test.wav".to_string(),
            original_file_size: 10240,
            original_modified_ms: 1700000000,
            channels: 1,
            is_effectively_mono: true,
            frame_count: 4800,
            duration_sec: 0.1,
            peaks: vec![0.5; 320],
            created_at: "2026-11-10T16:00:00Z".to_string(),
        };

        let samples: Vec<i16> = (0..4800).map(|i| (i % 3000) as i16).collect();

        write_track_pcm_and_metadata(&temp_dir, project_id, &meta, &samples).unwrap();
        let loaded = read_track_metadata(&temp_dir, project_id, sample_rate, track_id).unwrap();

        assert_eq!(meta, loaded);

        let pcm_path = get_track_pcm_path(&temp_dir, project_id, sample_rate, track_id);
        assert!(pcm_path.exists());
        assert_eq!(pcm_path.metadata().unwrap().len(), (4800 * 2) as u64);

        let _ = fs::remove_dir_all(temp_dir);
    }

    /// Plan 6.2 (AG2 H5): un PCM truncado con metadatos válidos y el original sin cambios debe regenerarse.
    #[test]
    fn test_un_pcm_truncado_se_regenera() {
        let temp_dir = std::env::temp_dir().join(format!("omnitracks_cache_trunc_{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(&temp_dir).unwrap();
        let original = temp_dir.join("original.wav");
        fs::write(&original, vec![0u8; 2048]).unwrap();
        let fs_meta = fs::metadata(&original).unwrap();
        let mod_ms = fs_meta.modified().unwrap().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64;
        let meta = TrackPcmMetadata {
            format_version: CACHE_FORMAT_VERSION,
            track_id: "t1".to_string(),
            target_sample_rate: 48000,
            original_sample_rate: 48000,
            original_channels: 1,
            original_path: original.to_string_lossy().to_string(),
            original_file_size: fs_meta.len(),
            original_modified_ms: mod_ms,
            channels: 1,
            is_effectively_mono: true,
            frame_count: 4800,
            duration_sec: 0.1,
            peaks: vec![0.5; 320],
            created_at: "2026-11-23T00:00:00Z".to_string(),
        };
        let samples: Vec<i16> = (0..4800).map(|i| (i % 3000) as i16).collect();
        write_track_pcm_and_metadata(&temp_dir, "p", &meta, &samples).unwrap();
        assert!(!should_reconvert_track(&temp_dir, "p", 48000, "t1", &original), "una caché completa no debe regenerarse");

        // Se corta el PCM a la mitad: los metadatos siguen siendo válidos.
        let pcm = get_track_pcm_path(&temp_dir, "p", 48000, "t1");
        let file = fs::OpenOptions::new().write(true).open(&pcm).unwrap();
        file.set_len(4800).unwrap();
        drop(file);
        assert!(should_reconvert_track(&temp_dir, "p", 48000, "t1", &original), "un PCM truncado debe regenerarse");

        let _ = fs::remove_dir_all(temp_dir);
    }

    /// Plan 6.10 (AG2 H16): un ID no puede salir de la carpeta de caché.
    #[test]
    fn test_un_id_con_ruta_no_es_valido() {
        for malo in ["", ".", "..", "../x", "a/b", "a\\b", "C:\\x", "a\u{0}b"] {
            assert!(validate_path_id(malo).is_err(), "{malo:?} debería rechazarse");
        }
        for bueno in ["song-1", "abc_123", "Canción nueva", "a.b", "1f2e3d4c-aaaa"] {
            assert!(validate_path_id(bueno).is_ok(), "{bueno:?} debería aceptarse");
        }
    }

    #[test]
    fn test_metadata_con_cero_fotogramas_o_version_invalida_se_rechaza() {
        let temp_dir = std::env::temp_dir().join(format!("omnitracks_cache_zero_{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(&temp_dir).unwrap();
        let original = temp_dir.join("original.wav");
        fs::write(&original, vec![0u8; 256]).unwrap();
        let fs_meta = fs::metadata(&original).unwrap();
        let mod_ms = fs_meta.modified().unwrap().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64;
        let base_meta = TrackPcmMetadata {
            format_version: CACHE_FORMAT_VERSION,
            track_id: "t0".to_string(),
            target_sample_rate: 48000,
            original_sample_rate: 48000,
            original_channels: 1,
            original_path: original.to_string_lossy().to_string(),
            original_file_size: fs_meta.len(),
            original_modified_ms: mod_ms,
            channels: 1,
            is_effectively_mono: true,
            frame_count: 0,
            duration_sec: 0.0,
            peaks: vec![],
            created_at: "2026-12-28T00:00:00Z".to_string(),
        };
        write_track_pcm_and_metadata(&temp_dir, "p", &base_meta, &[]).unwrap();
        assert!(should_reconvert_track(&temp_dir, "p", 48000, "t0", &original));
        assert!(collect_cached_tracks(&temp_dir, "p", 48000, &["t0".to_string()]).is_empty());

        let bad_ver = TrackPcmMetadata { format_version: 99, frame_count: 100, ..base_meta };
        write_track_pcm_and_metadata(&temp_dir, "p", &bad_ver, &vec![0i16; 100]).unwrap();
        assert!(should_reconvert_track(&temp_dir, "p", 48000, "t0", &original));
        assert!(collect_cached_tracks(&temp_dir, "p", 48000, &["t0".to_string()]).is_empty());

        let _ = fs::remove_dir_all(temp_dir);
    }

    #[test]
    fn test_disk_space_check() {
        let temp_dir = std::env::temp_dir();
        // Request 100 KB free - must pass on any valid Windows environment
        assert!(check_free_disk_space(&temp_dir, 1024 * 100).is_ok());
    }
}

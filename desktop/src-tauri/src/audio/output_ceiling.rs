//! Techo suave configurable y persistencia de la «Ventana de salida» (piso y techo) para música.
//!
//! - Solo actúa sobre las salidas de música (antes de sumar Click, Guía y Monitor).
//! - El hilo de audio lee un `MusicCeilingSlot` atómico (cero asignaciones y cero bloqueos).
//! - Se guarda en `output_level.json` junto a `audio_settings.json`.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};

const MIN_CEILING_DB: f32 = -24.0;
const MAX_CEILING_DB: f32 = -0.5;
const MIN_FLOOR_DB: f32 = -36.0;
const MAX_FLOOR_DB: f32 = -6.0;
const MIN_WINDOW_GAP_DB: f32 = 3.0;
const MAX_BOOST_LIMIT_DB: f32 = 36.0;

/// Ganancia lineal máxima permitida para el compensador automático de salida (+36 dB).
/// Se mantiene separada de `MAX_GAIN` (faders manuales, +12 dB) y siempre pasa por `soft_limit_music`.
pub const MAX_AUTO_LEVEL_GAIN: f32 = 64.0;

#[inline]
pub fn sanitize_auto_level_gain(value: f32) -> Option<f32> {
    value.is_finite().then(|| value.clamp(0.0, MAX_AUTO_LEVEL_GAIN))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OutputLevelSettings {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_floor_db")]
    pub floor_db: f32,
    #[serde(default = "default_ceiling_db")]
    pub ceiling_db: f32,
    #[serde(default = "default_max_boost_db")]
    pub max_boost_db: f32,
}

fn default_floor_db() -> f32 {
    -18.0
}

fn default_ceiling_db() -> f32 {
    -3.0
}

fn default_max_boost_db() -> f32 {
    36.0
}

impl Default for OutputLevelSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            floor_db: default_floor_db(),
            ceiling_db: default_ceiling_db(),
            max_boost_db: default_max_boost_db(),
        }
    }
}

impl OutputLevelSettings {
    /// Normaliza los valores para mantener siempre un margen seguro de al menos 3 dB entre piso y techo.
    pub fn sanitized(&self) -> Self {
        let ceiling_db = if self.ceiling_db.is_finite() {
            self.ceiling_db.clamp(MIN_CEILING_DB, MAX_CEILING_DB)
        } else {
            default_ceiling_db()
        };
        let raw_floor = if self.floor_db.is_finite() {
            self.floor_db.clamp(MIN_FLOOR_DB, MAX_FLOOR_DB)
        } else {
            default_floor_db()
        };
        let floor_db = raw_floor.min(ceiling_db - MIN_WINDOW_GAP_DB);
        let max_boost_db = if self.max_boost_db.is_finite() {
            self.max_boost_db.clamp(0.0, MAX_BOOST_LIMIT_DB)
        } else {
            default_max_boost_db()
        };
        Self {
            enabled: self.enabled,
            floor_db,
            ceiling_db,
            max_boost_db,
        }
    }

    pub fn ceiling_linear(&self) -> f32 {
        db_to_linear(self.sanitized().ceiling_db)
    }
}

#[inline]
pub fn db_to_linear(db: f32) -> f32 {
    10.0f32.powf(db / 20.0)
}

/// Limitador suave para salidas de música con techo configurable.
/// Transparente por debajo del 90 % del techo y nunca supera `ceiling_linear`.
#[inline(always)]
pub fn soft_limit_music(x: f32, ceiling_linear: f32) -> f32 {
    if !x.is_finite() {
        return 0.0;
    }
    let ceiling = if ceiling_linear.is_finite() {
        ceiling_linear.clamp(0.05, 0.99)
    } else {
        0.99
    };
    let knee = ceiling * 0.9;
    let a = x.abs();
    if a <= knee {
        return x;
    }
    let range = (ceiling - knee).max(1e-5);
    let limited = knee + range * ((a - knee) / range).tanh();
    limited.copysign(x)
}

/// Ganancia mínima (−18 dB) y máxima (+18 dB) del nivelador suave en tiempo real.
const LIVE_MIN_GAIN: f32 = 0.125;
const LIVE_MAX_GAIN: f32 = 8.0;
/// Umbral de silencio (~−46 dB de potencia estéreo) por debajo del cual el nivelador no sube ruido.
const LIVE_GATE_POWER: f32 = 3.0e-5;

#[inline]
pub fn db_to_stereo_power(db: f32) -> f32 {
    // ITU-R BS.1770: LUFS ≈ -0.691 + 10·log10(L² + R²).
    10.0f32.powf((db + 0.691) / 10.0)
}

#[inline]
fn time_alpha(dt_sec: f32, tau_sec: f32) -> f32 {
    if tau_sec <= 0.0 || dt_sec <= 0.0 {
        return 1.0;
    }
    (1.0 - (-dt_sec / tau_sec).exp()).clamp(0.0, 1.0)
}

/// Nivelador automático suave en tiempo real para las salidas de música (post-mezcla, antes del techo).
///
/// Corre dentro del callback de audio: cero asignaciones, cero bloqueos y ~12 operaciones por bloque.
/// - Mide la potencia estéreo de la suma de pistas de música (sin Click, Guía ni Monitor).
/// - Compuerta en −46 dB para no inflar silencios, pausas ni intros muy suaves.
/// - Ataque rápido (~0,35 s) al subir faders y recuperación suave (~0,90 s) al bajarlos.
#[derive(Clone, Copy, Debug)]
pub struct LiveMusicLeveler {
    env_power: f32,
    gain: f32,
}

impl Default for LiveMusicLeveler {
    fn default() -> Self {
        Self::new()
    }
}

impl LiveMusicLeveler {
    pub fn new() -> Self {
        Self {
            env_power: 0.0,
            gain: 1.0,
        }
    }

    pub fn reset(&mut self) {
        self.env_power = 0.0;
        self.gain = 1.0;
    }

    /// Avanza el nivelador un bloque y devuelve `(ganancia_inicio, ganancia_fin)` para rampa lineal sin clics.
    pub fn advance_block(
        &mut self,
        block_power: f32,
        block_peak: f32,
        frames: usize,
        sample_rate: u32,
        config: Option<(f32, f32)>,
    ) -> (f32, f32) {
        let g0 = self.gain;
        let dt = frames as f32 / sample_rate.max(1) as f32;
        let Some((ceiling_lin, target_power)) = config else {
            // Apagado: volver suavemente a 1.0 sin clic.
            let a = time_alpha(dt, 0.25);
            self.env_power = 0.0;
            self.gain = g0 + (1.0 - g0) * a;
            if (self.gain - 1.0).abs() < 1e-4 {
                self.gain = 1.0;
            }
            return (g0, self.gain);
        };

        let safe_power = if block_power.is_finite() && block_power > 0.0 { block_power } else { 0.0 };
        let safe_peak = if block_peak.is_finite() && block_peak > 0.0 { block_peak } else { 0.0 };

        // Ventana RMS ágil (~150 ms) para responder rápido al mover faders sin perder suavidad.
        let rms_alpha = time_alpha(dt, 0.15);
        self.env_power = if self.env_power <= 0.0 {
            safe_power
        } else {
            self.env_power + (safe_power - self.env_power) * rms_alpha
        };

        let target_gain = if self.env_power > LIVE_GATE_POWER && target_power > 0.0 {
            let mut desired = (target_power / self.env_power).sqrt().clamp(LIVE_MIN_GAIN, LIVE_MAX_GAIN);
            // No empujar innecesariamente los picos muy por encima del techo suave.
            if safe_peak > 1e-5 {
                let peak_cap = (ceiling_lin * 1.15 / safe_peak).clamp(LIVE_MIN_GAIN, LIVE_MAX_GAIN);
                if desired > peak_cap {
                    desired = peak_cap;
                }
            }
            desired
        } else {
            // Silencio o pausa: volver muy despacio hacia 1.0 sin bombear ruido de fondo.
            1.0
        };

        let tau = if self.env_power <= LIVE_GATE_POWER {
            2.5
        } else if target_gain < g0 {
            0.20
        } else {
            0.50
        };
        let gain_alpha = time_alpha(dt, tau);
        let next = (g0 + (target_gain - g0) * gain_alpha).clamp(LIVE_MIN_GAIN, LIVE_MAX_GAIN);
        self.gain = if next.is_finite() { next } else { 1.0 };
        (g0, self.gain)
    }
}

/// Estado atómico leído por el callback de audio (sin bloqueos ni asignaciones).
pub struct MusicCeilingSlot {
    enabled: AtomicBool,
    ceiling_linear: AtomicU32,
    target_power: AtomicU32,
}

impl Default for MusicCeilingSlot {
    fn default() -> Self {
        Self::new()
    }
}

impl MusicCeilingSlot {
    pub fn new() -> Self {
        let def = OutputLevelSettings::default();
        Self {
            enabled: AtomicBool::new(def.enabled),
            ceiling_linear: AtomicU32::new(def.ceiling_linear().to_bits()),
            target_power: AtomicU32::new(db_to_stereo_power(def.floor_db).to_bits()),
        }
    }

    pub fn apply(&self, settings: &OutputLevelSettings) {
        let s = settings.sanitized();
        self.ceiling_linear
            .store(s.ceiling_linear().to_bits(), Ordering::Release);
        self.target_power
            .store(db_to_stereo_power(s.floor_db).to_bits(), Ordering::Release);
        self.enabled.store(s.enabled, Ordering::Release);
    }

    /// Devuelve `Some(ceiling_linear)` si el techo de música está activo.
    #[inline(always)]
    pub fn load(&self) -> Option<f32> {
        self.load_config().map(|(ceiling, _)| ceiling)
    }

    /// Devuelve `Some((ceiling_linear, target_power))` cuando la nivelación y el techo de música están activos.
    #[inline(always)]
    pub fn load_config(&self) -> Option<(f32, f32)> {
        if !self.enabled.load(Ordering::Acquire) {
            return None;
        }
        let ceiling = f32::from_bits(self.ceiling_linear.load(Ordering::Acquire));
        let target = f32::from_bits(self.target_power.load(Ordering::Acquire));
        if ceiling.is_finite() && ceiling > 0.0 && target.is_finite() && target > 0.0 {
            Some((ceiling, target))
        } else {
            None
        }
    }
}

/// Almacén en disco (`output_level.json`).
#[derive(Debug)]
pub struct OutputLevelStore {
    path: PathBuf,
    settings: OutputLevelSettings,
}

impl OutputLevelStore {
    pub fn load(path: &Path) -> Self {
        let settings = std::fs::read_to_string(path)
            .ok()
            .and_then(|s| serde_json::from_str::<OutputLevelSettings>(&s).ok())
            .map(|s| s.sanitized())
            .unwrap_or_default();
        Self {
            path: path.to_path_buf(),
            settings,
        }
    }

    pub fn get(&self) -> OutputLevelSettings {
        self.settings.clone()
    }

    pub fn set(&mut self, next: OutputLevelSettings) -> Result<OutputLevelSettings, String> {
        let clean = next.sanitized();
        if let Some(parent) = self.path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| format!("No se pudo crear la carpeta de ajustes de salida: {e}"))?;
            }
        }
        let json = serde_json::to_string_pretty(&clean)
            .map_err(|e| format!("No se pudieron serializar los ajustes de salida: {e}"))?;
        let tmp = self.path.with_extension("json.tmp");
        std::fs::write(&tmp, json.as_bytes())
            .map_err(|e| format!("No se pudo escribir {}: {e}", tmp.display()))?;
        if let Err(err) = std::fs::rename(&tmp, &self.path) {
            // En Windows rename puede fallar si el destino ya existe: se reemplaza con limpieza del temporal.
            let _ = std::fs::remove_file(&self.path);
            if let Err(err2) = std::fs::rename(&tmp, &self.path) {
                let _ = std::fs::remove_file(&tmp);
                return Err(format!("No se pudo guardar {}: {err} / {err2}", self.path.display()));
            }
        }
        self.settings = clean.clone();
        Ok(clean)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_sanitizan_margen_minimo_entre_piso_y_techo() {
        let s = OutputLevelSettings {
            enabled: true,
            floor_db: -2.0,
            ceiling_db: -3.0,
            max_boost_db: 50.0,
        }
        .sanitized();
        assert_eq!(s.ceiling_db, -3.0);
        assert_eq!(s.floor_db, -6.0);
        assert_eq!(s.max_boost_db, 36.0);
    }

    #[test]
    fn soft_limit_music_es_transparente_abajo_y_no_supera_techo() {
        let ceiling = db_to_linear(-6.0); // ~0.501
        assert!((soft_limit_music(0.25, ceiling) - 0.25).abs() < 1e-6);
        assert!((soft_limit_music(-0.25, ceiling) + 0.25).abs() < 1e-6);
        let hot = soft_limit_music(2.5, ceiling);
        assert!(hot > 0.0 && hot <= ceiling, "salida {hot} superó techo {ceiling}");
        let neg = soft_limit_music(-2.5, ceiling);
        assert!(neg < 0.0 && neg >= -ceiling, "salida {neg} superó -techo -{ceiling}");
        assert_eq!(soft_limit_music(f32::NAN, ceiling), 0.0);
    }

    #[test]
    fn slot_atomico_activa_y_desactiva_sin_bloqueos() {
        let slot = MusicCeilingSlot::new();
        assert!(slot.load().is_none());
        let s = OutputLevelSettings {
            enabled: true,
            floor_db: -18.0,
            ceiling_db: -3.0,
            max_boost_db: 9.0,
        };
        slot.apply(&s);
        let loaded = slot.load().expect("debe estar activo");
        assert!((loaded - db_to_linear(-3.0)).abs() < 1e-5);
        slot.apply(&OutputLevelSettings { enabled: false, ..s });
        assert!(slot.load().is_none());
    }

    #[test]
    fn store_persiste_en_disco() {
        let dir = std::env::temp_dir().join(format!("omnitracks_level_test_{}", std::process::id()));
        let path = dir.join("output_level.json");
        let _ = std::fs::remove_dir_all(&dir);
        let mut store = OutputLevelStore::load(&path);
        assert!(!store.get().enabled);
        let saved = store
            .set(OutputLevelSettings {
                enabled: true,
                floor_db: -16.0,
                ceiling_db: -6.0,
                max_boost_db: 6.0,
            })
            .expect("debe guardar");
        let reloaded = OutputLevelStore::load(&path);
        assert_eq!(reloaded.get(), saved);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn live_leveler_sube_senales_bajas_baja_fuertes_y_no_bombea_silencio() {
        let sr = 48_000;
        let frames = 480; // 10 ms por bloque
        let ceiling = db_to_linear(-3.0);
        let target = db_to_stereo_power(-16.0);
        let cfg = Some((ceiling, target));

        // 1. Señal bajita (−28 dB → 12 dB debajo de −16 dB): debe subir suavemente hacia ~4x.
        let mut lev = LiveMusicLeveler::new();
        let quiet_power = db_to_stereo_power(-28.0);
        let quiet_peak = db_to_linear(-22.0);
        let mut g = 1.0;
        for _ in 0..300 {
            g = lev.advance_block(quiet_power, quiet_peak, frames, sr, cfg).1;
        }
        assert!(g > 3.0 && g < 4.5, "esperaba subida ~4x para −28 dB, obtuve {g}");

        // 2. Señal fuerte (−8 dB → 8 dB arriba de −16 dB): debe bajar rápidamente hacia ~0.4x.
        let loud_power = db_to_stereo_power(-8.0);
        let loud_peak = db_to_linear(-2.0);
        for _ in 0..200 {
            g = lev.advance_block(loud_power, loud_peak, frames, sr, cfg).1;
        }
        assert!(g < 0.55 && g > 0.25, "esperaba bajada ~0.4x para −8 dB, obtuve {g}");

        // 3. Silencio (−70 dB): compuerta activa, nunca dispara la ganancia hacia arriba.
        let mut lev_sil = LiveMusicLeveler::new();
        let sil_power = db_to_stereo_power(-70.0);
        for _ in 0..200 {
            g = lev_sil.advance_block(sil_power, 0.0003, frames, sr, cfg).1;
        }
        assert!((g - 1.0).abs() < 0.02, "en silencio debe quedarse en 1.0, obtuve {g}");
    }
}

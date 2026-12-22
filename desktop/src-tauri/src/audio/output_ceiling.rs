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

/// Limitador de pico limpio (envolvente de ganancia) para salidas de música.
///
/// Evita el «estallido» / distorsión áspera cuando un instrumento se sube de golpe mientras hay un
/// aumento automático alto (+10..+36 dB):
/// - Por debajo del techo (`<= 96 %`): ganancia exacta `1.0` (100 % transparente, conserva todos los matices).
/// - Al superar el techo: ataque instantáneo (0 ms) que baja la ganancia manteniendo la forma de onda limpia
///   (sin recortarla a onda cuadrada), con recuperación suave (~180 ms).
/// - Cero asignaciones y cero bloqueos en el callback de audio.
#[derive(Clone, Copy, Debug)]
pub struct MusicPeakLimiter {
    env: f32,
}

impl Default for MusicPeakLimiter {
    fn default() -> Self {
        Self::new()
    }
}

impl MusicPeakLimiter {
    pub fn new() -> Self {
        Self { env: 0.0 }
    }

    pub fn reset(&mut self) {
        self.env = 0.0;
    }

    /// Coeficiente de recuperación por muestra (~180 ms) para calcular una vez por bloque.
    #[inline]
    pub fn release_coeff(sample_rate: u32) -> f32 {
        let sr = sample_rate.max(1) as f32;
        (1.0 - (-1.0 / (0.18 * sr)).exp()).clamp(0.0, 1.0)
    }

    /// Devuelve el factor `(0..=1]` a aplicar a todos los canales de música de este fotograma.
    #[inline(always)]
    pub fn gain_for_frame(&mut self, frame_peak: f32, ceiling_linear: f32, release_coeff: f32) -> f32 {
        let p = if frame_peak.is_finite() { frame_peak.abs() } else { 0.0 };
        if p > self.env {
            self.env = p;
        } else {
            self.env += (p - self.env) * release_coeff;
        }
        let threshold = if ceiling_linear.is_finite() {
            (ceiling_linear * 0.96).clamp(0.04, 0.96)
        } else {
            0.96
        };
        if self.env > threshold {
            threshold / self.env
        } else {
            1.0
        }
    }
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

/// Estado atómico leído por el callback de audio (sin bloqueos ni asignaciones).
pub struct MusicCeilingSlot {
    enabled: AtomicBool,
    ceiling_linear: AtomicU32,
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
        }
    }

    pub fn apply(&self, settings: &OutputLevelSettings) {
        let s = settings.sanitized();
        self.ceiling_linear
            .store(s.ceiling_linear().to_bits(), Ordering::Release);
        self.enabled.store(s.enabled, Ordering::Release);
    }

    /// Devuelve `Some(ceiling_linear)` si el techo de música está activo.
    #[inline(always)]
    pub fn load(&self) -> Option<f32> {
        if !self.enabled.load(Ordering::Acquire) {
            return None;
        }
        let v = f32::from_bits(self.ceiling_linear.load(Ordering::Acquire));
        if v.is_finite() && v > 0.0 {
            Some(v)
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
    fn peak_limiter_es_transparente_abajo_y_mantiene_onda_limpia_ante_sobrecarga_de_26_db() {
        let sr = 48_000;
        let rel = MusicPeakLimiter::release_coeff(sr);
        let ceiling = db_to_linear(-1.0); // ~0.891
        let mut lim = MusicPeakLimiter::new();

        // 1. Por debajo del techo: 100 % transparente (ganancia 1.0 exacta).
        for i in 0..480 {
            let x = 0.3 * (2.0 * std::f32::consts::PI * 440.0 * i as f32 / sr as f32).sin();
            let g = lim.gain_for_frame(x.abs(), ceiling, rel);
            assert!((g - 1.0).abs() < 1e-6, "debajo del techo no debe alterar la señal (g={g})");
        }

        // 2. Sobrecarga extrema (+26 dB = amplitud 18.0): nunca supera el techo y conserva forma limpia.
        let mut max_out = 0.0f32;
        for i in 0..4800 {
            let x = 18.0 * (2.0 * std::f32::consts::PI * 440.0 * i as f32 / sr as f32).sin();
            let g = lim.gain_for_frame(x.abs(), ceiling, rel);
            let y = soft_limit_music(x * g, ceiling);
            max_out = max_out.max(y.abs());
        }
        assert!(max_out <= ceiling + 1e-4, "la sobrecarga de +26 dB superó el techo ({max_out} > {ceiling})");
        assert!(max_out > ceiling * 0.85, "la salida limitada debe conservar nivel útil ({max_out})");
    }
}

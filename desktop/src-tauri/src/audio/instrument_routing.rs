//! Ruteo de salidas por categoría de instrumento, bloques Mono/Estéreo y perfiles reutilizables.
//!
//! Reemplaza las salidas fijas anteriores por bloques dinámicos adaptados a cualquier interfaz
//! (`1..=32` canales) manteniendo:
//! - cero asignaciones dinámicas y cero bloqueos en el hilo de audio (`CategoryRoutingSlot`);
//! - downmix estéreo→mono compensado `(L + R) * 0.5` sin clipping;
//! - protección anti-click en sala (Click, Guía y Monitor no comparten bloque con instrumentos
//!   musicales salvo confirmación explícita `allow_mixed`);
//! - compatibilidad total con archivos `audio_routing.json` anteriores (migración automática v1→v2).

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, AtomicU64, AtomicUsize, Ordering};

use crate::audio::routing::{RoutingConfig as LegacyRoutingConfig, Source as LegacySource, MAX_OUTPUTS};

/// Cantidad total de categorías direccionables en el motor (18 instrumentos + Resto + Click + Guía + Monitor).
pub const N_CATEGORIES: usize = 22;

/// Categoría lógica que se asigna a los bloques de salida física.
///
/// Coincide 1-a-1 con el catálogo cerrado de `src/utils/instrumentCatalog.ts` más `RestoMusica`
/// (comodín para instrumentos no asignados explícitamente) y `Monitor` (envíos `Aur.` / `Int.`).
#[repr(u8)]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RouteCategory {
    Bajo = 0,
    Bateria = 1,
    Guitarra = 2,
    Loop = 3,
    Metales = 4,
    Organo = 5,
    Otros = 6,
    Pad = 7,
    Percusion = 8,
    Piano = 9,
    Secuencia = 10,
    Strings = 11,
    Voz = 12,
    /// Comodín: recibe todo instrumento musical que no esté asignado explícitamente en otra salida.
    RestoMusica = 13,
    Click = 14,
    Guia = 15,
    /// Pistas marcadas con «Aur.» (sala + auriculares) o «Int.» (solo auriculares).
    Monitor = 16,
    Coros = 17,
    GuitarraAcustica = 18,
    GuitarraElectrica = 19,
    Rhodes = 20,
    Sintetizador = 21,
}

impl RouteCategory {
    pub const ALL: [RouteCategory; N_CATEGORIES] = [
        Self::Bajo,
        Self::Bateria,
        Self::Coros,
        Self::Guitarra,
        Self::GuitarraAcustica,
        Self::GuitarraElectrica,
        Self::Loop,
        Self::Metales,
        Self::Organo,
        Self::Otros,
        Self::Pad,
        Self::Percusion,
        Self::Piano,
        Self::Rhodes,
        Self::Secuencia,
        Self::Sintetizador,
        Self::Strings,
        Self::Voz,
        Self::RestoMusica,
        Self::Click,
        Self::Guia,
        Self::Monitor,
    ];

    pub const MUSIC_INSTRUMENTS: [RouteCategory; 18] = [
        Self::Bajo,
        Self::Bateria,
        Self::Coros,
        Self::Guitarra,
        Self::GuitarraAcustica,
        Self::GuitarraElectrica,
        Self::Loop,
        Self::Metales,
        Self::Organo,
        Self::Otros,
        Self::Pad,
        Self::Percusion,
        Self::Piano,
        Self::Rhodes,
        Self::Secuencia,
        Self::Sintetizador,
        Self::Strings,
        Self::Voz,
    ];

    #[inline]
    pub const fn index(self) -> usize {
        self as usize
    }

    #[inline]
    pub fn from_u8(v: u8) -> Self {
        match v {
            0 => Self::Bajo,
            1 => Self::Bateria,
            2 => Self::Guitarra,
            3 => Self::Loop,
            4 => Self::Metales,
            5 => Self::Organo,
            6 => Self::Otros,
            7 => Self::Pad,
            8 => Self::Percusion,
            9 => Self::Piano,
            10 => Self::Secuencia,
            11 => Self::Strings,
            12 => Self::Voz,
            13 => Self::RestoMusica,
            14 => Self::Click,
            15 => Self::Guia,
            16 => Self::Monitor,
            17 => Self::Coros,
            18 => Self::GuitarraAcustica,
            19 => Self::GuitarraElectrica,
            20 => Self::Rhodes,
            21 => Self::Sintetizador,
            _ => Self::Otros,
        }
    }

    /// Parsea un identificador de categoría enviado desde la interfaz (o deducido de un ID antiguo).
    pub fn from_id(s: &str) -> Self {
        match s.trim().to_ascii_lowercase().as_str() {
            "bajo" | "bass" => Self::Bajo,
            "bateria" | "batería" | "drums" => Self::Bateria,
            "coros" | "bgvs" | "choir" => Self::Coros,
            "guitarra" | "guitar" => Self::Guitarra,
            "guitarra-acustica" | "guitarraacustica" | "acoustic" => Self::GuitarraAcustica,
            "guitarra-electrica" | "guitarraelectrica" | "electric" => Self::GuitarraElectrica,
            "loop" | "fx" => Self::Loop,
            "metales" | "horns" | "brass" => Self::Metales,
            "organo" | "órgano" | "organ" => Self::Organo,
            "otros" | "other" | "custom" => Self::Otros,
            "pad" | "sintetizador-pad" => Self::Pad,
            "percusion" | "percusión" | "perc" => Self::Percusion,
            "piano" | "teclado" | "keys" => Self::Piano,
            "rhodes" | "ep" | "electricpiano" => Self::Rhodes,
            "secuencia" | "sequence" => Self::Secuencia,
            "sintetizador" | "synth" => Self::Sintetizador,
            "strings" | "cuerdas" => Self::Strings,
            "voz" | "voz-alto" | "voz-principal" | "voz-soprano" | "voz-tenor" | "vox" => Self::Voz,
            "restomusica" | "resto-musica" | "resto_musica" => Self::RestoMusica,
            "click" | "metronomo" | "metrónomo" => Self::Click,
            "guia" | "guía" | "guide" | "cue" | "cues" => Self::Guia,
            "monitor" => Self::Monitor,
            _ => Self::Otros,
        }
    }

    pub const fn id(self) -> &'static str {
        match self {
            Self::Bajo => "bajo",
            Self::Bateria => "bateria",
            Self::Coros => "coros",
            Self::Guitarra => "guitarra",
            Self::GuitarraAcustica => "guitarraAcustica",
            Self::GuitarraElectrica => "guitarraElectrica",
            Self::Loop => "loop",
            Self::Metales => "metales",
            Self::Organo => "organo",
            Self::Otros => "otros",
            Self::Pad => "pad",
            Self::Percusion => "percusion",
            Self::Piano => "piano",
            Self::Rhodes => "rhodes",
            Self::Secuencia => "secuencia",
            Self::Sintetizador => "sintetizador",
            Self::Strings => "strings",
            Self::Voz => "voz",
            Self::RestoMusica => "restoMusica",
            Self::Click => "click",
            Self::Guia => "guia",
            Self::Monitor => "monitor",
        }
    }

    pub const fn label(self) -> &'static str {
        match self {
            Self::Bajo => "Bajo",
            Self::Bateria => "Batería",
            Self::Coros => "Coros",
            Self::Guitarra => "Guitarra",
            Self::GuitarraAcustica => "Guitarra acústica",
            Self::GuitarraElectrica => "Guitarra eléctrica",
            Self::Loop => "Loop",
            Self::Metales => "Metales",
            Self::Organo => "Órgano",
            Self::Otros => "Otros",
            Self::Pad => "Pad",
            Self::Percusion => "Percusión",
            Self::Piano => "Piano",
            Self::Rhodes => "Rhodes",
            Self::Secuencia => "Secuencia",
            Self::Sintetizador => "Sintetizador",
            Self::Strings => "Strings",
            Self::Voz => "Voz",
            Self::RestoMusica => "Resto de música",
            Self::Click => "Click",
            Self::Guia => "Guía",
            Self::Monitor => "Monitor",
        }
    }

    #[inline]
    pub const fn is_cue(self) -> bool {
        matches!(self, Self::Click | Self::Guia | Self::Monitor)
    }

    #[inline]
    pub const fn is_music(self) -> bool {
        !self.is_cue()
    }
}

/// Bloque de salida física: una salida individual (Mono) o un par de salidas (Estéreo).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutputBlock {
    /// Índices de canales físicos (base 0): `[ch]` = Mono, `[ch_l, ch_r]` = Estéreo.
    pub channels: Vec<u16>,
    /// Etiquetas asignadas a este bloque.
    #[serde(default)]
    pub items: Vec<RouteCategory>,
}

impl OutputBlock {
    pub fn mono(ch: u16, items: &[RouteCategory]) -> Self {
        Self { channels: vec![ch], items: items.to_vec() }
    }

    pub fn stereo(ch_l: u16, ch_r: u16, items: &[RouteCategory]) -> Self {
        Self { channels: vec![ch_l, ch_r], items: items.to_vec() }
    }

    pub fn is_stereo(&self) -> bool {
        self.channels.len() == 2
    }

    pub fn has(&self, cat: RouteCategory) -> bool {
        self.items.contains(&cat)
    }

    pub fn label(&self) -> String {
        match self.channels.as_slice() {
            [a] => format!("Salida {}", a + 1),
            [a, b] => format!("Salida {}–{}", a + 1, b + 1),
            _ => "Salida".to_string(),
        }
    }
}

/// Configuración completa del ruteo por bloques de salida e instrumentos.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstrumentRoutingConfig {
    pub channels: u16,
    pub blocks: Vec<OutputBlock>,
    /// El usuario confirmó que música y click/guía/monitor compartan salida (p. ej. 1 solo canal).
    #[serde(default)]
    pub allow_mixed: bool,
    #[serde(default)]
    pub custom: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_profile_id: Option<String>,
}

/// Perfil reutilizable de ruteo (se guarda en `audio_routing.json` y se puede aplicar a cualquier interfaz compatible).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoutingProfile {
    pub id: String,
    pub name: String,
    pub channels: u16,
    pub blocks: Vec<OutputBlock>,
    #[serde(default)]
    pub allow_mixed: bool,
}

impl RoutingProfile {
    pub fn to_config(&self) -> InstrumentRoutingConfig {
        InstrumentRoutingConfig {
            channels: self.channels,
            blocks: self.blocks.clone(),
            allow_mixed: self.allow_mixed,
            custom: true,
            active_profile_id: Some(self.id.clone()),
        }
    }
}

/// Propuesta automática de bloques según la cantidad de salidas independientes de la interfaz.
///
/// - 1 salida: bloque mono con música + click/guía/monitor (requiere confirmar `allow_mixed`).
/// - 2 salidas: Salida 1 Mono (Click, Guía, Monitor) · Salida 2 Mono (Resto de música).
/// - 3 salidas: Salida 1–2 Estéreo (Resto de música) · Salida 3 Mono (Click, Guía, Monitor).
/// - 4 o más: Salida 1–2 Estéreo (Resto de música) · Salida 3 Mono (Click) · Salida 4 Mono (Guía, Monitor)
///   · Salidas 5..N Mono libres para separar instrumentos (Bajo, Batería, Piano, etc.).
pub fn propose_instrument_routing(channels: u16) -> InstrumentRoutingConfig {
    let mut blocks = Vec::new();
    match channels {
        0 => {}
        1 => {
            blocks.push(OutputBlock::mono(
                0,
                &[RouteCategory::RestoMusica, RouteCategory::Click, RouteCategory::Guia, RouteCategory::Monitor],
            ));
        }
        2 => {
            blocks.push(OutputBlock::mono(
                0,
                &[RouteCategory::Click, RouteCategory::Guia, RouteCategory::Monitor],
            ));
            blocks.push(OutputBlock::mono(1, &[RouteCategory::RestoMusica]));
        }
        3 => {
            blocks.push(OutputBlock::stereo(0, 1, &[RouteCategory::RestoMusica]));
            blocks.push(OutputBlock::mono(
                2,
                &[RouteCategory::Click, RouteCategory::Guia, RouteCategory::Monitor],
            ));
        }
        n => {
            blocks.push(OutputBlock::stereo(0, 1, &[RouteCategory::RestoMusica]));
            blocks.push(OutputBlock::mono(2, &[RouteCategory::Click]));
            blocks.push(OutputBlock::mono(3, &[RouteCategory::Guia, RouteCategory::Monitor]));
            for ch in 4..n {
                blocks.push(OutputBlock::mono(ch, &[]));
            }
        }
    }
    InstrumentRoutingConfig {
        channels,
        blocks,
        allow_mixed: false,
        custom: false,
        active_profile_id: None,
    }
}

/// Convierte una configuración v1 (`routing::RoutingConfig`) al formato v2 por bloques sin perder nada.
pub fn from_legacy_config(legacy: &LegacyRoutingConfig) -> InstrumentRoutingConfig {
    let n = legacy.channels;
    let mut blocks = Vec::new();
    let mut used = vec![false; n as usize];

    // Detectar par estéreo MusicL + MusicR en canales consecutivos (o cualesquiera)
    let music_l = legacy.outputs.iter().position(|o| o.has(LegacySource::MusicL));
    let music_r = legacy.outputs.iter().position(|o| o.has(LegacySource::MusicR));

    let cue_on = |ch: usize| -> Vec<RouteCategory> {
        let mut v = Vec::new();
        if let Some(o) = legacy.outputs.get(ch) {
            if o.has(LegacySource::Click) {
                v.push(RouteCategory::Click);
            }
            if o.has(LegacySource::Guide) {
                v.push(RouteCategory::Guia);
            }
            if o.has(LegacySource::Monitor) {
                v.push(RouteCategory::Monitor);
            }
        }
        v
    };

    if let (Some(l), Some(r)) = (music_l, music_r) {
        if l != r && (l as u16) < n && (r as u16) < n {
            let mut items = vec![RouteCategory::RestoMusica];
            for c in cue_on(l) {
                if !items.contains(&c) {
                    items.push(c);
                }
            }
            for c in cue_on(r) {
                if !items.contains(&c) {
                    items.push(c);
                }
            }
            blocks.push(OutputBlock::stereo(l as u16, r as u16, &items));
            used[l] = true;
            used[r] = true;
        }
    }

    for ch in 0..(n as usize) {
        if used[ch] {
            continue;
        }
        let mut items = Vec::new();
        if let Some(o) = legacy.outputs.get(ch) {
            if o.has(LegacySource::MusicMono) || o.has(LegacySource::MusicL) || o.has(LegacySource::MusicR) {
                items.push(RouteCategory::RestoMusica);
            }
        }
        for c in cue_on(ch) {
            if !items.contains(&c) {
                items.push(c);
            }
        }
        blocks.push(OutputBlock::mono(ch as u16, &items));
    }

    blocks.sort_by_key(|b| b.channels.first().copied().unwrap_or(u16::MAX));
    let mut cfg = InstrumentRoutingConfig {
        channels: n,
        blocks,
        allow_mixed: legacy.allow_mixed,
        custom: legacy.custom,
        active_profile_id: None,
    };
    ensure_monitor_in_blocks(&mut cfg);
    cfg
}

/// Si una configuración antigua no incluía `Monitor`, lo añade junto a `Click` o `Guía`.
pub fn ensure_monitor_in_blocks(config: &mut InstrumentRoutingConfig) {
    if config.blocks.iter().any(|b| b.has(RouteCategory::Monitor)) {
        return;
    }
    let target = config
        .blocks
        .iter()
        .position(|b| b.has(RouteCategory::Guia))
        .or_else(|| config.blocks.iter().position(|b| b.has(RouteCategory::Click)));
    if let Some(idx) = target {
        config.blocks[idx].items.push(RouteCategory::Monitor);
    }
}

/// Resumen legible de un ruteo por bloques (para diagnósticos y barra de estado).
pub fn describe_blocks(config: &InstrumentRoutingConfig) -> String {
    config
        .blocks
        .iter()
        .filter(|b| !b.items.is_empty())
        .map(|b| {
            let mode = if b.is_stereo() { "estéreo" } else { "mono" };
            let names: Vec<&str> = b.items.iter().map(|c| c.label()).collect();
            format!("{} ({mode}): {}", b.label(), names.join(" + "))
        })
        .collect::<Vec<_>>()
        .join(" · ")
}

/// Valida un ruteo por bloques contra la cantidad real de canales del dispositivo.
/// Lista vacía = configuración válida y segura para reproducir en vivo.
pub fn validate_instrument_routing(config: &InstrumentRoutingConfig, device_channels: u16) -> Vec<String> {
    let mut issues = Vec::new();
    if device_channels == 0 {
        return vec!["El dispositivo no expone ninguna salida.".to_string()];
    }
    if device_channels as usize > MAX_OUTPUTS {
        return vec![format!(
            "El dispositivo expone {device_channels} canales; OmniTracks maneja hasta {MAX_OUTPUTS}."
        )];
    }
    if config.channels != device_channels {
        return vec![format!(
            "Este ruteo se hizo para {} salidas y el dispositivo actual tiene {device_channels}. Revisa la asignación en Ajustes de audio.",
            config.channels
        )];
    }

    let mut seen_channels = HashSet::new();
    let mut seen_items = HashSet::new();
    for block in &config.blocks {
        if block.channels.is_empty() || block.channels.len() > 2 {
            issues.push("Cada bloque debe tener 1 salida (Mono) o 2 salidas (Estéreo).".to_string());
            continue;
        }
        if block.channels.len() == 2 && block.channels[0] == block.channels[1] {
            issues.push(format!("{} repite el mismo canal físico.", block.label()));
        }
        for &ch in &block.channels {
            if ch >= device_channels {
                issues.push(format!(
                    "La salida {} está fuera de rango (el dispositivo tiene {device_channels}).",
                    ch + 1
                ));
            } else if !seen_channels.insert(ch) {
                issues.push(format!("La salida física {} está repetida en más de un bloque.", ch + 1));
            }
        }
        for &item in &block.items {
            if !seen_items.insert(item) {
                issues.push(format!("«{}» está asignado a más de una salida.", item.label()));
            }
        }
        if !config.allow_mixed {
            let music = block.items.iter().find(|c| c.is_music());
            let cue = block.items.iter().find(|c| c.is_cue());
            if let (Some(m), Some(c)) = (music, cue) {
                issues.push(format!(
                    "{} mezcla {} con {}: {} llegaría al público. Sepáralos o marca «Permitir mezclar música con click o guía».",
                    block.label(),
                    m.label(),
                    c.label(),
                    c.label()
                ));
            }
        }
    }

    if !seen_items.iter().any(|c| c.is_music()) {
        issues.push("Ninguna salida tiene música asignada: los instrumentos quedarían mudos.".to_string());
    } else if !seen_items.contains(&RouteCategory::RestoMusica) {
        let missing: Vec<&str> = RouteCategory::MUSIC_INSTRUMENTS
            .iter()
            .copied()
            .filter(|cat| !seen_items.contains(cat))
            .map(|cat| cat.label())
            .collect();
        if !missing.is_empty() {
            let shown = missing[..missing.len().min(4)].join(", ");
            let rest = if missing.len() > 4 {
                format!(" y {} más", missing.len() - 4)
            } else {
                String::new()
            };
            issues.push(format!(
                "Sin «Resto de música», quedarían mudos: {shown}{rest}. Asigna «Resto de música» a una salida o asigna cada categoría."
            ));
        }
    }
    for required in [RouteCategory::Click, RouteCategory::Guia, RouteCategory::Monitor] {
        if !seen_items.contains(&required) {
            issues.push(format!(
                "«{}» no tiene ninguna salida asignada: se perdería. Asígnalo en Ajustes de audio.",
                required.label()
            ));
        }
    }

    issues
}

// ---------------------------------------------------------------------------------------------
// Tabla compacta en pila y ranura atómica lock-free para el hilo de audio
// ---------------------------------------------------------------------------------------------

#[repr(u8)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DestMode {
    None = 0,
    /// Downmix compensado `(L + R) * 0.5` a `ch_l`.
    Mono = 1,
    /// Estéreo real: `L -> ch_l`, `R -> ch_r`.
    Stereo = 2,
    /// Señal mono duplicada a `ch_l` y `ch_r` (usado solo por `legacy_stereo` en pruebas sin hardware).
    DualMono = 3,
}

impl DestMode {
    #[inline]
    fn from_u8(v: u8) -> Self {
        match v {
            1 => Self::Mono,
            2 => Self::Stereo,
            3 => Self::DualMono,
            _ => Self::None,
        }
    }
}

/// Destino físico pre-resuelto de una categoría (4 bytes, `Copy`, cero asignaciones).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CategoryDest {
    pub mode: DestMode,
    pub ch_l: u8,
    pub ch_r: u8,
}

impl CategoryDest {
    pub const NONE: Self = Self { mode: DestMode::None, ch_l: 0, ch_r: 0 };

    #[inline]
    pub const fn mono(ch: u8) -> Self {
        Self { mode: DestMode::Mono, ch_l: ch, ch_r: ch }
    }

    #[inline]
    pub const fn stereo(ch_l: u8, ch_r: u8) -> Self {
        Self { mode: DestMode::Stereo, ch_l, ch_r }
    }

    #[inline]
    pub const fn dual_mono(ch_l: u8, ch_r: u8) -> Self {
        Self { mode: DestMode::DualMono, ch_l, ch_r }
    }

    #[inline]
    fn pack(self) -> u32 {
        ((self.mode as u32) << 16) | ((self.ch_l as u32) << 8) | (self.ch_r as u32)
    }

    #[inline]
    fn unpack(bits: u32) -> Self {
        Self {
            mode: DestMode::from_u8(((bits >> 16) & 0xFF) as u8),
            ch_l: ((bits >> 8) & 0xFF) as u8,
            ch_r: (bits & 0xFF) as u8,
        }
    }

    /// Acumula un par `(l, r)` en un fotograma intercalado `out` (`len == channels`) usando downmix
    /// compensado `(l + r) * 0.5` cuando el destino es Mono. Cero asignaciones.
    #[inline(always)]
    pub fn accumulate_stereo(self, l: f32, r: f32, out: &mut [f32]) {
        match self.mode {
            DestMode::None => {}
            DestMode::Mono => {
                let ch = self.ch_l as usize;
                if ch < out.len() {
                    out[ch] += (l + r) * 0.5;
                }
            }
            DestMode::Stereo => {
                let cl = self.ch_l as usize;
                let cr = self.ch_r as usize;
                if cl < out.len() {
                    out[cl] += l;
                }
                if cr < out.len() {
                    out[cr] += r;
                }
            }
            DestMode::DualMono => {
                let mono = (l + r) * 0.5;
                let cl = self.ch_l as usize;
                let cr = self.ch_r as usize;
                if cl < out.len() {
                    out[cl] += mono;
                }
                if cr < out.len() {
                    out[cr] += mono;
                }
            }
        }
    }

    /// Acumula una señal ya mono `m` (Click, Guía, Monitor) en el fotograma de salida.
    #[inline(always)]
    pub fn accumulate_mono(self, m: f32, out: &mut [f32]) {
        match self.mode {
            DestMode::None => {}
            DestMode::Mono => {
                let ch = self.ch_l as usize;
                if ch < out.len() {
                    out[ch] += m;
                }
            }
            DestMode::Stereo | DestMode::DualMono => {
                let cl = self.ch_l as usize;
                let cr = self.ch_r as usize;
                if cl < out.len() {
                    out[cl] += m;
                }
                if cr < out.len() {
                    out[cr] += m;
                }
            }
        }
    }
}

/// Tabla pre-resuelta en la pila (~72 bytes): se copia una vez por bloque sin bloqueos ni asignaciones.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CategoryRouteTable {
    pub channels: usize,
    pub dests: [CategoryDest; N_CATEGORIES],
}

impl CategoryRouteTable {
    pub const fn silent(channels: usize) -> Self {
        Self { channels, dests: [CategoryDest::NONE; N_CATEGORIES] }
    }

    /// Mezcla estéreo clásica para pruebas sin hardware: toda la música en L/R (0, 1) y Click/Guía/Monitor en ambos.
    pub fn legacy_stereo() -> Self {
        let mut t = Self::silent(2);
        for cat in RouteCategory::MUSIC_INSTRUMENTS {
            t.dests[cat.index()] = CategoryDest::stereo(0, 1);
        }
        t.dests[RouteCategory::RestoMusica.index()] = CategoryDest::stereo(0, 1);
        t.dests[RouteCategory::Click.index()] = CategoryDest::dual_mono(0, 1);
        t.dests[RouteCategory::Guia.index()] = CategoryDest::dual_mono(0, 1);
        t.dests[RouteCategory::Monitor.index()] = CategoryDest::dual_mono(0, 1);
        t
    }

    /// Compila los bloques de usuario en destinos O(1) por categoría.
    /// Todo instrumento musical sin bloque explícito hereda automáticamente el destino de `RestoMusica`.
    pub fn from_config(config: &InstrumentRoutingConfig) -> Self {
        let ch = (config.channels as usize).min(MAX_OUTPUTS);
        let mut t = Self::silent(ch);
        for block in &config.blocks {
            let dest = match block.channels.as_slice() {
                [a] if (*a as usize) < ch => CategoryDest::mono(*a as u8),
                [a, b] if (*a as usize) < ch && (*b as usize) < ch => CategoryDest::stereo(*a as u8, *b as u8),
                _ => continue,
            };
            for &item in &block.items {
                t.dests[item.index()] = dest;
            }
        }
        // Todo instrumento musical no asignado explícitamente cae a `RestoMusica`.
        let fallback = t.dests[RouteCategory::RestoMusica.index()];
        if fallback.mode != DestMode::None {
            for cat in RouteCategory::MUSIC_INSTRUMENTS {
                if t.dests[cat.index()].mode == DestMode::None {
                    t.dests[cat.index()] = fallback;
                }
            }
        }
        t
    }

    #[inline(always)]
    pub fn dest(&self, cat: RouteCategory) -> CategoryDest {
        self.dests[cat.index()]
    }
}

/// Ranura compartida lock-free entre configuración y callback de audio en tiempo real.
pub struct CategoryRoutingSlot {
    channels: AtomicUsize,
    dests: [AtomicU32; N_CATEGORIES],
}

impl CategoryRoutingSlot {
    pub fn new() -> Self {
        let slot = Self {
            channels: AtomicUsize::new(0),
            dests: std::array::from_fn(|_| AtomicU32::new(0)),
        };
        slot.store(&CategoryRouteTable::legacy_stereo());
        slot
    }

    pub fn store(&self, table: &CategoryRouteTable) {
        for i in 0..N_CATEGORIES {
            self.dests[i].store(table.dests[i].pack(), Ordering::Relaxed);
        }
        self.channels.store(table.channels, Ordering::Release);
    }

    #[inline]
    pub fn load(&self) -> CategoryRouteTable {
        let channels = self.channels.load(Ordering::Acquire);
        let mut dests = [CategoryDest::NONE; N_CATEGORIES];
        for (i, slot) in self.dests.iter().enumerate() {
            dests[i] = CategoryDest::unpack(slot.load(Ordering::Relaxed));
        }
        CategoryRouteTable { channels, dests }
    }
}

impl Default for CategoryRoutingSlot {
    fn default() -> Self {
        Self::new()
    }
}

// ---------------------------------------------------------------------------------------------
// Persistencia por interfaz + biblioteca de perfiles reutilizables (v2 con migración desde v1)
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoreFileV2 {
    #[serde(default)]
    version: u32,
    #[serde(default)]
    profiles: Vec<RoutingProfile>,
    #[serde(default)]
    devices_v2: BTreeMap<String, InstrumentRoutingConfig>,
    /// Compatibilidad con archivos `audio_routing.json` anteriores (v1).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    devices: BTreeMap<String, LegacyRoutingConfig>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InstrumentResolution {
    pub config: InstrumentRoutingConfig,
    pub saved: bool,
    pub stale: bool,
}

#[derive(Debug)]
pub struct InstrumentRoutingStore {
    path: PathBuf,
    profiles: Vec<RoutingProfile>,
    devices: BTreeMap<String, InstrumentRoutingConfig>,
}

static STORE_V2_TMP: AtomicU64 = AtomicU64::new(0);

impl InstrumentRoutingStore {
    /// Carga `audio_routing.json`. Si viene en formato v1 (`devices`), lo migra automáticamente en memoria.
    pub fn load(path: &Path) -> Self {
        let parsed = std::fs::read_to_string(path)
            .ok()
            .and_then(|s| serde_json::from_str::<StoreFileV2>(&s).ok())
            .unwrap_or_default();
        let mut devices = parsed.devices_v2;
        for (key, legacy) in parsed.devices {
            devices.entry(key).or_insert_with(|| from_legacy_config(&legacy));
        }
        Self {
            path: path.to_path_buf(),
            profiles: parsed.profiles,
            devices,
        }
    }

    pub fn profiles(&self) -> Vec<RoutingProfile> {
        self.profiles.clone()
    }

    pub fn resolve(&self, key: &str, device_channels: u16) -> InstrumentResolution {
        match self.devices.get(key) {
            Some(saved) if saved.channels == device_channels => {
                let mut cfg = saved.clone();
                ensure_monitor_in_blocks(&mut cfg);
                InstrumentResolution { config: cfg, saved: true, stale: false }
            }
            Some(_) => InstrumentResolution {
                config: propose_instrument_routing(device_channels),
                saved: false,
                stale: true,
            },
            None => InstrumentResolution {
                config: propose_instrument_routing(device_channels),
                saved: false,
                stale: false,
            },
        }
    }

    pub fn set_device(&mut self, key: &str, config: InstrumentRoutingConfig) -> Result<(), String> {
        self.devices.insert(key.to_string(), config);
        self.persist()
    }

    pub fn remove_device(&mut self, key: &str) -> Result<(), String> {
        self.devices.remove(key);
        self.persist()
    }

    pub fn save_profile(&mut self, profile: RoutingProfile) -> Result<Vec<RoutingProfile>, String> {
        if let Some(existing) = self.profiles.iter_mut().find(|p| p.id == profile.id) {
            *existing = profile;
        } else {
            self.profiles.push(profile);
        }
        self.persist()?;
        Ok(self.profiles.clone())
    }

    pub fn delete_profile(&mut self, profile_id: &str) -> Result<Vec<RoutingProfile>, String> {
        self.profiles.retain(|p| p.id != profile_id);
        for cfg in self.devices.values_mut() {
            if cfg.active_profile_id.as_deref() == Some(profile_id) {
                cfg.active_profile_id = None;
            }
        }
        self.persist()?;
        Ok(self.profiles.clone())
    }

    fn persist(&self) -> Result<(), String> {
        let payload = StoreFileV2 {
            version: 2,
            profiles: self.profiles.clone(),
            devices_v2: self.devices.clone(),
            devices: BTreeMap::new(),
        };
        let json = serde_json::to_string_pretty(&payload)
            .map_err(|e| format!("Error serializando el ruteo: {e}"))?;
        if let Some(dir) = self.path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let tmp = self.path.with_extension(format!(
            "{}.{}.tmp",
            std::process::id(),
            STORE_V2_TMP.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::write(&tmp, json).map_err(|e| format!("Error escribiendo el ruteo: {e}"))?;
        if let Err(e) = std::fs::rename(&tmp, &self.path) {
            let _ = std::fs::remove_file(&tmp);
            return Err(format!("Error guardando el ruteo: {e}"));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::routing::{propose as propose_legacy, RoutingConfig as LegacyCfg};

    #[test]
    fn propuestas_automaticas_son_validas_para_2_a_16_salidas() {
        for ch in [2u16, 3, 4, 6, 8, 16] {
            let cfg = propose_instrument_routing(ch);
            let issues = validate_instrument_routing(&cfg, ch);
            assert!(issues.is_empty(), "propuesta de {ch} salidas inválida: {issues:?}");
            let table = CategoryRouteTable::from_config(&cfg);
            assert_eq!(table.channels, ch as usize);
            // Todo instrumento hereda RestoMusica
            for inst in RouteCategory::MUSIC_INSTRUMENTS {
                assert_ne!(table.dest(inst).mode, DestMode::None, "{inst:?} sin destino en {ch} ch");
            }
        }
        // 1 salida requiere confirmación explícita
        let c1 = propose_instrument_routing(1);
        assert!(!validate_instrument_routing(&c1, 1).is_empty());
        let mut c1_ok = c1;
        c1_ok.allow_mixed = true;
        assert!(validate_instrument_routing(&c1_ok, 1).is_empty());
    }

    #[test]
    fn ruteo_umc404hd_separa_instrumentos_estereo_y_mono_sin_filtrar_click() {
        let cfg = InstrumentRoutingConfig {
            channels: 4,
            blocks: vec![
                OutputBlock::stereo(
                    0,
                    1,
                    &[
                        RouteCategory::Piano,
                        RouteCategory::Strings,
                        RouteCategory::Guitarra,
                        RouteCategory::Pad,
                        RouteCategory::RestoMusica,
                    ],
                ),
                OutputBlock::mono(2, &[RouteCategory::Bajo, RouteCategory::Bateria]),
                OutputBlock::mono(3, &[RouteCategory::Click, RouteCategory::Guia, RouteCategory::Monitor]),
            ],
            allow_mixed: false,
            custom: true,
            active_profile_id: Some("umc404hd".to_string()),
        };
        assert!(validate_instrument_routing(&cfg, 4).is_empty());

        let table = CategoryRouteTable::from_config(&cfg);
        let mut frame = [0.0f32; 4];
        // Piano en estéreo puro (L=0.8, R=-0.4) -> Salida 1 y Salida 2 intactas
        table.dest(RouteCategory::Piano).accumulate_stereo(0.8, -0.4, &mut frame);
        // Bajo en mono (L=0.6, R=0.2) -> downmix compensado (0.6+0.2)*0.5 = 0.4 en Salida 3
        table.dest(RouteCategory::Bajo).accumulate_stereo(0.6, 0.2, &mut frame);
        // Órgano (no nombrado explícitamente) -> hereda RestoMusica -> Salida 1–2
        table.dest(RouteCategory::Organo).accumulate_stereo(0.1, 0.2, &mut frame);
        // Click -> Salida 4 exclusivamente
        table.dest(RouteCategory::Click).accumulate_mono(0.9, &mut frame);

        assert!((frame[0] - 0.9).abs() < 1e-6);
        assert!((frame[1] - (-0.2)).abs() < 1e-6);
        assert!((frame[2] - 0.4).abs() < 1e-6);
        assert!((frame[3] - 0.9).abs() < 1e-6);
    }

    #[test]
    fn rechaza_mezclar_click_o_guia_con_instrumentos_sin_confirmacion() {
        let cfg = InstrumentRoutingConfig {
            channels: 4,
            blocks: vec![
                OutputBlock::stereo(0, 1, &[RouteCategory::RestoMusica, RouteCategory::Click]),
                OutputBlock::mono(2, &[RouteCategory::Bajo]),
                OutputBlock::mono(3, &[RouteCategory::Guia, RouteCategory::Monitor]),
            ],
            allow_mixed: false,
            custom: true,
            active_profile_id: None,
        };
        let issues = validate_instrument_routing(&cfg, 4);
        assert!(issues.iter().any(|m| m.contains("Click")), "debe rechazar click con música: {issues:?}");
    }

    #[test]
    fn migra_configuracion_v1_y_persiste_perfiles_reutilizables() {
        let dir = std::env::temp_dir().join(format!("omni_routing_v2_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let path = dir.join("audio_routing.json");

        // Escribir archivo v1 real como el existente en producción
        let mut v1_map = BTreeMap::new();
        let mut legacy2: LegacyCfg = propose_legacy(2);
        legacy2.custom = true;
        v1_map.insert("wasapi|Focusrite".to_string(), legacy2);
        #[derive(Serialize)]
        struct Old {
            devices: BTreeMap<String, LegacyCfg>,
        }
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(&path, serde_json::to_string(&Old { devices: v1_map }).unwrap()).unwrap();

        let mut store = InstrumentRoutingStore::load(&path);
        let res = store.resolve("wasapi|Focusrite", 2);
        assert!(res.saved && !res.stale);
        assert!(validate_instrument_routing(&res.config, 2).is_empty());

        // Guardar perfil UMC404HD y recargar desde disco
        let profile = RoutingProfile {
            id: "umc404hd".to_string(),
            name: "UMC404HD".to_string(),
            channels: 4,
            blocks: vec![
                OutputBlock::stereo(0, 1, &[RouteCategory::Piano, RouteCategory::Strings, RouteCategory::RestoMusica]),
                OutputBlock::mono(2, &[RouteCategory::Bajo, RouteCategory::Bateria]),
                OutputBlock::mono(3, &[RouteCategory::Click, RouteCategory::Guia, RouteCategory::Monitor]),
            ],
            allow_mixed: false,
        };
        store.save_profile(profile.clone()).unwrap();
        store.set_device("asio|UMC ASIO Driver", profile.to_config()).unwrap();

        let reloaded = InstrumentRoutingStore::load(&path);
        assert_eq!(reloaded.profiles().len(), 1);
        assert_eq!(reloaded.profiles()[0].name, "UMC404HD");
        let umc = reloaded.resolve("asio|UMC ASIO Driver", 4);
        assert!(umc.saved && umc.config.active_profile_id.as_deref() == Some("umc404hd"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn slot_atomico_lock_free_conserva_todos_los_destinos() {
        let slot = CategoryRoutingSlot::new();
        let cfg = InstrumentRoutingConfig {
            channels: 6,
            blocks: vec![
                OutputBlock::stereo(0, 1, &[RouteCategory::Piano, RouteCategory::RestoMusica]),
                OutputBlock::mono(2, &[RouteCategory::Bajo]),
                OutputBlock::mono(3, &[RouteCategory::Bateria]),
                OutputBlock::mono(4, &[RouteCategory::Click]),
                OutputBlock::mono(5, &[RouteCategory::Guia, RouteCategory::Monitor]),
            ],
            allow_mixed: false,
            custom: true,
            active_profile_id: None,
        };
        let table = CategoryRouteTable::from_config(&cfg);
        slot.store(&table);
        let loaded = slot.load();
        assert_eq!(loaded, table);
        assert_eq!(loaded.dest(RouteCategory::Bajo), CategoryDest::mono(2));
        assert_eq!(loaded.dest(RouteCategory::Bateria), CategoryDest::mono(3));
        assert_eq!(loaded.dest(RouteCategory::Guitarra), CategoryDest::stereo(0, 1));
        assert_eq!(loaded.dest(RouteCategory::Click), CategoryDest::mono(4));
        assert_eq!(loaded.dest(RouteCategory::Monitor), CategoryDest::mono(5));
    }
}

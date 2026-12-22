/**
 * Ventana de salida (piso y techo) para el Setlist y En vivo.
 *
 * Calcula un único ajuste fijo de volumen por canción a partir de la medida en segundo plano que ya hace el motor:
 * - Si una canción suena por debajo del **piso**, la sube (sin pasar la subida máxima ni el techo).
 * - Si una canción supera el **techo**, la baja para que no golpee la consola.
 * - Si ya está dentro del rango, no la toca (0,0 dB).
 *
 * Todo el texto visible usa lenguaje sencillo (solo «dB» y «volumen», sin siglas técnicas).
 * El ajuste se suma aparte del fader manual Master de cada canción para que no peleen entre sí.
 */
import type { SongProject, TrackLoudnessStat } from '../types/project';
import { isClickTrack, isGuideTrack } from './instrumentCatalog';

/** Límite máximo de ganancia lineal del motor nativo para faders manuales (`MAX_GAIN` en Rust, ≈ +12 dB). */
export const ENGINE_MAX_GAIN = 4.0;
/** Límite máximo de ganancia lineal del ajuste automático de salida (`MAX_AUTO_LEVEL_GAIN` en Rust, ≈ +36 dB). */
export const MAX_AUTO_LEVEL_GAIN = 64.0;

export const FLOOR_DB_OPTIONS = [-24, -20, -18, -16, -14] as const;
export const CEILING_DB_OPTIONS = [-12, -9, -6, -3, -1] as const;
export const MAX_BOOST_DB_OPTIONS = [6, 9, 12, 18, 24, 36] as const;

export interface OutputLevelSettings {
  /** Si está encendido, se aplica el ajuste por canción y el techo suave en las salidas de música. */
  enabled: boolean;
  /** Nivel medio mínimo deseado (en dB, p. ej. −18). */
  floorDb: number;
  /** Nivel máximo permitido en las salidas de música (en dB, p. ej. −3). */
  ceilingDb: number;
  /** Subida automática máxima permitida por canción (en dB, p. ej. +9). */
  maxBoostDb: number;
}

export const DEFAULT_OUTPUT_LEVEL_SETTINGS: OutputLevelSettings = {
  enabled: false,
  floorDb: -16,
  ceilingDb: -3,
  maxBoostDb: 36,
};

export type OutputLevelPresetId = 'soft' | 'normal' | 'strong';

export interface OutputLevelPreset {
  id: OutputLevelPresetId;
  label: string;
  hint: string;
  recommended?: boolean;
  floorDb: number;
  ceilingDb: number;
  maxBoostDb: number;
}

export const OUTPUT_LEVEL_PRESETS: readonly OutputLevelPreset[] = [
  {
    id: 'soft',
    label: 'Suave',
    hint: 'Más margen para consolas sensibles',
    floorDb: -20,
    ceilingDb: -6,
    maxBoostDb: 36,
  },
  {
    id: 'normal',
    label: 'Normal',
    hint: 'Recomendado para culto en vivo',
    recommended: true,
    floorDb: -16,
    ceilingDb: -3,
    maxBoostDb: 36,
  },
  {
    id: 'strong',
    label: 'Fuerte',
    hint: 'Más presencia y volumen',
    floorDb: -14,
    ceilingDb: -1,
    maxBoostDb: 36,
  },
];

/** Devuelve qué preset coincide con los valores actuales, o `'custom'` si se ajustó a mano. */
export function matchOutputLevelPreset(raw: OutputLevelSettings): OutputLevelPresetId | 'custom' {
  const s = sanitizeOutputLevelSettings(raw);
  const found = OUTPUT_LEVEL_PRESETS.find(
    (p) =>
      Math.round(s.floorDb) === p.floorDb &&
      Math.round(s.ceilingDb) === p.ceilingDb &&
      Math.round(s.maxBoostDb) === p.maxBoostDb
  );
  return found ? found.id : 'custom';
}

export type OutputLevelStatus = 'off' | 'unmeasured' | 'ok' | 'boost' | 'cut' | 'limited';

export interface SongLevelAdjustment {
  status: OutputLevelStatus;
  /** Ajuste fijo en dB que se aplica a la música de esta canción. */
  autoGainDb: number;
  /** Factor lineal correspondiente (`10^(autoGainDb/20)`). */
  autoGainLinear: number;
  /** Volumen medio medido de la canción antes del ajuste (en dB), o `null` si aún no se midió. */
  measuredDb: number | null;
  /** Pico medido de la canción antes del ajuste (en dB), o `null` si aún no se midió. */
  measuredPeakDb: number | null;
  /** Volumen medio resultante tras el ajuste (en dB), o `null` si aún no se midió. */
  resultDb: number | null;
  /** Pico resultante tras el ajuste (en dB), o `null` si aún no se midió. */
  resultPeakDb: number | null;
  /** `true` si no se pudo subir hasta el piso porque el pico tocaría el techo. */
  limitedByCeiling: boolean;
  /** `true` si no se pudo subir hasta el piso porque superaba la subida máxima permitida. */
  limitedByMaxBoost: boolean;
  /** Texto breve y claro para mostrar al usuario (sin siglas técnicas). */
  label: string;
  /** Explicación sencilla para tooltips o tabla de vista previa. */
  summary: string;
}

const finite = (v: number | null | undefined): v is number => typeof v === 'number' && Number.isFinite(v);

export function dbToLinear(db: number): number {
  if (!Number.isFinite(db)) return 1;
  return Math.pow(10, db / 20);
}

export function linearToDb(gain: number): number {
  if (!Number.isFinite(gain) || gain <= 0) return -Infinity;
  return 20 * Math.log10(gain);
}

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/** Normaliza los valores guardados o editados para que siempre estén en un rango seguro. */
export function sanitizeOutputLevelSettings(raw?: Partial<OutputLevelSettings> | null): OutputLevelSettings {
  const ceilingDb = finite(raw?.ceilingDb) ? clamp(raw!.ceilingDb, -24, -0.5) : DEFAULT_OUTPUT_LEVEL_SETTINGS.ceilingDb;
  const rawFloor = finite(raw?.floorDb) ? clamp(raw!.floorDb, -36, -6) : DEFAULT_OUTPUT_LEVEL_SETTINGS.floorDb;
  // Dejar al menos 3 dB de margen entre piso y techo.
  const floorDb = Math.min(rawFloor, ceilingDb - 3);
  const maxBoostDb = finite(raw?.maxBoostDb) ? clamp(raw!.maxBoostDb, 0, 36) : DEFAULT_OUTPUT_LEVEL_SETTINGS.maxBoostDb;
  return {
    enabled: Boolean(raw?.enabled),
    floorDb,
    ceilingDb,
    maxBoostDb,
  };
}

/** Formatea un número en dB con coma decimal y signo menos tipográfico («−18», «+2,4 dB»). */
export function formatPlainDb(value: number, options?: { signed?: boolean; decimals?: number; unit?: boolean }): string {
  const decimals = options?.decimals ?? 1;
  const factor = Math.pow(10, decimals);
  const rounded = Math.round(value * factor) / factor;
  const absText = Math.abs(rounded).toFixed(decimals).replace('.', ',');
  const sign = rounded < 0 ? '−' : rounded > 0 && options?.signed ? '+' : '';
  const suffix = options?.unit === false ? '' : ' dB';
  return `${sign}${absText}${suffix}`;
}

/** Texto compacto para el botón de la cabecera de Setlist y En vivo. */
export function formatWindowBadge(settings: OutputLevelSettings): string {
  if (!settings.enabled) return 'Volumen: OFF';
  const presetId = matchOutputLevelPreset(settings);
  if (presetId !== 'custom') {
    const preset = OUTPUT_LEVEL_PRESETS.find((p) => p.id === presetId)!;
    return `Volumen: ${preset.label}`;
  }
  const f = formatPlainDb(settings.floorDb, { decimals: 0, unit: false });
  const c = formatPlainDb(settings.ceilingDb, { decimals: 0, unit: false });
  return `Volumen: ${f} / ${c} dB`;
}

/**
 * Calcula el ajuste automático fijo (piso y techo) para una canción.
 * Se basa en la medida de referencia (sin el fader Master manual) para no pelear con tus ajustes a mano.
 */
export function computeSongLevelAdjustment(
  song: Pick<SongProject, 'loudness'> | null | undefined,
  rawSettings: OutputLevelSettings
): SongLevelAdjustment {
  const settings = sanitizeOutputLevelSettings(rawSettings);
  const measuredDb = finite(song?.loudness?.integratedLufs) ? song!.loudness!.integratedLufs! : null;
  const measuredPeakDb = finite(song?.loudness?.truePeakDbtp)
    ? song!.loudness!.truePeakDbtp!
    : finite(song?.loudness?.samplePeakDbfs)
      ? song!.loudness!.samplePeakDbfs!
      : null;

  if (!settings.enabled) {
    return {
      status: 'off',
      autoGainDb: 0,
      autoGainLinear: 1,
      measuredDb,
      measuredPeakDb,
      resultDb: measuredDb,
      resultPeakDb: measuredPeakDb,
      limitedByCeiling: false,
      limitedByMaxBoost: false,
      label: 'Sin cambio',
      summary: 'Emparejado apagado: suena como la mezcla original.',
    };
  }

  if (measuredDb === null) {
    return {
      status: 'unmeasured',
      autoGainDb: 0,
      autoGainLinear: 1,
      measuredDb: null,
      measuredPeakDb,
      resultDb: null,
      resultPeakDb: measuredPeakDb,
      limitedByCeiling: false,
      limitedByMaxBoost: false,
      label: 'Solo límite',
      summary: 'Aún sin medir: queda protegida del máximo igualmente.',
    };
  }

  let autoGainDb = 0;
  let status: OutputLevelStatus = 'ok';
  let limitedByCeiling = false;
  let limitedByMaxBoost = false;
  let label = 'Ya está pareja';
  let summary = 'Ya suena dentro del rango elegido.';

  if (measuredDb > settings.floorDb + 0.25) {
    // Canción más fuerte que el objetivo: bajar hasta el objetivo (y más si el pico aún supera el techo).
    const cutToTarget = settings.floorDb - measuredDb;
    const cutToCeiling =
      measuredPeakDb !== null && measuredPeakDb + cutToTarget > settings.ceilingDb + 0.05
        ? settings.ceilingDb - measuredPeakDb
        : cutToTarget;
    autoGainDb = Math.min(cutToTarget, cutToCeiling);
    status = 'cut';
    limitedByCeiling = cutToCeiling < cutToTarget - 0.05;
    label = `Baja ${formatPlainDb(autoGainDb)}`;
    summary = limitedByCeiling
      ? 'Venía demasiado fuerte; se baja para proteger la consola.'
      : 'Venía más fuerte que el resto; se baja para igualar el volumen.';
  } else if (measuredPeakDb !== null && measuredPeakDb > settings.ceilingDb + 0.05) {
    autoGainDb = settings.ceilingDb - measuredPeakDb;
    status = 'cut';
    limitedByCeiling = true;
    label = `Baja ${formatPlainDb(autoGainDb)}`;
    summary = 'Venía demasiado fuerte; se baja para proteger la consola.';
  } else if (measuredDb < settings.floorDb - 0.25) {
    const needed = settings.floorDb - measuredDb;
    const headroom = measuredPeakDb !== null ? Math.max(0, settings.ceilingDb - measuredPeakDb) : Infinity;
    const applied = Math.min(needed, settings.maxBoostDb, headroom);
    limitedByMaxBoost = needed > settings.maxBoostDb + 0.05 && Math.abs(applied - settings.maxBoostDb) <= 0.05;
    limitedByCeiling =
      measuredPeakDb !== null && needed > headroom + 0.05 && Math.abs(applied - headroom) <= 0.05;
    autoGainDb = applied;

    if (applied >= 0.05) {
      status = 'boost';
      label = `Sube ${formatPlainDb(applied, { signed: true })}`;
      if (limitedByCeiling) {
        summary = 'Cerca del límite: se sube solo esto para no distorsionar.';
      } else if (limitedByMaxBoost) {
        summary = 'Se alcanzó la subida máxima configurada.';
      } else if (applied > 12) {
        summary = 'Subida alta para igualar el volumen; puede notarse ruido de fondo.';
      } else {
        summary = 'Se sube para que suene parejo al resto.';
      }
    } else {
      status = 'limited';
      label = 'Sin subida';
      summary = 'Ya tiene golpes fuertes cerca del límite; no se sube para no distorsionar.';
    }
  }

  if (Math.abs(autoGainDb) < 0.05) autoGainDb = 0;
  const autoGainLinear = clamp(dbToLinear(autoGainDb), 0.01, MAX_AUTO_LEVEL_GAIN);
  const resultDb = measuredDb + autoGainDb;
  const resultPeakDb = measuredPeakDb !== null ? measuredPeakDb + autoGainDb : null;

  return {
    status,
    autoGainDb,
    autoGainLinear,
    measuredDb,
    measuredPeakDb,
    resultDb,
    resultPeakDb,
    limitedByCeiling,
    limitedByMaxBoost,
    label,
    summary,
  };
}

/**
 * Ganancia maestra final que recibe el motor: el fader manual Master de la canción × la corrección automática.
 * En el motor nativo ambos viajan por separado (`masterGain` y `autoLevelGain`).
 */
export function effectiveMasterGain(
  song: Pick<SongProject, 'masterGain' | 'loudness'> | null | undefined,
  settings: OutputLevelSettings
): number {
  const manual = clamp(finite(song?.masterGain) && song!.masterGain! >= 0 ? song!.masterGain! : 1.0, 0, ENGINE_MAX_GAIN);
  if (!settings.enabled) return manual;
  const { autoGainLinear } = computeSongLevelAdjustment(song, settings);
  return manual * autoGainLinear;
}

/** Tope al que se lleva el fader de música más alto al sugerir una subida (deja 6 dB libres hacia 0 dB). */
export const MIX_LIFT_TARGET_PEAK_DB = -6.0;

export interface MixLiftTrackPreview {
  trackId: string;
  name: string;
  beforeDb: number;
  afterDb: number;
}

export interface MixLiftSuggestion {
  /** dB que se subirán por igual en todas las pistas activas de música (sin pasar la más fuerte de −6 dB). */
  liftDb: number;
  /** Nivel en dB del fader de música más alto antes de subir. */
  maxActiveDb: number;
  /** Nivel objetivo en dB para el fader más alto (`−6,0 dB`). */
  targetPeakDb: number;
  /** dB que aún compensará el ajuste automático después de subir la mezcla (0 si queda cubierta). */
  remainingAutoDb: number;
  /** Lista exacta «antes → después» para confirmar antes de tocar ningún fader. */
  preview: MixLiftTrackPreview[];
}

export interface MixLiftUndo {
  /** Ganancias previas por `trackId` para restaurar exactamente como estaban. */
  gainsById: Record<string, number>;
  /** Medida de sonoridad previa (para devolver también el ajuste automático exacto). */
  loudness?: SongProject['loudness'];
  /** Cantidad en dB que se aplicó (para etiquetar el botón «Deshacer»). */
  liftDb: number;
}

function isLiftableMusicTrack(t: SongProject['tracks'][number]): boolean {
  return !isClickTrack(t) && !isGuideTrack(t) && !t.monitorOnly && !t.muted && finite(t.gain) && t.gain > 0;
}

/**
 * Detecta si una canción necesita subir volumen principalmente porque sus **faders** están bajos
 * (por debajo de −8 dB) y no solo porque el archivo original venga suave.
 * Propone subir todas las pistas activas exactamente lo mismo, dejando la más fuerte en `−6,0 dB`
 * para conservar la mezcla exacta y dejar margen si luego quieres subir un instrumento.
 */
export function suggestMixLift(
  song: Pick<SongProject, 'tracks' | 'loudness'> | null | undefined,
  settings: OutputLevelSettings
): MixLiftSuggestion | null {
  if (!song || !settings.enabled) return null;
  const adj = computeSongLevelAdjustment(song, settings);
  if (adj.status !== 'boost' || adj.autoGainDb < 2.0) return null;

  const active = song.tracks.filter(isLiftableMusicTrack);
  if (active.length === 0) return null;

  const maxActiveGain = Math.max(...active.map((t) => t.gain));
  const maxActiveDb = linearToDb(maxActiveGain);
  if (!Number.isFinite(maxActiveDb) || maxActiveDb >= MIX_LIFT_TARGET_PEAK_DB - 2.0) return null;

  const faderHeadroomDb = Math.max(0, MIX_LIFT_TARGET_PEAK_DB - maxActiveDb);
  const rawLift = Math.min(adj.autoGainDb, faderHeadroomDb);
  if (rawLift < 2.0) return null;

  // Redondeo hacia abajo a 0,1 dB para garantizar que ninguna pista supere −6,0 dB.
  const liftDb = Math.floor(rawLift * 10) / 10;
  const preview: MixLiftTrackPreview[] = active
    .map((t) => {
      const beforeDb = linearToDb(t.gain);
      return {
        trackId: t.id,
        name: t.name,
        beforeDb,
        afterDb: beforeDb + liftDb,
      };
    })
    .sort((a, b) => b.beforeDb - a.beforeDb);

  return {
    liftDb,
    maxActiveDb,
    targetPeakDb: MIX_LIFT_TARGET_PEAK_DB,
    remainingAutoDb: Math.max(0, adj.autoGainDb - liftDb),
    preview,
  };
}

/** Captura solo las ganancias de las pistas activas y la medida previa para poder deshacer en un clic. */
export function captureMixLiftUndo(song: SongProject, liftDb: number): MixLiftUndo {
  const gainsById: Record<string, number> = {};
  for (const t of song.tracks) {
    if (isLiftableMusicTrack(t)) gainsById[t.id] = t.gain;
  }
  return {
    gainsById,
    loudness: song.loudness ? { ...song.loudness } : undefined,
    liftDb,
  };
}

/** Restaura exactamente las ganancias guardadas antes de una subida proporcional. */
export function restoreMixLiftUndo(song: SongProject, undo: MixLiftUndo): SongProject {
  const tracks = song.tracks.map((t) =>
    Object.prototype.hasOwnProperty.call(undo.gainsById, t.id)
      ? { ...t, gain: undo.gainsById[t.id] }
      : t
  );
  return {
    ...song,
    tracks,
    ...(undo.loudness ? { loudness: { ...undo.loudness } } : {}),
  };
}

/**
 * Sube proporcionalmente todas las pistas activas de música en `liftDb` (sin pasar ninguna de `−6,0 dB`
 * y sin recortar una sola pista: si alguna no cabe, se sube menos a todas).
 * Click, Guía, pistas en `Int.` y pistas silenciadas no se tocan nunca.
 * Además desplaza la medida en caché en el mismo monto para que `autoLevelGain` baje al instante
 * (evita saltos bruscos de volumen mientras Rust reconfirma el cálculo exacto en segundo plano).
 */
export function applyMixLiftDb(song: SongProject, liftDb: number): SongProject {
  if (!Number.isFinite(liftDb) || liftDb <= 0) return song;
  const active = song.tracks.filter(isLiftableMusicTrack);
  if (active.length === 0) return song;

  const maxActiveGain = Math.max(...active.map((t) => t.gain));
  const maxSafeLiftDb = Math.max(0, MIX_LIFT_TARGET_PEAK_DB - linearToDb(maxActiveGain));
  const appliedDb = Math.min(liftDb, maxSafeLiftDb);
  if (appliedDb < 0.05) return song;

  const factor = dbToLinear(appliedDb);
  const maxGain = dbToLinear(MIX_LIFT_TARGET_PEAK_DB);
  const tracks = song.tracks.map((t) => {
    if (!isLiftableMusicTrack(t)) return t;
    return {
      ...t,
      gain: Number(clamp(t.gain * factor, 0, maxGain).toFixed(4)),
    };
  });

  const loudness = song.loudness
    ? {
        ...song.loudness,
        integratedLufs: finite(song.loudness.integratedLufs)
          ? song.loudness.integratedLufs + appliedDb
          : song.loudness.integratedLufs,
        truePeakDbtp: finite(song.loudness.truePeakDbtp)
          ? song.loudness.truePeakDbtp + appliedDb
          : song.loudness.truePeakDbtp,
        samplePeakDbfs: finite(song.loudness.samplePeakDbfs)
          ? song.loudness.samplePeakDbfs + appliedDb
          : song.loudness.samplePeakDbfs,
      }
    : undefined;

  return {
    ...song,
    tracks,
    ...(loudness ? { loudness } : {}),
  };
}

/** Peso aproximado de energía de una pista a partir de sus picos en caché (1.0 si no hay picos). */
function trackPeakWeight(t: SongProject['tracks'][number]): number {
  const peaks = t.peaks;
  if (!peaks || peaks.length === 0) return 1.0;
  let sumSq = 0;
  let count = 0;
  for (let i = 0; i < peaks.length; i++) {
    const v = peaks[i];
    if (Number.isFinite(v) && v > 0) {
      sumSq += v * v;
      count++;
    }
  }
  if (count === 0) return 1.0;
  return Math.max(0.05, Math.sqrt(sumSq / count));
}

/**
 * Estima por separado cuánto cambió el volumen promedio (`avgDeltaDb`) y cuánto cambió el pico máximo
 * (`peakDeltaDb`) al mover faders, mutes o `Int.` respecto a la mezcla con la que se midió `song.loudness`.
 *
 * - Cuando existe `trackStats` (v3 de Rust), usa la energía filtrada (~100 Hz) y el pico real de cada pista
 *   en lugar de los picos dibujados, así el cálculo en vivo coincide con el recálculo al parar.
 * - Separar `peakDeltaDb` de `avgDeltaDb` evita inventar margen falso cuando bajas 2 pistas pero la batería
 *   (la que marca el pico máximo) sigue arriba.
 */
export function computeMixDelta(
  baseTracks: readonly SongProject['tracks'][number][],
  nowTracks: readonly SongProject['tracks'][number][],
  trackStats?: Record<string, TrackLoudnessStat>
): { avgDeltaDb: number; peakDeltaDb: number } | null {
  // Si existen `trackStats` pero falta alguna pista concreta, usar la mediana en la misma escala
  // (en vez de mezclar `peaks²` ~0,1 con `rmsPower` ~0,0005, que inflaba una pista sin dato ×200).
  const statValues = trackStats
    ? Object.values(trackStats).filter((s) => finite(s.rmsPower) && s.rmsPower > 0 && finite(s.peak) && s.peak > 0)
    : [];
  const hasStats = statValues.length > 0;
  const fallbackPower = hasStats
    ? statValues.map((s) => s.rmsPower).sort((a, b) => a - b)[Math.floor(statValues.length / 2)]
    : null;
  const fallbackPeak = hasStats
    ? statValues.map((s) => s.peak).sort((a, b) => a - b)[Math.floor(statValues.length / 2)]
    : null;

  const powerWeight = (t: SongProject['tracks'][number]): number => {
    const stat = trackStats?.[t.id];
    if (stat && finite(stat.rmsPower) && stat.rmsPower > 0) return stat.rmsPower;
    if (fallbackPower !== null) return fallbackPower;
    const w = trackPeakWeight(t);
    return w * w;
  };
  const peakWeight = (t: SongProject['tracks'][number]): number => {
    const stat = trackStats?.[t.id];
    if (stat && finite(stat.peak) && stat.peak > 0) return stat.peak;
    if (fallbackPeak !== null) return fallbackPeak;
    return trackPeakWeight(t);
  };

  let basePower = 0;
  let basePeak = 0;
  for (const t of baseTracks) {
    if (!isLiftableMusicTrack(t)) continue;
    basePower += t.gain * t.gain * powerWeight(t);
    basePeak = Math.max(basePeak, t.gain * peakWeight(t));
  }
  let nowPower = 0;
  let nowPeak = 0;
  for (const t of nowTracks) {
    if (!isLiftableMusicTrack(t)) continue;
    nowPower += t.gain * t.gain * powerWeight(t);
    nowPeak = Math.max(nowPeak, t.gain * peakWeight(t));
  }
  if (basePower <= 1e-12 || nowPower <= 1e-12) return null;
  const avgDeltaDb = 10 * Math.log10(nowPower / basePower);
  const peakDeltaDb =
    basePeak > 1e-8 && nowPeak > 1e-8 ? 20 * Math.log10(nowPeak / basePeak) : avgDeltaDb;
  return { avgDeltaDb, peakDeltaDb };
}

/** Atajo de compatibilidad que devuelve solo el cambio promedio en dB (`avgDeltaDb`). */
export function computeMixDeltaDb(
  baseTracks: readonly SongProject['tracks'][number][],
  nowTracks: readonly SongProject['tracks'][number][],
  trackStats?: Record<string, TrackLoudnessStat>
): number | null {
  return computeMixDelta(baseTracks, nowTracks, trackStats)?.avgDeltaDb ?? null;
}

/**
 * Calcula al instante (sin parar ni leer disco) el ajuste automático de salida tras mover faders/mutes en vivo,
 * desplazando el volumen promedio por `avgDeltaDb` y el pico máximo por `peakDeltaDb`.
 *
 * - Funciona en ambos sentidos (al subir **y** al bajar faders de golpe en vivo) sin tener que dar Stop.
 * - Solo depende de la posición de los faders, nunca de si la canción está en estrofa suave o coro fuerte:
 *   cuando no tocas faders la ganancia queda 100 % fija y conserva todos los matices.
 */
export function computeLiveAdjustedLevel(
  song: Pick<SongProject, 'tracks' | 'loudness'>,
  baseTracks: readonly SongProject['tracks'][number][],
  settings: OutputLevelSettings
): SongLevelAdjustment {
  if (!settings.enabled || !song.loudness) {
    return computeSongLevelAdjustment(song, settings);
  }
  const delta = computeMixDelta(baseTracks, song.tracks, song.loudness.trackStats);
  if (!delta || (Math.abs(delta.avgDeltaDb) < 0.05 && Math.abs(delta.peakDeltaDb) < 0.05)) {
    return computeSongLevelAdjustment(song, settings);
  }
  const shiftedLoudness = {
    ...song.loudness,
    integratedLufs: finite(song.loudness.integratedLufs)
      ? song.loudness.integratedLufs + delta.avgDeltaDb
      : song.loudness.integratedLufs,
    truePeakDbtp: finite(song.loudness.truePeakDbtp)
      ? song.loudness.truePeakDbtp + delta.peakDeltaDb
      : song.loudness.truePeakDbtp,
    samplePeakDbfs: finite(song.loudness.samplePeakDbfs)
      ? song.loudness.samplePeakDbfs + delta.peakDeltaDb
      : song.loudness.samplePeakDbfs,
  };
  return computeSongLevelAdjustment({ loudness: shiftedLoudness }, settings);
}

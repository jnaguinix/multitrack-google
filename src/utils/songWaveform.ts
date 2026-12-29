import type { SongProject, TrackChannel } from '../types/project';
import { isClickTrack, isGuideTrack } from './instrumentCatalog';

const NUM_BUCKETS = 380;

/** Solo las pistas de música que suenan en la sala (excluye Click, Guía e «Int.»). */
function isRoomMusicTrack(track: TrackChannel): boolean {
  return !isClickTrack(track) && !isGuideTrack(track) && !track.monitorOnly;
}

function trackDurationOf(track: TrackChannel): number | undefined {
  if (typeof track.durationSec === 'number' && Number.isFinite(track.durationSec) && track.durationSec > 0) {
    return track.durationSec;
  }
  if (track.pcm && track.pcm.sampleRate > 0 && track.pcm.frames > 0) {
    return track.pcm.frames / track.pcm.sampleRate;
  }
  return undefined;
}

function sampleTrackPeak(track: TrackChannel, bucketIndex: number, totalDurationSec?: number): number {
  const peaks = track.peaks;
  if (!peaks?.length) return 0;
  const dur = trackDurationOf(track);
  const relativeTime =
    totalDurationSec && dur ? (bucketIndex / NUM_BUCKETS) * (totalDurationSec / dur) : bucketIndex / NUM_BUCKETS;
  if (relativeTime < 0 || relativeTime >= 1) return 0;
  const peakIndex = Math.floor(relativeTime * peaks.length);
  const val = peaks[peakIndex] ?? 0;
  return Number.isFinite(val) && val > 0 ? val : 0;
}

/**
 * Calcula la envolvente de la mezcla en cada punto respecto a la **escala de referencia fija**:
 *
 * - La referencia se mide una sola vez sobre todas las pistas de música a ganancia `1.0` (0 dB),
 *   usando suma energética RMS (`sqrt(sum(p_i²))`).
 * - Al mutear una pista, enviarla a `Int.` o bajar su fader, esa energía **baja de verdad** sin que
 *   las demás pistas «se anchen» o se inflen para compensar.
 * - Si alguna pista supera `0 dB` (p. ej. `+10 dB`), devuelve la proporción real sin recortarla plano
 *   a `1.0`, para que `drawSectionWaveBars` pueda encajarla suavemente sin achatar los picos.
 * - Si se mutean todas las pistas de música, devuelve todo en `0` (línea plana de silencio real),
 *   sin volver a dibujar las pistas ocultas.
 */
export function getSongWaveformPeaks(project: SongProject | null, totalDurationSec?: number): number[] {
  if (!project || project.tracks.length === 0) return [];
  const musicTracks = project.tracks.filter((t) => !isClickTrack(t) && !isGuideTrack(t));
  if (musicTracks.length === 0) return Array.from({ length: NUM_BUCKETS }, () => 0);

  // Referencia fija de la canción (todas las pistas de música a ganancia 1.0).
  let refMax = 0;
  for (let i = 0; i < NUM_BUCKETS; i++) {
    let refSq = 0;
    for (const track of musicTracks) {
      const p = sampleTrackPeak(track, i, totalDurationSec);
      refSq += p * p;
    }
    const refAmp = Math.sqrt(refSq);
    if (refAmp > refMax) refMax = refAmp;
  }
  if (refMax <= 1e-6) return Array.from({ length: NUM_BUCKETS }, () => 0);

  const anySolo = project.tracks.some((track) => track.soloed);
  const activeTracks = project.tracks.filter(
    (track) => isRoomMusicTrack(track) && !track.muted && (!anySolo || track.soloed)
  );
  if (activeTracks.length === 0) {
    return Array.from({ length: NUM_BUCKETS }, () => 0);
  }

  return Array.from({ length: NUM_BUCKETS }, (_, i) => {
    let activeSq = 0;
    for (const track of activeTracks) {
      const gain = Number.isFinite(track.gain) && track.gain > 0 ? track.gain : 0;
      if (gain === 0) continue;
      const p = sampleTrackPeak(track, i, totalDurationSec) * gain;
      activeSq += p * p;
    }
    return Math.sqrt(activeSq) / refMax;
  });
}

/** Lo mínimo que necesita el dibujo de una sección. */
export interface WaveSection {
  startTimeSec: number;
  endTimeSec: number;
  color?: string;
}

export interface WaveBarsOptions {
  /** Tamaño del dibujo en píxeles CSS (el contexto ya trae la escala de pantalla). */
  width: number;
  height: number;
  /** Picos (`getSongWaveformPeaks`), respecto a la referencia fija de la canción (pueden superar `1` si hay faders > 0 dB). */
  peaks: ArrayLike<number>;
  sections: ReadonlyArray<WaveSection>;
  totalDurationSec: number;
  /** Franja vertical donde va la onda: arriba y abajo queda libre para los rótulos. */
  top: number;
  bottom: number;
  /** Color de las zonas que no caen en ninguna sección. */
  fallbackColor?: string;
  /** Desactivar escala fija (p. ej. si el llamador ya entrega picos externos sin referencia). Por defecto `true` (sin re-escalar al máximo). */
  preserveScale?: boolean;
}

function traceOrganicWavePath(
  ctx: CanvasRenderingContext2D,
  xs: readonly number[],
  halves: readonly number[],
  centerY: number
): void {
  const n = xs.length;
  ctx.beginPath();
  ctx.moveTo(xs[0], centerY - halves[0]);
  for (let i = 1; i < n; i++) {
    ctx.lineTo(xs[i], centerY - halves[i]);
  }
  for (let i = n - 1; i >= 0; i--) {
    ctx.lineTo(xs[i], centerY + halves[i]);
  }
  ctx.closePath();
}

/**
 * Dibuja la onda del mapa de la canción como **onda continua y orgánica** (silueta simétrica rellena),
 * **coloreada por sección** sin costuras usando recorte (`clip`) sobre una única forma continua.
 *
 * Respeta la escala fija de `getSongWaveformPeaks`: al mutear pistas o bajar volúmenes la onda baja
 * de forma proporcional y honesta (sin re-normalizar al máximo ni «ancharse» al quitar instrumentos).
 */
export function drawSectionWaveBars(ctx: CanvasRenderingContext2D, o: WaveBarsOptions): void {
  const { width, height, peaks, sections, totalDurationSec, top, bottom } = o;
  if (!width || !height || totalDurationSec <= 0 || peaks.length === 0) return;

  const sampleCount = Math.min(peaks.length, Math.max(2, Math.floor(width / 3)));
  const centerY = (top + bottom) / 2;
  const halfMax = Math.max(0, (bottom - top) / 2);
  const preserveScale = o.preserveScale !== false;

  let norm = 1;
  let maxPeak = 0;
  for (let i = 0; i < peaks.length; i++) maxPeak = Math.max(maxPeak, peaks[i] ?? 0);
  if (!preserveScale) {
    norm = maxPeak > 0 ? 1 / maxPeak : 1;
  } else if (maxPeak > 1) {
    // Si un fader supera 0 dB (p. ej. +10 dB), encajamos sin recortar plano los picos para conservar la forma orgánica.
    norm = 1 / maxPeak;
  }

  const xs: number[] = new Array(sampleCount);
  const halves: number[] = new Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    const first = Math.floor((i * peaks.length) / sampleCount);
    const last = Math.max(first + 1, Math.floor(((i + 1) * peaks.length) / sampleCount));
    let peak = 0;
    for (let idx = first; idx < last; idx++) peak = Math.max(peak, peaks[idx] ?? 0);
    const clamped = Math.max(0, Math.min(1, peak * norm));
    xs[i] = (i / (sampleCount - 1)) * width;
    // Mínimo 1,2 px por lado para que el silencio siga leyéndose como un hilo continuo limpio.
    halves[i] = Math.max(1.2, clamped * halfMax);
  }

  const fallback = o.fallbackColor || '#F5F5F3';
  const sortedSections = sections
    .filter((s) => s.endTimeSec > s.startTimeSec)
    .slice()
    .sort((a, b) => a.startTimeSec - b.startTimeSec);

  ctx.save();
  ctx.globalAlpha = 1;
  traceOrganicWavePath(ctx, xs, halves, centerY);
  // Base con color de respaldo para huecos fuera de toda sección (o sin secciones).
  ctx.fillStyle = fallback;
  ctx.fill();

  if (sortedSections.length > 0 && typeof ctx.clip === 'function') {
    for (const section of sortedSections) {
      const color = section.color || fallback;
      if (color === fallback) continue;
      const startX = Math.max(0, (section.startTimeSec / totalDurationSec) * width);
      const endX = Math.min(width, (section.endTimeSec / totalDurationSec) * width);
      if (endX <= startX) continue;
      ctx.save();
      ctx.beginPath();
      ctx.rect(startX, top - 2, endX - startX, Math.max(0, bottom - top + 4));
      ctx.clip();
      traceOrganicWavePath(ctx, xs, halves, centerY);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.restore();
    }
  }
  ctx.restore();
}

/**
 * Helpers puros para la página de monitoreo de salidas físicas («Salidas»).
 * Sin dependencias de DOM ni Tauri para poder probarlos directamente en Node.
 */
import type { SongProject } from '../types/project';
import { trackRouteCategory } from './instrumentCatalog';
import { isPadOnlySong } from './padSong';
import type { OutputBlock, RouteCategory } from '../../desktop/frontend/routingModel';

export const METER_MIN_DB = -48;

/** Convierte pico lineal (0..∞, 1.0 = 0 dBFS) a decibelios. */
export function linearToDb(linear: number): number {
  if (!Number.isFinite(linear) || linear <= 1e-6) return -Infinity;
  return 20 * Math.log10(linear);
}

/** Porcentaje visual (0..100) en escala logarítmica desde -48 dB (0%) hasta 0 dBFS (100%). */
export function dbToMeterPercent(db: number): number {
  if (!Number.isFinite(db) || db <= METER_MIN_DB) return 0;
  if (db >= 0) return 100;
  return Math.max(0, Math.min(100, ((db - METER_MIN_DB) / -METER_MIN_DB) * 100));
}

/** Lectura corta de dB para medidor («-∞», «-12.4», «0.0», «+1.2»). */
export function formatDbReadout(linear: number): string {
  const db = linearToDb(linear);
  if (!Number.isFinite(db)) return '-∞';
  const clamped = Math.max(-60, Math.min(12, db));
  const rounded = Math.round(clamped * 10) / 10;
  if (rounded > 0) return `+${rounded.toFixed(1)}`;
  return rounded.toFixed(1);
}

export interface OutputFeedSource {
  id: string;
  label: string;
  muted: boolean;
  badge?: 'Aur.' | 'Int.' | 'Pad' | 'Click';
}

/**
 * Qué pistas o fuentes de la canción montada están alimentando a un bloque físico de salida
 * según la configuración de ruteo actual.
 */
export function sourcesForOutputBlock(
  block: OutputBlock,
  allBlocks: readonly OutputBlock[],
  project: SongProject | null
): OutputFeedSource[] {
  if (!project) return [];
  const out: OutputFeedSource[] = [];
  const anySolo = project.tracks.some((t) => t.soloed);
  const blockSet = new Set<RouteCategory>(block.items);

  // Categorías reclamadas explícitamente por algún bloque (para saber qué cae en «Resto de música»).
  const claimed = new Set<RouteCategory>();
  for (const b of allBlocks) {
    for (const item of b.items) claimed.add(item);
  }
  const hasResto = blockSet.has('restoMusica');
  const hasMonitor = blockSet.has('monitor');

  for (const t of project.tracks) {
    const cat = trackRouteCategory(t) as RouteCategory;
    const silent = Boolean(t.muted || (anySolo && !t.soloed));
    const goesHereDirect = blockSet.has(cat) || (hasResto && !claimed.has(cat) && cat !== 'click' && cat !== 'guia' && cat !== 'monitor');

    if (goesHereDirect && !t.monitorOnly) {
      out.push({ id: t.id, label: t.name, muted: silent });
    }
    if (hasMonitor && (t.monitor || t.monitorOnly)) {
      out.push({
        id: `${t.id}:mon`,
        label: t.name,
        muted: silent,
        badge: t.monitorOnly ? 'Int.' : 'Aur.',
      });
    }
  }

  if (isPadOnlySong(project)) {
    const padHere = blockSet.has('pad') || (hasResto && !claimed.has('pad'));
    if (padHere) {
      out.push({
        id: '__pad__',
        label: `Pad (${project.keySignature || 'C'})`,
        muted: project.padEnabled === false,
        badge: 'Pad',
      });
    }
    if (hasMonitor && project.padMonitor) {
      out.push({
        id: '__pad__:mon',
        label: 'Pad',
        muted: project.padEnabled === false,
        badge: 'Aur.',
      });
    }
  }

  if (blockSet.has('click') && project.clickEnabled) {
    out.push({ id: '__click__', label: 'Metrónomo', muted: false, badge: 'Click' });
  }

  return out;
}

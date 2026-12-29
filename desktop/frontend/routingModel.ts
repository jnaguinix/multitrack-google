/**
 * Modelo puro del ruteo modular por categoría de instrumento, bloques Mono/Estéreo y perfiles.
 *
 * El motor (`desktop/src-tauri/src/audio/instrument_routing.rs`) es la autoridad y vuelve a validar al
 * guardar y al abrir el dispositivo. Este módulo reutiliza directamente el catálogo cerrado de
 * `src/utils/instrumentCatalog.ts` para evitar listas duplicadas y aplicar el ruteo automáticamente
 * por categoría sin configurar canción por canción.
 */
import type { TrackChannel } from '../../src/types/project';
import {
  INSTRUMENTS,
  instrumentIdToRouteCategory,
  trackRouteCategory as catalogTrackRouteCategory,
} from '../../src/utils/instrumentCatalog';

export type MusicCategory =
  | 'bajo'
  | 'bateria'
  | 'coros'
  | 'guitarra'
  | 'guitarraAcustica'
  | 'guitarraElectrica'
  | 'loop'
  | 'metales'
  | 'organo'
  | 'otros'
  | 'pad'
  | 'percusion'
  | 'piano'
  | 'rhodes'
  | 'secuencia'
  | 'sintetizador'
  | 'strings'
  | 'voz'
  | 'restoMusica';

export type CueCategory = 'click' | 'guia' | 'monitor';

export type RouteCategory = MusicCategory | CueCategory;

export interface RouteCategoryMeta {
  id: RouteCategory;
  label: string;
  group: 'music' | 'cue';
  color: string;
  hint?: string;
}

export interface OutputBlock {
  /** `[ch]` = Mono, `[chL, chR]` = Estéreo (índices base 0). */
  channels: number[];
  items: RouteCategory[];
}

export interface InstrumentRoutingConfig {
  channels: number;
  blocks: OutputBlock[];
  allowMixed: boolean;
  custom: boolean;
  activeProfileId?: string | null;
}

export interface RoutingProfile {
  id: string;
  name: string;
  channels: number;
  blocks: OutputBlock[];
  allowMixed: boolean;
}

export interface RoutingInfo {
  deviceName?: string | null;
  host: string;
  deviceFound: boolean;
  channels: number;
  config: InstrumentRoutingConfig;
  proposed: InstrumentRoutingConfig;
  profiles: RoutingProfile[];
  saved: boolean;
  stale: boolean;
  valid: boolean;
  issues: string[];
  notes: string[];
  summary: string;
}

export const MUSIC_CATEGORIES: readonly RouteCategoryMeta[] = [
  ...INSTRUMENTS.map((inst) => ({
    id: instrumentIdToRouteCategory(inst.id) as RouteCategory,
    label: inst.label,
    group: 'music' as const,
    color: inst.color,
    hint: inst.hint,
  })),
  {
    id: 'restoMusica',
    label: 'Resto de música',
    group: 'music',
    color: '#14b8a6',
    hint: 'Recibe cualquier instrumento sin salida propia',
  },
];

export const CUE_CATEGORIES: readonly RouteCategoryMeta[] = [
  { id: 'click', label: 'Click', group: 'cue', color: '#22d3ee' },
  { id: 'guia', label: 'Guía', group: 'cue', color: '#38bdf8' },
  { id: 'monitor', label: 'Monitor', group: 'cue', color: '#a78bfa', hint: 'Pistas en Aur. o Int.' },
];

export const ALL_ROUTE_CATEGORIES: readonly RouteCategoryMeta[] = [...MUSIC_CATEGORIES, ...CUE_CATEGORIES];

const CATEGORY_MAP = new Map<RouteCategory, RouteCategoryMeta>(
  ALL_ROUTE_CATEGORIES.map((c) => [c.id, c] as const)
);

export function categoryMeta(id: RouteCategory): RouteCategoryMeta {
  return CATEGORY_MAP.get(id) ?? { id, label: id, group: 'music', color: '#737373' };
}

export function isCueCategory(id: RouteCategory): boolean {
  return id === 'click' || id === 'guia' || id === 'monitor';
}

export function isMusicCategory(id: RouteCategory): boolean {
  return !isCueCategory(id);
}

/**
 * Categoría de ruteo automática para una pista de canción (reutiliza `instrumentCatalog.ts`).
 * «Guitarra 1» y «Guitarra 2» devuelven ambas `'guitarra'`; Click → `'click'`; Guía → `'guia'`.
 */
export function trackRouteCategory(track: Pick<TrackChannel, 'name' | 'role'>): RouteCategory {
  return catalogTrackRouteCategory(track) as RouteCategory;
}

export function formatBlockLabel(block: Pick<OutputBlock, 'channels'>): string {
  if (block.channels.length === 2) {
    return `Salida ${block.channels[0] + 1}–${block.channels[1] + 1}`;
  }
  if (block.channels.length === 1) {
    return `Salida ${block.channels[0] + 1}`;
  }
  return 'Salida';
}

export function proposeInstrumentRouting(channels: number): InstrumentRoutingConfig {
  const blocks: OutputBlock[] = [];
  if (channels === 1) {
    blocks.push({ channels: [0], items: ['restoMusica', 'click', 'guia', 'monitor'] });
  } else if (channels === 2) {
    blocks.push({ channels: [0], items: ['click', 'guia', 'monitor'] });
    blocks.push({ channels: [1], items: ['restoMusica'] });
  } else if (channels === 3) {
    blocks.push({ channels: [0, 1], items: ['restoMusica'] });
    blocks.push({ channels: [2], items: ['click', 'guia', 'monitor'] });
  } else if (channels >= 4) {
    blocks.push({ channels: [0, 1], items: ['restoMusica'] });
    blocks.push({ channels: [2], items: ['click'] });
    blocks.push({ channels: [3], items: ['guia', 'monitor'] });
    for (let ch = 4; ch < channels; ch++) {
      blocks.push({ channels: [ch], items: [] });
    }
  }
  return { channels, blocks, allowMixed: false, custom: false, activeProfileId: null };
}

export function validateInstrumentRouting(config: InstrumentRoutingConfig, deviceChannels: number): string[] {
  if (deviceChannels <= 0) return ['El dispositivo no expone ninguna salida.'];
  if (config.channels !== deviceChannels) {
    return [`Este ruteo se hizo para ${config.channels} salidas y el dispositivo tiene ${deviceChannels}.`];
  }
  const issues: string[] = [];
  const seenChannels = new Set<number>();
  const seenItems = new Set<RouteCategory>();

  for (const block of config.blocks) {
    if (block.channels.length < 1 || block.channels.length > 2) {
      issues.push('Cada bloque debe tener 1 salida (Mono) o 2 salidas (Estéreo).');
      continue;
    }
    for (const ch of block.channels) {
      if (ch < 0 || ch >= deviceChannels) {
        issues.push(`La salida ${ch + 1} está fuera de rango (el dispositivo tiene ${deviceChannels}).`);
      } else if (seenChannels.has(ch)) {
        issues.push(`La salida física ${ch + 1} está repetida en más de un bloque.`);
      } else {
        seenChannels.add(ch);
      }
    }
    for (const item of block.items) {
      if (seenItems.has(item)) {
        issues.push(`«${categoryMeta(item).label}» está asignado a más de una salida.`);
      } else {
        seenItems.add(item);
      }
    }
    if (!config.allowMixed) {
      const music = block.items.find(isMusicCategory);
      const cue = block.items.find(isCueCategory);
      if (music && cue) {
        issues.push(
          `${formatBlockLabel(block)} mezcla ${categoryMeta(music).label} con ${categoryMeta(cue).label}: ${categoryMeta(cue).label} llegaría al público.`
        );
      }
    }
  }

  if (![...seenItems].some(isMusicCategory)) {
    issues.push('Ninguna salida tiene música asignada: los instrumentos quedarían mudos.');
  } else if (!seenItems.has('restoMusica')) {
    const missingMusic = INSTRUMENTS.map((inst) => ({
      cat: instrumentIdToRouteCategory(inst.id) as RouteCategory,
      label: inst.label,
    })).filter((entry) => !seenItems.has(entry.cat));
    if (missingMusic.length > 0) {
      const sample = missingMusic.slice(0, 4).map((m) => m.label).join(', ');
      const rest = missingMusic.length > 4 ? ` y ${missingMusic.length - 4} más` : '';
      issues.push(
        `Sin «Resto de música», quedarían mudos: ${sample}${rest}. Asigna «Resto de música» a una salida o asigna cada categoría.`
      );
    }
  }
  for (const req of ['click', 'guia', 'monitor'] as const) {
    if (!seenItems.has(req)) {
      issues.push(`«${categoryMeta(req).label}» no tiene ninguna salida asignada: se perdería.`);
    }
  }
  return issues;
}

/** Pertenencia única: asigna `category` a `blockIndex` y la quita de cualquier otro bloque. */
export function assignCategoryToBlock(
  config: InstrumentRoutingConfig,
  blockIndex: number,
  category: RouteCategory
): InstrumentRoutingConfig {
  const blocks = config.blocks.map((block, idx) => {
    const cleaned = block.items.filter((item) => item !== category);
    if (idx !== blockIndex) return { ...block, items: cleaned };
    return { ...block, items: [...cleaned, category] };
  });
  return { ...config, blocks, custom: true };
}

export function removeCategoryFromBlock(
  config: InstrumentRoutingConfig,
  blockIndex: number,
  category: RouteCategory
): InstrumentRoutingConfig {
  const blocks = config.blocks.map((block, idx) =>
    idx === blockIndex ? { ...block, items: block.items.filter((item) => item !== category) } : block
  );
  return { ...config, blocks, custom: true };
}

/** Devuelve el índice del bloque donde está asignada una categoría (`-1` si no está en ninguno). */
export function findCategoryBlockIndex(config: InstrumentRoutingConfig, category: RouteCategory): number {
  return config.blocks.findIndex((b) => b.items.includes(category));
}

/** ¿Este bloque Mono puede agruparse en Estéreo con el bloque contiguo siguiente? */
export function canPairBlockWithNext(config: InstrumentRoutingConfig, blockIndex: number): boolean {
  const cur = config.blocks[blockIndex];
  const next = config.blocks[blockIndex + 1];
  if (!cur || !next) return false;
  return cur.channels.length === 1 && next.channels.length === 1 && next.channels[0] === cur.channels[0] + 1;
}

/**
 * Alterna un bloque entre Estéreo y Mono:
 * - Si es Estéreo `[a, b]` → se separa en dos bloques Mono `[a]` (conserva etiquetas) y `[b]` (libre).
 * - Si es Mono `[a]` y el siguiente es Mono `[a + 1]` → se unen en Estéreo `[a, a + 1]` combinando sus etiquetas.
 */
export function toggleBlockStereo(config: InstrumentRoutingConfig, blockIndex: number): InstrumentRoutingConfig {
  const cur = config.blocks[blockIndex];
  if (!cur) return config;

  if (cur.channels.length === 2) {
    const [chL, chR] = cur.channels;
    const blocks = [
      ...config.blocks.slice(0, blockIndex),
      { channels: [chL], items: [...cur.items] },
      { channels: [chR], items: [] },
      ...config.blocks.slice(blockIndex + 1),
    ];
    return { ...config, blocks, custom: true };
  }

  if (!canPairBlockWithNext(config, blockIndex)) return config;
  const next = config.blocks[blockIndex + 1];
  const mergedItems: RouteCategory[] = [...cur.items];
  for (const item of next.items) {
    if (!mergedItems.includes(item)) mergedItems.push(item);
  }
  const blocks = [
    ...config.blocks.slice(0, blockIndex),
    { channels: [cur.channels[0], next.channels[0]], items: mergedItems },
    ...config.blocks.slice(blockIndex + 2),
  ];
  return { ...config, blocks, custom: true };
}

export function slugifyProfileId(name: string): string {
  const base = name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return base || `perfil-${Date.now()}`;
}

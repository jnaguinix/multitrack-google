/**
 * Motor simulado para la vista previa en el navegador (solo desarrollo, sin Tauri).
 *
 * Imita los comandos de Tauri que usa la interfaz: biblioteca de ejemplo, carga de canciones, transporte con
 * un reloj que avanza, saltos de sección, vamp y medidores animados. No emite sonido. Existe para ver y
 * medir la interfaz sin compilar el .exe. En producción esta rama se descarta (`import.meta.env.DEV`).
 */
import type { SongProject } from '../types/project';
import { createSampleLibrary, PREVIEW_SAMPLE_RATE } from './fixtures';
import { previewInvoke as remotePreviewInvoke } from '../../desktop/frontend/previewInvoke';
import {
  proposeInstrumentRouting,
  trackRouteCategory,
  validateInstrumentRouting,
  type InstrumentRoutingConfig,
  type RoutingInfo,
  type RoutingProfile,
} from '../../desktop/frontend/routingModel';

type Args = Record<string, any> | undefined;

interface SectionDto {
  id: string;
  name: string;
  startSec: number;
  endSec: number;
}

interface TrackControl {
  gain: number;
  /** Entero de -100 a 100, como en el motor real. */
  pan: number;
  muted: boolean;
  soloed: boolean;
  monitor: boolean;
  monitorOnly: boolean;
  splitSequence: boolean;
  cueGain: number;
  cueMuted: boolean;
  bus: string;
  category: string;
}

const SCAN_NAMES = [
  'Diosesamorf#-bajo-Bb-multitrack',
  'Diosesamorf#-bateria-Bb-multitrack',
  'Diosesamorf#-guitarra electrica 1-Bb-multitrack',
  'Diosesamorf#-guitarra electrica 2-Bb-multitrack',
  'Diosesamorf#-teclado-Bb-multitrack',
  'Click Track',
  'Guide',
  'Bass',
  'Drums (Live)',
  'Soprano',
];

function scannedFolder() {
  return {
    folderPath: 'C:\\Vista previa\\Friend of God',
    folderName: 'Friend of God',
    title: 'Friend of God',
    artist: 'Artista Desconocido',
    bpm: null,
    key: null,
    sections: [],
    files: SCAN_NAMES.map((name, i) => ({
      filePath: `C:\\Vista previa\\Friend of God\\${name}.wav`,
      fileName: `${name}.wav`,
      trackName: name,
      trackId: `stem-${String(i + 1).padStart(2, '0')}`,
      estDurationSec: 381.7,
      fileSize: 67_337_620,
    })),
  };
}

const savedRouting = new Map<string, InstrumentRoutingConfig>();
let savedProfiles: RoutingProfile[] = [
  {
    id: 'umc404hd',
    name: 'UMC404HD',
    channels: 4,
    blocks: [
      { channels: [0, 1], items: ['piano', 'strings', 'guitarra', 'pad', 'voz', 'restoMusica'] },
      { channels: [2], items: ['bajo', 'bateria'] },
      { channels: [3], items: ['click', 'guia', 'monitor'] },
    ],
    allowMixed: false,
  },
];

// Pre-asigna el perfil UMC404HD a la interfaz de 4 salidas de vista previa
savedRouting.set('asio|UMC ASIO Driver (vista previa)', {
  channels: 4,
  blocks: savedProfiles[0].blocks.map((b) => ({ channels: [...b.channels], items: [...b.items] })),
  allowMixed: false,
  custom: true,
  activeProfileId: 'umc404hd',
});

const deviceChannels = (name: string | null, hostName = 'WASAPI') => {
  if (name && name.includes('Focusrite')) return 8;
  if (name && (name.includes('UMC') || name.includes('4 salidas'))) return 4;
  if (hostName.toUpperCase() === 'ASIO') return 4;
  return 2;
};

function routingInfo(name: string | null, hostName = 'WASAPI'): RoutingInfo {
  const host = hostName.toUpperCase() === 'ASIO' ? 'ASIO' : 'WASAPI';
  const channels = deviceChannels(name, host);
  const key = `${host.toLowerCase()}|${name ?? ''}`;
  const saved = savedRouting.get(key);
  const stale = Boolean(saved && saved.channels !== channels);
  const config = saved && !stale ? saved : proposeInstrumentRouting(channels);
  const issues = validateInstrumentRouting(config, channels);
  return {
    deviceName: name,
    host,
    deviceFound: true,
    channels,
    config,
    proposed: proposeInstrumentRouting(channels),
    profiles: savedProfiles.map((p) => ({
      ...p,
      blocks: p.blocks.map((b) => ({ channels: [...b.channels], items: [...b.items] })),
    })),
    saved: Boolean(saved && !stale),
    stale,
    valid: issues.length === 0,
    issues,
    notes:
      host === 'ASIO'
        ? [
            `Modo ASIO directo (${channels} salidas independientes). Acceso de baja latencia directo a la interfaz.`,
            'Comprueba cada salida con el botón «Probar» antes de un servicio.',
          ]
        : channels <= 2
          ? [
              'Windows (WASAPI compartido) solo expone los canales que declara el controlador. Para usar más salidas hace falta ASIO o un formato multicanal en Windows.',
              'Comprueba cada salida con el botón «Probar» antes de un servicio.',
            ]
          : [
              `Windows expone ${channels} salidas independientes en este dispositivo. Una salida de audífonos que solo replica a otra no se distingue por software.`,
              'Comprueba cada salida con el botón «Probar» antes de un servicio.',
            ],
    summary: '',
  };
}

export function createPreviewBackend() {
  const library = createSampleLibrary();
  // Solo desarrollo: permite provocar a mano una diferencia entre la interfaz y el "motor" para ver la autocorrección.
  (globalThis as unknown as { __previewControls?: Map<string, TrackControl> }).__previewControls = undefined;
  const songsById = new Map<string, SongProject>(library.songs.map((s) => [s.id, s]));
  const controls = new Map<string, TrackControl>();
  (globalThis as unknown as { __previewControls?: Map<string, TrackControl> }).__previewControls = controls;

  let loadedId: string | null = null;
  let trackIds: string[] = [];
  let sections: SectionDto[] = [];
  let duration = 0;
  let playing = false;
  let position = 0;
  let lastTick = performance.now();
  let quantize: string = 'section-end';
  let queued: { sectionId: string; atSec: number; targetSec: number } | null = null;
  let vamping = false;
  let loopRange: [number, number] | null = null;
  let bpm = 120;
  let pitch = 0;
  let splitMono = false;
  let masterGain = 1;
  let autoLevelGain = 1;
  let cueMasterGain = 0.708;
  let monitorGain = 1;
  let clickEnabled = false;
  let clickGain = 0.8;
  let clickSubdivision = 1;
  let padState = { activeMode: false, enabled: false, note: 0, gain: 0.85, monitor: false, harmony: 0, style: 0 };
  let padPackId: string | null = null;
  let padPacks = [
    {
      id: 'pack-demo-warm',
      name: 'Warm Worship (Demo)',
      sourceFolder: 'Vista previa / Warm Worship',
      sampleRate: PREVIEW_SAMPLE_RATE,
      availableNotes: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
      durationSec: 20,
    },
  ];
  let callbacks = 0;
  let settings = { host: 'WASAPI', deviceName: null as string | null, sampleRate: 48000, bufferSize: null as number | null, testChannel: null as number | null };
  let outputLevelSettings = { enabled: false, floorDb: -16, ceilingDb: -3, maxBoostDb: 36 };

  const sectionAt = (t: number) => sections.find((s) => t >= s.startSec && t < s.endSec) ?? null;

  const tick = () => {
    const now = performance.now();
    const dt = Math.min(0.25, (now - lastTick) / 1000);
    lastTick = now;
    callbacks += Math.round(dt * 100);
    if (!playing) return;
    const before = position;
    position += dt; // el tono no cambia la velocidad
    if (queued && before < queued.atSec && position >= queued.atSec) {
      position = queued.targetSec + (position - queued.atSec);
      queued = null;
    }
    if (vamping && loopRange && position >= loopRange[1]) {
      position = loopRange[0] + (position - loopRange[1]);
    }
    if (duration > 0 && position >= duration) {
      position = duration;
      playing = false;
    }
  };

  const anySolo = () => [...controls.values()].some((c) => c.soloed);

  const meters = () => {
    const t = performance.now() / 1000;
    const solo = anySolo();
    const tracks = trackIds.map((id, i) => {
      const c = controls.get(id);
      const audible = playing && c && !(solo ? !c.soloed : c.muted);
      const level = audible ? Math.min(0.98, (0.25 + 0.35 * Math.abs(Math.sin(t * (1.3 + i * 0.37) + i))) * Math.min(2, c!.gain)) : 0;
      return { trackId: id, l: level, r: level * 0.94 };
    });
    if (padState.activeMode) {
      const level = playing && padState.enabled ? Math.min(0.9, (0.22 + 0.08 * Math.sin(t * 0.8)) * Math.min(2, padState.gain)) : 0;
      tracks.push({ trackId: '__pad__', l: level, r: level * 0.96 });
    }
    const sum = Math.min(
      0.98,
      tracks.reduce((m, x) => (controls.get(x.trackId)?.monitorOnly ? m : Math.max(m, x.l)), 0) * masterGain
    );
    const pair = (v: number) => ({ l: v, r: v * 0.95 });
    // Envío a auriculares: pistas marcadas «Aur.» o «Int.» y audibles, con el fader Monitor.
    const sentFromTracks = tracks.reduce((m, x) => {
      const ctl = controls.get(x.trackId);
      return ctl?.monitor || ctl?.monitorOnly ? Math.max(m, x.l) : m;
    }, 0);
    const padMonitorLv = padState.activeMode && padState.monitor ? (tracks.find((x) => x.trackId === '__pad__')?.l ?? 0) : 0;
    const monitor = Math.min(0.98, Math.max(sentFromTracks, padMonitorLv) * monitorGain);
    const clickLv = playing && clickEnabled ? Math.min(0.9, 0.35 * clickGain * Math.abs(Math.sin(t * (bpm / 60) * Math.PI * clickSubdivision))) : 0;
    // Simular medidores reales por cada salida física según el ruteo activo del dispositivo elegido.
    const rInfo = routingInfo(settings.deviceName, settings.host);
    const outputs = new Array<number>(rInfo.channels).fill(0);
    const blockFor = (cat: string) =>
      rInfo.config.blocks.find((b) => b.items.includes(cat as any)) ??
      rInfo.config.blocks.find((b) => b.items.includes('restoMusica'));
    for (const trk of tracks) {
      const ctl = controls.get(trk.trackId);
      if (ctl?.monitorOnly) continue;
      const cat = trk.trackId === '__pad__' ? 'pad' : ctl?.category ?? 'otros';
      const blk = blockFor(cat);
      if (!blk) continue;
      if (blk.channels.length === 2) {
        outputs[blk.channels[0]] = Math.max(outputs[blk.channels[0]], trk.l * masterGain);
        outputs[blk.channels[1]] = Math.max(outputs[blk.channels[1]], trk.r * masterGain);
      } else if (blk.channels.length === 1) {
        const m = (trk.l + trk.r) * 0.5 * masterGain;
        outputs[blk.channels[0]] = Math.max(outputs[blk.channels[0]], m);
      }
    }
    const pushCue = (cat: 'click' | 'guia' | 'monitor', lv: number) => {
      const blk = rInfo.config.blocks.find((b) => b.items.includes(cat));
      if (!blk) return;
      for (const ch of blk.channels) outputs[ch] = Math.max(outputs[ch], lv);
    };
    pushCue('click', clickLv * cueMasterGain);
    pushCue('monitor', monitor);
    return { tracks, main: pair(sum), cue: pair(clickLv * cueMasterGain), out: pair(sum), click: pair(clickLv), monitor: pair(monitor), outputs, clipped: false };
  };

  const snapshot = () => {
    tick();
    const sec = sectionAt(position);
    const activeCh = deviceChannels(settings.deviceName, settings.host);
    const openName = settings.deviceName ?? (settings.host.toUpperCase() === 'ASIO' ? 'UMC ASIO Driver (vista previa)' : 'Altavoces (vista previa)');
    return {
      isPlaying: playing,
      isBuffering: false,
      prefillDurationMs: 0,
      deviceDisconnected: false,
      openDevice: { host: settings.host, name: openName, sampleRate: settings.sampleRate ?? 48000, channels: activeCh },
      positionSec: position,
      durationSec: duration,
      currentFrame: Math.round(position * PREVIEW_SAMPLE_RATE),
      totalFrames: Math.round(duration * PREVIEW_SAMPLE_RATE),
      underruns: 0,
      callbacks,
      maxCallbackDurationUs: 0,
      minRingBufferLevelMs: null,
      activeSectionId: sec?.id ?? null,
      queuedSectionId: queued?.sectionId ?? null,
      isVamping: vamping,
      pitchSemitones: pitch,
      clickEnabled,
      clickGain,
      clickSubdivision,
      quantizeMode: quantize,
      splitMono,
      masterGain,
      autoLevelGain,
      cueMasterGain,
      monitorGain,
      padActive: padState.activeMode,
      padEnabled: padState.enabled,
      padNote: padState.note,
      padGain: padState.gain,
      padMonitor: padState.monitor,
      padHarmony: padState.harmony,
      padStyle: padState.style,
      padPackId,
      meters: meters(),
      trackControls: trackIds.map((id) => ({ trackId: id, ...(controls.get(id) as TrackControl) })),
    };
  };

  const jumpTo = (sectionId: string, mode: string) => {
    tick();
    const target = sections.find((s) => s.id === sectionId);
    if (!target) return null;
    const cur = sectionAt(position);
    if (mode === 'immediate' || !cur) {
      position = target.startSec;
      queued = null;
    } else {
      const atSec = mode === '1-bar' ? Math.ceil(position / ((60 / bpm) * 4)) * ((60 / bpm) * 4) : cur.endSec;
      queued = { sectionId, atSec, targetSec: target.startSec };
    }
    return { targetSectionId: target.id, targetSec: target.startSec };
  };

  let loadFailures = typeof window !== 'undefined' && window.location.search.includes('errorbiblioteca') ? 2 : 0;

  const handlers: Record<string, (args: Args) => unknown> = {
    // ---- Biblioteca
    library_load: () => {
      // `?errorbiblioteca` simula un library.json ilegible en las dos primeras lecturas (para ver el aviso y «Reintentar»).
      if (loadFailures > 0) {
        loadFailures -= 1;
        throw 'Archivo library.json corrupto y sin backup válido (simulado en la vista previa)';
      }
      return { ...library, updatedAt: Date.now(), songs: [...songsById.values()] };
    },
    library_save: (a) => {
      for (const s of a?.library?.songs ?? []) songsById.set(s.id, s);
      return null;
    },
    library_save_song: (a) => {
      if (a?.song) songsById.set(a.song.id, a.song);
      return null;
    },
    library_delete_song: (a) => {
      songsById.delete(a?.songId);
      return null;
    },
    // Setlist: como en Rust, solo cambian la pertenencia y el orden (y se borran las canciones sin secuencia).
    library_setlist_remove: (a) => {
      const s = songsById.get(a?.songId);
      const estaba = Boolean(s?.inSetlist);
      if (s) {
        if (s.padOnly) songsById.delete(s.id);
        else songsById.set(s.id, { ...s, inSetlist: false, setlistOrder: undefined });
      }
      return estaba;
    },
    library_setlist_clear: () => {
      let n = 0;
      for (const s of [...songsById.values()]) {
        if (s.inSetlist) {
          n += 1;
          if (s.padOnly) songsById.delete(s.id);
          else songsById.set(s.id, { ...s, inSetlist: false, setlistOrder: undefined });
        }
      }
      return n;
    },
    library_setlist_reorder: (a) => {
      (a?.songIds ?? []).forEach((id: string, idx: number) => {
        const s = songsById.get(id);
        if (s?.inSetlist) songsById.set(id, { ...s, setlistOrder: idx });
      });
      return null;
    },
    app_confirm_close: () => null,
    library_update_song_folder: () => null,
    library_get_song_peaks: () => ({}),
    audio_analyze_loudness: () => 0,
    library_read_sidecar: () => null,

    // ---- Motor: carga
    audio_get_project_cache_status: (a) => ({
      isReady: true,
      cachedTracksCount: a?.trackIds?.length ?? 0,
      totalTracksCount: a?.trackIds?.length ?? 0,
    }),
    audio_load_project: (a) => {
      const song = songsById.get(a?.projectId);
      loadedId = a?.projectId ?? null;
      if (a?.padConfig?.activeMode) {
        padState = { harmony: 0, style: 0, ...a.padConfig };
        padPackId = a?.padPackId ?? song?.padPackId ?? null;
        trackIds = [];
        sections = [];
        duration = 0;
      } else {
        padState = { activeMode: false, enabled: false, note: 0, gain: 0, monitor: false, harmony: 0, style: 0 };
        padPackId = null;
        trackIds = song?.tracks.map((t) => t.id) ?? [];
        sections = (a?.sections ?? song?.sections.map((s) => ({ id: s.id, name: s.name, startSec: s.startTimeSec, endSec: s.endTimeSec })) ?? []).map(
          (s: any) => ({ id: s.id, name: s.name, startSec: s.startSec ?? s.start_sec, endSec: s.endSec ?? s.end_sec })
        );
        duration = song?.durationSec ?? Math.max(0, ...sections.map((s) => s.endSec));
      }
      bpm = a?.bpm ?? song?.bpm ?? 120;
      quantize = a?.quantizeMode ?? song?.quantizeMode ?? 'section-end';
      position = 0;
      playing = false;
      queued = null;
      vamping = false;
      loopRange = null;
      controls.clear();
      for (const t of song?.tracks ?? []) controls.set(t.id, { gain: t.gain, pan: Math.round(t.pan * 100), muted: t.muted, soloed: t.soloed, monitor: Boolean(t.monitor), monitorOnly: Boolean(t.monitorOnly), splitSequence: Boolean(t.splitSequence), cueGain: t.cueGain ?? 1, cueMuted: Boolean(t.cueMuted), bus: 'main', category: trackRouteCategory(t) });
      const trackPeaks: Record<string, number[]> = {};
      for (const t of song?.tracks ?? []) trackPeaks[t.id] = t.peaks;
      return {
        projectId: loadedId,
        sampleRate: PREVIEW_SAMPLE_RATE,
        trackCount: trackIds.length,
        durationSec: duration,
        totalFrames: Math.round(duration * PREVIEW_SAMPLE_RATE),
        trackPeaks,
      };
    },
    audio_preload_project: () => null,
    audio_switch_to_preloaded: () => null,
    audio_configure_song: (a) => {
      if (a?.bpm) bpm = a.bpm;
      if (a?.quantizeMode) quantize = a.quantizeMode;
      return null;
    },

    // ---- Motor: transporte
    audio_play: () => {
      tick();
      if (duration > 0 && position >= duration) position = 0;
      playing = true;
      return null;
    },
    audio_pause: () => {
      tick();
      playing = false;
      return null;
    },
    audio_stop: () => {
      playing = false;
      position = 0;
      queued = null;
      return null;
    },
    audio_seek: (a) => {
      tick();
      position = duration > 0 ? Math.max(0, Math.min(duration, a?.positionSec ?? 0)) : Math.max(0, a?.positionSec ?? 0);
      queued = null;
      return null;
    },
    audio_queue_jump: (a) => jumpTo(a?.sectionId, a?.mode ?? quantize),
    audio_cancel_jump: () => {
      queued = null;
      return null;
    },
    audio_toggle_vamp: (a) => {
      tick();
      vamping = a?.enable ?? !vamping;
      const cur = sectionAt(position);
      loopRange = vamping && cur ? [cur.startSec, cur.endSec] : null;
      return vamping;
    },
    audio_get_playback_state: () => snapshot(),

    // ---- Motor: mezcla
    audio_set_track_controls: (a) => {
      const c = controls.get(a?.trackId) ?? { gain: 1, pan: 0, muted: false, soloed: false, monitor: false, monitorOnly: false, splitSequence: false, cueGain: 1, cueMuted: false, bus: 'main', category: 'otros' };
      if (a?.gain != null) c.gain = a.gain;
      if (a?.monitor != null) c.monitor = Boolean(a.monitor);
      if (a?.monitorOnly != null) c.monitorOnly = Boolean(a.monitorOnly);
      if (a?.splitSequence != null) c.splitSequence = Boolean(a.splitSequence);
      if (a?.cueGain != null) c.cueGain = a.cueGain;
      if (a?.cueMuted != null) c.cueMuted = Boolean(a.cueMuted);
      if (a?.bus != null) c.bus = a.bus;
      if (a?.category != null) c.category = a.category;
      if (a?.pan != null) c.pan = a.pan;
      if (a?.muted != null) c.muted = a.muted;
      if (a?.soloed != null) c.soloed = a.soloed;
      controls.set(a?.trackId, c);
      return null;
    },
    audio_set_master_gains: (a) => {
      if (a?.masterGain != null) masterGain = a.masterGain;
      if (a?.cueMasterGain != null) cueMasterGain = a.cueMasterGain;
      if (a?.monitorGain != null) monitorGain = a.monitorGain;
      if (a?.autoLevelGain != null) autoLevelGain = a.autoLevelGain;
      return null;
    },
    audio_set_pitch: (a) => {
      pitch = a?.semitones ?? 0;
      return null;
    },
    audio_set_split_mono: (a) => {
      splitMono = Boolean(a?.enabled);
      return null;
    },
    audio_set_metronome: (a) => {
      const cfg = a?.config;
      if (cfg) {
        if (cfg.enabled != null) clickEnabled = Boolean(cfg.enabled);
        if (cfg.gain != null) clickGain = Number(cfg.gain);
        if (cfg.subdivision != null) clickSubdivision = Number(cfg.subdivision);
        if (cfg.bpm != null) bpm = Number(cfg.bpm);
      }
      return null;
    },
    audio_set_pad: (a) => {
      if (a?.config) padState = { ...padState, ...a.config };
      return null;
    },
    audio_list_pad_packs: () => [...padPacks],
    audio_import_pad_pack: (a) => {
      const name = String(a?.name ?? 'Pack demo').trim() || 'Pack demo';
      const sourceFolder = String(a?.folderPath ?? 'Vista previa / Pack');
      const created = {
        id: `pack-demo-${Date.now()}`,
        name,
        sourceFolder,
        sampleRate: PREVIEW_SAMPLE_RATE,
        availableNotes: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
        durationSec: 20,
      };
      padPacks = [...padPacks, created];
      return created;
    },
    audio_delete_pad_pack: (a) => {
      const id = String(a?.packId ?? '');
      padPacks = padPacks.filter((p) => p.id !== id);
      if (padPackId === id) padPackId = null;
      return null;
    },
    audio_set_pad_pack: (a) => {
      padPackId = a?.packId ? String(a.packId) : null;
      return null;
    },

    // ---- Dispositivo y ajustes de audio
    audio_get_config: () => settings,
    audio_set_config: (a) => {
      settings = { ...settings, ...(a?.settings ?? a ?? {}) };
      return settings;
    },
    audio_list_hosts: () => ['WASAPI', 'ASIO'],
    audio_list_devices: (a) =>
      String(a?.host ?? '').toUpperCase() === 'ASIO'
        ? [
            {
              id: 'UMC ASIO Driver (vista previa)',
              name: 'UMC ASIO Driver (vista previa)',
              host: 'ASIO',
              isDefault: true,
              channels: 4,
              defaultSampleRate: 48000,
              supportedSampleRates: [44100, 48000, 96000],
              minBufferSize: 64,
              maxBufferSize: 2048,
              sampleFormat: 'i32',
            },
            {
              id: 'Focusrite USB ASIO (vista previa)',
              name: 'Focusrite USB ASIO (vista previa)',
              host: 'ASIO',
              isDefault: false,
              channels: 8,
              defaultSampleRate: 48000,
              supportedSampleRates: [44100, 48000, 96000],
              minBufferSize: 64,
              maxBufferSize: 2048,
              sampleFormat: 'i32',
            },
          ]
        : [
            {
              id: 'Altavoces (vista previa)',
              name: 'Altavoces (vista previa)',
              host: 'WASAPI',
              isDefault: true,
              channels: 2,
              defaultSampleRate: 48000,
              supportedSampleRates: [44100, 48000, 96000],
              minBufferSize: 64,
              maxBufferSize: 4096,
              sampleFormat: 'f32',
            },
            {
              id: 'Interfaz 4 salidas (vista previa)',
              name: 'Interfaz 4 salidas (vista previa)',
              host: 'WASAPI',
              isDefault: false,
              channels: 4,
              defaultSampleRate: 48000,
              supportedSampleRates: [44100, 48000, 96000],
              minBufferSize: 64,
              maxBufferSize: 4096,
              sampleFormat: 'f32',
            },
          ],
    audio_get_routing: (a) => routingInfo(a?.deviceName ?? null, a?.host ?? settings.host ?? 'WASAPI'),
    audio_get_output_level: () => outputLevelSettings,
    audio_set_output_level: (a) => {
      const next = (a?.settings as typeof outputLevelSettings | undefined) ?? outputLevelSettings;
      outputLevelSettings = {
        enabled: Boolean(next.enabled),
        floorDb: Number(next.floorDb ?? -18),
        ceilingDb: Number(next.ceilingDb ?? -3),
        maxBoostDb: Number(next.maxBoostDb ?? 36),
      };
      return outputLevelSettings;
    },
    audio_set_routing: (a) => {
      const hostName = String(a?.host ?? settings.host ?? 'WASAPI');
      const name = a?.deviceName ?? null;
      const ch = deviceChannels(name, hostName);
      const key = `${hostName.toLowerCase()}|${name ?? ''}`;
      const cfg = { ...(a?.config as InstrumentRoutingConfig), custom: true };
      const issues = validateInstrumentRouting(cfg, ch);
      if (issues.length === 0) savedRouting.set(key, cfg);
      const info = routingInfo(name, hostName);
      return issues.length === 0 ? info : { ...info, config: cfg, valid: false, issues };
    },
    audio_reset_routing: (a) => {
      const hostName = String(a?.host ?? settings.host ?? 'WASAPI');
      savedRouting.delete(`${hostName.toLowerCase()}|${a?.deviceName ?? ''}`);
      return routingInfo(a?.deviceName ?? null, hostName);
    },
    audio_save_routing_profile: (a) => {
      const profile = a?.profile as RoutingProfile;
      if (profile && profile.id) {
        const idx = savedProfiles.findIndex((p) => p.id === profile.id);
        if (idx >= 0) savedProfiles[idx] = profile;
        else savedProfiles = [...savedProfiles, profile];
      }
      return [...savedProfiles];
    },
    audio_delete_routing_profile: (a) => {
      const id = String(a?.profileId ?? '');
      savedProfiles = savedProfiles.filter((p) => p.id !== id);
      return [...savedProfiles];
    },
    audio_reopen_stream: () => null,
    audio_test_tone: () => null,
    audio_get_stats: () => ({
      callbacks, underruns: 0, maxCallbackDurationUs: 0, lastCallbackDurationUs: 0, minRingBufferLevelMs: null,
      avgCallbackDurationUs: 0, xruns: 0, latencyMs: 10,
    }),
    audio_reset_stats: () => null,
    audio_get_cache_stats: () => ({ totalBytes: 0, projects: 0, tracks: 0 }),
    audio_clean_orphan_caches: () => 0,
    audio_delete_project_cache: () => null,
    audio_check_files_exist: (a) => Object.fromEntries((a?.paths ?? []).map((p: string) => [p, true])),
    desktop_update_check: () => null,

    // ---- Importación: selector de carpeta y escaneo simulados (nombres largos como los de un multitrack real)
    'plugin:dialog|open': () => 'C:\\Vista previa\\Friend of God',
    audio_scan_folder: () => scannedFolder(),
    audio_scan_files: () => scannedFolder(),
  };

  const invoke = async <T,>(command: string, args?: Args): Promise<T> => {
    const handler = handlers[command];
    if (handler) return handler(args) as T;
    if (command.startsWith('remote_')) return remotePreviewInvoke<T>(command, args as any);
    // Comando que la vista previa no simula (importar, diálogos de archivos…): no hace nada.
    console.debug(`[Vista previa] comando no simulado: ${command}`, args);
    return null as T;
  };

  return {
    invoke,
    listen: async (_event: string, _handler: (e: unknown) => void) => () => {},
  };
}

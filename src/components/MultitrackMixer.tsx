import React, { useRef } from 'react';
import { Gauge } from 'lucide-react';
import {
  MetersSnapshot,
  SongProject,
  TrackChannel,
  TransportState,
} from '../types/project';
import { useLiveMeters } from '../audio/liveMeters';
import { nativeAudioEngine } from '../audio/nativeAudioEngine';
import { isClickTrack, isGuideTrack, sortInstrumentTracks } from '../utils/instrumentCatalog';
import { groupToggleTargets } from '../utils/trackGroups';
import { hasAnyMonitorSend } from '../utils/trackMonitorMode';
import { computeMixerLevels, padLevels, trackLevels } from '../utils/mixerLevels';
import { DEFAULT_PAD_GAIN, isPadOnlySong, noteIndexToLabel, parseKeyToNoteIndex } from '../utils/padSong';
import { SongMapStrip } from './SongMapStrip';
import {
  formatPlainDb,
  formatWindowBadge,
  type OutputLevelSettings,
} from '../utils/outputLevelPolicy';
import {
  FADER_GAIN_TICKS as GAIN_TICKS,
  FADER_MAX_DB as MAX_DB,
  FADER_MIN_DB as MIN_DB,
  dbFromPos,
  posFromDb,
} from '../utils/faderCurve';

export { dbFromPos, posFromDb };

export function gainToDb(gain: number): number {
  if (!Number.isFinite(gain) || gain <= 0) return -Infinity;
  return Math.round(200 * Math.log10(gain)) / 10;
}

export function dbToGain(db: number): number {
  if (!Number.isFinite(db)) return 0;
  const clamped = Math.max(MIN_DB, Math.min(MAX_DB, db));
  return Number(Math.pow(10, clamped / 20).toFixed(4));
}

export function formatDb(db: number): string {
  if (!isFinite(db)) return '-∞ dB';
  return `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`;
}

function formatPanLabel(panPercent: number): string {
  const rounded = Math.round(panPercent);
  if (rounded === 0) return 'C';
  return rounded < 0 ? `L${-rounded}` : `R${rounded}`;
}

/* ============================================================================
 * ROTARY PAN KNOB COMPONENT (.lt-knob)
 * ============================================================================ */

interface PanKnobProps {
  name: string;
  pan: number; // -1.0 to +1.0
  onChangePan: (nextPan: number) => void;
}

const PanKnob: React.FC<PanKnobProps> = ({ name, pan, onChangePan }) => {
  const dragRef = useRef<{ pointerId: number; startY: number; startPanPct: number } | null>(null);
  const safePan = Number.isFinite(pan) ? pan : 0;
  const panPct = Math.max(-100, Math.min(100, Math.round(safePan * 100)));
  const angleDeg = panPct * 1.35;

  const setFromPct = (pct: number) => {
    const clamped = Math.max(-100, Math.min(100, Math.round(pct)));
    onChangePan(Number((clamped / 100).toFixed(2)));
  };

  return (
    <>
      <div
        role="slider"
        tabIndex={0}
        aria-label={`Pan ${name}`}
        aria-valuemin={-100}
        aria-valuemax={100}
        aria-valuenow={panPct}
        style={{ '--r': `${angleDeg}deg` } as React.CSSProperties}
        className="lt-knob"
        onPointerDown={(e) => {
          try {
            e.currentTarget.setPointerCapture(e.pointerId);
          } catch {
            // catch-ok: algunos controladores táctiles o de lápiz rechazan la captura del puntero
          }
          dragRef.current = { pointerId: e.pointerId, startY: e.clientY, startPanPct: panPct };
        }}
        onPointerMove={(e) => {
          if (dragRef.current && dragRef.current.pointerId === e.pointerId) {
            const deltaY = dragRef.current.startY - e.clientY;
            setFromPct(dragRef.current.startPanPct + deltaY * 1.5);
          }
        }}
        onPointerUp={(e) => {
          try {
            if (e.currentTarget.hasPointerCapture(e.pointerId)) {
              e.currentTarget.releasePointerCapture(e.pointerId);
            }
          } catch {
            // catch-ok: soltar una captura que el controlador ya perdió no es un fallo
          }
          dragRef.current = null;
        }}
        onPointerCancel={() => {
          dragRef.current = null;
        }}
        onLostPointerCapture={() => {
          dragRef.current = null;
        }}
        onDoubleClick={() => onChangePan(0)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowUp' || e.key === 'ArrowRight') {
            e.preventDefault();
            setFromPct(panPct + 5);
          } else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') {
            e.preventDefault();
            setFromPct(panPct - 5);
          }
        }}
        title="Arrastra verticalmente para panear · Doble clic para centrar (C)"
      />
      <div className="lt-panval">{formatPanLabel(panPct)}</div>
    </>
  );
};

/* ============================================================================
 * VERTICAL STUDIO FADER AND LEVEL METERS (.lt-fx)
 * ============================================================================ */

type MeterLevels = { l: number; r: number; dbScale: boolean };

type StudioFaderProps = {
  name: string;
  gain: number;
  onChangeGain: (nextGain: number) => void;
  /** Hay reproducción: solo entonces los medidores se suscriben al ciclo de lectura. */
  live: boolean;
  /** Nivel de los canales izquierdo y derecho (0..1 en la escala del medidor). */
  levelsOf: (m: MetersSnapshot) => MeterLevels;
};

function meterMask(level: number): string {
  return `${Math.max(0, Math.min(100, (1 - level) * 100)).toFixed(1)}%`;
}

/* Los medidores son componentes hoja: son los únicos que se vuelven a renderizar con cada lectura (UI03). */

/** Medidor de dos canales (izquierda y derecha) en cuadritos. */
const FaderLevelMeters: React.FC<{ live: boolean; levelsOf: (m: MetersSnapshot) => MeterLevels }> = ({ live, levelsOf }) => {
  const lv = levelsOf(useLiveMeters(live));
  return (
    <div className="lt-meter-pair" aria-hidden="true">
      <div className={`lt-meter${lv.dbScale ? ' lt-db-meter' : ''}`}>
        <i />
        <s style={{ height: meterMask(lv.l) }} />
      </div>
      <div className={`lt-meter${lv.dbScale ? ' lt-db-meter' : ''}`}>
        <i />
        <s style={{ height: meterMask(lv.r) }} />
      </div>
    </div>
  );
};

/** Indicador síncrono en Main L/R de la compensación automática vigente (misma fuente que el motor y el botón superior). */
const MainAutoBadge: React.FC<{ enabled: boolean; autoDb: number }> = ({ enabled, autoDb }) => {
  if (!enabled) return null;
  const rounded = Math.abs(autoDb) < 0.05 ? 0 : autoDb;
  return (
    <div
      className="text-xs font-mono tabular-nums text-[var(--lt-accent)] leading-none"
      title="Compensación automática fija de esta canción sobre las salidas de música (conserva todos los matices)"
    >
      Auto {formatPlainDb(rounded, { signed: true })}
    </div>
  );
};

const StudioFader: React.FC<StudioFaderProps> = ({
  name,
  gain,
  live,
  levelsOf,
  onChangeGain,
}) => {
  const faderRef = useRef<HTMLDivElement | null>(null);
  const dragRectRef = useRef<DOMRect | null>(null);
  const activePointerIdRef = useRef<number | null>(null);
  const safeGain = Number.isFinite(gain) ? gain : 1.0;
  const db = gainToDb(safeGain);
  const posPct = posFromDb(db) * 100;

  const updateFromClientY = (clientY: number) => {
    const rect = dragRectRef.current ?? faderRef.current?.getBoundingClientRect() ?? null;
    if (!rect || rect.height <= 0) return;
    const rawPos = 1 - (clientY - rect.top) / rect.height;
    const clampedPos = Math.max(0, Math.min(1, rawPos));
    let nextDb = dbFromPos(clampedPos);
    if (isFinite(nextDb) && Math.abs(nextDb) < 1.1) {
      nextDb = 0;
    }
    const roundedDb = !isFinite(nextDb) ? -Infinity : Math.round(nextDb * 10) / 10;
    const nextGain = dbToGain(roundedDb);
    if (nextGain === safeGain) return;
    onChangeGain(nextGain);
  };

  return (
    <>
      <div className="lt-fx">
        <div className="lt-scale" aria-hidden="true">
          {GAIN_TICKS.map((tick) => (
            <span key={tick} data-zero={tick === 0 || undefined} style={{ bottom: `${posFromDb(tick) * 100}%` }} />
          ))}
        </div>

        <div
          ref={faderRef}
          role="slider"
          tabIndex={0}
          aria-label={`Nivel ${name}`}
          aria-valuetext={formatDb(db)}
          className="lt-fader"
          onPointerDown={(e) => {
            activePointerIdRef.current = e.pointerId;
            dragRectRef.current = e.currentTarget.getBoundingClientRect();
            try {
              e.currentTarget.setPointerCapture(e.pointerId);
            } catch {
              // catch-ok: algunos controladores táctiles o de lápiz rechazan la captura del puntero
            }
            updateFromClientY(e.clientY);
          }}
          onPointerMove={(e) => {
            if (
              activePointerIdRef.current === e.pointerId ||
              e.currentTarget.hasPointerCapture(e.pointerId)
            ) {
              updateFromClientY(e.clientY);
            }
          }}
          onPointerUp={(e) => {
            activePointerIdRef.current = null;
            dragRectRef.current = null;
            try {
              if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                e.currentTarget.releasePointerCapture(e.pointerId);
              }
            } catch {
              // catch-ok: soltar una captura que el controlador ya perdió no es un fallo
            }
          }}
          onPointerCancel={() => {
            activePointerIdRef.current = null;
            dragRectRef.current = null;
          }}
          onLostPointerCapture={() => {
            activePointerIdRef.current = null;
            dragRectRef.current = null;
          }}
          onDoubleClick={() => onChangeGain(1.0)} // 0.0 dB
          onKeyDown={(e) => {
            if (e.key === 'ArrowUp') {
              e.preventDefault();
              onChangeGain(dbToGain(!Number.isFinite(db) ? MIN_DB : Math.min(MAX_DB, db + 0.5)));
            } else if (e.key === 'ArrowDown') {
              e.preventDefault();
              onChangeGain(!Number.isFinite(db) || db <= MIN_DB ? 0 : dbToGain(db - 0.5));
            }
          }}
          title="Ganancia de −40 a +10 dB · Hasta abajo para silencio · Doble clic para 0 dB"
        >
          <div className="lt-fill" style={{ height: `${posPct}%` }} />
          <div className="lt-handle" style={{ bottom: `${posPct}%` }} />
        </div>

        <FaderLevelMeters live={live} levelsOf={levelsOf} />
      </div>

      <div className="lt-db">{formatDb(db)}</div>
    </>
  );
};

/* ============================================================================
 * REDESIGNED STUDIO MIXER CONSOLE
 * ============================================================================ */

export function formatTrackDisplayName(name: string): string {
  const trimmed = (name || '').trim();
  const norm = trimmed
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  if (norm === 'cues' || norm === 'cue' || norm === 'guide' || norm === 'guia') {
    return 'Guía';
  }
  return trimmed || name;
}

/** Tira fija del panel derecho (Click o Guía): un solo fader, silencio y, si es una pista, solo. */
const FixedStrip: React.FC<{
  name: string;
  sub: string;
  color: string;
  live: boolean;
  gain: number;
  muted: boolean;
  dim: boolean;
  disabled?: boolean;
  soloed?: boolean;
  levelsOf?: (m: MetersSnapshot) => MeterLevels;
  onChangeGain: (gain: number) => void;
  onToggleMute: () => void;
  onToggleSolo?: () => void;
  onRename?: () => void;
  /** Sin M ni S (el Monitor solo lleva volumen). */
  noButtons?: boolean;
}> = ({ name, sub, color, live, gain, muted, dim, disabled, soloed, levelsOf, onChangeGain, onToggleMute, onToggleSolo, onRename, noButtons }) => (
  <div
    style={{ '--c': color } as React.CSSProperties}
    className={`lt-strip lt-bus ${dim ? 'lt-dim' : ''}`}
    aria-disabled={disabled || undefined}
  >
    <div className="lt-cap" />
    {onRename ? (
      <button type="button" className="lt-name lt-name-btn" title="Cambiar instrumento" onClick={onRename}>
        {name}
      </button>
    ) : (
      <div className="lt-name">{name}</div>
    )}
    <div className="lt-sub">{sub}</div>
    <StudioFader
      name={name}
      gain={gain}
      live={live}
      levelsOf={levelsOf ?? (() => ({ l: 0, r: 0, dbScale: true }))}
      onChangeGain={onChangeGain}
    />
    {!disabled && !noButtons && (
      <div className="lt-ms">
        <button type="button" className="lt-m" aria-pressed={muted} aria-label={`Mute ${name}`} onClick={onToggleMute}>
          M
        </button>
        {onToggleSolo && (
          <button type="button" className="lt-s" aria-pressed={Boolean(soloed)} aria-label={`Solo ${name}`} onClick={onToggleSolo}>
            S
          </button>
        )}
      </div>
    )}
  </div>
);

export interface MultitrackMixerProps {
  project: SongProject;
  transport: TransportState;
  docked?: boolean;
  onToggleTrackMute: (trackId: string) => void;
  onToggleTrackSolo: (trackId: string) => void;
  onChangeTrackGain: (trackId: string, gain: number) => void;
  onChangeTrackPan: (trackId: string, pan: number) => void;
  onChangeClickGain: (gain: number) => void;
  onToggleClick: () => void;
  onChangeMasterGain: (gain: number) => void;
  /** «Aur.»: enviar una pista también a los auriculares. */
  onToggleTrackMonitor?: (trackId: string) => void;
  /** «Int.»: enviar una pista únicamente a los auriculares (no sale al público). */
  onToggleTrackMonitorOnly?: (trackId: string) => void;
  /** Volumen general de lo enviado a los auriculares con «Aur.» o «Int.». */
  onChangeMonitorGain?: (gain: number) => void;
  /** Secuencia dividida: volumen y mute de su canal izquierdo (click y guía). */
  onChangeTrackCueGain?: (trackId: string, gain: number) => void;
  onToggleTrackCueMute?: (trackId: string) => void;
  /** Controles del pad continuo en canciones sin secuencia. */
  onTogglePad?: () => void;
  onChangePadGain?: (gain: number) => void;
  onTogglePadMonitor?: () => void;
  onResetMixer: () => void;
  onEditTracks?: () => void;
  /** Abre «Cambiar instrumento» para una pista (clic en su nombre). */
  onPickInstrument?: (trackId: string) => void;
  /** Mapa de la canción en la página Mezcla: clic en la onda para mover el cursor, clic en una sección para saltar. */
  onSeekSeconds?: (seconds: number) => void;
  onJumpSection?: (sectionId: string) => void;
  /** Ajustes de la ventana de salida (piso y techo en dB) para mostrar el acceso rápido en Mezcla. */
  outputLevelSettings?: OutputLevelSettings;
  onOpenOutputLevel?: () => void;
  /** Oculta la sub-barra superior (cuando las acciones viven en la misma línea que el transporte). */
  hideTopBar?: boolean;
}

export interface MixerHeaderActionsProps {
  project: SongProject;
  outputLevelSettings?: OutputLevelSettings;
  onOpenOutputLevel?: () => void;
  onEditTracks?: () => void;
  onResetMixer: () => void;
}

/** Acciones rápidas de la página Mezcla (`Volumen`, `Editar pistas`, `Restablecer`) en una sola línea. */
export const MixerHeaderActions: React.FC<MixerHeaderActionsProps> = ({
  project,
  outputLevelSettings,
  onOpenOutputLevel,
  onEditTracks,
  onResetMixer,
}) => {
  const padOnly = isPadOnlySong(project);
  const effectiveAutoDb =
    outputLevelSettings?.enabled && !padOnly
      ? nativeAudioEngine.getEffectiveAutoLevelDb(project, outputLevelSettings)
      : 0;
  return (
    <div className="flex items-center gap-2 shrink-0">
      {onOpenOutputLevel && outputLevelSettings && (
        <button
          type="button"
          onClick={onOpenOutputLevel}
          className={`lt-control inline-flex items-center gap-1.5 text-xs tabular-nums whitespace-nowrap ${
            outputLevelSettings.enabled
              ? 'border-[var(--lt-accent)]/40 text-[var(--lt-accent)]'
              : 'text-[var(--lt-mut)]'
          }`}
          title="Emparejar volumen del Setlist y ver sugerencias para los faders"
        >
          <Gauge size={14} aria-hidden="true" />
          <span>
            {formatWindowBadge(outputLevelSettings)}
            {outputLevelSettings.enabled && !padOnly && Math.abs(effectiveAutoDb) >= 0.05
              ? ` · ${formatPlainDb(effectiveAutoDb, { signed: true })}`
              : ''}
          </span>
        </button>
      )}
      {!padOnly && onEditTracks && (
        <button
          type="button"
          onClick={onEditTracks}
          className="text-xs font-medium text-studio-muted hover:text-studio-ink underline underline-offset-3 cursor-pointer whitespace-nowrap px-1"
        >
          Editar pistas
        </button>
      )}
      <button
        type="button"
        onClick={onResetMixer}
        className="text-xs font-medium text-studio-muted hover:text-studio-ink underline underline-offset-3 cursor-pointer whitespace-nowrap px-1"
        title="Restablecer mezcla a 0 dB (doble clic en fader = 0.0 dB · doble clic en knob = Centrar)"
      >
        Restablecer
      </button>
    </div>
  );
};

export const MultitrackMixer: React.FC<MultitrackMixerProps> = ({
  project,
  transport,
  docked = false,
  onToggleTrackMute,
  onToggleTrackSolo,
  onChangeTrackGain,
  onChangeTrackPan,
  onChangeClickGain,
  onToggleClick,
  onChangeMasterGain,
  onToggleTrackMonitor,
  onToggleTrackMonitorOnly,
  onChangeMonitorGain,
  onChangeTrackCueGain,
  onToggleTrackCueMute,
  onTogglePad,
  onChangePadGain,
  onTogglePadMonitor,
  onResetMixer,
  onEditTracks,
  onPickInstrument,
  onSeekSeconds,
  onJumpSection,
  outputLevelSettings,
  onOpenOutputLevel,
  hideTopBar = false,
}) => {
  const padOnly = isPadOnlySong(project);
  const effectiveAutoDb =
    outputLevelSettings?.enabled && !padOnly
      ? nativeAudioEngine.getEffectiveAutoLevelDb(project, outputLevelSettings)
      : 0;
  const padEnabled = project.padEnabled !== false;
  const padGain = project.padGain ?? DEFAULT_PAD_GAIN;
  const anySolo = project.tracks.some((t) => t.soloed);
  const activeSection = project.sections.find((s) => s.id === transport.activeSectionId);
  const live = transport.isPlaying;

  // Niveles de los buses: cada medidor los calcula con su propia lectura (ver componentes hoja).
  const busLevelsOf = (bus: 'click' | 'main' | 'cue' | 'monitor') => (m: MetersSnapshot): MeterLevels => {
    const lv = computeMixerLevels(project, transport, m);
    return { l: lv[bus].l, r: lv[bus].r, dbScale: lv.nativeScale };
  };
  // Pistas: el motor mide izquierda y derecha después del volumen y el paneo (escala dBFS).
  const trackLevelsOf = (trackId: string) => (m: MetersSnapshot): MeterLevels => ({
    ...trackLevels(project, transport, m, trackId),
    dbScale: true,
  });
  const padLevelsOf = (m: MetersSnapshot): MeterLevels => ({
    ...padLevels(project, transport, m),
    dbScale: true,
  });

  // Instrumentos en orden alfabético. Click y Guía no van en la lista: quedan fijos a la derecha, con Main.
  const instrumentTracks = sortInstrumentTracks(project.tracks);
  // Un solo fader de Click y uno de Guía, pero gobiernan TODAS las pistas de ese tipo (ver `groupToggleTargets`).
  const clickTracks = project.tracks.filter(isClickTrack);
  const guideTracks = project.tracks.filter(isGuideTrack);
  const clickTrack = clickTracks[0] ?? null;
  const guideTrack = guideTracks[0] ?? null;
  // Sin pista de click propia, el fader Click controla el click y la guía de una secuencia dividida.
  const splitTrack =
    !clickTrack && onChangeTrackCueGain && onToggleTrackCueMute ? project.tracks.find((tr) => tr.splitSequence) ?? null : null;
  const trackIsDimmed = (t: TrackChannel) => t.muted || (anySolo && !t.soloed);
  return (
    <div
      className={`lt-mixer-surface flex flex-col select-none ${
        docked
          ? ''
          : 'flex-1 overflow-y-auto'
      }`}
    >
      {/* Mixer Top Sub-bar (shown only in standalone Mixer view unless merged into TransportDeck) */}
      {!docked && !hideTopBar && (
        <div className="flex items-center justify-between gap-4 px-4 py-1.5 border-b border-studio-line bg-studio-panel/70 shrink-0">
          <div className="flex items-center gap-3">
            <div className="text-sm font-semibold tracking-tight text-studio-ink tabular-nums">
              {String(transport.currentBar).padStart(3, '0')}
              <small className="text-xs font-medium text-studio-muted ml-2 font-sans">
                {padOnly ? 'Pad + Click' : activeSection ? activeSection.name : 'Listo'}
              </small>
            </div>
            <span className="text-xs text-studio-muted hidden sm:inline">
              · Doble clic en fader = 0.0 dB · Doble clic en knob = Centrar (C)
            </span>
          </div>

          <MixerHeaderActions
            project={project}
            outputLevelSettings={outputLevelSettings}
            onOpenOutputLevel={onOpenOutputLevel}
            onEditTracks={onEditTracks}
            onResetMixer={onResetMixer}
          />
        </div>
      )}

      {!docked && !padOnly && onSeekSeconds && onJumpSection && (
        <SongMapStrip project={project} transport={transport} onSeekSeconds={onSeekSeconds} onJumpSection={onJumpSection} />
      )}

      {/* Main Console Strip Container */}
      <main className={`lt-console ${docked ? 'lt-docked' : 'lt-console-full'}`}>
        {/* Left: Scrollable Individual Channel Strips (#channels) */}
        <section className="lt-channels" aria-label="Canales">
          {padOnly && (
            <div style={{ '--c': '#8dd6cd' } as React.CSSProperties} className={`lt-strip ${!padEnabled ? 'lt-dim' : ''}`}>
              <div className="lt-cap" />
              <div className="lt-name" title="Pad sintetizado continuo">
                Pad · {noteIndexToLabel(parseKeyToNoteIndex(project.keySignature))}
              </div>
              <div className="lt-sub">Sintetizado</div>
              <StudioFader
                name="Pad"
                gain={padGain}
                live={live}
                levelsOf={padLevelsOf}
                onChangeGain={(nextGain) => onChangePadGain?.(nextGain)}
              />
              <div className="lt-ms">
                <button
                  type="button"
                  className="lt-m"
                  aria-pressed={!padEnabled}
                  aria-label="Mute Pad"
                  onClick={() => onTogglePad?.()}
                >
                  M
                </button>
              </div>
              {onTogglePadMonitor && (
                <button
                  type="button"
                  className="lt-route"
                  data-bus={project.padMonitor ? 'cue-click' : 'main'}
                  aria-pressed={Boolean(project.padMonitor)}
                  aria-label="Enviar Pad a los auriculares"
                  title={
                    project.padMonitor
                      ? 'El pad se oye también en los auriculares. Pulsa para quitarlo.'
                      : 'Enviar el pad también a los auriculares (sigue sonando en la sala).'
                  }
                  onClick={onTogglePadMonitor}
                >
                  Aur.
                </button>
              )}
            </div>
          )}
          {!padOnly && instrumentTracks.map((track: TrackChannel) => {
            const isDimmed = trackIsDimmed(track);
            const displayName = formatTrackDisplayName(track.name);

            return (
              <div
                key={track.id}
                style={{ '--c': track.color } as React.CSSProperties}
                data-monitor-only={track.monitorOnly ? 'true' : undefined}
                className={`lt-strip ${isDimmed ? 'lt-dim' : ''}`}
              >
                <div className="lt-cap" />
                {onPickInstrument ? (
                  <button
                    type="button"
                    className="lt-name lt-name-btn"
                    title={`${displayName}: cambiar instrumento`}
                    onClick={() => onPickInstrument(track.id)}
                  >
                    {displayName}
                  </button>
                ) : (
                  <div className="lt-name" title={displayName}>
                    {displayName}
                  </div>
                )}

                <PanKnob
                  name={displayName}
                  pan={track.pan}
                  onChangePan={(nextPan) => onChangeTrackPan(track.id, nextPan)}
                />

                <StudioFader
                  name={displayName}
                  gain={track.gain}
                  live={live}
                  levelsOf={trackLevelsOf(track.id)}
                  onChangeGain={(nextGain) => onChangeTrackGain(track.id, nextGain)}
                />

                <div className="lt-ms">
                  <button
                    type="button"
                    className="lt-m"
                    aria-pressed={track.muted}
                    aria-label={`Mute ${displayName}`}
                    onClick={() => onToggleTrackMute(track.id)}
                  >
                    M
                  </button>
                  <button
                    type="button"
                    className="lt-s"
                    aria-pressed={track.soloed}
                    aria-label={`Solo ${displayName}`}
                    onClick={() => onToggleTrackSolo(track.id)}
                  >
                    S
                  </button>
                </div>

                {(onToggleTrackMonitor || onToggleTrackMonitorOnly) && (
                  <div className={onToggleTrackMonitor && onToggleTrackMonitorOnly ? 'lt-aur-row' : undefined}>
                    {onToggleTrackMonitor && (
                      <button
                        type="button"
                        className="lt-route"
                        data-bus={track.monitor ? 'cue-click' : 'main'}
                        aria-pressed={Boolean(track.monitor)}
                        aria-label={`Enviar ${displayName} a los auriculares`}
                        title={
                          track.monitor
                            ? 'Se oye en la sala y también en los auriculares. Pulsa para quitar de auriculares.'
                            : 'Enviar esta pista también a los auriculares (sigue sonando en la sala).'
                        }
                        onClick={() => onToggleTrackMonitor(track.id)}
                      >
                        Aur.
                      </button>
                    )}
                    {onToggleTrackMonitorOnly && (
                      <button
                        type="button"
                        className="lt-route"
                        data-mode={track.monitorOnly ? 'monitor-only' : 'off'}
                        aria-pressed={Boolean(track.monitorOnly)}
                        aria-label={`Solo auriculares para ${displayName} (no suena afuera)`}
                        title={
                          track.monitorOnly
                            ? 'Solo suena en auriculares (silenciada afuera). Pulsa para volver a sacarla a la sala.'
                            : 'Escuchar esta pista únicamente en auriculares (no saldrá al público).'
                        }
                        onClick={() => onToggleTrackMonitorOnly(track.id)}
                      >
                        Int.
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </section>

        {/* Right: Master Output Buses (#buses — Main L/R & Click / Cue) */}
        <section className="lt-buses" aria-label="Buses de salida">
          {/* Bus 1: Main L/R ("Salida principal") */}
          <div
            style={{ '--c': '#f59e0b' } as React.CSSProperties}
            className="lt-strip lt-bus"
          >
            <div className="lt-cap" />
            <div className="lt-name">Main L/R</div>
            <div className="lt-sub">Salida principal</div>
            <MainAutoBadge
              enabled={Boolean(outputLevelSettings?.enabled && !padOnly)}
              autoDb={effectiveAutoDb}
            />

            <StudioFader
              name="Main L/R"
              gain={project.masterGain}
              live={live}
              levelsOf={busLevelsOf('main')}
              onChangeGain={onChangeMasterGain}
            />
          </div>

          {/* Click y Guía: un solo control cada uno, fijos junto a Main (salen por auriculares / Cue) */}
          {splitTrack && onChangeTrackCueGain && onToggleTrackCueMute ? (
            <FixedStrip
              name="Click"
              sub={`${splitTrack.name} · L`}
              color="#22d3ee"
              live={live}
              gain={splitTrack.cueGain ?? 1}
              muted={Boolean(splitTrack.cueMuted)}
              dim={Boolean(splitTrack.cueMuted)}
              levelsOf={busLevelsOf('cue')}
              onChangeGain={(g) => onChangeTrackCueGain(splitTrack.id, g)}
              onToggleMute={() => onToggleTrackCueMute(splitTrack.id)}
            />
          ) : (
            <FixedStrip
              name="Click"
              sub={clickTrack ? 'Pista' : 'Metrónomo'}
              color="#22d3ee"
              live={live}
              gain={clickTrack ? clickTrack.gain : project.clickGain}
              muted={clickTrack ? clickTrack.muted : !project.clickEnabled}
              dim={clickTrack ? trackIsDimmed(clickTrack) : !project.clickEnabled}
              soloed={clickTrack ? clickTrack.soloed : undefined}
              levelsOf={clickTrack ? trackLevelsOf(clickTrack.id) : busLevelsOf('click')}
              onChangeGain={(g) => (clickTrack ? clickTracks.forEach((t) => onChangeTrackGain(t.id, g)) : onChangeClickGain(g))}
              onToggleMute={() => (clickTrack ? groupToggleTargets(clickTracks, 'muted').forEach(onToggleTrackMute) : onToggleClick())}
              onToggleSolo={clickTrack ? () => groupToggleTargets(clickTracks, 'soloed').forEach(onToggleTrackSolo) : undefined}
              onRename={clickTrack && onPickInstrument ? () => onPickInstrument(clickTrack.id) : undefined}
            />
          )}
          {!padOnly && (
            <FixedStrip
              name="Guía"
              sub={guideTrack ? 'Pista' : 'Sin pista de guía'}
              color="#38bdf8"
              live={live}
              disabled={!guideTrack}
              gain={guideTrack?.gain ?? 1}
              muted={guideTrack?.muted ?? false}
              dim={guideTrack ? trackIsDimmed(guideTrack) : true}
              soloed={guideTrack?.soloed}
              levelsOf={guideTrack ? trackLevelsOf(guideTrack.id) : undefined}
              onChangeGain={(g) => guideTracks.forEach((t) => onChangeTrackGain(t.id, g))}
              onToggleMute={() => groupToggleTargets(guideTracks, 'muted').forEach(onToggleTrackMute)}
              onToggleSolo={guideTrack ? () => groupToggleTargets(guideTracks, 'soloed').forEach(onToggleTrackSolo) : undefined}
              onRename={guideTrack && onPickInstrument ? () => onPickInstrument(guideTrack.id) : undefined}
            />
          )}
          {onChangeMonitorGain && (
            <FixedStrip
              name="Monitor"
              sub="Aur. / Int."
              color="#a78bfa"
              live={live}
              gain={project.monitorGain ?? 1}
              muted={false}
              dim={!hasAnyMonitorSend(project)}
              noButtons
              levelsOf={busLevelsOf('monitor')}
              onChangeGain={onChangeMonitorGain}
              onToggleMute={() => {}}
            />
          )}
        </section>
      </main>
    </div>
  );
};

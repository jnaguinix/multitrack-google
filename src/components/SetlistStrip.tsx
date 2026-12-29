import React, { useMemo, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  ChevronsRight,
  Disc3,
  GripHorizontal,
  MoreHorizontal,
  Pause,
  Play,
  Plus,
  Square,
  Trash2,
  Zap,
  CircleMinus,
} from 'lucide-react';
import { SetlistTransitionMode, SongProject } from '../types/project';
import { getSongWaveformPeaks } from '../utils/songWaveform';
import { isPadOnlySong, noteIndexToLabel, parseKeyToNoteIndex, subdivisionBadge } from '../utils/padSong';
import { resolveTransition, TRANSITION_LABELS } from '../utils/setlistTransition';
import { describeLoudness, setlistReferenceLufs } from '../utils/loudness';
import { computeSongLevelAdjustment, effectiveMasterGain, type OutputLevelSettings } from '../utils/outputLevelPolicy';
import { formatMmSs } from './TransportDeck';
import { MenuItem, MenuLabel, MenuSeparator, PopoverMenu } from './ui/Menu';

export interface SongTileStatus {
  text: string;
  tone: 'ready' | 'busy' | 'idle';
  title: string;
}

interface SetlistStripProps {
  songs: SongProject[];
  currentId: string | null;
  isPlaying: boolean;
  isMounting: boolean;
  mountingText?: string;
  globalMode: SetlistTransitionMode;
  isEditing: boolean;
  startOffsets: number[];
  statusOf: (song: SongProject) => SongTileStatus;
  canOptimize: (song: SongProject) => boolean;
  onSelect: (song: SongProject) => void;
  onPlay: (song: SongProject) => void;
  onMount: (song: SongProject) => void;
  onMove: (songId: string, direction: 'up' | 'down') => void;
  onRemove: (songId: string) => void;
  onOptimize: (song: SongProject) => void;
  onReorder: (fromIndex: number, toIndex: number) => void;
  onDropLibrarySong: (songId: string) => void;
  onAddSong: () => void;
  onSetTransition: (songId: string, mode: SetlistTransitionMode | undefined) => void;
  outputLevelSettings?: OutputLevelSettings;
}

const BARS = 22;

function songDuration(song: SongProject): number {
  if (isPadOnlySong(song)) return 0;
  return song.durationSec || ((song.totalBars || 24) * (song.beatsPerBar || 4) * 60) / (song.bpm || 120);
}

/** Miniatura de la forma de onda continua y orgánica de una ficha (reacciona a mute, solo, Int. y volumen). */
const TileWave: React.FC<{ song: SongProject; active: boolean }> = ({ song, active }) => {
  const mixKey = song.tracks
    .map(
      (t) =>
        `${t.id}:${t.muted ? 1 : 0}:${t.soloed ? 1 : 0}:${t.monitorOnly ? 1 : 0}:${(t.gain ?? 1).toFixed(2)}:${t.peaks?.length ?? 0}`
    )
    .join(',');
  const points = useMemo(() => {
    const peaks = getSongWaveformPeaks(song, songDuration(song));
    const pointsCount = Math.max(48, BARS * 2);
    let maxPeak = 0;
    for (let i = 0; i < peaks.length; i++) maxPeak = Math.max(maxPeak, peaks[i] ?? 0);
    const scale = maxPeak > 1 ? 1 / maxPeak : 1;
    const samples =
      peaks.length === 0
        ? Array.from({ length: pointsCount }, () => 0.08)
        : Array.from({ length: pointsCount }, (_, i) => {
            const a = Math.floor((i * peaks.length) / pointsCount);
            const b = Math.max(a + 1, Math.floor(((i + 1) * peaks.length) / pointsCount));
            let max = 0;
            for (let k = a; k < b; k++) max = Math.max(max, peaks[k] ?? 0);
            return Math.max(0.05, Math.min(1, max * scale));
          });
    const upper = samples.map((h, i) => {
      const x = (i / Math.max(1, samples.length - 1)) * 100;
      const y = 50 - h * 46;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    });
    const lower = samples
      .map((h, i) => {
        const x = (i / Math.max(1, samples.length - 1)) * 100;
        const y = 50 + h * 46;
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .reverse();
    return `${upper.join(' ')} ${lower.join(' ')}`;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [song.id, song.durationSec, mixKey]);

  return (
    <div className="lt-tile-wave" data-active={active || undefined} aria-hidden="true">
      <svg viewBox="0 0 100 100" preserveAspectRatio="none" className="w-full h-full block">
        <polygon points={points} fill="currentColor" />
      </svg>
    </div>
  );
};

const TRANSITION_OPTIONS: SetlistTransitionMode[] = ['stop', 'cue-next', 'auto-play'];

function TransitionIcon({ mode }: { mode: SetlistTransitionMode }) {
  if (mode === 'stop') return <Square size={11} fill="currentColor" />;
  if (mode === 'auto-play') return <ChevronsRight size={15} />;
  return <ChevronRight size={15} />;
}

/** Fila de fichas del setlist con la flecha de transición entre cada pareja de canciones. */
export const SetlistStrip: React.FC<SetlistStripProps> = ({
  songs,
  currentId,
  isPlaying,
  isMounting,
  mountingText,
  globalMode,
  isEditing,
  startOffsets,
  statusOf,
  canOptimize,
  onSelect,
  onPlay,
  onMount,
  onMove,
  onRemove,
  onOptimize,
  onReorder,
  onDropLibrarySong,
  onAddSong,
  onSetTransition,
  outputLevelSettings,
}) => {
  const [dragOverIdx, setDragOverIdx] = useState<number | null>(null);

  // Sonoridad de cada canción frente a la mediana del setlist. Cuando la Ventana de salida está activa,
  // se evalúa con el nivel ya ajustado para no mostrar alertas contradictorias («Más suave» + «Auto +6 dB»).
  const effectiveSongs = useMemo(
    () =>
      outputLevelSettings?.enabled
        ? songs.map((s) => ({ ...s, masterGain: effectiveMasterGain(s, outputLevelSettings) }))
        : songs,
    [songs, outputLevelSettings]
  );
  const loudnessReference = useMemo(() => setlistReferenceLufs(effectiveSongs), [effectiveSongs]);
  const loudnessOf = (idx: number) => describeLoudness(effectiveSongs[idx], loudnessReference);

  return (
    <div className="lt-strip-row" role="group" aria-label="Canciones del setlist">
      {songs.map((song, idx) => {
        const isCurrent = currentId === song.id;
        const isPlayingThis = isCurrent && isPlaying;
        const status = statusOf(song);
        const mode = resolveTransition(song, globalMode);
        const hasOwnTransition = Boolean(song.transitionToNext);
        const padOnly = isPadOnlySong(song);
        const durSec = songDuration(song);
        const loudness = loudnessOf(idx);
        const levelAdj =
          outputLevelSettings?.enabled && !padOnly
            ? computeSongLevelAdjustment(song, outputLevelSettings)
            : null;

        return (
          <React.Fragment key={song.id}>
            <div
              className="lt-tile"
              data-current={isCurrent || undefined}
              data-dragging={dragOverIdx === idx || undefined}
              draggable
              onDragStart={(e) => {
                e.dataTransfer.setData('application/x-omnitracks-setlist-index', String(idx));
                e.dataTransfer.setData('application/x-omnitracks-song-id', song.id);
              }}
              onDragEnd={() => setDragOverIdx(null)}
              onDragOver={(e) => {
                e.preventDefault();
                setDragOverIdx(idx);
              }}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node)) {
                  setDragOverIdx(null);
                }
              }}
              onDrop={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setDragOverIdx(null);
                const from = e.dataTransfer.getData('application/x-omnitracks-setlist-index');
                const droppedId = e.dataTransfer.getData('application/x-omnitracks-song-id');
                if (from !== '') {
                  const fromIdx = Number(from);
                  if (!Number.isNaN(fromIdx) && fromIdx !== idx) onReorder(fromIdx, idx);
                } else if (droppedId) {
                  onDropLibrarySong(droppedId);
                }
              }}
              onClick={() => {
                if (!isCurrent) onSelect(song);
              }}
              title={
                padOnly
                  ? `${song.title} · Pad + Click`
                  : `${song.title}${status.title ? ' · ' + status.title : ''}\nEmpieza en ${formatMmSs(startOffsets[idx] ?? 0)}`
              }
            >
              <div className="lt-tile-top">
                <span className="lt-tile-num">
                  <GripHorizontal className="w-3.5 h-3.5 cursor-grab" aria-hidden="true" />
                  {idx + 1}
                </span>
                <span className="lt-tile-dur">{padOnly ? 'Pad' : formatMmSs(durSec)}</span>
              </div>
              {outputLevelSettings?.enabled ? (
                levelAdj && levelAdj.status !== 'off' && levelAdj.status !== 'ok' && (
                  <div
                    className={`mt-0.5 text-xs font-mono tabular-nums ${
                      levelAdj.status === 'cut' || levelAdj.status === 'limited'
                        ? 'text-[var(--lt-solo)]'
                        : levelAdj.status === 'boost'
                          ? 'text-[var(--lt-accent)]'
                          : 'text-[var(--lt-mut)]'
                    }`}
                    title={levelAdj.summary}
                  >
                    {levelAdj.label}
                  </div>
                )
              ) : (
                loudness && !(loudness.delta === null && loudness.text.startsWith('Volumen ')) && (
                  <div className="lt-tile-loud" data-tone={loudness.tone} title={loudness.title}>
                    <span>{loudness.text}</span>
                    {loudness.delta && <em>{loudness.delta}</em>}
                  </div>
                )
              )}

              {padOnly ? (
                <div className="lt-tile-pad-wave" aria-hidden="true">
                  <span className="lt-tile-pad-badge">
                    <Disc3 size={13} />
                    <span>Pad + Click</span>
                  </span>
                </div>
              ) : (
                <TileWave song={song} active={isCurrent} />
              )}

              <strong className="lt-tile-title">{song.title}</strong>

              <div className="lt-tile-meta">
                <span>
                  {padOnly ? noteIndexToLabel(parseKeyToNoteIndex(song.keySignature)) : song.keySignature}
                  {song.pitchSemitones !== 0 && (
                    <em title="Transpuesta respecto al original">
                      {song.pitchSemitones > 0 ? '+' : ''}
                      {song.pitchSemitones}
                    </em>
                  )}{' '}
                  · {song.bpm}
                  {padOnly && song.clickSubdivision > 1 ? ` ${subdivisionBadge(song.clickSubdivision)}` : ''}
                </span>
                <span className="lt-tile-status" data-tone={status.tone} title={status.title}>
                  {status.text}
                </span>
              </div>

              <div className="lt-tile-actions">
                <button
                  type="button"
                  disabled={Boolean(isCurrent && isMounting)}
                  onClick={(e) => {
                    e.stopPropagation();
                    onPlay(song);
                  }}
                  className="lt-control lt-tile-btn"
                  aria-label={isPlayingThis ? 'Pausar canción' : 'Reproducir canción'}
                  title={
                    isCurrent && isMounting
                      ? mountingText || 'Cargando pistas...'
                      : isPlayingThis
                      ? 'Pausar canción'
                      : isCurrent
                      ? 'Reproducir desde la posición actual'
                      : 'Montar en consola y reproducir'
                  }
                >
                  {isPlayingThis ? <Pause className="w-3 h-3 fill-current" /> : <Play className="w-3 h-3 fill-current" />}
                </button>
                <button
                  type="button"
                  onClick={(e) => e.stopPropagation()}
                  popoverTarget={`tile-menu-${idx}`}
                  aria-label={`Acciones de ${song.title}`}
                  className="lt-control lt-tile-btn"
                >
                  <MoreHorizontal className="w-3.5 h-3.5" />
                </button>
              </div>

              {isEditing && (
                <button
                  type="button"
                  className="lt-tile-remove"
                  aria-label={`Quitar ${song.title} del setlist`}
                  title="Quitar del setlist"
                  onClick={(e) => {
                    e.stopPropagation();
                    onRemove(song.id);
                  }}
                >
                  <CircleMinus size={20} />
                </button>
              )}

              <PopoverMenu id={`tile-menu-${idx}`} label={`Acciones de ${song.title}`} onClick={(e) => e.stopPropagation()}>
                <MenuItem label="Montar en consola (00:00)" icon={Play} onSelect={() => onMount(song)} />
                {canOptimize(song) && <MenuItem label="Generar caché" icon={Zap} onSelect={() => onOptimize(song)} />}
                <MenuItem label="Mover antes" icon={ChevronLeft} disabled={idx === 0} onSelect={() => onMove(song.id, 'up')} />
                <MenuItem label="Mover después" icon={ChevronRight} disabled={idx === songs.length - 1} onSelect={() => onMove(song.id, 'down')} />
                <MenuSeparator />
                <MenuItem label="Quitar del setlist" icon={Trash2} danger onSelect={() => onRemove(song.id)} />
              </PopoverMenu>
            </div>

            {idx < songs.length - 1 && (
              <div className="lt-link">
                <button
                  type="button"
                  popoverTarget={`transition-${idx}`}
                  className="lt-link-btn"
                  data-own={hasOwnTransition || undefined}
                  aria-label={`Al terminar ${song.title}: ${TRANSITION_LABELS[mode]}`}
                  title={`Al terminar «${song.title}»: ${TRANSITION_LABELS[mode]}${hasOwnTransition ? '' : ' (ajuste general)'}`}
                >
                  <TransitionIcon mode={mode} />
                </button>
                <PopoverMenu id={`transition-${idx}`} label={`Al terminar ${song.title}`}>
                  <MenuLabel>Al terminar «{song.title}»</MenuLabel>
                  {TRANSITION_OPTIONS.map((opt) => (
                    <MenuItem
                      key={opt}
                      label={TRANSITION_LABELS[opt]}
                      checked={song.transitionToNext === opt}
                      onSelect={() => onSetTransition(song.id, opt)}
                    />
                  ))}
                  <MenuSeparator />
                  <MenuItem
                    label={`Ajuste general (${TRANSITION_LABELS[globalMode]})`}
                    checked={!hasOwnTransition}
                    onSelect={() => onSetTransition(song.id, undefined)}
                  />
                </PopoverMenu>
              </div>
            )}
          </React.Fragment>
        );
      })}

      <button type="button" className="lt-tile lt-tile-add" onClick={onAddSong}>
        <Plus size={22} aria-hidden="true" />
        <span>Añadir canción</span>
      </button>
    </div>
  );
};

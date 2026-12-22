import React, { useEffect, useMemo, useState } from 'react';
import { ArrowUpRight, Check, ChevronDown, ChevronRight, Gauge, RefreshCw, ShieldCheck, Undo2 } from 'lucide-react';
import type { SongProject } from '../../types/project';
import { isPadOnlySong } from '../../utils/padSong';
import {
  CEILING_DB_OPTIONS,
  FLOOR_DB_OPTIONS,
  MAX_BOOST_DB_OPTIONS,
  OUTPUT_LEVEL_PRESETS,
  computeSongLevelAdjustment,
  formatPlainDb,
  linearToDb,
  matchOutputLevelPreset,
  sanitizeOutputLevelSettings,
  suggestMixLift,
  type OutputLevelPreset,
  type OutputLevelSettings,
} from '../../utils/outputLevelPolicy';
import { Dialog, DialogBody, DialogFooter, DialogHeader } from '../ui/Dialog';

interface OutputLevelDialogProps {
  onClose: () => void;
  settings: OutputLevelSettings;
  setlistQueue: SongProject[];
  onChange: (next: OutputLevelSettings) => void;
  isRecalculating?: boolean;
  onRecalculate?: () => void;
  onBoostSongMix?: (songId: string, liftDb: number) => void;
  onUndoBoostSongMix?: (songId: string) => void;
  undoLiftBySongId?: Record<string, number>;
  playingSongId?: string | null;
}

/**
 * Diálogo sencillo para emparejar el volumen de salida del Setlist y En vivo.
 * Pensado para cualquier operador: 3 presets claros (Suave / Normal / Fuerte),
 * ajuste fino opcional en dB (cerrado por defecto) y vista previa en español cotidiano.
 */
export const OutputLevelDialog: React.FC<OutputLevelDialogProps> = ({
  onClose,
  settings,
  setlistQueue,
  onChange,
  isRecalculating = false,
  onRecalculate,
  onBoostSongMix,
  onUndoBoostSongMix,
  undoLiftBySongId,
  playingSongId = null,
}) => {
  const activePreset = matchOutputLevelPreset(settings);
  const [showAdvanced, setShowAdvanced] = useState(activePreset === 'custom');
  const [confirmLiftSongId, setConfirmLiftSongId] = useState<string | null>(null);

  // Al abrir el diálogo, refresca la medida de cualquier canción cuya mezcla haya cambiado.
  useEffect(() => {
    onRecalculate?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const rows = useMemo(
    () =>
      setlistQueue.map((song) => {
        const padOnly = isPadOnlySong(song);
        return {
          song,
          padOnly,
          adj: computeSongLevelAdjustment(song, settings),
          mixLift: padOnly ? null : suggestMixLift(song, settings),
        };
      }),
    [setlistQueue, settings]
  );

  const patch = (partial: Partial<OutputLevelSettings>) => {
    onChange(sanitizeOutputLevelSettings({ ...settings, ...partial }));
  };

  const applyPreset = (preset: OutputLevelPreset) => {
    onChange(
      sanitizeOutputLevelSettings({
        ...settings,
        enabled: true,
        floorDb: preset.floorDb,
        ceilingDb: preset.ceilingDb,
        maxBoostDb: preset.maxBoostDb,
      })
    );
  };

  return (
    <Dialog label="Emparejar volumen del Setlist" onClose={onClose} size="md" dismissOnBackdrop>
      <DialogHeader
        title="Emparejar volumen del Setlist"
        description="Mantiene todas las canciones al mismo volumen objetivo (por canción y suavemente en vivo si mueves pistas). No cambia click, guía ni auriculares."
        icon={Gauge}
        onClose={onClose}
      />
      <DialogBody>
        {/* Interruptor principal */}
        <div
          className="lt-choice"
          data-selected={settings.enabled || undefined}
          onClick={() => patch({ enabled: !settings.enabled })}
          role="switch"
          aria-checked={settings.enabled}
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === ' ' || e.key === 'Enter') {
              e.preventDefault();
              patch({ enabled: !settings.enabled });
            }
          }}
        >
          <div className="min-w-0">
            <div className="text-sm font-medium text-[var(--lt-text)]">
              {settings.enabled ? 'Activado' : 'Activar emparejado automático'}
            </div>
            <p className="text-xs text-[var(--lt-mut)]">
              {settings.enabled
                ? 'Se nivela por canción y se acompaña suavemente en vivo al mover pistas (el fader Main queda libre para fundidos).'
                : 'Apagado: cada canción suena a su volumen original.'}
            </p>
          </div>
          <span
            aria-hidden="true"
            className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors ${
              settings.enabled
                ? 'border-[var(--lt-accent)] bg-[var(--lt-accent)]'
                : 'border-[var(--lt-line)] bg-[var(--lt-strip)]'
            }`}
          >
            <span
              className={`block h-4 w-4 rounded-full shadow transition-transform ${
                settings.enabled ? 'translate-x-5.5 bg-[#0b2b27]' : 'translate-x-0.5 bg-[var(--lt-mut)]'
              }`}
            />
          </span>
        </div>

        {/* 3 opciones claras para cualquier persona */}
        <div className={settings.enabled ? '' : 'opacity-60'}>
          <div className="mb-1.5 flex items-baseline justify-between gap-2">
            <span className="text-xs font-medium text-[var(--lt-text)]">Elige qué tan fuerte quieres la salida</span>
            {activePreset === 'custom' && (
              <span className="text-xs text-[var(--lt-solo)]">Personalizado</span>
            )}
          </div>
          <div className="grid grid-cols-3 gap-2">
            {OUTPUT_LEVEL_PRESETS.map((preset) => {
              const selected = settings.enabled && activePreset === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  aria-pressed={selected}
                  data-selected={selected || undefined}
                  onClick={() => applyPreset(preset)}
                  className="lt-choice flex-col items-start gap-1 text-left"
                >
                  <span className="flex w-full items-center justify-between gap-1 text-sm font-semibold text-[var(--lt-text)]">
                    <span>{preset.label}</span>
                    {selected && <Check size={14} className="shrink-0 text-[var(--lt-accent)]" aria-hidden="true" />}
                  </span>
                  <span className="text-xs leading-snug text-[var(--lt-mut)]">{preset.hint}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Vista previa en lenguaje humano */}
        <div className="space-y-2 rounded-lg border border-[var(--lt-line)] bg-[var(--lt-track)] p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-[var(--lt-text)]">
              Qué pasará con tu Setlist ({rows.length})
            </span>
            <div className="flex items-center gap-2.5">
              {onRecalculate && (
                <button
                  type="button"
                  onClick={onRecalculate}
                  disabled={isRecalculating}
                  className="inline-flex items-center gap-1 text-xs font-medium text-[var(--lt-accent)] hover:underline disabled:opacity-60 cursor-pointer"
                  title="Volver a medir el volumen usando tus faders y mutes actuales"
                >
                  <RefreshCw size={12} className={isRecalculating ? 'animate-spin' : ''} aria-hidden="true" />
                  <span>{isRecalculating ? 'Calculando…' : 'Recalcular'}</span>
                </button>
              )}
              <span className="inline-flex items-center gap-1 text-xs text-[var(--lt-mut)]">
                <ShieldCheck size={12} aria-hidden="true" /> Click, Guía y Monitor intactos
              </span>
            </div>
          </div>
          {rows.length === 0 ? (
            <p className="text-xs text-[var(--lt-mut)]">Añade canciones al Setlist para ver cómo quedará cada una.</p>
          ) : (
            <div className="max-h-52 space-y-1.5 overflow-y-auto pr-1">
              {rows.map(({ song, padOnly, adj, mixLift }) => {
                const isSongPlaying = playingSongId === song.id;
                const manualMasterDb =
                  typeof song.masterGain === 'number' && Number.isFinite(song.masterGain) && song.masterGain > 0
                    ? linearToDb(song.masterGain)
                    : 0;
                const masterMoved = !padOnly && Math.abs(manualMasterDb) >= 0.5;
                const rangeText =
                  !padOnly && adj.measuredDb !== null && adj.resultDb !== null
                    ? `de ${formatPlainDb(adj.measuredDb)} → queda en ${formatPlainDb(adj.resultDb)}${
                        masterMoved ? ` · Main en ${formatPlainDb(manualMasterDb, { signed: true })}` : ''
                      }`
                    : masterMoved
                      ? `Main en ${formatPlainDb(manualMasterDb, { signed: true })}`
                      : null;
                const shortfall =
                  !padOnly && adj.limitedByMaxBoost && adj.resultDb !== null
                    ? Math.max(0, settings.floorDb - adj.resultDb)
                    : 0;
                const note = padOnly
                  ? 'Solo se protege del máximo'
                  : mixLift
                    ? 'Sus faders están bajos; súbelos para evitar saltos al desmutear'
                    : adj.status === 'boost' && adj.limitedByMaxBoost && shortfall >= 0.1
                      ? `Tope en ${formatPlainDb(settings.maxBoostDb, { signed: true, decimals: 0 })} · faltan ${formatPlainDb(shortfall, { signed: true })} para llegar al piso`
                      : adj.status === 'boost' && adj.limitedByCeiling
                        ? 'Se ajusta al máximo seguro sin distorsionar'
                        : adj.status === 'boost' && adj.autoGainDb > 12
                          ? 'Subida alta: puede notarse ruido de fondo de las grabaciones'
                          : adj.status === 'limited'
                            ? 'Cerca del límite para no distorsionar'
                            : adj.status === 'cut'
                              ? 'Se baja para proteger tu consola'
                              : null;
                const noteIsWarn =
                  !padOnly &&
                  (Boolean(mixLift) ||
                    (adj.status === 'boost' && (adj.autoGainDb > 12 || adj.limitedByMaxBoost)) ||
                    adj.status === 'cut' ||
                    adj.status === 'limited');
                return (
                  <div
                    key={song.id}
                    title={adj.summary}
                    className="flex flex-col gap-1 rounded-md border border-[var(--lt-line)] bg-[var(--lt-bg)]/50 px-3 py-2 text-xs"
                  >
                    <div className="flex items-center justify-between gap-3">
                      <span className="truncate font-medium text-[var(--lt-text)]">{song.title}</span>
                      <span
                        className={`shrink-0 font-semibold tabular-nums ${
                          padOnly || adj.status === 'unmeasured' || adj.status === 'off'
                            ? 'text-[var(--lt-mut)]'
                            : adj.status === 'boost'
                              ? 'text-[var(--lt-accent)]'
                              : adj.status === 'cut' || adj.status === 'limited'
                                ? 'text-[var(--lt-solo)]'
                                : 'text-[var(--lt-text)]'
                        }`}
                      >
                        {padOnly ? 'Pad · protegido' : adj.label}
                      </span>
                    </div>
                    {(rangeText || note) && (
                      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 text-xs">
                        {rangeText ? (
                          <span className="font-mono tabular-nums text-[var(--lt-mut)]">{rangeText}</span>
                        ) : (
                          <span />
                        )}
                        {note && (
                          <span className={noteIsWarn ? 'text-[var(--lt-solo)]' : 'text-[var(--lt-mut)]'}>
                            {note}
                          </span>
                        )}
                      </div>
                    )}
                    {((mixLift && onBoostSongMix) || (undoLiftBySongId?.[song.id] !== undefined && onUndoBoostSongMix)) && (
                      <div className="space-y-1.5 pt-0.5">
                        <div className="flex flex-wrap items-center justify-end gap-1.5">
                          {undoLiftBySongId?.[song.id] !== undefined && onUndoBoostSongMix && (
                            <button
                              type="button"
                              disabled={isSongPlaying}
                              onClick={() => {
                                setConfirmLiftSongId(null);
                                onUndoBoostSongMix(song.id);
                              }}
                              className="inline-flex items-center gap-1 rounded-md border border-[var(--lt-line)] bg-[var(--lt-strip)] px-2 py-1 text-xs font-medium text-[var(--lt-text)] hover:border-[var(--lt-accent)]/50 disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer"
                              title={
                                isSongPlaying
                                  ? 'Pausa la canción antes de deshacer'
                                  : 'Devolver los faders exactamente a como estaban antes de subir la mezcla'
                              }
                            >
                              <Undo2 size={13} aria-hidden="true" />
                              <span>Deshacer ({formatPlainDb(undoLiftBySongId[song.id], { signed: true })})</span>
                            </button>
                          )}
                          {mixLift && onBoostSongMix && confirmLiftSongId !== song.id && (
                            <button
                              type="button"
                              disabled={isSongPlaying}
                              onClick={() => setConfirmLiftSongId(song.id)}
                              className="inline-flex items-center gap-1 rounded-md border border-[var(--lt-accent)]/50 bg-[var(--lt-accent)]/10 px-2 py-1 text-xs font-medium text-[var(--lt-accent)] hover:bg-[var(--lt-accent)]/20 disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer"
                              title={
                                isSongPlaying
                                  ? 'Pausa la canción antes de subir los faders'
                                  : 'Ver cómo quedarán los faders antes de subirlos por igual hasta −6,0 dB'
                              }
                            >
                              <ArrowUpRight size={13} aria-hidden="true" />
                              <span>
                                {isSongPlaying
                                  ? 'Pausa para subir mezcla'
                                  : `Sugerir subida ${formatPlainDb(mixLift.liftDb, { signed: true })}`}
                              </span>
                            </button>
                          )}
                        </div>
                        {mixLift && onBoostSongMix && confirmLiftSongId === song.id && (
                          <div className="space-y-1.5 rounded-md border border-[var(--lt-accent)]/40 bg-[var(--lt-strip)] p-2.5 text-xs">
                            <p className="text-[var(--lt-mut)]">
                              Todas las pistas activas suben exactamente{' '}
                              <strong className="text-[var(--lt-text)]">
                                {formatPlainDb(mixLift.liftDb, { signed: true })}
                              </strong>{' '}
                              (la más fuerte queda en {formatPlainDb(mixLift.targetPeakDb)}). Click, Guía, Int. y mute no se tocan.
                            </p>
                            <div className="max-h-32 space-y-0.5 overflow-y-auto pr-1">
                              {mixLift.preview.map((row) => (
                                <div key={row.trackId} className="flex items-center justify-between gap-2 font-mono tabular-nums">
                                  <span className="truncate font-sans text-[var(--lt-text)]">{row.name}</span>
                                  <span className="shrink-0 text-[var(--lt-mut)]">
                                    {formatPlainDb(row.beforeDb)} →{' '}
                                    <strong className="text-[var(--lt-accent)]">{formatPlainDb(row.afterDb)}</strong>
                                  </span>
                                </div>
                              ))}
                            </div>
                            <div className="flex items-center justify-end gap-1.5 pt-1">
                              <button
                                type="button"
                                onClick={() => setConfirmLiftSongId(null)}
                                className="lt-control text-xs"
                              >
                                Cancelar
                              </button>
                              <button
                                type="button"
                                disabled={isSongPlaying}
                                onClick={() => {
                                  setConfirmLiftSongId(null);
                                  onBoostSongMix(song.id, mixLift.liftDb);
                                }}
                                className="lt-control lt-btn-primary text-xs"
                              >
                                Aplicar ({formatPlainDb(mixLift.liftDb, { signed: true })})
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Ajuste fino opcional en dB (cerrado por defecto) */}
        <div className="border-t border-[var(--lt-line)] pt-2.5">
          <button
            type="button"
            onClick={() => setShowAdvanced((v) => !v)}
            aria-expanded={showAdvanced}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--lt-mut)] hover:text-[var(--lt-text)] cursor-pointer"
          >
            {showAdvanced ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            <span>Ajuste fino (dB)</span>
          </button>

          {showAdvanced && (
            <div className="mt-3 space-y-3">
              <p className="text-xs text-[var(--lt-mut)]">
                En audio digital, <strong className="text-[var(--lt-text)]">0 dB</strong> es el máximo antes de distorsionar (no hay más arriba). Por eso el volumen normal suele estar entre −16 y −14 dB.
              </p>
              <div>
                <div className="mb-1.5 flex items-baseline justify-between gap-2">
                  <span className="text-xs font-medium text-[var(--lt-text)]">Volumen objetivo</span>
                  <span className="text-xs font-mono text-[var(--lt-mut)]">{formatPlainDb(settings.floorDb, { decimals: 0 })}</span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {FLOOR_DB_OPTIONS.map((db) => (
                    <button
                      key={db}
                      type="button"
                      aria-pressed={Math.round(settings.floorDb) === db}
                      onClick={() => patch({ floorDb: db })}
                      className="lt-control font-mono"
                    >
                      {formatPlainDb(db, { decimals: 0 })}
                    </button>
                  ))}
                </div>
                <p className="mt-1 text-xs text-[var(--lt-mut)]">
                  Más cerca de 0 dB = sube más las canciones suaves.
                </p>
              </div>

              <div>
                <div className="mb-1.5 flex items-baseline justify-between gap-2">
                  <span className="text-xs font-medium text-[var(--lt-text)]">Techo (máximo permitido)</span>
                  <span className="text-xs font-mono text-[var(--lt-mut)]">{formatPlainDb(settings.ceilingDb, { decimals: 0 })}</span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {CEILING_DB_OPTIONS.map((db) => (
                    <button
                      key={db}
                      type="button"
                      aria-pressed={Math.round(settings.ceilingDb) === db}
                      onClick={() => patch({ ceilingDb: db })}
                      className="lt-control font-mono"
                    >
                      {formatPlainDb(db, { decimals: 0 })}
                    </button>
                  ))}
                </div>
                <p className="mt-1 text-xs text-[var(--lt-mut)]">
                  Ninguna salida de música pasará de este límite.
                </p>
              </div>

              <div>
                <div className="mb-1.5 flex items-baseline justify-between gap-2">
                  <span className="text-xs font-medium text-[var(--lt-text)]">Subida automática máxima</span>
                  <span className="text-xs font-mono text-[var(--lt-mut)]">
                    {formatPlainDb(settings.maxBoostDb, { signed: true, decimals: 0 })}
                  </span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {MAX_BOOST_DB_OPTIONS.map((db) => (
                    <button
                      key={db}
                      type="button"
                      aria-pressed={Math.round(settings.maxBoostDb) === db}
                      onClick={() => patch({ maxBoostDb: db })}
                      className="lt-control font-mono"
                    >
                      {formatPlainDb(db, { signed: true, decimals: 0 })}
                    </button>
                  ))}
                </div>
                <p className="mt-1 text-xs text-[var(--lt-mut)]">
                  Por defecto permite hasta +36 dB para levantar pistas muy bajitas (siempre protegidas por el techo). Bájalo si no quieres oír ruido de fondo.
                </p>
              </div>
            </div>
          )}
        </div>
      </DialogBody>
      <DialogFooter>
        <button type="button" className="lt-control lt-btn-primary" onClick={onClose} data-autofocus>
          Listo
        </button>
      </DialogFooter>
    </Dialog>
  );
};

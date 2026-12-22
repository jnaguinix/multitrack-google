import React, { useMemo } from 'react';
import { Gauge, ShieldCheck } from 'lucide-react';
import type { SongProject } from '../../types/project';
import { isPadOnlySong } from '../../utils/padSong';
import {
  CEILING_DB_OPTIONS,
  FLOOR_DB_OPTIONS,
  MAX_BOOST_DB_OPTIONS,
  computeSongLevelAdjustment,
  formatPlainDb,
  sanitizeOutputLevelSettings,
  type OutputLevelSettings,
} from '../../utils/outputLevelPolicy';
import { Dialog, DialogBody, DialogFooter, DialogHeader } from '../ui/Dialog';

interface OutputLevelDialogProps {
  onClose: () => void;
  settings: OutputLevelSettings;
  setlistQueue: SongProject[];
  onChange: (next: OutputLevelSettings) => void;
}

/**
 * Diálogo compacto para configurar la «Ventana de salida» (piso y techo en dB)
 * del Setlist y En vivo. Lenguaje 100 % no técnico: solo volumen, piso, techo y dB.
 */
export const OutputLevelDialog: React.FC<OutputLevelDialogProps> = ({
  onClose,
  settings,
  setlistQueue,
  onChange,
}) => {
  const rows = useMemo(
    () =>
      setlistQueue.map((song) => ({
        song,
        padOnly: isPadOnlySong(song),
        adj: computeSongLevelAdjustment(song, settings),
      })),
    [setlistQueue, settings]
  );

  const patch = (partial: Partial<OutputLevelSettings>) => {
    onChange(sanitizeOutputLevelSettings({ ...settings, ...partial }));
  };

  return (
    <Dialog label="Nivel de salida del Setlist" onClose={onClose} size="md" dismissOnBackdrop>
      <DialogHeader
        title="Nivel de salida del Setlist"
        description="Mantiene todas las canciones dentro del mismo rango de volumen en tu consola, sin afectar click, guía ni auriculares."
        icon={Gauge}
        onClose={onClose}
      />
      <DialogBody>
        <div className="space-y-4">
          {/* Interruptor principal */}
          <div className="flex items-center justify-between gap-3 rounded-lg border border-studio-line bg-neutral-950/60 px-3.5 py-2.5">
            <div className="min-w-0">
              <div className="flex items-center gap-2 text-sm font-medium text-neutral-100">
                <Gauge size={15} className={settings.enabled ? 'text-emerald-400' : 'text-neutral-500'} />
                <span>Activar piso y techo automático</span>
              </div>
              <p className="mt-0.5 text-xs text-neutral-400">
                Ajuste fijo por canción (0 % CPU extra) + protección suave en tiempo real para la música.
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={settings.enabled}
              onClick={() => patch({ enabled: !settings.enabled })}
              className={`relative h-6 w-11 shrink-0 rounded-full border transition-colors ${
                settings.enabled
                  ? 'border-emerald-500/70 bg-emerald-600'
                  : 'border-neutral-700 bg-neutral-800'
              }`}
            >
              <span
                className={`block h-4.5 w-4.5 rounded-full bg-white shadow transition-transform ${
                  settings.enabled ? 'translate-x-5' : 'translate-x-0.5'
                }`}
              />
            </button>
          </div>

          {/* Controles de piso, techo y subida máxima */}
          <div className={`space-y-3 transition-opacity ${settings.enabled ? 'opacity-100' : 'opacity-60'}`}>
            <div>
              <div className="mb-1.5 flex items-baseline justify-between gap-2">
                <span className="text-xs font-medium text-neutral-200">Piso (volumen mínimo)</span>
                <span className="text-xs font-mono text-neutral-400">{formatPlainDb(settings.floorDb, { decimals: 0 })}</span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {FLOOR_DB_OPTIONS.map((db) => {
                  const active = Math.round(settings.floorDb) === db;
                  return (
                    <button
                      key={db}
                      type="button"
                      onClick={() => patch({ floorDb: db })}
                      className={`lt-control px-2.5 py-1 text-xs font-mono ${
                        active ? 'border-emerald-500/70 bg-emerald-500/15 text-emerald-200' : ''
                      }`}
                    >
                      {formatPlainDb(db, { decimals: 0 })}
                    </button>
                  );
                })}
              </div>
              <p className="mt-1 text-xs text-neutral-500">
                Si una canción suena más baja que esto, se sube automáticamente (sin distorsionar).
              </p>
            </div>

            <div>
              <div className="mb-1.5 flex items-baseline justify-between gap-2">
                <span className="text-xs font-medium text-neutral-200">Techo (máximo permitido)</span>
                <span className="text-xs font-mono text-neutral-400">{formatPlainDb(settings.ceilingDb, { decimals: 0 })}</span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {CEILING_DB_OPTIONS.map((db) => {
                  const active = Math.round(settings.ceilingDb) === db;
                  return (
                    <button
                      key={db}
                      type="button"
                      onClick={() => patch({ ceilingDb: db })}
                      className={`lt-control px-2.5 py-1 text-xs font-mono ${
                        active ? 'border-amber-500/70 bg-amber-500/15 text-amber-200' : ''
                      }`}
                    >
                      {formatPlainDb(db, { decimals: 0 })}
                    </button>
                  );
                })}
              </div>
              <p className="mt-1 text-xs text-neutral-500">
                Ninguna salida de música pasará de aquí, aunque actives más pistas en vivo.
              </p>
            </div>

            <div>
              <div className="mb-1.5 flex items-baseline justify-between gap-2">
                <span className="text-xs font-medium text-neutral-200">Subida automática máxima</span>
                <span className="text-xs font-mono text-neutral-400">
                  {formatPlainDb(settings.maxBoostDb, { signed: true, decimals: 0 })}
                </span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {MAX_BOOST_DB_OPTIONS.map((db) => {
                  const active = Math.round(settings.maxBoostDb) === db;
                  return (
                    <button
                      key={db}
                      type="button"
                      onClick={() => patch({ maxBoostDb: db })}
                      className={`lt-control px-2.5 py-1 text-xs font-mono ${
                        active ? 'border-sky-500/70 bg-sky-500/15 text-sky-200' : ''
                      }`}
                    >
                      {formatPlainDb(db, { signed: true, decimals: 0 })}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Vista previa del Setlist actual */}
          <div className="rounded-lg border border-studio-line bg-neutral-950/40 p-3">
            <div className="mb-2 flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-neutral-300">
                Vista previa del Setlist ({rows.length})
              </span>
              <span className="inline-flex items-center gap-1 text-xs text-neutral-500">
                <ShieldCheck size={12} /> Click, Guía y Monitor intactos
              </span>
            </div>
            {rows.length === 0 ? (
              <p className="text-xs text-neutral-500">Añade canciones al Setlist para ver el ajuste de cada una.</p>
            ) : (
              <div className="max-h-48 space-y-1 overflow-y-auto pr-1">
                {rows.map(({ song, padOnly, adj }) => (
                  <div
                    key={song.id}
                    title={adj.summary}
                    className="flex items-center justify-between gap-2 rounded-md border border-studio-line/60 bg-neutral-900/50 px-2.5 py-1.5 text-xs"
                  >
                    <span className="min-w-0 flex-1 truncate text-neutral-200">{song.title}</span>
                    {padOnly ? (
                      <span className="shrink-0 font-mono text-neutral-500">Pad · solo techo</span>
                    ) : adj.measuredDb === null ? (
                      <span className="shrink-0 font-mono text-neutral-500">Sin medir · solo techo</span>
                    ) : (
                      <span className="flex shrink-0 items-center gap-2 font-mono tabular-nums">
                        <span className="text-neutral-500">{formatPlainDb(adj.measuredDb)}</span>
                        <span className="text-neutral-600">→</span>
                        <span
                          className={
                            adj.status === 'boost'
                              ? 'text-emerald-300'
                              : adj.status === 'cut'
                                ? 'text-amber-300'
                                : adj.status === 'limited'
                                  ? 'text-amber-200'
                                  : 'text-neutral-300'
                          }
                        >
                          {adj.label}
                        </span>
                      </span>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </DialogBody>
      <DialogFooter>
        <button type="button" className="lt-btn-primary" onClick={onClose} data-autofocus>
          Listo
        </button>
      </DialogFooter>
    </Dialog>
  );
};

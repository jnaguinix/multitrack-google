import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Activity, AlertTriangle, Play, RefreshCw, Sliders, Volume2 } from 'lucide-react';
import type { SongProject, TransportState } from '../types/project';
import type { OutputLevelSettings } from '../utils/outputLevelPolicy';
import { useLiveMeters } from '../audio/liveMeters';
import { logAsyncError } from '../utils/asyncErrors';
import {
  dbToMeterPercent,
  formatDbReadout,
  linearToDb,
  sourcesForOutputBlock,
} from '../utils/outputMonitor';
import {
  categoryMeta,
  formatBlockLabel,
  isCueCategory,
  type OutputBlock,
  type RoutingInfo,
} from '../../desktop/frontend/routingModel';

type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

interface AudioConfigDto {
  host: string;
  deviceName: string | null;
  sampleRate: number | null;
  bufferSize: number | null;
}

interface AudioStatsDto {
  underruns: number;
  callbacks: number;
  maxCallbackDurationUs: number;
  limitedSamples?: number;
  latencyMs?: number;
}

interface OutputsMonitorViewProps {
  project: SongProject | null;
  transport: TransportState;
  onOpenAudioSettings?: () => void;
  outputLevelSettings?: OutputLevelSettings;
}

const DB_TICKS = [-48, -24, -12, -6, 0] as const;

const ChannelMeterBar: React.FC<{
  label: string;
  linear: number;
  clipped: boolean;
  ceilingDb?: number | null;
}> = ({ label, linear, clipped, ceilingDb }) => {
  const db = linearToDb(linear);
  const pct = dbToMeterPercent(db);
  const ceilingPct = typeof ceilingDb === 'number' && Number.isFinite(ceilingDb) ? dbToMeterPercent(ceilingDb) : null;
  const hot = db >= -6;
  const peakClip = clipped || linear >= 1.0;

  return (
    <div className="flex items-center gap-2.5">
      <span className="w-12 shrink-0 text-[11px] font-mono text-neutral-400">{label}</span>
      <div className="relative flex-1 h-3.5 rounded-md bg-neutral-950 border border-studio-line overflow-hidden">
        <div
          className="h-full transition-[width] duration-75 ease-out rounded-r-sm"
          style={{
            width: `${pct.toFixed(1)}%`,
            background: peakClip
              ? 'linear-gradient(90deg, #10b981 0%, #f59e0b 75%, #ef4444 100%)'
              : hot
                ? 'linear-gradient(90deg, #10b981 0%, #22c55e 60%, #f59e0b 100%)'
                : 'linear-gradient(90deg, #059669 0%, #34d399 100%)',
          }}
        />
        {/* Marcas de referencia -24, -12, -6 dB */}
        <span className="pointer-events-none absolute inset-y-0 left-[50%] w-px bg-white/10" />
        <span className="pointer-events-none absolute inset-y-0 left-[75%] w-px bg-white/15" />
        <span className="pointer-events-none absolute inset-y-0 left-[87.5%] w-px bg-amber-400/30" />
        {ceilingPct !== null && (
          <span
            className="pointer-events-none absolute inset-y-0 w-0.5 bg-amber-300/90 shadow-[0_0_6px_rgba(252,211,77,0.65)]"
            style={{ left: `${ceilingPct.toFixed(1)}%` }}
            title={`Techo de música: ${ceilingDb} dB`}
          />
        )}
      </div>
      <span
        className={`w-14 shrink-0 text-right text-[11px] font-mono tabular-nums ${
          peakClip ? 'text-red-400 font-semibold' : hot ? 'text-amber-300' : 'text-neutral-300'
        }`}
      >
        {formatDbReadout(linear)} dB
      </span>
      <span
        className={`w-10 shrink-0 text-center text-[10px] font-mono font-semibold rounded px-1 py-0.5 ${
          peakClip
            ? 'bg-red-500/25 text-red-300 border border-red-500/50'
            : 'bg-transparent text-transparent border border-transparent select-none'
        }`}
        aria-hidden={!peakClip}
      >
        CLIP
      </span>
    </div>
  );
};

/**
 * Componente hoja suscrito a `useLiveMeters`: solo los vúmetros se actualizan a 20 fps,
 * evitando re-renderizar las tarjetas o la página completa.
 */
const OutputBlockMeters = memo(function OutputBlockMeters({
  channels,
  isPlaying,
  ceilingDb,
}: {
  channels: number[];
  isPlaying: boolean;
  ceilingDb?: number | null;
}) {
  const meters = useLiveMeters(isPlaying);
  const outputs = meters.nativeBuses?.outputs ?? [];
  const clips = meters.nativeBuses?.outputClips ?? [];
  const isStereo = channels.length === 2;

  return (
    <div className="space-y-1.5">
      {channels.map((ch, idx) => (
        <ChannelMeterBar
          key={ch}
          label={isStereo ? (idx === 0 ? `Out ${ch + 1} L` : `Out ${ch + 1} R`) : `Out ${ch + 1}`}
          linear={outputs[ch] ?? 0}
          clipped={Boolean(clips[ch])}
          ceilingDb={ceilingDb}
        />
      ))}
      <div className="flex items-center gap-2.5 pt-0.5">
        <span className="w-12 shrink-0" />
        <div className="flex-1 flex justify-between text-[9px] font-mono text-neutral-600 select-none">
          {DB_TICKS.map((tick) => (
            <span key={tick}>{tick === 0 ? '0 dB' : tick}</span>
          ))}
        </div>
        <span className="w-14 shrink-0" />
        <span className="w-10 shrink-0" />
      </div>
    </div>
  );
});

export const OutputsMonitorView: React.FC<OutputsMonitorViewProps> = ({
  project,
  transport,
  onOpenAudioSettings,
  outputLevelSettings,
}) => {
  const invoke = (window as Window & { __TAURI__?: { core: { invoke: Invoke } } }).__TAURI__?.core.invoke;
  const [config, setConfig] = useState<AudioConfigDto | null>(null);
  const [routing, setRouting] = useState<RoutingInfo | null>(null);
  const [stats, setStats] = useState<AudioStatsDto | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [testingChannel, setTestingChannel] = useState<number | null>(null);
  const [testNotice, setTestNotice] = useState('');
  const testRunIdRef = useRef(0);

  const loadOutputsInfo = useCallback(async () => {
    if (!invoke) return;
    setLoading(true);
    setError('');
    try {
      const cfg = await invoke<AudioConfigDto>('audio_get_config');
      setConfig(cfg);
      const [rt, st] = await Promise.all([
        invoke<RoutingInfo>('audio_get_routing', { host: cfg.host, deviceName: cfg.deviceName }),
        invoke<AudioStatsDto>('audio_get_stats').catch((err) => {
          logAsyncError('leer estadísticas iniciales en Salidas')(err);
          return null;
        }),
      ]);
      setRouting(rt);
      if (st) setStats(st);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      logAsyncError('cargar el monitoreo de salidas')(err);
    } finally {
      setLoading(false);
    }
  }, [invoke]);

  useEffect(() => {
    void loadOutputsInfo();
    const onChanged = () => void loadOutputsInfo();
    window.addEventListener('omnitracks:audio-changed', onChanged);
    return () => window.removeEventListener('omnitracks:audio-changed', onChanged);
  }, [loadOutputsInfo]);

  // Refresco ligero solo de contadores de salud (1 s); nunca consulta `audio_get_playback_state`
  // para no interferir con el vaciado de picos del sondeo principal de NativeAudioEngine.
  useEffect(() => {
    if (!invoke) return;
    const id = window.setInterval(async () => {
      try {
        const st = await invoke<AudioStatsDto>('audio_get_stats');
        if (st) setStats(st);
      } catch (err) {
        logAsyncError('leer estadísticas en Salidas')(err);
      }
    }, 1000);
    return () => {
      window.clearInterval(id);
      testRunIdRef.current += 1;
    };
  }, [invoke]);

  const waitMs = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));

  const handleTestOutput = async (block: OutputBlock) => {
    if (!invoke || !routing || transport.isPlaying || block.channels.length === 0) return;
    const runId = ++testRunIdRef.current;
    const targetHost = routing.host || config?.host || 'WASAPI';
    const targetDevice = routing.deviceName ?? config?.deviceName ?? null;
    try {
      if (block.channels.length >= 2) {
        const [chL, chR] = block.channels;
        setTestingChannel(chL);
        setTestNotice(`Probando Salida ${chL + 1} (Izq., 440 Hz)…`);
        await invoke('audio_test_tone', {
          host: targetHost,
          deviceName: targetDevice,
          channel: chL,
          frequency: 440.0,
          durationMs: 600,
        });
        await waitMs(700);
        if (testRunIdRef.current !== runId) return;

        setTestingChannel(chR);
        setTestNotice(`Probando Salida ${chR + 1} (Der., 523 Hz)…`);
        await invoke('audio_test_tone', {
          host: targetHost,
          deviceName: targetDevice,
          channel: chR,
          frequency: 523.25,
          durationMs: 600,
        });
        await waitMs(650);
        if (testRunIdRef.current !== runId) return;

        setTestingChannel(null);
        setTestNotice(`Barrido completado en ${formatBlockLabel(block)}.`);
      } else {
        const ch = block.channels[0];
        setTestingChannel(ch);
        setTestNotice(`Probando Salida ${ch + 1} (440 Hz)…`);
        await invoke('audio_test_tone', {
          host: targetHost,
          deviceName: targetDevice,
          channel: ch,
          frequency: 440.0,
          durationMs: 1000,
        });
        await waitMs(1050);
        if (testRunIdRef.current !== runId) return;

        setTestingChannel(null);
        setTestNotice(`Tono completado en Salida ${ch + 1}.`);
      }
    } catch (err) {
      if (testRunIdRef.current !== runId) return;
      setTestingChannel(null);
      setTestNotice(`No se pudo probar la salida: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const activeProfileName = useMemo(() => {
    if (!routing?.config.activeProfileId) return null;
    return routing.profiles.find((p) => p.id === routing.config.activeProfileId)?.name ?? null;
  }, [routing]);

  const blocks = routing?.config.blocks ?? [];

  return (
    <div className="flex-1 overflow-y-auto px-5 py-3 space-y-3">
      {/* Cabecera: interfaz activa, salud del motor y acciones rápidas */}
      <div className="flex items-center justify-between gap-3 flex-wrap rounded-xl bg-studio-panel border border-studio-line px-4 py-2.5">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-9 h-9 rounded-lg bg-studio-strip border border-studio-line flex items-center justify-center text-emerald-300 shrink-0">
            <Volume2 size={18} aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h1 className="text-sm font-semibold text-neutral-100 truncate">
                {routing?.deviceName || config?.deviceName || 'Dispositivo predeterminado'}
              </h1>
              <span className="px-2 py-0.5 rounded-full text-[11px] font-mono bg-studio-strip border border-studio-line text-neutral-300">
                {routing?.host || config?.host || 'WASAPI'}
              </span>
              {routing && (
                <span className="px-2 py-0.5 rounded-full text-[11px] font-mono bg-emerald-500/15 border border-emerald-500/30 text-emerald-300">
                  {routing.channels} {routing.channels === 1 ? 'salida' : 'salidas'}
                </span>
              )}
              {activeProfileName && (
                <span className="px-2 py-0.5 rounded-full text-[11px] bg-studio-strip border border-studio-line text-neutral-400">
                  Perfil: {activeProfileName}
                </span>
              )}
            </div>
            <div className="flex items-center gap-3 mt-1 text-[11px] font-mono text-neutral-400 flex-wrap">
              <span>{transport.isPlaying ? '● En reproducción' : '○ En pausa'}</span>
              {stats && (
                <>
                  <span className={stats.underruns > 0 ? 'text-amber-400' : ''}>
                    Underruns: {stats.underruns}
                  </span>
                  <span className={(stats.limitedSamples ?? 0) > 0 ? 'text-amber-400' : ''}>
                    Limitador: {stats.limitedSamples ?? 0}
                  </span>
                  {stats.maxCallbackDurationUs > 0 && (
                    <span>Callback máx.: {(stats.maxCallbackDurationUs / 1000).toFixed(2)} ms</span>
                  )}
                </>
              )}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void loadOutputsInfo()}
            disabled={loading}
            className="px-3 py-1.5 rounded-lg bg-studio-strip hover:bg-neutral-800 border border-studio-line text-neutral-200 text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 transition-colors"
          >
            <RefreshCw size={12} className={loading ? 'animate-spin' : ''} aria-hidden="true" />
            <span>Actualizar</span>
          </button>
          {onOpenAudioSettings && (
            <button
              type="button"
              onClick={onOpenAudioSettings}
              className="px-3 py-1.5 rounded-lg bg-studio-strip hover:bg-neutral-800 border border-studio-line text-neutral-200 text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer transition-colors"
            >
              <Sliders size={12} aria-hidden="true" />
              <span>Editar ruteo</span>
            </button>
          )}
        </div>
      </div>

      {error && (
        <div role="alert" className="rounded-lg bg-amber-500/10 border border-amber-500/30 px-3 py-2 text-xs text-amber-300 flex items-center gap-2">
          <AlertTriangle size={14} className="shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {routing && !routing.valid && routing.issues.length > 0 && (
        <div role="alert" className="rounded-lg bg-amber-500/10 border border-amber-500/30 px-3 py-2 text-xs text-amber-300 space-y-1">
          {routing.issues.map((issue, idx) => (
            <div key={idx} className="flex items-center gap-2">
              <AlertTriangle size={13} className="shrink-0" />
              <span>{issue}</span>
            </div>
          ))}
        </div>
      )}

      {testNotice && (
        <p role="status" className="text-xs text-neutral-400">
          {testNotice}
        </p>
      )}

      {/* Rejilla de salidas físicas reales */}
      {!invoke ? (
        <div className="rounded-xl bg-studio-panel border border-studio-line p-8 text-center text-sm text-neutral-400">
          El monitoreo de salidas físicas solo está disponible en la aplicación de escritorio.
        </div>
      ) : blocks.length === 0 ? (
        <div className="rounded-xl bg-studio-panel border border-studio-line p-8 text-center text-sm text-neutral-400">
          {loading ? 'Consultando salidas de la interfaz…' : 'No se detectaron salidas configuradas para el dispositivo actual.'}
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          {blocks.map((block) => {
            const label = formatBlockLabel(block);
            const isStereo = block.channels.length === 2;
            const isTesting = testingChannel !== null && block.channels.includes(testingChannel);
            const sources = sourcesForOutputBlock(block, blocks, project);
            const hasCueOnly = block.items.length > 0 && block.items.every(isCueCategory);

            return (
              <section
                key={block.channels.join('-')}
                aria-label={label}
                className="rounded-xl bg-studio-panel border border-studio-line p-3.5 space-y-2.5 flex flex-col justify-between"
              >
                <div className="space-y-2.5">
                  {/* Encabezado de la salida */}
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Activity
                        size={14}
                        className={hasCueOnly ? 'text-violet-300' : 'text-emerald-300'}
                        aria-hidden="true"
                      />
                      <h2 className="text-sm font-semibold text-neutral-100">{label}</h2>
                      <span className="px-2 py-0.5 rounded-md text-[11px] bg-studio-strip border border-studio-line text-neutral-400">
                        {isStereo ? 'Estéreo' : 'Mono'}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleTestOutput(block)}
                      disabled={transport.isPlaying || testingChannel !== null}
                      title={
                        transport.isPlaying
                          ? 'Detén la reproducción para enviar un tono de prueba'
                          : isStereo
                            ? 'Enviar barrido de prueba Izquierda → Derecha'
                            : 'Enviar tono de prueba de 440 Hz'
                      }
                      className="px-2.5 py-1 rounded-lg bg-studio-strip hover:bg-neutral-800 border border-studio-line text-neutral-200 text-xs inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                    >
                      <Play size={11} className={isTesting ? 'animate-pulse text-amber-400' : ''} aria-hidden="true" />
                      <span>{isTesting ? 'Probando…' : 'Probar'}</span>
                    </button>
                  </div>

                  {/* Vúmetros en vivo por canal físico */}
                  <OutputBlockMeters
                    channels={block.channels}
                    isPlaying={transport.isPlaying}
                    ceilingDb={
                      outputLevelSettings?.enabled && block.items.some((c) => !isCueCategory(c))
                        ? outputLevelSettings.ceilingDb
                        : null
                    }
                  />

                  {/* Etiquetas de categorías ruteadas */}
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    {block.items.length === 0 ? (
                      <span className="text-[11px] text-neutral-500 italic">Salida libre (sin instrumentos asignados)</span>
                    ) : (
                      block.items.map((cat) => {
                        const meta = categoryMeta(cat);
                        const cue = isCueCategory(cat);
                        return (
                          <span
                            key={cat}
                            className={`px-2 py-0.5 rounded-md text-[11px] font-medium border ${
                              cue
                                ? 'bg-violet-500/15 border-violet-400/30 text-violet-200'
                                : 'bg-emerald-500/12 border-emerald-400/25 text-emerald-200'
                            }`}
                          >
                            {meta.label}
                          </span>
                        );
                      })
                    )}
                  </div>
                </div>

                {/* Pistas activas de la canción montada que salen por aquí */}
                <div className="border-t border-studio-line/70 pt-2.5">
                  <div className="text-[10px] uppercase tracking-wider text-neutral-500 mb-1.5">
                    {project ? `En «${project.title}»` : 'Sin canción montada'}
                  </div>
                  {sources.length === 0 ? (
                    <p className="text-[11px] text-neutral-500">
                      {project ? 'Ninguna pista de esta canción sale por aquí.' : 'Carga una canción para ver qué pistas salen por este canal.'}
                    </p>
                  ) : (
                    <div className="flex flex-wrap gap-1.5">
                      {sources.map((src) => (
                        <span
                          key={src.id}
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] border ${
                            src.muted
                              ? 'bg-neutral-900/60 border-neutral-800 text-neutral-500 line-through'
                              : 'bg-studio-strip border-studio-line text-neutral-200'
                          }`}
                        >
                          <span>{src.label}</span>
                          {src.badge && (
                            <span
                              className={`text-[9px] font-semibold px-1 rounded ${
                                src.badge === 'Int.'
                                  ? 'bg-violet-500/25 text-violet-200'
                                  : src.badge === 'Aur.'
                                    ? 'bg-sky-500/25 text-sky-200'
                                    : 'bg-neutral-700 text-neutral-200'
                              }`}
                            >
                              {src.badge}
                            </span>
                          )}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
};

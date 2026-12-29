import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Headphones,
  Info,
  Music2,
  Play,
  RefreshCw,
  Settings2,
  Volume2,
} from 'lucide-react';
import type { SongProject, TransportState } from '../types/project';
import type { OutputLevelSettings } from '../utils/outputLevelPolicy';
import { useLiveMeters } from '../audio/liveMeters';
import { logAsyncError } from '../utils/asyncErrors';
import {
  dbToMeterPercent,
  formatDbReadout,
  linearToDb,
  sourcesForOutputBlock,
  type OutputFeedSource,
} from '../utils/outputMonitor';
import {
  categoryMeta,
  formatBlockLabel,
  isCueCategory,
  isMusicCategory,
  trackRouteCategory,
  type OutputBlock,
  type RoutingInfo,
} from '../../desktop/frontend/routingModel';
import { AudioRoutingPanel } from '../../desktop/frontend/AudioRoutingPanel';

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

type BlockRole = 'mixed' | 'cue' | 'music' | 'empty';

function classifyBlockRole(block: OutputBlock): { role: BlockRole; summary: string } {
  if (block.items.length === 0) {
    return { role: 'empty', summary: 'Libre · sin sonido asignado' };
  }
  const hasMusic = block.items.some(isMusicCategory);
  const hasCue = block.items.some(isCueCategory);
  if (hasMusic && hasCue) {
    return { role: 'mixed', summary: 'Todo mezclado (música, click y guía)' };
  }
  if (hasCue) {
    return { role: 'cue', summary: 'Solo auriculares (click, guía o monitor)' };
  }
  return { role: 'music', summary: 'Música para el público' };
}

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
    <div className="flex items-center gap-3">
      <span className="w-16 shrink-0 text-xs font-medium text-[var(--lt-mut)] tabular-nums">{label}</span>
      <div className="relative flex-1 h-5 rounded-md bg-[var(--lt-meter-bg)] border border-[var(--lt-line)] overflow-hidden">
        <div
          className="h-full transition-[width] duration-75 ease-out rounded-r-sm"
          style={{
            width: `${pct.toFixed(1)}%`,
            background: peakClip
              ? 'linear-gradient(90deg, var(--lt-meter-low) 0%, var(--lt-meter-hot) 75%, var(--lt-meter-clip) 100%)'
              : hot
                ? 'linear-gradient(90deg, var(--lt-meter-low) 0%, var(--lt-meter-mid) 60%, var(--lt-meter-hot) 100%)'
                : 'linear-gradient(90deg, var(--lt-meter-low) 0%, var(--lt-meter-mid) 100%)',
          }}
        />
        {/* Marcas de referencia -24, -12, -6 dB */}
        <span className="pointer-events-none absolute inset-y-0 left-[50%] w-px bg-white/15" />
        <span className="pointer-events-none absolute inset-y-0 left-[75%] w-px bg-white/20" />
        <span className="pointer-events-none absolute inset-y-0 left-[87.5%] w-px bg-[var(--lt-solo)]/40" />
        {ceilingPct !== null && (
          <span
            className="pointer-events-none absolute inset-y-0 w-0.5 bg-[var(--lt-solo)] shadow-[0_0_6px_rgba(232,186,104,0.65)]"
            style={{ left: `${ceilingPct.toFixed(1)}%` }}
            title={`Límite automático de música: ${ceilingDb} dB`}
          />
        )}
      </div>
      <span
        className={`w-16 shrink-0 text-right text-xs font-mono tabular-nums ${
          peakClip ? 'text-[var(--lt-meter-clip)] font-semibold' : hot ? 'text-[var(--lt-solo)]' : 'text-[var(--lt-text)]'
        }`}
      >
        {formatDbReadout(linear)} dB
      </span>
      {peakClip ? (
        <span className="w-11 shrink-0 text-center text-[11px] font-mono font-semibold rounded px-1 py-0.5 bg-[var(--lt-meter-clip)]/20 text-[var(--lt-meter-clip)] border border-[var(--lt-meter-clip)]/50">
          CLIP
        </span>
      ) : (
        <span className="w-11 shrink-0" aria-hidden="true" />
      )}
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
          label={isStereo ? (idx === 0 ? `Izq. (${ch + 1})` : `Der. (${ch + 1})`) : `Canal ${ch + 1}`}
          linear={outputs[ch] ?? 0}
          clipped={Boolean(clips[ch])}
          ceilingDb={ceilingDb}
        />
      ))}
      <div className="flex items-center gap-3 pt-0.5">
        <span className="w-16 shrink-0" />
        <div className="flex-1 flex justify-between text-[11px] font-mono text-[var(--lt-mut)] select-none">
          {DB_TICKS.map((tick) => (
            <span key={tick}>{tick === 0 ? '0 dB' : tick}</span>
          ))}
        </div>
        <span className="w-16 shrink-0" />
        <span className="w-11 shrink-0" />
      </div>
    </div>
  );
});

const SourcePill: React.FC<{ src: OutputFeedSource; tone: 'music' | 'cue' }> = ({ src, tone }) => (
  <span
    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-xs border transition-opacity ${
      src.muted
        ? 'bg-[var(--lt-bg)] border-[var(--lt-line)] text-[var(--lt-mut)] opacity-55 line-through'
        : tone === 'cue'
          ? 'bg-[var(--lt-solo)]/12 border-[var(--lt-solo)]/30 text-[var(--lt-solo)]'
          : 'bg-[var(--lt-strip)] border-[var(--lt-line)] text-[var(--lt-text)]'
    }`}
  >
    <span>{src.label}</span>
    {src.badge && (
      <span
        className={`text-[11px] font-semibold px-1 rounded ${
          src.badge === 'Int.'
            ? 'bg-[var(--lt-solo)]/25 text-[var(--lt-solo)]'
            : src.badge === 'Aur.'
              ? 'bg-[var(--lt-accent)]/20 text-[var(--lt-accent)]'
              : 'bg-[var(--lt-raised)] text-[var(--lt-text)]'
        }`}
      >
        {src.badge}
      </span>
    )}
  </span>
);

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

  // Refresco ligero solo de cortes de audio (1 s); nunca consulta `audio_get_playback_state`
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

  const handleTestChannels = async (channels: number[]) => {
    if (!invoke || !routing || transport.isPlaying || channels.length === 0) return;
    const runId = ++testRunIdRef.current;
    const targetHost = routing.host || config?.host || 'WASAPI';
    const targetDevice = routing.deviceName ?? config?.deviceName ?? null;
    const label = formatBlockLabel({ channels });
    try {
      if (channels.length >= 2) {
        const [chL, chR] = channels;
        setTestingChannel(chL);
        setTestNotice(`Probando canal izquierdo (${chL + 1})…`);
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
        setTestNotice(`Probando canal derecho (${chR + 1})…`);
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
        setTestNotice(`Prueba completada en ${label}.`);
      } else {
        const ch = channels[0];
        setTestingChannel(ch);
        setTestNotice(`Enviando tono de prueba a ${label}…`);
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
        setTestNotice(`Prueba completada en ${label}.`);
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

  const cueTrackIds = useMemo(() => {
    const set = new Set<string>();
    if (!project) return set;
    for (const t of project.tracks) {
      if (isCueCategory(trackRouteCategory(t))) set.add(t.id);
    }
    return set;
  }, [project]);

  const blocks = routing?.config.blocks ?? [];
  const underruns = stats?.underruns ?? 0;

  return (
    <div className="flex-1 min-w-0 overflow-y-auto px-4 sm:px-6 py-4 space-y-4">
      {/* Cabecera clara y sin jerga técnica */}
      <header className="flex items-center justify-between gap-3 flex-wrap rounded-xl bg-studio-panel border border-studio-line px-4 py-3">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-10 h-10 rounded-lg bg-[var(--lt-strip)] border border-[var(--lt-line)] flex items-center justify-center text-[var(--lt-accent)] shrink-0">
            <Volume2 size={18} aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h1 className="text-sm sm:text-base font-semibold text-[var(--lt-text)] truncate">
                {routing?.deviceName || config?.deviceName || 'Dispositivo predeterminado'}
              </h1>
              {routing && (
                <span className="px-2 py-0.5 rounded-full text-xs bg-[var(--lt-accent)]/12 border border-[var(--lt-accent)]/35 text-[var(--lt-accent)] tabular-nums">
                  {routing.channels} {routing.channels === 1 ? 'salida' : 'salidas'}
                </span>
              )}
              {activeProfileName && (
                <span className="px-2 py-0.5 rounded-full text-xs bg-[var(--lt-strip)] border border-[var(--lt-line)] text-[var(--lt-mut)]">
                  Perfil: {activeProfileName}
                </span>
              )}
            </div>
            <div className="flex items-center gap-3 mt-1 text-xs text-[var(--lt-mut)] flex-wrap">
              <span className={transport.isPlaying ? 'text-[var(--lt-accent)]' : ''}>
                {transport.isPlaying ? '● Reproduciendo en vivo' : '○ En espera'}
              </span>
              {testNotice && (
                <span role="status" className="text-[var(--lt-text)]">
                  · {testNotice}
                </span>
              )}
              {underruns > 0 && (
                <button
                  type="button"
                  onClick={onOpenAudioSettings}
                  className="inline-flex items-center gap-1 text-[var(--lt-solo)] hover:underline cursor-pointer"
                >
                  <AlertTriangle size={12} aria-hidden="true" />
                  <span>Cortes de audio detectados ({underruns}) · revisar ajustes</span>
                </button>
              )}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void loadOutputsInfo()}
            disabled={loading}
            className="lt-control inline-flex items-center gap-1.5 text-xs"
          >
            <RefreshCw size={12} className={loading ? 'animate-spin' : ''} aria-hidden="true" />
            <span>Actualizar</span>
          </button>
          {onOpenAudioSettings && (
            <button
              type="button"
              onClick={onOpenAudioSettings}
              className="lt-control inline-flex items-center gap-1.5 text-xs"
            >
              <Settings2 size={12} aria-hidden="true" />
              <span>Cambiar dispositivo</span>
            </button>
          )}
        </div>
      </header>

      {error && (
        <div role="alert" className="rounded-lg bg-[var(--lt-solo)]/10 border border-[var(--lt-solo)]/35 px-3 py-2 text-xs text-[var(--lt-solo)] flex items-center gap-2">
          <AlertTriangle size={14} className="shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {routing && !routing.valid && routing.issues.length > 0 && (
        <div role="alert" className="rounded-lg bg-[var(--lt-solo)]/10 border border-[var(--lt-solo)]/35 px-3 py-2 text-xs text-[var(--lt-solo)] space-y-1">
          {routing.issues.map((issue, idx) => (
            <div key={idx} className="flex items-center gap-2">
              <AlertTriangle size={13} className="shrink-0" />
              <span>{issue}</span>
            </div>
          ))}
        </div>
      )}

      {!invoke ? (
        <div className="rounded-xl bg-[var(--lt-panel)] border border-[var(--lt-line)] p-8 text-center text-sm text-[var(--lt-mut)]">
          El monitoreo de salidas físicas solo está disponible en la aplicación de escritorio.
        </div>
      ) : (
        <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_400px] gap-4 items-start">
          {/* Columna principal: medidores y pistas que salen por cada canal */}
          <div className="min-w-0 space-y-3">
            {blocks.length === 0 ? (
              <div className="rounded-xl bg-[var(--lt-panel)] border border-[var(--lt-line)] p-8 text-center text-sm text-[var(--lt-mut)]">
                {loading ? 'Consultando salidas del dispositivo…' : 'No se detectaron salidas en el dispositivo actual.'}
              </div>
            ) : (
              <div className={blocks.length === 1 ? 'grid grid-cols-1 gap-3' : 'grid grid-cols-1 md:grid-cols-2 gap-3'}>
                {blocks.map((block) => {
                  const label = formatBlockLabel(block);
                  const isStereo = block.channels.length === 2;
                  const isTesting = testingChannel !== null && block.channels.includes(testingChannel);
                  const { role, summary } = classifyBlockRole(block);
                  const sources = sourcesForOutputBlock(block, blocks, project);
                  const cueSources = sources.filter(
                    (s) => s.badge === 'Aur.' || s.badge === 'Int.' || s.badge === 'Click' || cueTrackIds.has(s.id)
                  );
                  const musicSources = sources.filter(
                    (s) => !(s.badge === 'Aur.' || s.badge === 'Int.' || s.badge === 'Click' || cueTrackIds.has(s.id))
                  );
                  const blockCeilingDb =
                    outputLevelSettings?.enabled && block.items.some(isMusicCategory)
                      ? outputLevelSettings.ceilingDb
                      : null;

                  return (
                    <section
                      key={block.channels.join('-')}
                      aria-label={label}
                      className="rounded-xl bg-[var(--lt-panel)] border border-[var(--lt-line)] p-4 space-y-4"
                    >
                      {/* Encabezado de la salida con propósito claro */}
                      <div className="flex items-start justify-between gap-3 flex-wrap">
                        <div className="flex items-start gap-2.5 min-w-0">
                          <div
                            className={`mt-0.5 w-8 h-8 rounded-lg border flex items-center justify-center shrink-0 ${
                              role === 'cue'
                                ? 'bg-[var(--lt-solo)]/12 border-[var(--lt-solo)]/30 text-[var(--lt-solo)]'
                                : role === 'empty'
                                  ? 'bg-[var(--lt-strip)] border-[var(--lt-line)] text-[var(--lt-mut)]'
                                  : 'bg-[var(--lt-accent)]/12 border-[var(--lt-accent)]/30 text-[var(--lt-accent)]'
                            }`}
                          >
                            {role === 'cue' ? (
                              <Headphones size={15} aria-hidden="true" />
                            ) : (
                              <Music2 size={15} aria-hidden="true" />
                            )}
                          </div>
                          <div className="min-w-0">
                            <div className="flex items-center gap-2 flex-wrap">
                              <h2 className="text-sm sm:text-base font-semibold text-[var(--lt-text)]">{label}</h2>
                              <span className="px-2 py-0.5 rounded-md text-xs bg-[var(--lt-strip)] border border-[var(--lt-line)] text-[var(--lt-mut)]">
                                {isStereo ? 'Estéreo' : 'Mono'}
                              </span>
                              {blockCeilingDb !== null && (
                                <span
                                  className="px-2 py-0.5 rounded-md text-xs font-mono bg-[var(--lt-solo)]/12 border border-[var(--lt-solo)]/35 text-[var(--lt-solo)]"
                                  title="Tope automático de volumen para evitar distorsión en la salida de música"
                                >
                                  Límite {Math.round(blockCeilingDb)} dB
                                </span>
                              )}
                            </div>
                            <p className="text-xs text-[var(--lt-mut)] mt-0.5">{summary}</p>
                          </div>
                        </div>

                        <button
                          type="button"
                          onClick={() => void handleTestChannels(block.channels)}
                          disabled={transport.isPlaying || testingChannel !== null}
                          title={
                            transport.isPlaying
                              ? 'Detén la reproducción para enviar un tono de prueba'
                              : isStereo
                                ? 'Enviar barrido de prueba Izquierda → Derecha'
                                : 'Enviar un tono breve para identificar esta salida'
                          }
                          className="lt-control inline-flex items-center gap-1.5 text-xs shrink-0"
                        >
                          <Play size={12} className={isTesting ? 'animate-pulse text-[var(--lt-solo)]' : ''} aria-hidden="true" />
                          <span>{isTesting ? 'Probando…' : 'Probar'}</span>
                        </button>
                      </div>

                      {/* Aviso amigable cuando música y click/guía comparten salida */}
                      {role === 'mixed' && (
                        <div className="flex items-start gap-2 rounded-lg bg-[var(--lt-solo)]/8 border border-[var(--lt-solo)]/25 px-3 py-2 text-xs text-[var(--lt-solo)]">
                          <Info size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
                          <span>
                            El click y la guía salen juntos con la música por esta salida. Si conectas una interfaz de audio con 2 o más salidas, podrás mandarlos aparte a tus auriculares.
                          </span>
                        </div>
                      )}

                      {/* Vúmetros en vivo por canal físico */}
                      <div className="space-y-1">
                        <div className="text-[11px] uppercase tracking-wider text-[var(--lt-mut)]">
                          Nivel en vivo
                        </div>
                        <OutputBlockMeters
                          channels={block.channels}
                          isPlaying={transport.isPlaying}
                          ceilingDb={blockCeilingDb}
                        />
                      </div>

                      {/* Qué grupos tiene asignados esta salida */}
                      {block.items.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1.5">
                          {block.items.map((cat) => {
                            const meta = categoryMeta(cat);
                            const cue = isCueCategory(cat);
                            return (
                              <span
                                key={cat}
                                className={`px-2 py-0.5 rounded-md text-xs font-medium border ${
                                  cue
                                    ? 'bg-[var(--lt-solo)]/12 border-[var(--lt-solo)]/30 text-[var(--lt-solo)]'
                                    : 'bg-[var(--lt-accent)]/10 border-[var(--lt-accent)]/25 text-[var(--lt-accent)]'
                                }`}
                              >
                                {meta.label}
                              </span>
                            );
                          })}
                        </div>
                      )}

                      {/* Pistas activas de la canción montada, separadas por Música vs Click/Guía */}
                      <div className="border-t border-[var(--lt-line)] pt-3 space-y-2.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-medium text-[var(--lt-mut)]">
                            {project ? `Qué suena en «${project.title}»` : 'Sin canción abierta'}
                          </span>
                          {sources.length > 0 && (
                            <span className="text-xs text-[var(--lt-mut)] tabular-nums">
                              {sources.length} {sources.length === 1 ? 'pista' : 'pistas'}
                            </span>
                          )}
                        </div>

                        {sources.length === 0 ? (
                          <p className="text-xs text-[var(--lt-mut)]">
                            {project
                              ? 'Ninguna pista de esta canción sale por aquí.'
                              : 'Abre una canción para ver qué pistas salen por este canal.'}
                          </p>
                        ) : (
                          <div className="space-y-2">
                            {musicSources.length > 0 && (
                              <div className="space-y-1">
                                {cueSources.length > 0 && (
                                  <div className="text-[11px] uppercase tracking-wider text-[var(--lt-mut)]">
                                    Música ({musicSources.length})
                                  </div>
                                )}
                                <div className="flex flex-wrap gap-1.5">
                                  {musicSources.map((src) => (
                                    <SourcePill key={src.id} src={src} tone="music" />
                                  ))}
                                </div>
                              </div>
                            )}

                            {cueSources.length > 0 && (
                              <div className="space-y-1">
                                {musicSources.length > 0 && (
                                  <div className="text-[11px] uppercase tracking-wider text-[var(--lt-solo)]/90">
                                    Click y guía ({cueSources.length})
                                  </div>
                                )}
                                <div className="flex flex-wrap gap-1.5">
                                  {cueSources.map((src) => (
                                    <SourcePill key={src.id} src={src} tone="cue" />
                                  ))}
                                </div>
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    </section>
                  );
                })}
              </div>
            )}
          </div>

          {/* Columna lateral: configurar salidas sin salir de la página */}
          <aside
            aria-label="Configurar salidas"
            className="rounded-xl bg-[var(--lt-panel)] border border-[var(--lt-line)] p-4 space-y-3"
          >
            <div>
              <h2 className="text-sm font-semibold text-[var(--lt-text)]">Configurar salidas</h2>
              <p className="text-xs text-[var(--lt-mut)] mt-0.5">
                Decide qué instrumentos, click o guía salen por cada canal y guarda perfiles para tu equipo.
              </p>
            </div>

            {routing && routing.channels === 1 && (
              <div className="rounded-lg bg-[var(--lt-strip)] border border-[var(--lt-line)] p-3 text-xs text-[var(--lt-mut)] space-y-1">
                <p className="font-medium text-[var(--lt-text)]">¿Cómo separar el click y la guía?</p>
                <p>
                  Este dispositivo solo tiene 1 salida. Para enviar la música al público y el click/guía a tus auriculares, conecta una interfaz de audio con 2 o más salidas.
                </p>
              </div>
            )}

            <AudioRoutingPanel
              invoke={invoke}
              host={routing?.host || config?.host || 'WASAPI'}
              deviceName={routing?.deviceName ?? config?.deviceName ?? null}
              isPlaying={transport.isPlaying}
              onTestOutput={(channels) => void handleTestChannels(channels)}
              testingChannel={testingChannel}
              embedded
            />
          </aside>
        </div>
      )}
    </div>
  );
};

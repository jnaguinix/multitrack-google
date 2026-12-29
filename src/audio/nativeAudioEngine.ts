// =============================================================================
// NATIVE AUDIO ENGINE ADAPTER (Fase 6: Integración del Motor Nativo en Escritorio)
// =============================================================================
// En entorno de escritorio (Tauri v2 / Windows x64), este adaptador asume el
// transporte, mezclador, secciones, setlist y control remoto LAN llamando al motor
// nativo en Rust vía IPC. El motor web (audioEngine.ts) se mantiene 100% intacto.
// =============================================================================

import { logAsyncError } from '../utils/asyncErrors';
import { ControlSync, initialTrackControl, type ControlOp, type EngineTrackControl } from './controlSync';
import { flightRecorder } from '../utils/flightRecorder';
import { debugMode } from '../utils/debugMode';
import { SongProject, TrackChannel, TransportState, MetersSnapshot } from '../types/project';
import { isPadOnlySong, padConfigFromProject } from '../utils/padSong';
import { MeterBallistics, NativeMetersSnapshot } from './meterBallistics';
import { StatePoller } from './statePoller';
import { sameTransport } from '../utils/transportEqual';
import { NativeCacheManager, type CacheStatus, type NativeImportProgress } from './nativeCacheManager';
import { INITIAL_NATIVE_TRANSPORT, snapshotToTransport } from './nativeTransport';
import {
  DEFAULT_OUTPUT_LEVEL_SETTINGS,
  computeSongLevelAdjustment,
  linearToDb,
  sanitizeOutputLevelSettings,
  type OutputLevelSettings,
} from '../utils/outputLevelPolicy';

export type { NativeImportProgress } from './nativeCacheManager';

type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

const getInvoke = (): Invoke | null => {
  if (typeof window === 'undefined') return null;
  return (window as any).__TAURI__?.core?.invoke || null;
};

export interface NativePlaybackSnapshot {
  isPlaying: boolean;
  isBuffering?: boolean;
  prefillDurationMs?: number;
  deviceDisconnected?: boolean;
  positionSec: number;
  durationSec: number;
  currentFrame: number;
  totalFrames: number;
  underruns: number;
  callbacks: number;
  maxCallbackDurationUs: number;
  maxFeederBlockDurationUs?: number;
  minRingBufferLevelMs?: number | null;
  activeSectionId?: string | null;
  queuedSectionId?: string | null;
  isVamping?: boolean;
  pitchSemitones?: number;
  clickEnabled?: boolean;
  clickGain?: number;
  clickSubdivision?: number;
  quantizeMode?: string;
  masterGain?: number;
  cueMasterGain?: number;
  monitorGain?: number;
  autoLevelGain?: number;
  /** Lo que el motor tiene realmente en cada pista: la interfaz lo compara con lo que muestra y corrige diferencias. */
  trackControls?: EngineTrackControl[];
  /** Milisegundos que lleva el motor en buffering (0 si no está en buffering). */
  bufferingMs?: number;
  /** El dispositivo de salida realmente abierto (null si aún no hay salida abierta). */
  openDevice?: { host?: string; name: string; sampleRate: number; channels: number } | null;
  /** Modo sin secuencia activo en el motor. */
  padActive?: boolean;
  padEnabled?: boolean;
  padNote?: number;
  padGain?: number;
  padMonitor?: boolean;
  padHarmony?: number;
  padStyle?: number;
  padPackId?: string | null;
  /** Picos reales medidos por el motor desde la consulta anterior. */
  meters?: NativeMetersSnapshot;
}

/** Reloj para la caída de los medidores (performance.now si existe). */
/** Máximo que Play espera a que el motor confirme la mezcla pendiente. */
const CONTROLS_WAIT_MAX_MS = 1500;
/** Si el motor lleva más que esto en buffering, algo no llega (una pista que no se lee, un disco lento): se avisa. */
const BUFFERING_STALL_MS = 5000;

const meterNow = (): number =>
  typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();

export class NativeAudioEngine {
  private currentProject: SongProject | null = null;
  private outputLevelSettings: OutputLevelSettings = DEFAULT_OUTPUT_LEVEL_SETTINGS;
  /** `true` si llegó `audio://loudness` mientras sonaba y queda pendiente reenviar `autoLevelGain` al pausar/parar. */
  private pendingAutoLevelSync = false;
  /** Envío ordenado, por diferencias y autocorregido de los controles de la mezcla (ver `controlSync.ts`). */
  private readonly controlSync = new ControlSync({
    getInvoke: () => getInvoke() ?? undefined,
    onError: (op, err) => logAsyncError(op.cmd)(err),
  });
  private loadedProjectId: string | null = null;
  /** `audio_stop` pedido al cambiar de canción (plan 6.12, AG2 H12a): la carga y Play lo esperan para que no llegue después. */
  private pendingStop: Promise<void> | null = null;
  private loadingPromises = new Map<string, Promise<{ peaksMap: Map<string, number[]>; wasCancelled: boolean }>>();
  private transportListeners = new Set<(transport: TransportState) => void>();
  private poller: StatePoller<NativePlaybackSnapshot> | null = null;
  private lastPollErrorLogMs = 0;
  private suppressedPollErrors = 0;
  private onSongEndedCallback: (() => void) | null = null;
  private onNoticeCallback: ((msg: string) => void) | null = null;
  private onDeviceDisconnectedCallback: ((disconnected: boolean) => void) | null = null;

  private lastDurationSec: number = 0;
  private lastTotalAutoGain: number = 1.0;
  private meterBallistics = new MeterBallistics();
  private wasPlayingBeforeEnd: boolean = false;
  private deviceDisconnectedAlerted: boolean = false;
  private readonly reportedDeadTracks = new Set<string>();
  private bufferingStallReported = false;

  private currentTransport: TransportState = { ...INITIAL_NATIVE_TRANSPORT };

  /** Caché PCM nativa: avance de la decodificación, estado «lista» y generación (ver `nativeCacheManager.ts`). */
  private onTracksRelinkedCallback:
    | ((
        projectId: string,
        folderPath: string,
        pathsByTrackId: Map<string, { filePath: string; fileName: string }>
      ) => void)
    | null = null;
  private readonly cache = new NativeCacheManager({
    getInvoke,
    notice: (msg) => this.onNoticeCallback?.(msg),
    onTracksRelinked: (projectId, folderPath, pathsByTrackId) =>
      this.onTracksRelinkedCallback?.(projectId, folderPath, pathsByTrackId),
  });
  private playPendingProjectId: string | null = null;
  private playPendingGen = -1;
  private playIntentGen = 0;

  constructor() {
    this.controlSync.setAutoLevelGainResolver((project) => this.resolveAutoLevelGain(project));
    if (typeof window !== 'undefined' && (window as any).__TAURI__) {
      this.startPolling();
      this.setupEventListeners();
    }
  }

  private setupEventListeners(): void {
    const listen = (window as any).__TAURI__?.event?.listen;
    if (!listen) return;

    listen('audio://import-progress', (event: any) => {
      this.cache.handleProgressEvent(event?.payload);
    }).catch((err: any) => {
      console.warn('[NativeAudioEngine] Error suscribiendo a audio://import-progress:', err);
    });
  }

  public getImportProgress(projectId: string): NativeImportProgress | null {
    return this.cache.getImportProgress(projectId);
  }

  public isProjectImporting(projectId: string): boolean {
    return this.cache.isProjectImporting(projectId);
  }

  public markImportStarted(projectId: string, text = 'Iniciando decodificación...', totalTracks = 0): void {
    this.cache.markImportStarted(projectId, text, totalTracks);
  }

  public markImportCompleted(projectId: string): void {
    this.cache.markImportCompleted(projectId);
  }

  /** `null` si aún no se consultó; `true`/`false` según el último resultado del backend (síncrono). */
  public isNativeCacheReady(projectId: string): boolean | null {
    return this.cache.isNativeCacheReady(projectId);
  }

  /** Detalle real (pistas listas y bytes en disco) de la caché PCM nativa (`null` si aún no se consultó). */
  public getNativeCacheInfo(projectId: string) {
    return this.cache.getNativeCacheInfo(projectId);
  }

  /** Último error real al generar la caché de esta canción (visible en el aviso y Diagnóstico). */
  public getLastCacheError(projectId: string): string | null {
    return this.cache.getLastCacheError(projectId);
  }

  /** Consulta varias canciones a la vez (p. ej. el setlist al abrir la app o al cambiar). */
  public refreshCacheStatuses(projects: SongProject[]): Promise<void> {
    return this.cache.refreshCacheStatuses(projects);
  }

  /** Texto "Pista N de M · P%" a partir del avance real emitido por el backend. */
  public formatImportProgress(projectId: string): string | null {
    return this.cache.formatImportProgress(projectId);
  }

  public getPlayIntentGen(): number {
    return this.playIntentGen;
  }

  public consumePlayPending(projectId: string): boolean {
    if (this.playPendingProjectId === projectId && this.playPendingGen === this.playIntentGen) {
      this.playPendingProjectId = null;
      this.playPendingGen = -1;
      return true;
    }
    if (this.playPendingProjectId === projectId) {
      this.playPendingProjectId = null;
      this.playPendingGen = -1;
    }
    return false;
  }

  public isDesktop(): boolean {
    return typeof window !== 'undefined' && Boolean((window as any).__TAURI__);
  }

  public setOnNotice(cb: ((msg: string) => void) | null): void {
    this.onNoticeCallback = cb;
  }

  public setOnSongEnded(cb: (() => void) | null): void {
    this.onSongEndedCallback = cb;
  }

  public setOnDeviceDisconnected(cb: ((disconnected: boolean) => void) | null): void {
    this.onDeviceDisconnectedCallback = cb;
  }

  public setOnTracksRelinked(
    cb:
      | ((
          projectId: string,
          folderPath: string,
          pathsByTrackId: Map<string, { filePath: string; fileName: string }>
        ) => void)
      | null
  ): void {
    this.onTracksRelinkedCallback = cb;
  }

  public getTransportState(): TransportState {
    return { ...this.currentTransport };
  }

  public getTotalDurationSec(): number {
    return this.lastDurationSec || this.currentProject?.durationSec || 0;
  }

  public hasPlayableAudio(): boolean {
    return Boolean(
      this.currentProject &&
        this.loadedProjectId === this.currentProject.id &&
        (this.currentProject.tracks.length > 0 || isPadOnlySong(this.currentProject))
    );
  }

  // ===========================================================================
  // SUSCRIPCIÓN DE TRANSPORTE
  // ===========================================================================
  public subscribe(listener: (transport: TransportState) => void): () => void {
    this.transportListeners.add(listener);
    listener({ ...this.currentTransport });
    return () => {
      this.transportListeners.delete(listener);
    };
  }

  public subscribeCache(listener: () => void): () => void {
    return this.cache.subscribe(listener);
  }

  private notifyTransport(): void {
    const copy = { ...this.currentTransport };
    for (const listener of this.transportListeners) {
      try {
        listener(copy);
      } catch (err) {
        console.warn('[NativeAudioEngine] Error en listener de transporte:', err);
      }
    }
  }

  private notifyCache(): void {
    this.cache.notify();
  }

  // ===========================================================================
  // SONDEO DE ESTADO (una sola petición pendiente; ver statePoller.ts)
  // ===========================================================================
  private startPolling(): void {
    if (this.poller) return;
    this.poller = new StatePoller<NativePlaybackSnapshot>({
      request: async () => {
        const invoke = getInvoke();
        if (!invoke) return null;
        return invoke<NativePlaybackSnapshot>('audio_get_playback_state');
      },
      onSnapshot: (pb) => this.applySnapshot(pb),
      onError: (err) => this.reportPollError(err),
      onDiscard: () => debugMode.trace('transporte', 'respuesta de estado obsoleta descartada (cambió de canción o se invalidó)'),
      // Reproduciendo, ~30 fps; en pausa basta una consulta cada 200 ms.
      delayMs: (last) => (last?.isPlaying ? 33 : 200),
    });
    this.poller.start();
  }

  /** Registra los fallos del sondeo sin inundar la consola: como mucho un aviso cada 5 s, con el recuento. */
  private reportPollError(err: unknown): void {
    const now = Date.now();
    if (now - this.lastPollErrorLogMs < 5000) {
      this.suppressedPollErrors++;
      return;
    }
    const extra = this.suppressedPollErrors > 0 ? ` (${this.suppressedPollErrors} fallos más desde el último aviso)` : '';
    console.warn(`[NativeAudioEngine] Error consultando el estado de reproducción${extra}:`, err);
    this.lastPollErrorLogMs = now;
    this.suppressedPollErrors = 0;
  }

  /** Pide una actualización de estado inmediata (tras play, pausa, seek, salto, carga…). */
  private refreshStateNow(): void {
    this.poller?.pollNow();
  }

  /** Pistas cuyo hilo de lectura murió y buffering que no termina: se avisa una vez y queda en la caja negra. */
  private checkEngineHealth(pb: NativePlaybackSnapshot): void {
    for (const t of pb.trackControls ?? []) {
      if (t.feederAlive === false && !this.reportedDeadTracks.has(t.trackId)) {
        this.reportedDeadTracks.add(t.trackId);
        debugMode.alarm('pista-sin-lectura', `el hilo de lectura de la pista ${t.trackId} murió: no sonará`);
        const name = this.currentProject?.tracks.find((tr) => tr.id === t.trackId)?.name ?? t.trackId;
        this.onNoticeCallback?.(`La pista «${name}» no se pudo leer y no sonará. Regenera la caché nativa de la canción.`);
      }
    }
    const stalled = (pb.bufferingMs ?? 0) > BUFFERING_STALL_MS;
    if (stalled && !this.bufferingStallReported) {
      this.bufferingStallReported = true;
      debugMode.alarm('buffering-atascado', `el motor lleva ${Math.round((pb.bufferingMs ?? 0) / 1000)} s en buffering`);
      this.onNoticeCallback?.('La canción tarda demasiado en prepararse. Si no arranca, vuelve a montarla.');
    } else if (!stalled) {
      this.bufferingStallReported = false;
    }
  }

  private applySnapshot(pb: NativePlaybackSnapshot): void {
    this.meterBallistics.update(pb.meters, meterNow());
    this.lastTotalAutoGain =
      typeof pb.autoLevelGain === 'number' && Number.isFinite(pb.autoLevelGain) && pb.autoLevelGain > 0
        ? pb.autoLevelGain
        : 1.0;
    // Red de seguridad: si el motor tiene algo distinto de lo que muestra la interfaz (una orden perdida o
    // aplicada al revés), se corrige y queda anotado en la caja negra.
    if (this.currentProject && this.loadedProjectId === this.currentProject.id) {
      this.controlSync.reconcile(pb, this.currentProject);
    }
    this.lastDurationSec = pb.durationSec;

    this.checkEngineHealth(pb);

    // Detección de desconexión de hardware en caliente
    if (pb.deviceDisconnected) {
      if (!this.deviceDisconnectedAlerted) {
        this.deviceDisconnectedAlerted = true;
        this.onDeviceDisconnectedCallback?.(true);
        this.onNoticeCallback?.('Dispositivo de audio desconectado. Reproducción pausada y posición conservada.');
      }
    } else if (this.deviceDisconnectedAlerted) {
      this.deviceDisconnectedAlerted = false;
      this.onDeviceDisconnectedCallback?.(false);
    }

    // Detección de fin de canción para setlist automático
    if (this.wasPlayingBeforeEnd && !pb.isPlaying && pb.totalFrames > 0 && pb.currentFrame >= pb.totalFrames) {
      this.wasPlayingBeforeEnd = false;
      console.info('[NativeAudioEngine] Canción finalizada.');
      this.onSongEndedCallback?.();
    } else {
      this.wasPlayingBeforeEnd = pb.isPlaying;
    }

    const nextTransport = snapshotToTransport(pb, this.currentProject?.bpm, this.currentProject?.beatsPerBar);

    // Si nada cambió (p. ej. en pausa) no se avisa: evita renderizar la interfaz entera con cada consulta.
    if (sameTransport(this.currentTransport, nextTransport)) return;
    this.currentTransport = nextTransport;
    this.notifyTransport();
  }

  // ===========================================================================
  // CONTROL DE TRANSPORTE
  // ===========================================================================
  public async play(): Promise<void> {
    const invoke = getInvoke();
    if (!invoke) return;

    if (!this.currentProject) {
      this.onNoticeCallback?.('No hay ninguna canción seleccionada.');
      return;
    }

    const projId = this.currentProject.id;
    const intent = ++this.playIntentGen;
    const isStale = () => this.playIntentGen !== intent || this.currentProject?.id !== projId;
    debugMode.trace('transporte', () => `play pedido: canción ${projId}, cargada en el motor: ${this.loadedProjectId ?? 'ninguna'}, cola de controles ${this.controlSync.queue.isIdle() ? 'en reposo' : 'con órdenes pendientes (se espera)'}`);
    const progress = this.cache.getImportProgress(projId);
    if (progress && !progress.completed) {
      this.playPendingProjectId = projId;
      this.playPendingGen = intent;
      this.onNoticeCallback?.(
        `Decodificando pistas (${progress.percent}%) de "${this.currentProject.title}"... Comenzará a sonar al finalizar.`
      );
      return;
    }

    if (this.loadedProjectId !== projId) {
      const status = await this.checkProjectCacheStatus(this.currentProject);
      if (isStale()) return;
      if (status.isReady) {
        await this.loadProject(this.currentProject);
        if (isStale()) return;
      } else {
        this.onNoticeCallback?.(
          `La canción "${this.currentProject.title}" no dispone de caché PCM nativa. Pulsa «Generar caché nativa».`
        );
        return;
      }
    }

    // La mezcla (buses, mutes, ganancias) viaja por la cola de controles y Play por otro camino: sin esta espera el
    // motor podía arrancar con los valores iniciales (Click o Guía por Main, una pista en mute sonando).
    await this.settlePendingStop();
    if (isStale()) return;
    await this.waitForControlsApplied(projId);
    if (isStale()) {
      debugMode.trace('transporte', () => `play cancelado: mientras se esperaba cambió la canción o se pulsó Stop (${this.currentProject?.id})`);
      return;
    }
    try {
      await invoke('audio_play');
      this.refreshStateNow();
    } catch (err: any) {
      console.warn('[NativeAudioEngine] Error al reproducir:', err);
      this.onNoticeCallback?.(`Error al reproducir: ${err}`);
    }
  }

  /** Espera a que el motor confirme las órdenes de mezcla pendientes. Con un tope: un comando colgado no debe impedir tocar. */
  private async waitForControlsApplied(projId: string): Promise<void> {
    if (this.controlSync.queue.isIdle()) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = await Promise.race([
      this.controlSync.queue.idle().then(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), CONTROLS_WAIT_MAX_MS);
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
    if (timedOut) {
      debugMode.alarm('play-antes-de-controles', `Play sale tras ${CONTROLS_WAIT_MAX_MS} ms sin que el motor confirme la mezcla (canción ${projId})`);
    }
  }

  public async pause(): Promise<void> {
    this.playIntentGen++;
    this.playPendingProjectId = null;
    this.playPendingGen = -1;
    const invoke = getInvoke();
    if (!invoke) return;
    try {
      await invoke('audio_pause');
      this.refreshStateNow();
      this.flushDeferredLoudness();
    } catch (err: any) {
      console.warn('[NativeAudioEngine] Error al pausar:', err);
    }
  }

  public async togglePlayPause(): Promise<void> {
    if (this.currentTransport.isPlaying) {
      await this.pause();
    } else {
      await this.play();
    }
  }

  public async stop(): Promise<void> {
    this.playIntentGen++;
    this.playPendingProjectId = null;
    this.playPendingGen = -1;
    const invoke = getInvoke();
    if (!invoke) return;
    try {
      this.poller?.invalidate();
      await invoke('audio_stop');
      this.refreshStateNow();
      this.currentTransport.isPlaying = false;
      this.currentTransport.currentTimeSec = 0;
      this.currentTransport.currentBar = 1;
      this.currentTransport.currentBeat = 1;
      this.notifyTransport();
      this.flushDeferredLoudness();
    } catch (err: any) {
      console.warn('[NativeAudioEngine] Error al detener:', err);
    }
  }

  public async seekToSeconds(sec: number): Promise<void> {
    const invoke = getInvoke();
    if (!invoke) return;
    try {
      debugMode.trace('transporte', () => `seek a ${sec.toFixed(2)} s`);
      await invoke('audio_seek', { positionSec: Math.max(0, sec) });
      this.refreshStateNow();
    } catch (err: any) {
      console.warn('[NativeAudioEngine] Error al hacer seek:', err);
    }
  }

  public async queueSectionJump(sectionId: string, mode?: string): Promise<void> {
    const invoke = getInvoke();
    if (!invoke) return;
    try {
      const qMode = mode || this.currentProject?.quantizeMode || 'section-end';
      await invoke('audio_queue_jump', { sectionId, mode: qMode });
      this.refreshStateNow();
    } catch (err: any) {
      console.warn('[NativeAudioEngine] Error en salto de sección:', err);
      this.onNoticeCallback?.(`Error en salto: ${err}`);
    }
  }

  public async cancelQueuedJump(): Promise<void> {
    const invoke = getInvoke();
    if (!invoke) return;
    try {
      await invoke('audio_cancel_jump');
      this.refreshStateNow();
    } catch (err: any) {
      console.warn('[NativeAudioEngine] Error cancelando salto:', err);
    }
  }

  public async toggleVamp(enable?: boolean): Promise<boolean> {
    const invoke = getInvoke();
    if (!invoke) return false;
    try {
      const targetState = enable !== undefined ? enable : !this.currentTransport.isVamping;
      const res = await invoke<boolean>('audio_toggle_vamp', { enable: targetState });
      this.refreshStateNow();
      return res;
    } catch (err: any) {
      console.warn('[NativeAudioEngine] Error alternando vamp:', err);
      return false;
    }
  }

  public async reopenDevice(): Promise<void> {
    const invoke = getInvoke();
    if (!invoke) return;
    try {
      await invoke('audio_reopen_stream');
      this.deviceDisconnectedAlerted = false;
      this.onDeviceDisconnectedCallback?.(false);
      this.onNoticeCallback?.('Dispositivo de audio reabierto con éxito.');
    } catch (err: any) {
      console.warn('[NativeAudioEngine] Error al reabrir dispositivo:', err);
      this.onNoticeCallback?.(`Error reabriendo dispositivo: ${err}`);
    }
  }

  // ===========================================================================
  // CONTROL DE MEZCLADOR Y PISTAS
  // ===========================================================================
  // ===========================================================================
  // CARGA DE PROYECTO Y VERIFICACIÓN DE CACHÉ NATIVA
  // ===========================================================================
  public prepareProjectShell(project: SongProject): void {
    const prevId = this.currentProject?.id;
    const prevProjectId = this.currentProject?.id;
    if (prevProjectId && prevProjectId !== project.id) {
      this.playIntentGen++;
      this.playPendingProjectId = null;
      this.playPendingGen = -1;
    }
    this.currentProject = project;
    if (prevId && prevId !== project.id) {
      this.playIntentGen++;
      this.playPendingProjectId = null;
      this.playPendingGen = -1;
      debugMode.trace('carga', () => `cambio de canción ${prevId} → ${project.id}: se detiene el audio y se descarta lo cargado`);
      this.loadedProjectId = null;
      this.poller?.invalidate();
      // Los comandos de Tauri corren como tareas independientes: sin esperar este stop, podía aplicarse DESPUÉS de montar
      // la canción nueva y pararla. `stop()` no lanza (registra su error), así que la promesa siempre se resuelve.
      const stopping = this.stop();
      this.pendingStop = stopping;
      void stopping.then(() => {
        if (this.pendingStop === stopping) this.pendingStop = null;
      });
    }
  }

  /** Espera el `audio_stop` pendiente de un cambio de canción (si lo hay). */
  private async settlePendingStop(): Promise<void> {
    while (this.pendingStop) await this.pendingStop;
  }

  private resolveAutoLevelGain(project: SongProject): number {
    if (!this.outputLevelSettings.enabled || isPadOnlySong(project)) return 1.0;
    return computeSongLevelAdjustment(project, this.outputLevelSettings).autoGainLinear;
  }

  /** Ajuste automático vigente en dB (autocontenido vía `baseGain`/`baseActive` v5, idéntico en motor e interfaz). */
  public getEffectiveAutoLevelDb(project: SongProject, settingsOverride?: OutputLevelSettings): number {
    const activeSettings = settingsOverride ? sanitizeOutputLevelSettings(settingsOverride) : this.outputLevelSettings;
    if (!activeSettings.enabled || isPadOnlySong(project)) return 0;
    const { autoGainLinear } = computeSongLevelAdjustment(project, activeSettings);
    const db = linearToDb(autoGainLinear);
    return Number.isFinite(db) && Math.abs(db) >= 0.05 ? db : 0;
  }

  private flushDeferredLoudness(): void {
    if (!this.pendingAutoLevelSync) return;
    this.pendingAutoLevelSync = false;
    if (this.currentProject && this.loadedProjectId === this.currentProject.id) {
      this.controlSync.enqueue({
        key: 'master',
        cmd: 'audio_set_master_gains',
        args: { autoLevelGain: this.resolveAutoLevelGain(this.currentProject) },
      });
    }
  }

  /**
   * Aplica la configuración explícita de la «Ventana de salida» (piso y techo).
   * Nunca sobrescribe `this.currentProject` (evita pisar cambios recientes del fader manual).
   */
  public setOutputLevelSettings(settings: OutputLevelSettings): void {
    this.outputLevelSettings = sanitizeOutputLevelSettings(settings);
    this.pendingAutoLevelSync = false;
    this.controlSync.setAutoLevelGainResolver((project) => this.resolveAutoLevelGain(project));
    if (this.currentProject && this.loadedProjectId === this.currentProject.id) {
      this.controlSync.enqueue({
        key: 'master',
        cmd: 'audio_set_master_gains',
        args: { autoLevelGain: this.resolveAutoLevelGain(this.currentProject) },
      });
    }
  }

  /**
   * Actualiza la medida de sonoridad llegada en segundo plano (`audio://loudness`).
   * Si la canción ya está sonando, guarda la medida en `currentProject` (los `baseGain` v5 mantienen el cálculo
   * coherente si el usuario mueve faders) y difiere el reenvío automático hasta pausa/stop para no alterar el
   * volumen si nadie tocó controles.
   */
  public notifyLoudnessUpdated(projectId: string, loudness: SongProject['loudness']): void {
    if (!this.currentProject || this.currentProject.id !== projectId) return;
    this.currentProject = { ...this.currentProject, loudness };
    if (this.currentTransport.isPlaying && this.loadedProjectId === projectId) {
      this.pendingAutoLevelSync = true;
      return;
    }
    this.pendingAutoLevelSync = false;
    if (this.loadedProjectId === projectId) {
      this.controlSync.enqueue({
        key: 'master',
        cmd: 'audio_set_master_gains',
        args: { autoLevelGain: this.resolveAutoLevelGain(this.currentProject) },
      });
    }
  }

  /** Envía TODO el estado de la canción al motor (carga, importación, reapertura). */
  public updateProjectConfig(project: SongProject): void {
    const prevProjectId = this.currentProject?.id;
    if (prevProjectId && prevProjectId !== project.id) {
      this.playIntentGen++;
      this.playPendingProjectId = null;
      this.playPendingGen = -1;
    }
    this.currentProject = project;
    this.pendingAutoLevelSync = false;
    this.controlSync.syncAll(project);
  }

  /**
   * Envía solo lo que cambió entre dos versiones de la canción (un fader, un solo…). Las órdenes salen en orden y
   * una a una. Devuelve las órdenes generadas (la interfaz las usa para decidir cuándo guardar).
   */
  public applyProjectChange(prev: SongProject, next: SongProject): ControlOp[] {
    this.currentProject = next;
    this.pendingAutoLevelSync = false;
    return this.controlSync.applyChange(prev, next);
  }

  /**
   * Estado de la cola de controles de la mezcla: `idle` = el motor confirmó todas las órdenes enviadas; `errors` =
   * órdenes que rechazó desde el arranque. El puente remoto lo usa para no responder «applied» antes del acuse.
   */
  public getControlStatus(): { idle: boolean; errors: number } {
    return { idle: this.controlSync.queue.isIdle(), errors: this.controlSync.queue.errorCount };
  }

  public checkProjectCacheStatus(project: SongProject): Promise<CacheStatus> {
    return this.cache.checkProjectCacheStatus(project);
  }

  /** Genera la caché PCM nativa; nunca dos decodificaciones a la vez del mismo proyecto. */
  public generateNativeCacheForProject(
    project: SongProject,
    onProgress?: (percent: number, text: string) => void,
    options?: { askForFolder?: boolean }
  ): Promise<boolean> {
    return this.cache.generateNativeCacheForProject(project, onProgress, options);
  }

  public async loadProject(
    project: SongProject,
    onProgressOrBuffers?: ((percent: number, text: string) => void) | unknown
  ): Promise<{ peaksMap: Map<string, number[]>; wasCancelled: boolean }> {
    const invoke = getInvoke();
    const peaksMap = new Map<string, number[]>();
    if (!invoke) return { peaksMap, wasCancelled: false };

    const onProgress =
      typeof onProgressOrBuffers === 'function'
        ? (onProgressOrBuffers as (percent: number, text: string) => void)
        : undefined;

    const prevProjectId = this.currentProject?.id;
    if (prevProjectId && prevProjectId !== project.id) {
      this.playIntentGen++;
      this.playPendingProjectId = null;
      this.playPendingGen = -1;
    }
    this.currentProject = project;
    debugMode.trace('carga', () => `loadProject ${project.id} («${project.title}», ${project.tracks.length} pistas)`);

    // Si el proyecto se está importando actualmente en segundo plano, no iniciar una segunda importación:
    if (this.isProjectImporting(project.id)) {
      console.info(`[NativeAudioEngine] loadProject pospuesto: '${project.id}' se está decodificando actualmente.`);
      return { peaksMap, wasCancelled: false };
    }

    const existingPromise = this.loadingPromises.get(project.id);
    if (existingPromise) {
      return existingPromise;
    }

    const loadTask = (async () => {
      const padOnly = isPadOnlySong(project);
      if (!padOnly) {
        onProgress?.(10, `Verificando caché nativa para "${project.title}"...`);

        const cacheStatus = await this.checkProjectCacheStatus(project);
        if (!cacheStatus.isReady && project.tracks.length > 0) {
          if (this.isProjectImporting(project.id)) {
            return { peaksMap, wasCancelled: false };
          }
          onProgress?.(20, 'Generando caché PCM nativa...');
          const success = await this.generateNativeCacheForProject(project, onProgress);
          if (!success) {
            this.loadedProjectId = null;
            // Si `generateNativeCacheForProject` ya avisó del error real, no pisar ese toast con el mensaje genérico.
            if (!this.cache.getLastCacheError(project.id)) {
              this.onNoticeCallback?.(`La canción "${project.title}" no dispone de caché PCM nativa.`);
            }
            return { peaksMap, wasCancelled: false };
          }
        }
      }

      // El stop de un cambio de canción debe haber llegado al motor antes que esta carga (si no, pararía la nueva).
      await this.settlePendingStop();
      // Mientras esperaba la caché el usuario pudo elegir otra canción: montar esta ahora detendría el audio y
      // pisaría la elegida (la última orden es la que manda).
      if (this.currentProject?.id !== project.id) {
        debugMode.trace('carga', () => `loadProject ${project.id} descartado antes de montar: la canción elegida ahora es ${this.currentProject?.id}`);
        return { peaksMap, wasCancelled: true };
      }
      onProgress?.(70, 'Cargando pistas en motor nativo...');
      const nativeSections = (project.sections || []).map((s) => ({
        id: s.id,
        name: s.name,
        code: (s as any).code || null,
        startSec: s.startTimeSec,
        endSec: s.endTimeSec,
      }));

      try {
        const loadRes: any = await invoke('audio_load_project', {
          projectId: project.id,
          bpm: project.bpm || 120,
          beatsPerBar: project.beatsPerBar || 4,
          sections: nativeSections,
          quantizeMode: project.quantizeMode || 'section-end',
          // La mezcla de cada pista viaja con la carga: ninguna nace a ganancia 1 ni con el bus deducido del ID.
          trackControls: project.tracks.map(initialTrackControl),
          padConfig: padConfigFromProject(project),
          padPackId: padOnly ? project.padPackId ?? null : null,
        });

        // El motor tiene ahora esta canción (aunque ya no sea la elegida): `loadedProjectId` dice la verdad y Play
        // vuelve a montar la elegida si no coincide.
        this.loadedProjectId = project.id;
        this.reportedDeadTracks.clear();
        if (this.currentProject && this.currentProject.id !== project.id) {
          debugMode.alarm('carga-vieja-pisa-a-la-nueva', `terminó la carga de ${project.id} pero la canción actual ya es ${this.currentProject.id}`);
          this.poller?.invalidate();
          return { peaksMap, wasCancelled: true };
        }
        debugMode.trace('carga', () => `loadProject ${project.id} terminado en el motor`);
        this.poller?.invalidate();
        this.lastDurationSec = loadRes?.durationSec || project.durationSec || 0;

        const sr = loadRes?.sampleRate || 48000;
        const totFrames = loadRes?.totalFrames || Math.round(this.lastDurationSec * sr);
        const trackPeaksObj = loadRes?.trackPeaks || {};
        for (const trk of project.tracks) {
          const pks = trackPeaksObj[trk.id];
          if (Array.isArray(pks) && pks.length > 0) {
            peaksMap.set(trk.id, pks);
            trk.peaks = pks;
          } else if (trk.peaks && trk.peaks.length > 0) {
            peaksMap.set(trk.id, trk.peaks);
          }
          if (!trk.pcm && totFrames > 0) {
            trk.pcm = {
              sampleRate: sr,
              channels: 2,
              frames: totFrames,
              version: 1,
            };
          }
        }

        this.updateProjectConfig(project);
        this.notifyCache();

        onProgress?.(100, `Cargadas ${loadRes?.trackCount || project.tracks.length} pistas.`);

        if (this.consumePlayPending(project.id)) {
          await this.play();
        }
      } catch (err: any) {
        this.loadedProjectId = null;
        console.error('[NativeAudioEngine] Error al cargar proyecto en Rust:', err);
        this.onNoticeCallback?.(`Error al cargar pistas en motor nativo: ${err}`);
        throw err;
      }

      return { peaksMap, wasCancelled: false };
    })();

    this.loadingPromises.set(project.id, loadTask);
    try {
      return await loadTask;
    } finally {
      this.loadingPromises.delete(project.id);
    }
  }

  public async preloadProject(project: SongProject): Promise<void> {
    if (isPadOnlySong(project)) return;
    const invoke = getInvoke();
    if (!invoke) return;
    try {
      if (this.isProjectImporting(project.id)) return;
      const cacheStatus = await this.checkProjectCacheStatus(project);
      if (!cacheStatus.isReady) {
        console.info(`[NativeAudioEngine] Preload omitido para '${project.id}' (caché aún no lista)`);
        return;
      }
      await invoke('audio_preload_project', { projectId: project.id });
    } catch (err: any) {
      console.warn('[NativeAudioEngine] Error al precargar proyecto:', err);
    }
  }

  public async switchSong(project: SongProject): Promise<void> {
    const invoke = getInvoke();
    if (!invoke) return;
    try {
      await invoke('audio_switch_to_preloaded');
      const prevProjectId = this.currentProject?.id;
    if (prevProjectId && prevProjectId !== project.id) {
      this.playIntentGen++;
      this.playPendingProjectId = null;
      this.playPendingGen = -1;
    }
    this.currentProject = project;
      this.loadedProjectId = project.id;
      this.updateProjectConfig(project);
      this.notifyCache();
    } catch (err) {
      // Sin canción precargada (o el motor la rechazó): se monta desde cero. Se anota para el diagnóstico,
      // porque así el cambio deja de ser instantáneo.
      console.warn('[NativeAudioEngine] No se pudo pasar a la canción precargada; se carga de nuevo:', err);
      flightRecorder.record('precarga', `cambio sin precarga a ${project.id}: ${err instanceof Error ? err.message : String(err)}`);
      await this.loadProject(project);
    }
  }

  // ===========================================================================
  // MÉTODOS DE COMPATIBILIDAD CON VISTAS (Mixer, Timeline, Setlist, Modales)
  // ===========================================================================
  /**
   * Niveles reales medidos por el motor nativo (pico post-fader con caída de ~20 dB/s).
   * Incluye las pistas de la canción mostrada; una pista que no está sonando da 0.
   */
  public getTrackMeters(): MetersSnapshot {
    const isPlaying = this.currentTransport.isPlaying;
    if (!isPlaying) this.meterBallistics.reset();
    const ids = this.currentProject
      ? isPadOnlySong(this.currentProject)
        ? ['__pad__']
        : this.currentProject.tracks.map((t) => t.id)
      : [];
    const snap = this.meterBallistics.snapshot(ids, meterNow(), isPlaying);
    return { ...snap, autoLevelGain: this.lastTotalAutoGain };
  }

  public isProjectPcmReady(song: SongProject): boolean {
    if (!song.tracks || song.tracks.length === 0) return true;
    return song.tracks.every((t) => Boolean(t.pcm && t.pcm.frames > 0));
  }

  public getSongRamCacheInfo(song: SongProject): {
    isReady: boolean;
    isCached: boolean;
    isPreloading: boolean;
    cachedCount: number;
    totalCount: number;
    cachedBytes: number;
    skippedByRamBudget: boolean;
  } {
    const ready = this.isProjectPcmReady(song);
    const totalCount = song.tracks?.length || 0;
    return {
      isReady: ready,
      isCached: ready,
      isPreloading: this.isProjectImporting(song.id),
      cachedCount: ready ? totalCount : 0,
      totalCount,
      cachedBytes: 0,
      skippedByRamBudget: false,
    };
  }

  public getProjectPcmEstimatedMB(song: SongProject): number {
    const liveInfo = this.cache.getNativeCacheInfo(song.id);
    if (liveInfo && liveInfo.sizeBytes > 0) {
      return Math.max(1, Math.round(liveInfo.sizeBytes / (1024 * 1024)));
    }
    const bytes = song.tracks.reduce((sum, t) => {
      const frames = t.pcm?.frames || 0;
      const bytesPerFrame = t.pcm?.channels === 1 ? 2 : 4;
      return sum + frames * bytesPerFrame;
    }, 0);
    return bytes > 0 ? Math.max(1, Math.round(bytes / (1024 * 1024))) : 0;
  }

  public setPriorityProjectIds(_ids: string[]): void {}

  /**
   * La pista deja de ser del proyecto: se silencia YA en el motor (sigue montada hasta volver a montar la canción) y
   * su caché queda ignorada en la próxima carga, que solo monta las pistas del proyecto (manifiesto).
   */
  public removeTrack(trackId: string): void {
    debugMode.trace('carga', () => `removeTrack ${trackId}`);
    this.controlSync.enqueue({
      key: `track:${trackId}`,
      cmd: 'audio_set_track_controls',
      args: { trackId, muted: true, monitor: false },
    });
  }

  public evictSongFromRamCache(_projectId: string): void {}

  public mountDecodedTrack(_track: TrackChannel, _buffer: AudioBuffer): void {}

  public async decodeStemBuffer(
    _rawBuf: ArrayBuffer,
    _name: string,
    _isMono?: boolean
  ): Promise<{ audioBuffer: AudioBuffer; peaks: number[]; durationSec: number }> {
    return {
      audioBuffer: {} as any,
      peaks: new Array(320).fill(0.2),
      durationSec: 180,
    };
  }

  public getCachedProjectBuffers(_projectId: string): Map<string, AudioBuffer> | null {
    return null;
  }

  public hasFullProjectInCache(_project: SongProject): boolean {
    return true;
  }

  public storeProjectBuffersInRamCache(_projectId: string, _map: Map<string, AudioBuffer>): void {}
}

export const nativeAudioEngine = new NativeAudioEngine();

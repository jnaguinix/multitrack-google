import { memo, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { logAsyncError } from '../../src/utils/asyncErrors';
import { chooseSelectedDevice, chooseSelectedHost, resolveActiveDevice } from './deviceSelection';
import { AudioRoutingPanel } from './AudioRoutingPanel';
import { AudioDiagnostics, type AudioStreamStatsSnapshot } from './AudioDiagnostics';
import DesktopUpdates from './DesktopUpdates';
import { Sliders, Volume2, RefreshCw } from 'lucide-react';
import { Dialog, DialogBody, DialogFooter, DialogHeader } from '../../src/components/ui/Dialog';
import { loadAllProjectsFromDb } from '../../src/storage/projectDb';
import { SongProject } from '../../src/types/project';
import './connection.css';

type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

/** Por debajo de esta frecuencia la salida no sirve para música (el motor también lo exige). */
const MIN_WORK_SAMPLE_RATE = 44100;

interface AudioDeviceInfo {
  id: string;
  name: string;
  host: string;
  isDefault: boolean;
  channels: number;
  defaultSampleRate: number;
  supportedSampleRates: number[];
  minBufferSize: number | null;
  maxBufferSize: number | null;
  sampleFormat: string;
}

interface AudioSettings {
  host: string;
  deviceName: string | null;
  sampleRate: number | null;
  bufferSize: number | null;
  testChannel: number | null;
}

interface PlaybackStateSnapshot {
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
  /** El dispositivo que el motor tiene REALMENTE abierto (no el elegido en la lista). */
  openDevice?: { host?: string; name: string; sampleRate: number; channels: number } | null;
}

interface TestToneResult {
  success: boolean;
  channel: number;
  channels: number;
  sampleRate: number;
  durationMs: number;
}

interface Props {
  triggerHost: HTMLElement | null;
}

const host = window as Window & { __TAURI__?: { core: { invoke: Invoke } } };
const invoke = host.__TAURI__?.core.invoke;

export default memo(function DesktopAudioSettings({ triggerHost }: Props) {
  // El sondeo del estado solo corre con el diálogo abierto: consultar el motor también pone a cero los picos de los medidores.
  const [isOpen, setIsOpen] = useState(false);
  const [hosts, setHosts] = useState<string[]>(['WASAPI']);
  const [devices, setDevices] = useState<AudioDeviceInfo[]>([]);
  const [selectedHost, setSelectedHost] = useState('WASAPI');
  const [selectedDeviceName, setSelectedDeviceName] = useState<string>('');
  const [testingChannel, setTestingChannel] = useState<number | null>(null);
  const testRunIdRef = useRef(0);
  const [savingNotice, setSavingNotice] = useState('');
  const [statusNotice, setStatusNotice] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [updatesEnabled, setUpdatesEnabled] = useState(false);
  const [remoteRunning, setRemoteRunning] = useState(false);

  const [stats, setStats] = useState<AudioStreamStatsSnapshot>({
    underruns: 0,
    callbacks: 0,
    maxCallbackDurationUs: 0,
    minRingBufferLevelMs: null,
  });

  const pollStats = async () => {
    if (!invoke) return;
    try {
      const s = await invoke<AudioStreamStatsSnapshot>('audio_get_stats');
      if (s) setStats(s);
    } catch (err) {
      logAsyncError('leer las estadísticas de audio')(err);
    }
  };

  const handleResetStats = async () => {
    if (!invoke) return;
    try {
      await invoke('audio_reset_stats');
      const s = await invoke<AudioStreamStatsSnapshot>('audio_get_stats');
      if (s) setStats(s);
    } catch (err) {
      logAsyncError('reiniciar las estadísticas de audio')(err);
    }
  };

  const [songProjects, setSongProjects] = useState<SongProject[]>([]);
  const [playbackState, setPlaybackState] = useState<PlaybackStateSnapshot>({
    isPlaying: false,
    positionSec: 0,
    durationSec: 0,
    currentFrame: 0,
    totalFrames: 0,
    underruns: 0,
    callbacks: 0,
    maxCallbackDurationUs: 0,
  });
  const activeDevice = resolveActiveDevice(selectedDeviceName, devices);
  // El dispositivo o controlador guardado que no está disponible se conserva (no se pisa) y se avisa.
  const savedHostMissing =
    Boolean(selectedHost) && !hosts.some((h) => h.toLowerCase() === selectedHost.toLowerCase());
  const savedDeviceMissing = Boolean(selectedDeviceName) && !devices.some((d) => d.name === selectedDeviceName);

  const loadAudioConfig = async () => {
    if (!invoke) return;
    setIsLoading(true);
    setStatusNotice('');
    try {
      const [availableHosts, savedConfig] = await Promise.all([
        invoke<string[]>('audio_list_hosts').catch(() => ['WASAPI']),
        invoke<AudioSettings>('audio_get_config').catch(() => ({
          host: 'WASAPI',
          deviceName: null,
          sampleRate: null,
          bufferSize: null,
          testChannel: 0,
        })),
      ]);

      setHosts(availableHosts);
      const { host: effectiveHost, missing: hostMissing } = chooseSelectedHost(
        savedConfig.host,
        availableHosts
      );
      setSelectedHost(effectiveHost);

      const availableDevices = hostMissing
        ? []
        : await invoke<AudioDeviceInfo[]>('audio_list_devices', { host: effectiveHost }).catch(() => []);
      setDevices(availableDevices);

      try {
        const projs = await loadAllProjectsFromDb();
        setSongProjects(projs);
      } catch (err) {
        logAsyncError('leer la biblioteca en Ajustes de audio')(err);
      }

      try {
        const remote = await invoke<{ updatesEnabled?: boolean; connection?: unknown }>('remote_status');
        setUpdatesEnabled(Boolean(remote?.updatesEnabled));
        setRemoteRunning(Boolean(remote?.connection));
      } catch {
        // catch-ok: si el estado remoto no responde, solo se oculta el botón de actualización
        setUpdatesEnabled(false);
        setRemoteRunning(false);
      }

      setSelectedDeviceName(chooseSelectedDevice(savedConfig.deviceName, availableDevices).name);
    } catch (err) {
      setStatusNotice('Error al consultar dispositivos de audio.');
      console.warn('Audio settings load error:', err);
    } finally {
      setIsLoading(false);
    }
  };

  const handleHostChange = async (hostName: string) => {
    setSelectedHost(hostName);
    setStatusNotice('');
    if (!invoke) return;
    const missing = !hosts.some((h) => h.toLowerCase() === hostName.toLowerCase());
    if (missing) {
      setDevices([]);
      setSelectedDeviceName('');
      return;
    }
    try {
      const devList = await invoke<AudioDeviceInfo[]>('audio_list_devices', { host: hostName });
      setDevices(devList);
      const def = devList.find((d) => d.isDefault) || devList[0];
      setSelectedDeviceName(def ? def.name : '');
      if (devList.length === 0) {
        setStatusNotice(
          `No se detectó ninguna interfaz en modo ${hostName}. Conecta tu interfaz USB con su driver instalado o elige WASAPI.`
        );
      }
    } catch (err) {
      logAsyncError('listar los dispositivos de audio')(err);
      setDevices([]);
      setSelectedDeviceName('');
      setStatusNotice(`No se pudieron listar los dispositivos de ${hostName}.`);
    }
  };

  const handleDeviceChange = (deviceName: string) => {
    setSelectedDeviceName(deviceName);
  };

  useEffect(() => {
    if (invoke) {
      void loadAudioConfig();
    }
  }, []);

  useEffect(() => {
    let timer: number | null = null;
    if (invoke && isOpen) {
      timer = window.setInterval(async () => {
        try {
          const pb = await invoke<PlaybackStateSnapshot>('audio_get_playback_state');
          if (pb) setPlaybackState(pb);
          const s = await invoke<AudioStreamStatsSnapshot>('audio_get_stats');
          if (s) setStats(s);
        } catch (err) {
          logAsyncError('sondeo del estado en Ajustes de audio')(err);
        }
      }, 250);
    }
    return () => {
      if (timer) clearInterval(timer);
      testRunIdRef.current += 1;
      setTestingChannel(null);
    };
  }, [isOpen]);

  const waitMs = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));

  /**
   * Prueba una salida física:
   * - Mono `[ch]`: tono de 440 Hz durante 1 s en esa salida.
   * - Estéreo `[chL, chR]`: barrido automático Izquierda (440 Hz, 600 ms) → Derecha (523 Hz, 600 ms).
   */
  const handleTestOutput = async (channels: number[]) => {
    if (!invoke || !activeDevice || channels.length === 0) return;
    const runId = ++testRunIdRef.current;

    try {
      if (channels.length >= 2) {
        const [chL, chR] = channels;
        setTestingChannel(chL);
        setStatusNotice(`Probando Salida ${chL + 1} (Izq., 440 Hz)...`);
        await invoke<TestToneResult>('audio_test_tone', {
          host: selectedHost,
          deviceName: activeDevice.name,
          channel: chL,
          frequency: 440.0,
          durationMs: 600,
        });
        void pollStats();
        await waitMs(700);
        if (testRunIdRef.current !== runId) return;

        setTestingChannel(chR);
        setStatusNotice(`Probando Salida ${chR + 1} (Der., 523 Hz)...`);
        await invoke<TestToneResult>('audio_test_tone', {
          host: selectedHost,
          deviceName: activeDevice.name,
          channel: chR,
          frequency: 523.25,
          durationMs: 600,
        });
        void pollStats();
        await waitMs(650);
        if (testRunIdRef.current !== runId) return;

        setTestingChannel(null);
        setStatusNotice(`Barrido completado en Salida ${chL + 1}–${chR + 1}.`);
        void pollStats();
      } else {
        const ch = channels[0];
        setTestingChannel(ch);
        setStatusNotice(`Probando Salida ${ch + 1} (440 Hz)...`);
        await invoke<TestToneResult>('audio_test_tone', {
          host: selectedHost,
          deviceName: activeDevice.name,
          channel: ch,
          frequency: 440.0,
          durationMs: 1000,
        });
        void pollStats();
        await waitMs(1050);
        if (testRunIdRef.current !== runId) return;

        setTestingChannel(null);
        setStatusNotice(`Tono completado en Salida ${ch + 1}.`);
        void pollStats();
      }
    } catch (err) {
      if (testRunIdRef.current !== runId) return;
      setTestingChannel(null);
      setStatusNotice(`Fallo al reproducir tono: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleSaveConfig = async () => {
    if (!invoke) return;
    setSavingNotice('Guardando...');
    try {
      const settingsToSave: AudioSettings = {
        host: selectedHost,
        // El guardado ausente se conserva tal cual: sustituirlo mandaría el click y la guía a otra salida.
        deviceName: activeDevice ? activeDevice.name : selectedDeviceName || null,
        // Una salida a menos de 44,1 kHz (formato de teléfono de unos auriculares con micrófono) no es una frecuencia
        // de trabajo: se deja vacío y el motor usa 48 kHz.
        sampleRate: activeDevice && activeDevice.defaultSampleRate >= MIN_WORK_SAMPLE_RATE ? activeDevice.defaultSampleRate : null,
        bufferSize: null,
        testChannel: 0,
      };

      await invoke('audio_set_config', { settings: settingsToSave });
      setSavingNotice('Guardado');
      setTimeout(() => setSavingNotice(''), 2500);
    } catch (err) {
      setSavingNotice(`Error: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  return (
    <>
      {triggerHost &&
        createPortal(
          <button
            type="button"
            className="lt-control lt-icon-control"
            aria-label="Audio"
            title="Audio"
            onClick={() => {
              setIsOpen(true);
              void loadAudioConfig();
            }}
          >
            <Sliders size={17} aria-hidden="true" />
          </button>,
          triggerHost
        )}

      {isOpen && (
        <Dialog label="Audio" size="lg" onClose={() => setIsOpen(false)}>
          <DialogHeader title="Audio" icon={Volume2} onClose={() => setIsOpen(false)} />
          <DialogBody className="space-y-3">
        {/* 2. Dispositivo, en una sola fila: driver (estrecho), dispositivo (ancho) y refrescar */}
        <div className="flex items-center gap-2">
          <div className="w-28 shrink-0">
            <select
              value={selectedHost}
              onChange={(e) => void handleHostChange(e.target.value)}
              className="w-full bg-studio-strip border border-studio-line rounded-lg px-2.5 py-1.5 text-xs text-neutral-200 focus:outline-none focus:border-neutral-500 cursor-pointer"
            >
              {savedHostMissing && (
                <option value={selectedHost}>{selectedHost} (no disponible)</option>
              )}
              {hosts.map((h) => (
                <option key={h} value={h}>
                  {h}
                </option>
              ))}
            </select>
          </div>
          <div className="flex-1 min-w-0">
            <select
              value={selectedDeviceName}
              onChange={(e) => handleDeviceChange(e.target.value)}
              className="w-full bg-studio-strip border border-studio-line rounded-lg px-2.5 py-1.5 text-xs text-neutral-200 focus:outline-none focus:border-neutral-500 truncate cursor-pointer"
            >
              {savedDeviceMissing && (
                <option value={selectedDeviceName}>{selectedDeviceName} (desconectado)</option>
              )}
              {devices.map((d) => (
                <option key={d.name} value={d.name}>
                  {d.name} {d.isDefault ? '(Predeterminado)' : ''}
                </option>
              ))}
            </select>
          </div>
          <button
            type="button"
            onClick={() => void loadAudioConfig()}
            title="Refrescar lista de dispositivos"
            className="p-2 rounded-lg bg-studio-strip hover:bg-neutral-800 border border-studio-line text-neutral-400 hover:text-white shrink-0 cursor-pointer transition-colors"
          >
            <RefreshCw size={13} className={isLoading ? 'animate-spin' : ''} />
          </button>
        </div>

        {/* 3. Resumen del dispositivo, en una sola línea de texto pequeño */}
        {savedHostMissing && (
          <p className="text-xs text-amber-400">
            El controlador «{selectedHost}» no está disponible en este equipo o compilación. Elige «WASAPI» para usar el
            audio de Windows o abre una compilación con soporte ASIO.
          </p>
        )}
        {savedDeviceMissing && (
          <p className="text-xs text-amber-400">
            «{selectedDeviceName}» no está conectado. Se conserva como dispositivo guardado: conéctalo y pulsa «Refrescar», o
            elige otro dispositivo para cambiarlo.
          </p>
        )}
        {activeDevice && (
          <div className="text-[11px] text-neutral-400 font-mono">
            {activeDevice.channels} salidas · {activeDevice.defaultSampleRate.toLocaleString('es-ES')} Hz · búfer {activeDevice.minBufferSize ?? 480} ({Math.round(((activeDevice.minBufferSize ?? 480) / (activeDevice.defaultSampleRate || 48000)) * 1000)} ms) · {activeDevice.sampleFormat || 'f32'}
          </div>
        )}
        {playbackState?.openDevice && (
          <div className="text-[11px] text-neutral-400 font-mono">
            Abierto ahora: {playbackState.openDevice.host ? `${playbackState.openDevice.host} · ` : ''}
            {playbackState.openDevice.name} · {playbackState.openDevice.sampleRate.toLocaleString('es-ES')} Hz ·{' '}
            {playbackState.openDevice.channels} {playbackState.openDevice.channels === 1 ? 'salida' : 'salidas'}
          </div>
        )}
        {playbackState?.openDevice &&
          activeDevice &&
          (playbackState.openDevice.name !== activeDevice.name ||
            (playbackState.openDevice.host &&
              playbackState.openDevice.host.toLowerCase() !== selectedHost.toLowerCase())) && (
          <div role="alert" className="text-[12px] text-amber-400">
            El motor está usando «{playbackState.openDevice.name}» ({playbackState.openDevice.host || 'WASAPI'}), no «
            {activeDevice.name}» ({selectedHost}). Con el audio detenido, pulsa Guardar para cambiar de dispositivo.
            {playbackState.isPlaying ? ' Ahora suena algo: detén la reproducción primero.' : ''}
          </div>
        )}
        {activeDevice && activeDevice.defaultSampleRate < MIN_WORK_SAMPLE_RATE && (
          <div role="alert" className="text-[12px] text-amber-400">
            Windows tiene esta salida a {activeDevice.defaultSampleRate.toLocaleString('es-ES')} Hz (formato de teléfono). La música sonaría
            mal o en cámara lenta. En Sonido de Windows → Reproducción → Propiedades → Opciones avanzadas, elige 48 000 Hz y cierra
            lo que use el micrófono de esos auriculares.
          </div>
        )}

        {/* 4. Ruteo de salidas: modular por instrumento, adaptado a los canales reales del dispositivo */}
        {activeDevice && (
          <AudioRoutingPanel
            invoke={invoke}
            host={selectedHost}
            deviceName={activeDevice.name}
            isPlaying={Boolean(playbackState?.isPlaying)}
            onTestOutput={(channels) => void handleTestOutput(channels)}
            testingChannel={testingChannel}
          />
        )}

        {statusNotice && (
          <p className="text-[11px] text-neutral-400" role="status">
            {statusNotice}
          </p>
        )}

        {/* 6. Sección plegable «Diagnóstico», cerrada por defecto */}
        <AudioDiagnostics
          invoke={invoke}
          stats={stats}
          playbackState={playbackState}
          device={activeDevice}
          validProjectIds={songProjects.map((p) => p.id)}
          onResetStats={() => void handleResetStats()}
        />

        {/* 7. Versión instalada y actualizaciones automáticas desde GitHub Releases */}
        {invoke && (
          <DesktopUpdates
            invoke={invoke}
            enabled={updatesEnabled}
            canUpdate={() => !playbackState.isPlaying && !remoteRunning}
          />
        )}

          </DialogBody>

          {/* 7. Pie: aviso de guardado a la izquierda; «Cancelar» y «Guardar» a la derecha */}
          <DialogFooter>
            <span className="mr-auto self-center text-xs text-neutral-400" role="status">
              {savingNotice}
            </span>
            <button type="button" onClick={() => setIsOpen(false)} className="lt-control">
              Cancelar
            </button>
            <button type="button" onClick={() => void handleSaveConfig()} className="lt-control lt-btn-primary">
              Guardar
            </button>
          </DialogFooter>
        </Dialog>
      )}
    </>
  );
});

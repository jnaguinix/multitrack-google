
import { memo, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Wifi } from 'lucide-react';
import type { SongProject } from '../../src/types/project';
import { audioEngine } from '../../src/audio/audioEngine';
import { debugMode } from '../../src/utils/debugMode';
import { applyMix, matches, receiptFor, snapshot, targets, trackIdentity } from './remoteState';
import type { Clock, Dispatch, Receipt, Source } from './remoteState';
import { Dialog, DialogBody, DialogHeader } from '../../src/components/ui/Dialog';
import DesktopUpdates from './DesktopUpdates';
import { previewInvoke } from './previewInvoke';
import { ALARM_AFTER_FAILURES, createBridgeLoop, describeError } from './bridgeLoop';
import './connection.css';

type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;
type Role = 'monitor' | 'mixer';
type Device = { id: number; role: Role; address: string };
type Pairing = { role: Role; url: string };
type RemoteConfig = { mixerPin: string; autoStart: boolean; preferredAddress: string | null };
type Connection = { epoch: string; baseUrl: string; mixerPin: string; devices: Device[]; pairings: Pairing[] };
type Status = { interfaces: { name: string; address: string }[]; connection: Connection | null; updatesEnabled: boolean; config: RemoteConfig };
type Exchange = { commands: Dispatch[]; devices: Device[] };
type Props = Pick<Source, 'project' | 'setlist'> & {
  triggerHost: HTMLElement | null;
  activationCount: Readonly<RefObject<number>>;
  updateProject: (update: (previous: SongProject) => SongProject) => void;
};

const host = window as Window & { __TAURI__?: { core: { invoke: Invoke } } };
// En el servidor de desarrollo (navegador) se usa una simulación solo para ver el diseño.
const invoke = host.__TAURI__?.core.invoke ?? (import.meta.env.DEV ? previewInvoke : undefined);
const EXCHANGE_MS = 100;
const COMMIT_TIMEOUT_MS = 600;
const roleName: Record<Role, string> = { monitor: 'Músicos', mixer: 'Sonidista' };
const roleHint: Record<Role, string> = {
  monitor: 'Solo lectura: tiempo restante, secciones y setlist. Entra directo sin PIN.',
  mixer: 'Controla volumen, paneo, mute y solo. Pide el PIN de Sonidista una sola vez.',
};

/** IP del portátil dentro de una URL de emparejamiento (null si no se puede leer). */
function urlHost(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    // catch-ok: una URL que no se puede leer no tiene nombre de equipo; se muestra sin él
    return null;
  }
}

function errorMessage(error: unknown) {
  return describeError(error);
}

function samePairings(left: Pairing[], right: Pairing[]) {
  return left.length === right.length && left.every((pairing, index) =>
    pairing.role === right[index].role && pairing.url === right[index].url);
}

function sameDevices(left: Device[], right: Device[]) {
  return left.length === right.length && left.every((device, index) =>
    device.id === right[index].id && device.role === right[index].role && device.address === right[index].address);
}

export default memo(function RemoteConnectionBridge({ project, setlist, activationCount, updateProject, triggerHost }: Props) {
  const [open, setOpen] = useState(false);
  const source = useRef({ project, setlist });
  const epoch = useRef<string | null>(null);
  const revision = useRef({ value: 0, identity: '' });
  const [connection, setConnection] = useState<Connection | null>(null);
  const [interfaces, setInterfaces] = useState<Status['interfaces']>([]);
  const [devices, setDevices] = useState<Device[]>([]);
  const [pairings, setPairings] = useState<Pairing[]>([]);
  const [address, setAddress] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [updatesEnabled, setUpdatesEnabled] = useState(false);
  const [config, setConfig] = useState<RemoteConfig>({ mixerPin: '', autoStart: false, preferredAddress: null });
  const [editingPin, setEditingPin] = useState(false);
  const [pinDraft, setPinDraft] = useState('');
  const [copied, setCopied] = useState<string | null>(null);
  // Fallos seguidos del intercambio con el servidor local (0 = todo bien). El servidor sigue encendido mientras tanto.
  const [failures, setFailures] = useState(0);

  useLayoutEffect(() => {
    source.current = { project, setlist };
    if (!epoch.current) return;
    const identity = trackIdentity(project);
    if (identity !== revision.current.identity) {
      revision.current = { identity, value: revision.current.value + 1 };
    }
  }, [project, setlist]);

  function setRemoteConnection(next: Connection | null) {
    if (next && epoch.current !== next.epoch) {
      revision.current = { value: 1, identity: trackIdentity(source.current.project) };
    }
    epoch.current = next?.epoch ?? null;
    setConnection((previous) => previous?.epoch === next?.epoch ? previous : next);
    setDevices(next?.devices ?? []);
    // Los enlaces cambian dentro de la misma conexión (al expulsar un dispositivo se renueva el de su rol): van aparte
    // para no reiniciar el bucle de intercambio, que depende de `connection`.
    const fresh = next?.pairings ?? [];
    setPairings((previous) => samePairings(previous, fresh) ? previous : fresh);
  }

  async function refresh(allowAutoStart = false) {
    if (!invoke) return;
    setBusy(true);
    setNotice('');
    try {
      const status = await invoke<Status>('remote_status');
      setInterfaces(status.interfaces);
      setUpdatesEnabled(status.updatesEnabled);
      if (status.config) setConfig(status.config);
      const preferred = status.config?.preferredAddress;
      const chosenAddress =
        (preferred && status.interfaces.some((entry) => entry.address === preferred) ? preferred : null)
        ?? status.interfaces[0]?.address
        ?? '';
      setAddress((previous) => status.interfaces.some((entry) => entry.address === previous)
        ? previous : chosenAddress);
      if (status.connection) {
        setRemoteConnection(status.connection);
      } else if (allowAutoStart && status.config?.autoStart && chosenAddress) {
        try {
          const started = await invoke<Connection>('remote_start', { address: chosenAddress });
          setRemoteConnection(started);
        } catch (error) {
          console.warn('[OmniTracks LAN] No se pudo iniciar automáticamente el servidor remoto', error);
          setRemoteConnection(null);
        }
      } else {
        setRemoteConnection(null);
      }
    } catch (error) {
      setNotice(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  async function toggle() {
    if (!invoke) return;
    setBusy(true);
    setNotice('');
    try {
      if (connection) {
        setRemoteConnection(null);
        await invoke('remote_stop', { epoch: connection.epoch });
      } else {
        const started = await invoke<Connection>('remote_start', { address });
        setRemoteConnection(started);
        setConfig((prev) => ({ ...prev, mixerPin: started.mixerPin || prev.mixerPin, preferredAddress: address }));
      }
    } catch (error) {
      setNotice(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  async function toggleAutoStart(nextValue: boolean) {
    if (!invoke) return;
    setBusy(true);
    setNotice('');
    try {
      const updated = await invoke<RemoteConfig>('remote_update_config', {
        autoStart: nextValue,
        preferredAddress: address || undefined,
      });
      setConfig(updated);
    } catch (error) {
      setNotice(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  async function saveCustomPin() {
    if (!invoke) return;
    setBusy(true);
    setNotice('');
    try {
      const updated = await invoke<RemoteConfig>('remote_update_config', { mixerPin: pinDraft });
      setConfig(updated);
      setEditingPin(false);
      setPinDraft('');
      setNotice(`PIN de Sonidista actualizado a ${updated.mixerPin}.`);
    } catch (error) {
      setNotice(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  async function regeneratePin() {
    if (!invoke) return;
    setBusy(true);
    setNotice('');
    try {
      const updated = await invoke<RemoteConfig>('remote_regenerate_pin');
      setConfig(updated);
      setEditingPin(false);
      setNotice(`Nuevo PIN de Sonidista: ${updated.mixerPin}. Quien no esté conectado deberá escribirlo.`);
    } catch (error) {
      setNotice(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  async function kick(deviceId: number) {
    if (!invoke || !connection) return;
    setBusy(true);
    try {
      const kicked = devices.find((device) => device.id === deviceId);
      const updated = await invoke<Connection>('remote_kick', { epoch: connection.epoch, deviceId });
      setDevices((previous) => previous.filter((device) => device.id !== deviceId));
      setPairings((previous) => samePairings(previous, updated.pairings) ? previous : updated.pairings);
      if (updated.mixerPin) {
        setConfig((prev) => ({ ...prev, mixerPin: updated.mixerPin }));
      }
      setNotice(kicked?.role === 'mixer'
        ? `Sonidista expulsado. El PIN cambió automáticamente a ${updated.mixerPin} para impedir que vuelva a entrar con el anterior.`
        : 'Dispositivo desconectado.');
    } catch (error) {
      setNotice(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  // Al abrir OmniTracks recupera un servidor activo o lo enciende automáticamente si `autoStart` está activado.
  useEffect(() => { void refresh(true); }, []);

  useEffect(() => {
    if (!invoke || !connection) return;
    const call = invoke;
    const activeEpoch = connection.epoch;
    let disposed = false;
    let previousClock: Clock | undefined;
    let clockRevision = -1;
    let mixerConnected = connection.devices.some((device) => device.role === 'mixer');
    let meterFailed = false;
    let pending: Dispatch[] = [];
    let receipts: Receipt[] = [];
    let deadline = 0;
    let errorsAtDispatch = 0;

    const active = () => !disposed && epoch.current === activeEpoch;
    const stillTargets = (command: Dispatch, current: SongProject | null) =>
      activationCount.current === 0 && targets(command, current, revision.current.value);

    // Un intercambio completo. Si falla lanza: `createBridgeLoop` decide si se reintenta (error pasajero) o se corta
    // (el servidor ya no existe). Un fallo nunca apaga el servidor por sí solo.
    async function exchange() {
      if (!active()) return;
      const transport = audioEngine.getTransportState();
      const current = source.current.project;
      const currentRevision = revision.current.value;
      const awaiting: Dispatch[] = [];
      const engine = audioEngine.getControlStatus();
      for (const command of pending) {
        // «applied» exige el estado ya actualizado Y el acuse del motor (cola de controles vacía, sin rechazos).
        const outcome = receiptFor(command, {
          targets: stillTargets(command, current),
          matches: Boolean(current && matches(command, current)),
          engine,
          errorsAtDispatch,
          pastDeadline: performance.now() >= deadline,
        });
        if (outcome) receipts.push({ id: command.id, outcome });
        else awaiting.push(command);
      }
      pending = awaiting;
      for (const r of receipts) {
        if (r.outcome !== 'applied') debugMode.trace('remoto', () => `comando ${r.id}: acuse «${r.outcome}»`);
      }
      const state = snapshot({ ...source.current, activating: activationCount.current > 0 }, transport, currentRevision,
        clockRevision === currentRevision ? previousClock : undefined, Date.now());
      previousClock = state.clock;
      clockRevision = currentRevision;
      let trackLevels: number[] = [];
      if (mixerConnected && state.clock.playing && !meterFailed) {
        try {
          const { tracks } = audioEngine.getTrackMeters();
          trackLevels = state.tracks.map(({ id }) => Math.round((tracks[id]?.rms ?? 0) * 100));
        } catch (error) {
          meterFailed = true;
          console.warn('[OmniTracks LAN] Medidores remotos suspendidos', error);
        }
      }

      const reply = await call<Exchange>('remote_exchange', {
        epoch: activeEpoch, snapshot: { ...state, levels: trackLevels }, receipts,
      });
      if (!active()) return;
      receipts = [];
      mixerConnected = reply.devices.some((device) => device.role === 'mixer');
      setDevices((previous) => sameDevices(previous, reply.devices) ? previous : reply.devices);
      if (reply.commands.length) {
        debugMode.trace('remoto', () => `${reply.commands.length} comando(s) recibidos del celular`);
        const byControl = new Map<string, Dispatch>();
        const mounting = audioEngine.getTransportState().isMountingSong;
        for (const command of reply.commands) {
          if (mounting || !stillTargets(command, source.current.project)) {
            receipts.push({ id: command.id, outcome: 'stale' });
            continue;
          }
          const key = command.trackId + ':' + command.command.type;
          const previous = byControl.get(key);
          if (previous) receipts.push({ id: previous.id, outcome: 'superseded' });
          byControl.set(key, command);
        }
        const batch = [...byControl.values()];
        if (batch.length) {
          pending = batch;
          deadline = performance.now() + COMMIT_TIMEOUT_MS;
          errorsAtDispatch = audioEngine.getControlStatus().errors;
          updateProject((previous) => {
            if (!active() || activationCount.current > 0 || audioEngine.getTransportState().isMountingSong
              || trackIdentity(previous) !== revision.current.identity) return previous;
            const applicable = batch.filter((command) => stillTargets(command, previous) && !matches(command, previous));
            return applicable.length ? applyMix(previous, applicable) : previous;
          });
        }
      }
    }

    const loop = createBridgeLoop({
      step: exchange,
      active,
      intervalMs: EXCHANGE_MS,
      onDegraded: (seguidos, error) => {
        if (seguidos === 1) console.error('[OmniTracks LAN] Falló un intercambio; se reintenta', error);
        debugMode.trace('remoto', () => `intercambio fallido (${seguidos} seguidos): ${errorMessage(error)}`);
        if (seguidos === ALARM_AFTER_FAILURES) {
          debugMode.alarm('puente-remoto-degradado', `${seguidos} intercambios seguidos fallaron, se sigue reintentando: ${errorMessage(error)}`);
        }
        setFailures(seguidos);
      },
      onRecovered: (seguidos) => {
        debugMode.trace('remoto', () => `intercambio recuperado tras ${seguidos} fallo(s)`);
        setFailures(0);
      },
      onTerminal: (error) => {
        // El servidor ya no existe (apagado o sesión terminada): no hay nada que reintentar.
        console.error('[OmniTracks LAN] El servidor local terminó', error);
        debugMode.alarm('puente-remoto-caido', `el servidor local ya no existe: ${errorMessage(error)}`);
        setFailures(0);
        setRemoteConnection(null);
        setNotice('Se interrumpió la conexión remota: ' + errorMessage(error));
      },
    });
    loop.start();
    return () => {
      disposed = true;
      loop.stop();
      setFailures(0);
    };
  }, [connection, activationCount, updateProject]);

  if (!invoke) return null;

  // La IP con la que se emitieron los enlaces ya no pertenece a ningún adaptador (cambió la red).
  const serverHost = urlHost(pairings[0]?.url ?? '');
  const staleAddress = serverHost && interfaces.length > 0
    && !interfaces.some((entry) => entry.address === serverHost) ? serverHost : null;

  return (
    <>
      {triggerHost && createPortal(
        <button
          type="button"
          className="lt-control lt-remote-trigger"
          data-active={Boolean(connection)}
          data-degraded={Boolean(connection) && failures > 0}
          aria-label={connection ? 'Conexión remota activa' : 'Conexión remota'}
          aria-haspopup="dialog"
          title={connection ? (failures > 0 ? 'Conexión remota · Sin respuesta, reintentando' : 'Conexión remota · Activa') : 'Conexión remota'}
          onClick={() => {
            setOpen(true);
            if (!busy) void refresh();
          }}
        >
          <Wifi size={16} aria-hidden="true" />
          <span>Conexión remota</span>
        </button>,
        triggerHost,
      )}
      {open && (
        <Dialog label="Conexión remota" size="lg" dismissOnBackdrop onClose={() => setOpen(false)}>
          {/* Los atajos de la app (Espacio, números…) no deben dispararse mientras se escribe o se navega aquí. */}
          <div className="lt-remote-content" onKeyDown={(event) => event.stopPropagation()}>
            <DialogHeader title="Conexión remota" onClose={() => setOpen(false)} />
            <DialogBody className="lt-remote-body">
        <p>Las URLs son fijas para guardar en los celulares. Músicos entra directo; Sonidista usa el PIN.</p>
        <div className="lt-remote-options">
          {!connection && (
            <label className="lt-field">
              Interfaz de red
              <select value={address} onChange={(event) => setAddress(event.target.value)} disabled={busy}>
                {interfaces.length === 0 && <option value="">Sin interfaces IPv4 privadas</option>}
                {interfaces.map((entry) => (
                  <option key={entry.address} value={entry.address}>{entry.name} · {entry.address}</option>
                ))}
              </select>
            </label>
          )}
          <button type="button" role="switch" aria-checked={Boolean(connection)} className="lt-control"
            disabled={busy || (!address && !connection)} onClick={() => void toggle()}>
            {connection ? 'Apagar servidor LAN' : 'Encender servidor LAN'}
          </button>
        </div>

        <label className="lt-remote-autostart">
          <input
            type="checkbox"
            checked={config.autoStart}
            disabled={busy}
            onChange={(event) => void toggleAutoStart(event.target.checked)}
          />
          <span>Encender automáticamente al abrir OmniTracks (se detiene solo al actualizar)</span>
        </label>

        <section className="lt-remote-pin-card" aria-label="PIN de Sonidista">
          <div className="lt-remote-pin-head">
            <div>
              <h3>PIN de Sonidista</h3>
              <p className="lt-remote-hint">Los celulares lo recuerdan entre servicios mientras no cambies el PIN ni los expulses.</p>
            </div>
            {!editingPin && (
              <div className="lt-remote-pin-actions">
                <strong className="lt-remote-pin-code select-text" aria-label="PIN actual">{config.mixerPin || '----'}</strong>
                <button
                  type="button"
                  className="lt-control"
                  disabled={busy}
                  onClick={() => {
                    setPinDraft(config.mixerPin);
                    setEditingPin(true);
                  }}
                >
                  Editar
                </button>
                <button type="button" className="lt-control" disabled={busy} onClick={() => void regeneratePin()}>
                  Nuevo PIN
                </button>
              </div>
            )}
          </div>
          {editingPin && (
            <div className="lt-remote-pin-edit">
              <input
                type="text"
                inputMode="numeric"
                maxLength={8}
                placeholder="4 a 8 dígitos"
                aria-label="Nuevo PIN de Sonidista"
                value={pinDraft}
                onChange={(event) => setPinDraft(event.target.value.replace(/\D/g, ''))}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') void saveCustomPin();
                  if (event.key === 'Escape') setEditingPin(false);
                }}
              />
              <button type="button" className="lt-control lt-btn-primary" disabled={busy || pinDraft.length < 4} onClick={() => void saveCustomPin()}>
                Guardar PIN
              </button>
              <button type="button" className="lt-control" disabled={busy} onClick={() => setEditingPin(false)}>
                Cancelar
              </button>
            </div>
          )}
        </section>

        {notice && <p role="status">{notice}</p>}
        {connection && (
          <>
            <p className="lt-remote-status" role="status">
              <span className="lt-remote-dot" aria-hidden="true" />
              Servidor activo en {urlHost(pairings[0]?.url ?? connection.baseUrl) ?? 'la red local'}
            </p>
            {failures > 0 && (
              <p className="lt-remote-warning" role="alert">
                El servidor local no responde (fallos seguidos: {failures}). Sigue encendido y se reintenta solo; los
                teléfonos conectados se mantienen. Si no se recupera, apaga y enciende el servidor.
              </p>
            )}
            {staleAddress && (
              <p className="lt-remote-warning" role="alert">
                La IP de este equipo cambió ({staleAddress} ya no existe). Apaga y enciende el servidor
                para escuchar en la IP actual.
              </p>
            )}
            <div className="lt-remote-pairings">
              {connection.baseUrl && (
                <section>
                  <h3>URL fija principal (para guardar en favoritos)</h3>
                  <p className="lt-remote-hint">Muestra el selector de Músicos y Sonidista. No cambia entre servicios.</p>
                  <div className="lt-remote-url-row">
                    <input aria-label="URL fija principal" readOnly value={connection.baseUrl}
                      onFocus={(event) => event.currentTarget.select()} />
                    <button type="button" className="lt-control lt-btn-primary" onClick={() => {
                      void navigator.clipboard.writeText(connection.baseUrl).then(
                        () => {
                          setCopied('base');
                          setNotice('');
                        },
                        () => setNotice('Selecciona la URL del campo y cópiala a mano.'),
                      );
                    }}>{copied === 'base' ? 'Copiada ✓' : 'Copiar'}</button>
                  </div>
                </section>
              )}
              {pairings.map((pairing) => (
                <section key={pairing.role}>
                  <h3>{roleName[pairing.role]}</h3>
                  <p className="lt-remote-hint">{roleHint[pairing.role]}</p>
                  <div className="lt-remote-url-row">
                    <input aria-label={'URL fija de ' + roleName[pairing.role].toLowerCase()} readOnly value={pairing.url}
                      onFocus={(event) => event.currentTarget.select()} />
                    <button type="button" className="lt-control" onClick={() => {
                      void navigator.clipboard.writeText(pairing.url).then(
                        () => {
                          setCopied(pairing.role);
                          setNotice('');
                        },
                        () => setNotice('Selecciona la URL del campo y cópiala a mano.'),
                      );
                    }}>{copied === pairing.role ? 'Copiada ✓' : 'Copiar'}</button>
                  </div>
                </section>
              ))}
            </div>
            <details className="lt-remote-help">
              <summary>¿No abre el enlace?</summary>
              <ul>
                <li><strong>Misma red.</strong> El teléfono y este equipo deben estar en la misma Wi-Fi.</li>
                <li><strong>Cortafuegos de Windows.</strong> La primera vez, permite OmniTracks en redes privadas.</li>
                <li><strong>Android.</strong> Si el navegador pide acceso a Dispositivos cercanos o a la red local, acéptalo.
                  Si ya lo rechazaste, actívalo en los permisos del navegador y vuelve a abrir el enlace.</li>
              </ul>
            </details>
            <h3>Dispositivos conectados{devices.length > 0 ? ` (${devices.length})` : ''}</h3>
            {devices.length === 0 ? <p>Aún no hay dispositivos conectados. Copia un enlace, envíalo al teléfono (WhatsApp, correo…) y ábrelo ahí.</p> : (
              <ul>
                {devices.map((device) => (
                  <li key={device.id}>
                    <span>
                      <span className="lt-remote-dot" aria-hidden="true" />
                      <strong>{roleName[device.role]}</strong> · {device.address}
                    </span>
                    <button type="button" className="lt-control" disabled={busy} onClick={() => void kick(device.id)}>Expulsar</button>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
        {updatesEnabled && (
          <DesktopUpdates invoke={invoke} canUpdate={() => {
            const transport = audioEngine.getTransportState();
            return !busy && activationCount.current === 0 && !transport.isPlaying && !transport.isMountingSong;
          }} />
        )}
            </DialogBody>
          </div>
        </Dialog>
      )}
    </>
  );
});

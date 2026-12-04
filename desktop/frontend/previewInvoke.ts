/**
 * Simulación del motor remoto SOLO para ver el diseño de «Conexión remota» en el servidor de
 * desarrollo (navegador, sin Tauri). No abre ningún servidor ni usa la red: devuelve datos de ejemplo.
 * Se descarta de la compilación de producción (`import.meta.env.DEV` es falso).
 */
type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

let running = false;
let mixerPin = '4829';
let autoStart = false;
let preferredAddress: string | null = '192.168.0.10';

const connection = () => ({
  epoch: 'vista-previa',
  baseUrl: `http://${preferredAddress ?? '192.168.0.10'}:8765`,
  mixerPin,
  devices: [
    { id: 1, role: 'monitor', address: '192.168.0.23' },
    { id: 2, role: 'mixer', address: '192.168.0.31' },
  ],
  pairings: [
    { role: 'monitor', url: `http://${preferredAddress ?? '192.168.0.10'}:8765/monitor` },
    { role: 'mixer', url: `http://${preferredAddress ?? '192.168.0.10'}:8765/mezclador` },
  ],
});

const currentConfig = () => ({ mixerPin, autoStart, preferredAddress });

export const previewInvoke: Invoke = async <T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
  switch (command) {
    case 'remote_status':
      return {
        interfaces: [
          { name: 'Wi-Fi', address: '192.168.0.10' },
          { name: 'Ethernet', address: '10.0.0.24' },
        ],
        connection: running ? connection() : null,
        updatesEnabled: false,
        config: currentConfig(),
      } as T;
    case 'remote_start':
      if (typeof args?.address === 'string' && args.address) preferredAddress = args.address;
      running = true;
      return connection() as T;
    case 'remote_stop':
      running = false;
      return undefined as T;
    case 'remote_update_config': {
      if (typeof args?.mixerPin === 'string') {
        const clean = args.mixerPin.trim();
        if (!/^\d{4,8}$/.test(clean)) throw new Error('El PIN debe tener entre 4 y 8 números.');
        mixerPin = clean;
      }
      if (typeof args?.autoStart === 'boolean') autoStart = args.autoStart;
      if (typeof args?.preferredAddress === 'string') preferredAddress = args.preferredAddress;
      return currentConfig() as T;
    }
    case 'remote_regenerate_pin': {
      mixerPin = String(1000 + Math.floor(Math.random() * 9000));
      return currentConfig() as T;
    }
    case 'remote_exchange': {
      // Solo para ver el estado degradado en el navegador: `window.__remoteFail = 'pasajero' | 'terminal'`.
      const fail = (window as Window & { __remoteFail?: string }).__remoteFail;
      if (fail === 'pasajero') throw new Error('Tiempo de espera agotado (simulado)');
      if (fail === 'terminal') throw new Error('LAN_APAGADO: El servidor LAN está apagado o la sesión terminó.');
      return {
        commands: [],
        devices: [
          { id: 1, role: 'monitor', address: '192.168.0.23' },
          { id: 2, role: 'mixer', address: '192.168.0.31' },
        ],
      } as T;
    }
    case 'remote_kick':
      mixerPin = String(1000 + Math.floor(Math.random() * 9000));
      return connection() as T;
    default:
      throw new Error(`Vista previa: el comando «${command}» no está simulado.`);
  }
};

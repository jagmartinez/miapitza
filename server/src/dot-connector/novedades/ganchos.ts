import { parseDotConnectorFlag } from '../flag';
import { logDot } from '../log';
import { GANCHOS_COLA_MAX, GANCHOS_EN_VUELO_MAX } from './constantes';

/**
 * Fachada desacoplada de los ganchos de negocio. Solo importa `../flag`, `../log`
 * y `./constantes`: cargarla con el flag apagado es inerte. Cada gancho devuelve
 * `void` al instante, no lanza y agenda el trabajo con `setImmediate`, con
 * concurrencia acotada; lo que desborda se descarta y lo recupera el barrido.
 */

type Trabajo = () => Promise<void>;

const enVuelo = new Set<Promise<void>>();
const cola: Array<{ tipo: string; trabajo: Trabajo }> = [];

const nombreError = (e: unknown): string => (e instanceof Error ? e.name : typeof e);

function arrancar(tipo: string, trabajo: Trabajo): void {
    const corrida = new Promise<void>((r) => setImmediate(r))
        .then(trabajo)
        .catch((e) => logDot('novedad_error', { tipo, error: nombreError(e) }))
        .finally(() => {
            enVuelo.delete(corrida);
            arrancarSiguiente();
        });
    enVuelo.add(corrida);
}

function arrancarSiguiente(): void {
    while (enVuelo.size < GANCHOS_EN_VUELO_MAX && cola.length > 0) {
        const s = cola.shift()!;
        arrancar(s.tipo, s.trabajo);
    }
}

function encolar(tipo: string, trabajo: Trabajo): void {
    if (enVuelo.size < GANCHOS_EN_VUELO_MAX) arrancar(tipo, trabajo);
    else if (cola.length < GANCHOS_COLA_MAX) cola.push({ tipo, trabajo });
    else logDot('novedad_descartada', { tipo });
}

/** Espera a que se vacíen el vuelo y la cola; con `topeMs` vuelve sin lanzar al vencer el tope. */
export async function esperarNovedadesPendientes(topeMs?: number): Promise<void> {
    const vaciar = async (): Promise<void> => {
        while (enVuelo.size > 0 || cola.length > 0) await Promise.allSettled([...enVuelo]);
    };
    if (topeMs === undefined) return vaciar();
    let timer: NodeJS.Timeout | undefined;
    const tope = new Promise<void>((r) => {
        timer = setTimeout(r, topeMs);
        timer.unref();
    });
    try {
        await Promise.race([vaciar().catch(() => undefined), tope]);
    } finally {
        clearTimeout(timer);
    }
}

const encendido = (): boolean => parseDotConnectorFlag(process.env.DOT_CONNECTOR_ENABLED) === true;
const emit = (): typeof import('./emit') => require('./emit') as typeof import('./emit');

function gancho(tipo: string, trabajo: () => Promise<void>): void {
    try {
        if (!encendido()) return;
        encolar(tipo, trabajo);
    } catch (e) {
        logDot('novedad_error', { tipo, error: nombreError(e) });
    }
}

export const dotNovedades = {
    solicitudRh(companyId: number, tipo: 'HORAS_EXTRA' | 'PERMISO', id: number): void {
        gancho('solicitud_rh_nueva', () => emit().emitirSolicitudRh(companyId, tipo, id));
    },
    cajaDescuadrada(companyId: number, turnoId: number, d: { diferencia: number; tolerancia: number; forzado: boolean }): void {
        gancho('caja_descuadrada', () => emit().emitirCajaDescuadrada(companyId, turnoId, d));
    },
    clienteInconforme(companyId: number, encuestaId: number, branchId: number, nps: number): void {
        gancho('cliente_inconforme', () => emit().emitirClienteInconforme(companyId, encuestaId, branchId, nps));
    },
};

/** Para los sitios de llamada: nunca propaga una excepción síncrona. */
export function llamarSinFallo(fn: () => void): void {
    try { fn(); } catch { /* el gancho nunca cambia la operación de negocio */ }
}

export const claveRh = (tipo: 'HORAS_EXTRA' | 'PERMISO', id: number): string => `rh:${tipo}:${id}`;
export const claveCaja = (turnoId: number, motivo: 'FORZADO' | 'RECHAZADO' | 'PROLONGADO'): string => `caja:${turnoId}:${motivo}`;
export const claveEncuesta = (id: number): string => `nps:resp:${id}`;

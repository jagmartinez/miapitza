import { parseDotConnectorFlag } from '../../flag';
import { logDot } from '../../log';
import { CADENCIA_TOLERANCIA_MS, DETECTOR_PRIMERA_MS, DETECTOR_TICK_MS } from '../constantes';
import { dbNow, empresasConConexion } from '../repo';
import type { DotConnectorHandle } from '../../index';
import { detectorBarrido } from './barrido';
import { detectorCaja } from './caja';
import { detectorNps } from './nps';
import { detectorOcupacion } from './ocupacion';
import { detectorStock } from './stock';

/**
 * Motor de detectores en proceso (patrón de `startDotMaintenance`). Con varias
 * réplicas cada una corre su propio ciclo: la corrección no depende del motor
 * sino del compare-and-set de cada detector y de las claves por episodio.
 */
export interface Detector {
    nombre: string;
    cadaMs: number;
    /** Devuelve cuántas novedades creó para la empresa. */
    correr(companyId: number, now: Date): Promise<number>;
}

export const DETECTORES: Detector[] = [detectorBarrido, detectorOcupacion, detectorStock, detectorCaja, detectorNps];

const ultimaGlobal = new Map<string, number>();

const nombreError = (e: unknown): string => (e instanceof Error ? e.name : typeof e);

/** Corre los detectores que ya tocan, por empresa con conexión. Devuelve novedades creadas por detector. */
export async function correrDetectores(
    deps: { detectores?: Detector[]; ultimaCorrida?: Map<string, number> } = {},
): Promise<Record<string, number>> {
    const detectores = deps.detectores ?? DETECTORES;
    const ultima = deps.ultimaCorrida ?? ultimaGlobal;
    const now = await dbNow();
    const toca = detectores.filter((d) => {
        const u = ultima.get(d.nombre);
        return u === undefined || now.getTime() - u >= d.cadaMs - CADENCIA_TOLERANCIA_MS;
    });
    if (toca.length === 0) return {};
    const empresas = await empresasConConexion(now);
    const resultado: Record<string, number> = {};
    if (empresas.length === 0) return resultado;
    for (const d of toca) {
        ultima.set(d.nombre, now.getTime());
        resultado[d.nombre] = 0;
        for (const companyId of empresas) {
            try {
                resultado[d.nombre] += await d.correr(companyId, now);
            } catch (e) {
                logDot('detector_error', { detector: d.nombre, companyId, error: nombreError(e) });
            }
        }
    }
    return resultado;
}

/**
 * Primera corrida `DETECTOR_PRIMERA_MS` después de arrancar y luego cada
 * `DETECTOR_TICK_MS`. El timer no retiene el proceso y los ciclos no se solapan.
 */
export function startDotDetectors(_h: DotConnectorHandle): () => void {
    let corriendo = false;
    let detenido = false;
    let intervalo: NodeJS.Timeout | undefined;

    const tick = async (): Promise<void> => {
        if (corriendo || detenido) return;
        if (parseDotConnectorFlag(process.env.DOT_CONNECTOR_ENABLED) !== true) return;
        corriendo = true;
        try {
            await correrDetectores();
        } catch (e) {
            logDot('detector_error', { detector: 'motor', error: nombreError(e) });
        } finally {
            corriendo = false;
        }
    };
    const run = () => { void tick(); };

    const primera = setTimeout(() => {
        if (detenido) return;
        intervalo = setInterval(run, DETECTOR_TICK_MS);
        intervalo.unref?.();
        run();
    }, DETECTOR_PRIMERA_MS);
    primera.unref?.();

    return () => {
        detenido = true;
        clearTimeout(primera);
        if (intervalo) clearInterval(intervalo);
    };
}

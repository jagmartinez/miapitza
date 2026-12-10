import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

/* eslint-disable @typescript-eslint/no-explicit-any */
const prisma = require('../../../utils/prisma').default as any;
const { fijarRelojNovedades } = require('../../../dot-connector/novedades/repo') as typeof import('../../../dot-connector/novedades/repo');
const motor = require('../../../dot-connector/novedades/detectores') as typeof import('../../../dot-connector/novedades/detectores');
const { DETECTOR_PRIMERA_MS, DETECTOR_TICK_MS, OCUPACION_EVERY_MS, STOCK_EVERY_MS } = require('../../../dot-connector/novedades/constantes') as typeof import('../../../dot-connector/novedades/constantes');

const T0 = 1_800_000_000_000;
let ahora = T0;
const conEmpresas = (ids: number[]) =>
    jest.spyOn(prisma.oAuthGrant, 'findMany').mockResolvedValue(ids.map((companyId) => ({ companyId })) as never);
const det = (nombre: string, cadaMs: number, fn?: (c: number) => Promise<number>) => ({
    nombre, cadaMs, correr: jest.fn(async (c: number, _now?: Date) => (fn ? fn(c) : 1)),
});

beforeEach(() => {
    ahora = T0;
    fijarRelojNovedades(() => new Date(ahora));
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => { fijarRelojNovedades(null); jest.useRealTimers(); });

describe('correrDetectores', () => {
    it('respeta cadaMs con 5 s de tolerancia: tick a 299,998 s → corre ocupación', async () => {
        conEmpresas([1]);
        const ocupacion = det('ocupacion', OCUPACION_EVERY_MS);
        const ultimaCorrida = new Map<string, number>([['ocupacion', T0 - 299_998]]);
        expect(await motor.correrDetectores({ detectores: [ocupacion], ultimaCorrida })).toEqual({ ocupacion: 1 });
        expect(ocupacion.correr).toHaveBeenCalledWith(1, new Date(T0));
        expect(ultimaCorrida.get('ocupacion')).toBe(T0);
        // 294,999 s: aún no toca.
        const otra = new Map<string, number>([['ocupacion', T0 - 294_999]]);
        const o2 = det('ocupacion', OCUPACION_EVERY_MS);
        await motor.correrDetectores({ detectores: [o2], ultimaCorrida: otra });
        expect(o2.correr).not.toHaveBeenCalled();
    });

    it('stock no corre dos veces en 15 min', async () => {
        conEmpresas([1]);
        const stock = det('stock', STOCK_EVERY_MS);
        const ultimaCorrida = new Map<string, number>();
        await motor.correrDetectores({ detectores: [stock], ultimaCorrida });
        ahora += 300_000;
        await motor.correrDetectores({ detectores: [stock], ultimaCorrida });
        ahora += 300_000;
        await motor.correrDetectores({ detectores: [stock], ultimaCorrida });
        expect(stock.correr).toHaveBeenCalledTimes(1);
        ahora += 300_000;
        await motor.correrDetectores({ detectores: [stock], ultimaCorrida });
        expect(stock.correr).toHaveBeenCalledTimes(2);
    });

    it('un detector que lanza no impide a los demás ni a otras empresas', async () => {
        conEmpresas([1, 2]);
        const roto = det('roto', 1000, async (c) => { if (c === 1) throw new TypeError('boom'); return 5; });
        const sano = det('sano', 1000);
        const r = await motor.correrDetectores({ detectores: [roto, sano], ultimaCorrida: new Map() });
        expect(r).toEqual({ roto: 5, sano: 2 });
        expect(roto.correr).toHaveBeenCalledTimes(2);
        const logs = (console.log as jest.Mock).mock.calls.map((c: any[]) => JSON.parse(String(c[0])));
        expect(logs).toContainEqual(expect.objectContaining({ event: 'detector_error', detector: 'roto', companyId: 1, error: 'TypeError' }));
    });

    it('sin empresas con conexión no corre nada', async () => {
        conEmpresas([]);
        const d = det('x', 1000);
        expect(await motor.correrDetectores({ detectores: [d], ultimaCorrida: new Map() })).toEqual({});
        expect(d.correr).not.toHaveBeenCalled();
    });
});

describe('startDotDetectors', () => {
    const handle = { router: null as never, cfg: {} as never, stop: () => undefined };
    const flush = async () => { for (let i = 0; i < 80; i += 1) await Promise.resolve(); };

    it('primera corrida a los 60 s, no solapa y stop() detiene', async () => {
        process.env.DOT_CONNECTOR_ENABLED = 'true';
        jest.useFakeTimers({ doNotFake: ['setImmediate'] });
        const grants = conEmpresas([1]);
        let liberar: () => void = () => undefined;
        const lenta = det('lenta', 1000, () => new Promise<number>((r) => { liberar = () => r(1); }));
        const dets = require('../../../dot-connector/novedades/detectores') as typeof motor;
        dets.DETECTORES.length = 0;
        dets.DETECTORES.push(lenta);
        const stop = dets.startDotDetectors(handle);

        jest.advanceTimersByTime(DETECTOR_PRIMERA_MS - 1);
        await flush();
        expect(lenta.correr).not.toHaveBeenCalled();
        jest.advanceTimersByTime(1);
        await flush();
        expect(lenta.correr).toHaveBeenCalledTimes(1);

        // El ciclo sigue en curso: el siguiente tick no solapa.
        jest.advanceTimersByTime(DETECTOR_TICK_MS);
        await flush();
        expect(lenta.correr).toHaveBeenCalledTimes(1);
        liberar();
        await flush();

        ahora += DETECTOR_TICK_MS;
        jest.advanceTimersByTime(DETECTOR_TICK_MS);
        await flush();
        expect(lenta.correr).toHaveBeenCalledTimes(2);

        stop();
        const llamadas = grants.mock.calls.length;
        liberar();
        jest.advanceTimersByTime(DETECTOR_TICK_MS * 3);
        await flush();
        expect(grants.mock.calls.length).toBe(llamadas);
        delete process.env.DOT_CONNECTOR_ENABLED;
    });
});

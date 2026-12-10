import prisma from '../../../utils/prisma';
import { SettingsScopeService } from '../../../services/settings-scope.service';
import { CAJA_EVERY_MS } from '../constantes';
import { emitirNovedad } from '../emit';
import { claveCaja } from '../ganchos';
import { clavesExistentes } from '../repo';
import type { Detector } from './index';

const HOUR = 3_600_000;
const TOPE_TURNOS = 100;

/**
 * Anomalías de turnos abiertos: demasiado tiempo abierto y efectivo esperado alto.
 * El efectivo se calcula en lote con la fórmula del cierre (`closeShiftWithArqueo`):
 * fondo inicial + entradas − salidas.
 */
export const detectorCaja: Detector = {
    nombre: 'caja',
    cadaMs: CAJA_EVERY_MS,
    async correr(companyId: number, now: Date): Promise<number> {
        const turnos = await prisma.cashShift.findMany({
            where: { companyId, endDate: null },
            select: { id: true, startDate: true, startAmount: true, cashRegister: { select: { branchId: true } } },
            orderBy: { id: 'desc' }, // los turnos huérfanos viejos no desplazan a los actuales
            take: TOPE_TURNOS,
        });
        if (turnos.length === 0) return 0;

        const sucursales = [...new Set(turnos.map((t) => t.cashRegister?.branchId ?? null))];
        const ajustes = new Map<number | null, { max: number; tope: number }>();
        await Promise.all(sucursales.map(async (b) => {
            const r = await SettingsScopeService.resolve(companyId, b);
            ajustes.set(b, {
                max: SettingsScopeService.numberFrom(r, 'dot_cash_shift_max_hours'),
                tope: SettingsScopeService.numberFrom(r, 'dot_cash_high_amount'),
            });
        }));
        const de = (t: (typeof turnos)[number]) => ajustes.get(t.cashRegister?.branchId ?? null)!;

        type Emision = Parameters<typeof emitirNovedad>[0];
        const candidatas: Emision[] = [];
        for (const t of turnos) {
            const { max } = de(t);
            if (max <= 0 || now.getTime() - t.startDate.getTime() <= max * HOUR) continue;
            candidatas.push({
                companyId, tipo: 'caja_turno_prolongado', branchId: t.cashRegister?.branchId ?? null,
                datos: { turnoId: t.id, horasAbierto: Math.floor((now.getTime() - t.startDate.getTime()) / HOUR) },
                dedupeKey: claveCaja(t.id, 'PROLONGADO'),
            });
        }

        const conTope = turnos.filter((t) => de(t).tope > 0);
        if (conTope.length > 0) { // tope 0 = apagado: no se consulta nada
            const sumas = await prisma.cashMovement.groupBy({
                by: ['shiftId', 'type'],
                where: { shiftId: { in: conTope.map((t) => t.id) } },
                _sum: { amount: true },
            });
            const centavos = new Map<number, number>(conTope.map((t) => [t.id, Math.round(Number(t.startAmount) * 100)]));
            for (const s of sumas) {
                const c = Math.round(Number(s._sum.amount ?? 0) * 100);
                centavos.set(s.shiftId, (centavos.get(s.shiftId) ?? 0) + (s.type === 'IN' ? c : -c));
            }
            for (const t of conTope) {
                const efectivo = (centavos.get(t.id) ?? 0) / 100;
                const { tope } = de(t);
                if (efectivo <= tope) continue;
                candidatas.push({
                    companyId, tipo: 'caja_efectivo_alto', branchId: t.cashRegister?.branchId ?? null,
                    datos: { turnoId: t.id, efectivoEsperado: efectivo, tope },
                    dedupeKey: `caja:${t.id}:EFECTIVO:${Math.floor(efectivo / tope)}`,
                });
            }
        }

        // Solo se emite lo que falta: así un turno prolongado no repite consultas en cada corrida.
        const existentes = await clavesExistentes(companyId, candidatas.map((c) => c.dedupeKey));
        let creadas = 0;
        for (const c of candidatas) {
            if (existentes.has(c.dedupeKey)) continue;
            if ((await emitirNovedad(c)) === 'creada') creadas += 1;
        }
        return creadas;
    },
};

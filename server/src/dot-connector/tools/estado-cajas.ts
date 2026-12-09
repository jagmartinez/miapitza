import { z } from 'zod';
import prisma from '../../utils/prisma';
import { classifyCashDifference } from '../../services/cash-arqueo.service';
import { SettingsScopeService } from '../../services/settings-scope.service';
import { parseZonedDateEnd, parseZonedDateStart, zonedDateKey } from '../../utils/timezone';
import type { ReadToolDef } from './registry';
import { resolveBranchIds } from './scope';
import { untrustedFields } from './untrusted';
import { assertDateKey, localDateTime, MAX_ID } from './common';

const shape = {
    fecha: z.string().max(10).optional().describe('Día local AAAA-MM-DD; por defecto hoy'),
    sucursalId: z.number().int().positive().max(MAX_ID).optional().describe('Solo esta sucursal'),
};

const MAX_SHIFTS = 50;
const MAX_OPEN_BEFORE = 20;

const SELECT = {
    id: true,
    startDate: true,
    endDate: true,
    difference: true,
    cashRegister: { select: { name: true, branchId: true, branch: { select: { id: true, name: true } } } },
    user: { select: { name: true } },
} as const;

export const estadoCajas: ReadToolDef<typeof shape> = {
    name: 'estado_cajas',
    title: 'Estado de cajas',
    description: 'Lista los turnos de caja de un día (y los que siguen abiertos) con su diferencia al cierre y si está dentro de la tolerancia.',
    inputSchema: shape,
    gate: { tipo: 'autenticado', requiereEmpresa: true },
    async run(args, t) {
        const companyId = t.ctx.companyId;
        const fecha = args.fecha ? assertDateKey(args.fecha, 'fecha') : zonedDateKey(new Date(), t.tz);
        const [branchId] = await resolveBranchIds(t, args.sucursalId ? [args.sucursalId] : undefined);
        const scope = { companyId, ...(branchId ? { cashRegister: { branchId } } : {}) };
        const dayStart = parseZonedDateStart(fecha, t.tz);
        // Dos listas separadas: los turnos abiertos de días anteriores nunca desplazan a los del día.
        const dayWhere = { ...scope, startDate: { gte: dayStart, lte: parseZonedDateEnd(fecha, t.tz) } };
        const openWhere = { ...scope, endDate: null, startDate: { lt: dayStart } };
        const [dayShifts, dayTotal, openShifts, openTotal] = await Promise.all([
            prisma.cashShift.findMany({ where: dayWhere, select: SELECT, orderBy: { startDate: 'asc' }, take: MAX_SHIFTS }),
            prisma.cashShift.count({ where: dayWhere }),
            prisma.cashShift.findMany({ where: openWhere, select: SELECT, orderBy: { startDate: 'desc' }, take: MAX_OPEN_BEFORE }),
            prisma.cashShift.count({ where: openWhere }),
        ]);

        // Tolerancia de la sucursal de cada turno, una vez por sucursal.
        const tolerances = new Map<number, Promise<number>>();
        const toleranceOf = (b: number) => {
            if (!tolerances.has(b)) tolerances.set(b, SettingsScopeService.getNumber(companyId, b, 'cash_reconciliation_tolerance'));
            return tolerances.get(b)!;
        };

        const toTurno = async (s: (typeof dayShifts)[number]) => {
            const diferencia = s.difference === null || s.difference === undefined ? null : Number(s.difference);
            // Un turno abierto no tiene arqueo: no se clasifica.
            const clase = diferencia === null || !s.endDate ? null : classifyCashDifference(diferencia, await toleranceOf(s.cashRegister.branchId));
            return {
                id: s.id,
                caja: s.cashRegister.name,
                sucursal: s.cashRegister.branch ? { id: s.cashRegister.branch.id, nombre: s.cashRegister.branch.name } : null,
                estado: s.endDate ? 'CERRADO' : 'ABIERTO',
                apertura: localDateTime(s.startDate, t.tz),
                cierre: s.endDate ? localDateTime(s.endDate, t.tz) : null,
                diferencia,
                clasificacion: clase ? clase.status : null,
                fueraDeTolerancia: clase ? clase.exceedsTolerance : null,
                textoNoConfiable: untrustedFields({ cajero: s.user?.name }),
            };
        };
        const turnos = await Promise.all(dayShifts.map(toTurno));
        const turnosAbiertosAnteriores = await Promise.all(openShifts.map(toTurno));
        const truncado = { turnos: dayTotal > turnos.length, turnosAbiertosAnteriores: openTotal > turnosAbiertosAnteriores.length };

        const abiertos = turnos.filter(x => x.estado === 'ABIERTO').length;
        const fuera = turnos.filter(x => x.fueraDeTolerancia).length;
        const partes = [
            `${dayTotal} turno(s) de caja iniciados el ${fecha}${truncado.turnos ? ` (se muestran ${turnos.length})` : ''}: ${abiertos} abierto(s), ${fuera} fuera de tolerancia.`,
            openTotal > 0
                ? `Además, ${openTotal} turno(s) siguen abiertos desde días anteriores${truncado.turnosAbiertosAnteriores ? ` (se muestran ${turnosAbiertosAnteriores.length})` : ''}.`
                : '',
        ];
        return {
            resumen: partes.filter(Boolean).join(' '),
            datos: {
                fecha,
                totalDelDia: dayTotal,
                totalAbiertosAnteriores: openTotal,
                truncado,
                turnos,
                turnosAbiertosAnteriores,
            },
        };
    },
};

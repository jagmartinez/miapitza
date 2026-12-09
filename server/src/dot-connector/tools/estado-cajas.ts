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
        const shifts = await prisma.cashShift.findMany({
            where: {
                companyId,
                ...(branchId ? { cashRegister: { branchId } } : {}),
                // Los turnos del día y los que siguen abiertos aunque hayan empezado antes.
                OR: [
                    { startDate: { gte: parseZonedDateStart(fecha, t.tz), lte: parseZonedDateEnd(fecha, t.tz) } },
                    { endDate: null },
                ],
            },
            select: {
                id: true,
                startDate: true,
                endDate: true,
                difference: true,
                cashRegister: { select: { name: true, branchId: true, branch: { select: { id: true, name: true } } } },
                user: { select: { name: true } },
            },
            orderBy: { startDate: 'asc' },
            take: MAX_SHIFTS,
        });

        // Tolerancia de la sucursal de cada turno, una vez por sucursal.
        const tolerances = new Map<number, Promise<number>>();
        const toleranceOf = (b: number) => {
            if (!tolerances.has(b)) tolerances.set(b, SettingsScopeService.getNumber(companyId, b, 'cash_reconciliation_tolerance'));
            return tolerances.get(b)!;
        };

        const turnos = await Promise.all(shifts.map(async s => {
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
        }));
        const abiertos = turnos.filter(x => x.estado === 'ABIERTO').length;
        const fuera = turnos.filter(x => x.fueraDeTolerancia).length;
        return {
            resumen: `${turnos.length} turno(s) de caja para ${fecha}: ${abiertos} abierto(s), ${fuera} fuera de tolerancia.`,
            datos: { fecha, total: turnos.length, turnos },
        };
    },
};

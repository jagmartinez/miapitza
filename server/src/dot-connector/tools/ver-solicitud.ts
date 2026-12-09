import { z } from 'zod';
import prisma from '../../utils/prisma';
import { LeaveRequestService, OvertimeService, VacationService } from '../../services/hr-workforce.service';
import { DotToolError, type ReadToolDef, type ToolCtx } from './registry';
import { sanitizeUntrusted, untrustedFields } from './untrusted';
import { addDaysKey, MAX_ID } from './common';

const shape = {
    tipo: z.enum(['HORAS_EXTRA', 'PERMISO']).describe('Tipo de solicitud'),
    id: z.number().int().positive().max(MAX_ID).describe('Id de la solicitud'),
};

const NOT_FOUND = 'Solicitud no encontrada';

/** Empleado de la empresa: sucursal principal y puesto (catálogo). */
async function employeeOf(t: ToolCtx, userId: number) {
    return prisma.user.findFirst({
        where: { id: userId, companyId: t.ctx.companyId },
        select: { name: true, branchId: true, employee: { select: { jobPosition: { select: { name: true } } } } },
    });
}

async function branchOf(t: ToolCtx, id: number | null | undefined): Promise<{ id: number; nombre: string } | null> {
    if (typeof id !== 'number') return null;
    const row = await prisma.branch.findFirst({ where: { id, companyId: t.ctx.companyId }, select: { id: true, name: true } });
    return row ? { id: row.id, nombre: row.name } : null;
}

/** Lunes y domingo de la semana que contiene la fecha (clave de calendario local). */
function weekOf(key: string): { from: string; to: string } {
    const dow = new Date(`${key}T00:00:00Z`).getUTCDay();
    const from = addDaysKey(key, -((dow + 6) % 7));
    return { from, to: addDaysKey(from, 6) };
}

type OvertimeItem = { id: number; requestedMinutes: number; approvedMinutes: number | null };

async function verHorasExtra(t: ToolCtx, id: number) {
    const companyId = t.ctx.companyId;
    const r = await OvertimeService.getById(id, companyId);
    if (!r) throw new DotToolError(NOT_FOUND);
    const user = await employeeOf(t, r.userId);
    const summary = r.dailySummaryId
        ? await prisma.attendanceDailySummary.findFirst({ where: { id: r.dailySummaryId, companyId }, select: { branchId: true } })
        : null;
    const sucursal = await branchOf(t, summary?.branchId ?? user?.branchId);
    // `date` ya es un día de calendario en la zona de la empresa; la semana va de lunes a domingo.
    const week = weekOf(r.date);
    const base = { userId: r.userId, dateFrom: week.from, dateTo: week.to, limit: 100 };
    const [aprobadas, pendientes] = await Promise.all([
        OvertimeService.list(companyId, { ...base, status: 'APPROVED' }),
        OvertimeService.list(companyId, { ...base, status: 'PENDING' }),
    ]);
    const otras = (items: OvertimeItem[]) => items.filter(i => i.id !== r.id);
    const minutosSemana = {
        aprobados: otras(aprobadas.items).reduce((s, i) => s + (i.approvedMinutes ?? i.requestedMinutes), 0),
        pendientes: otras(pendientes.items).reduce((s, i) => s + i.requestedMinutes, 0),
    };
    return {
        resumen: `Solicitud de horas extra ${r.id} (${r.status}) del ${r.date}: ${r.requestedMinutes} minutos.`,
        datos: {
            tipo: 'HORAS_EXTRA',
            id: r.id,
            estado: r.status,
            fecha: r.date,
            minutosSolicitados: r.requestedMinutes,
            minutosCandidatos: r.candidateMinutes,
            sucursal,
            puesto: sanitizeUntrusted(user?.employee?.jobPosition?.name),
            // Minutos de OTRAS solicitudes del empleado en esa semana (sin contar esta).
            minutosSemanaOtras: minutosSemana,
            textoNoConfiable: untrustedFields({ empleado: r.user?.name ?? user?.name, motivo: r.reason }),
        },
    };
}

async function verPermiso(t: ToolCtx, id: number) {
    const companyId = t.ctx.companyId;
    const r = await LeaveRequestService.getById(id, companyId);
    if (!r) throw new DotToolError(NOT_FOUND);
    const [user, sucursal] = await Promise.all([employeeOf(t, r.userId), branchOf(t, r.branchId)]);

    let saldoVacaciones: { cantidad: number; unidad: string } | null = null;
    if (r.leaveType.balanceTracked) {
        const balances = await VacationService.listBalances(companyId, { userId: r.userId, limit: 100 });
        const b = balances.items.find(i => i.leaveTypeId === r.leaveTypeId);
        if (b) saldoVacaciones = { cantidad: b.available, unidad: b.unit };
    }

    // Choques: permisos APROBADOS de la misma sucursal que se solapan. Sin sucursal no
    // se consulta (sería toda la empresa). Nunca se reenvía el motivo de otros.
    const choques: Array<Record<string, unknown>> = [];
    if (typeof r.branchId === 'number') {
        const days = await LeaveRequestService.calendar(companyId, {
            dateFrom: r.startDate, dateTo: r.endDate, branchId: r.branchId, status: 'APPROVED',
        });
        const byRequest = new Map<number, { desde: string; hasta: string; empleado: string | null }>();
        for (const d of days) {
            if (d.leaveRequestId === r.id) continue;
            const cur = byRequest.get(d.leaveRequestId);
            if (!cur) byRequest.set(d.leaveRequestId, { desde: d.date, hasta: d.date, empleado: d.user?.name ?? null });
            else {
                if (d.date < cur.desde) cur.desde = d.date;
                if (d.date > cur.hasta) cur.hasta = d.date;
            }
        }
        for (const c of byRequest.values()) {
            choques.push({ desde: c.desde, hasta: c.hasta, textoNoConfiable: untrustedFields({ empleado: c.empleado }) });
        }
    }

    return {
        resumen: `Solicitud de permiso ${r.id} (${r.status}) del ${r.startDate} al ${r.endDate}; ${choques.length} choque(s) con permisos aprobados.`,
        datos: {
            tipo: 'PERMISO',
            id: r.id,
            estado: r.status,
            desde: r.startDate,
            hasta: r.endDate,
            fraccion: r.fraction,
            cantidad: r.requestedAmount,
            unidad: r.balanceUnit,
            tipoPermiso: { id: r.leaveType.id, nombre: r.leaveType.name },
            sucursal,
            puesto: sanitizeUntrusted(user?.employee?.jobPosition?.name),
            saldoVacaciones,
            choques,
            textoNoConfiable: untrustedFields({ empleado: r.user?.name ?? user?.name, motivo: r.reason }),
        },
    };
}

export const verSolicitud: ReadToolDef<typeof shape> = {
    name: 'ver_solicitud',
    title: 'Detalle de una solicitud',
    description: 'Muestra el detalle de una solicitud de horas extra o de permiso: fechas, minutos o días, saldo de vacaciones, horas extra de la semana y choques con otros permisos. Úsala antes de proponer una decisión.',
    inputSchema: shape,
    gate: { tipo: 'permiso', permiso: 'hr.workforce.read', rolesRespaldo: ['SUPERADMIN'], requiereEmpresa: true },
    async run(args, t) {
        return args.tipo === 'HORAS_EXTRA' ? verHorasExtra(t, args.id) : verPermiso(t, args.id);
    },
};

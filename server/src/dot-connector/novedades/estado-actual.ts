import prisma from '../../utils/prisma';
import { classifyCashDifference } from '../../services/cash-arqueo.service';
import { SettingsScopeService } from '../../services/settings-scope.service';
import { StockAlertService } from '../../services/stock-alert.service';
import { getZonedDayBounds } from '../../utils/timezone';
import type { DotConfig } from '../config';
import { PROPOSALS_PATH } from '../constants';
import type { ToolCtx } from '../tools/registry';
import type { TipoNovedad } from './catalogo';

const TOPE_TURNOS_HOY = 200;

/** Cierres de hoy cuya diferencia supera la tolerancia de su sucursal (una consulta de ajustes por sucursal). */
async function fueraDeTolerancia(t: ToolCtx): Promise<number> {
    const companyId = t.ctx.companyId;
    const { start, endExclusive } = getZonedDayBounds(t.tz);
    const cierres = await prisma.cashShift.findMany({
        where: { companyId, endDate: { not: null }, startDate: { gte: start, lt: endExclusive }, difference: { not: null } },
        select: { difference: true, cashRegister: { select: { branchId: true } } },
        orderBy: { id: 'asc' },
        take: TOPE_TURNOS_HOY,
    });
    const tolerancias = new Map<number, Promise<number>>();
    const de = (b: number) => {
        if (!tolerancias.has(b)) tolerancias.set(b, SettingsScopeService.getNumber(companyId, b, 'cash_reconciliation_tolerance'));
        return tolerancias.get(b)!;
    };
    let fuera = 0;
    for (const c of cierres) {
        const tol = await de(c.cashRegister.branchId);
        if (classifyCashDifference(Number(c.difference), tol).exceedsTolerance) fuera += 1;
    }
    return fuera;
}

/**
 * Foto del restaurante para la primera lectura de un usuario (o tras 24 h sin leer): cada bloque solo
 * sale si el usuario ve algún tipo de novedad de su área, con el mismo gate que la tool de lectura.
 */
export async function estadoActual(t: ToolCtx, tiposVisibles: Set<TipoNovedad>, cfg: DotConfig): Promise<Record<string, unknown>> {
    const companyId = t.ctx.companyId;
    const out: Record<string, unknown> = {};
    const tareas: Array<Promise<void>> = [];

    if (tiposVisibles.has('solicitud_rh_nueva')) {
        tareas.push(
            Promise.all([
                prisma.overtimeRequest.count({ where: { companyId, status: 'PENDING' } }),
                prisma.leaveRequest.count({ where: { companyId, status: 'PENDING' } }),
            ]).then(([horasExtra, permisos]) => {
                out.pendientesRh = { horasExtra, permisos, enlace: new URL(PROPOSALS_PATH, cfg.webAppUrl).href };
            }),
        );
    }
    const veCaja = tiposVisibles.has('caja_descuadrada') || tiposVisibles.has('caja_efectivo_alto') || tiposVisibles.has('caja_turno_prolongado');
    if (veCaja) {
        tareas.push(
            Promise.all([prisma.cashShift.count({ where: { companyId, endDate: null } }), fueraDeTolerancia(t)]).then(
                ([turnosAbiertos, turnosFueraDeToleranciaHoy]) => {
                    out.turnosAbiertos = turnosAbiertos;
                    out.turnosFueraDeToleranciaHoy = turnosFueraDeToleranciaHoy;
                },
            ),
        );
    }
    if (tiposVisibles.has('stock_critico')) {
        tareas.push(
            StockAlertService.getLowStockProductsPaged(companyId, { skip: 0, take: 1 }).then((p) => {
                out.productosBajoMinimo = p.total;
            }),
        );
    }
    await Promise.all(tareas);
    return out;
}

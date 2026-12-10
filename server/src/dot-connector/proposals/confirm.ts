import type { DotDecisionProposal, Prisma } from '@prisma/client';
import type { DecisionUser } from '../../controllers/hr-workforce.controller';
import { HrWorkforceError } from '../../services/hr-workforce.service';
import prisma from '../../utils/prisma';
import { MOTIVO_PREFIX } from '../constants';
import { sha256Hex } from '../crypto';
import { logDot } from '../log';
import { exceedsCap, leaveNaturalDays, readDotCaps } from './caps';
import { CLOSED_MESSAGES } from './cancel';
import { decisionPublica, estadoPublico, tipoPublico, type EstadoPublico } from './public';
import { claimProposal, closeProposal, findProposalOfUser, listProposalsOfUser, releaseClaim, type ProposalScope } from './repo';

/**
 * Listado, confirmación, rechazo y conciliación de propuestas desde la web
 * (Task 7). El step-up 2FA ya lo verificó el llamador. Las filas de propuesta
 * solo cambian por `claimProposal`, `closeProposal` y `releaseClaim`; la
 * aplicación en RH no va dentro de ninguna transacción de este archivo.
 */
export interface PropuestaVista {
    id: number;
    estado: EstadoPublico;
    tipo: 'HORAS_EXTRA' | 'PERMISO';
    decision: 'APROBAR' | 'RECHAZAR';
    minutosAprobados: number | null;
    venceEn: string;
    cerradaEn: string | null;
    mensajeCierre: string | null;
    /** Para el diálogo de resumen (N4); solo con `estado === 'pendiente'`. */
    resumen: null | { empleado: string; minutos: number | null; dias: number | null };
    detalle: null | {
        motivoDecision: string;
        solicitud: {
            id: number; estadoActual: string; empleado: string; puesto: string | null; sucursal: string | null;
            fecha?: string; minutosSolicitados?: number; desde?: string; hasta?: string; cantidad?: number; unidad?: string;
            tipoPermiso?: string; motivoEmpleado: string;
        };
    };
}

export interface ResultadoLote {
    id: number;
    resultado: 'confirmada' | 'descartada' | 'aplicando' | 'vencida' | 'cancelada' | 'fallida' | 'no_encontrada';
    mensaje: string | null;
}

const LIST_LIMIT = 50;
const MSG_REINTENTAR = 'No se pudo aplicar; intenta de nuevo';
const MSG_APLICANDO = 'Se está aplicando en MiaPitza; consulta su estado en unos segundos';
const MSG_NO_ENCONTRADA = 'Propuesta no encontrada';
const MSG_VENCIDA = 'La propuesta venció sin confirmarse';
const MSG_OWNER_SCOPE = 'Esta operación de RH requiere alcance Owner sobre toda la empresa';
const MSG_GENERICO = 'No se pudo aplicar la decisión; revísala en MiaPitza';

/**
 * Textos fijos por código de RH. Lo que se guarda en `closedMessage` lo lee el
 * asistente fuera de `textoNoConfiable`, así que nunca se copia el mensaje del
 * servicio (que interpola saldos, fechas y minutos).
 */
const FAILURE_MESSAGES: Record<string, string> = {
    HR_VACATION_INSUFFICIENT_BALANCE: 'El empleado no tiene saldo suficiente para aprobar este permiso.',
    HR_LEAVE_OVERLAP: 'El permiso se solapa con otro ya aprobado.',
    HR_OVERTIME_SUMMARY_STALE: 'El resumen de asistencia cambió; recalcula y vuelve a solicitar las horas extra.',
    HR_OVERTIME_EXCEEDS_CANDIDATE: 'La aprobación excede las horas extra calculadas del día.',
    HR_SELF_APPROVAL_FORBIDDEN: 'No se puede decidir una solicitud propia.',
    HR_PERIOD_CLOSED: 'El período de la solicitud está cerrado.',
    HR_LEAVE_EVIDENCE_FLOW_REQUIRED: 'Este tipo de permiso exige evidencia; decídelo en MiaPitza.',
};

type Overtime = Prisma.OvertimeRequestGetPayload<Record<string, never>>;
type Leave = Prisma.LeaveRequestGetPayload<Record<string, never>>;

const scopeOf = (p: Pick<DotDecisionProposal, 'companyId' | 'userId'>): ProposalScope => ({ companyId: p.companyId, userId: p.userId });
const dateKey = (d: Date) => d.toISOString().slice(0, 10);

async function loadRequest(p: Pick<DotDecisionProposal, 'kind' | 'requestId' | 'companyId'>): Promise<Overtime | Leave | null> {
    const where = { id: p.requestId, companyId: p.companyId };
    return p.kind === 'OVERTIME' ? prisma.overtimeRequest.findFirst({ where }) : prisma.leaveRequest.findFirst({ where });
}

// ---------------------------------------------------------------------------
// Lectura
// ---------------------------------------------------------------------------

const userSelect = {
    name: true,
    branchId: true,
    employee: { select: { jobPosition: { select: { name: true } } } },
} as const;

/** Solo lectura: el vencimiento se calcula en la vista y no se escribe. */
export async function listProposals(user: DecisionUser, now: Date): Promise<PropuestaVista[]> {
    const scope: ProposalScope = { companyId: user.companyId, userId: user.userId };
    const rows = await listProposalsOfUser(scope, now, LIST_LIMIT);
    const pending = rows.filter(p => estadoPublico(p, now) === 'pendiente');
    const otIds = pending.filter(p => p.kind === 'OVERTIME').map(p => p.requestId);
    const lvIds = pending.filter(p => p.kind === 'LEAVE').map(p => p.requestId);
    const companyId = user.companyId;

    const [overtimes, leaves] = await Promise.all([
        otIds.length === 0 ? [] : prisma.overtimeRequest.findMany({
            where: { companyId, id: { in: otIds } },
            include: { user: { select: userSelect }, dailySummary: { select: { branchId: true } } },
        }),
        lvIds.length === 0 ? [] : prisma.leaveRequest.findMany({
            where: { companyId, id: { in: lvIds } },
            include: { user: { select: userSelect }, branch: { select: { name: true } }, leaveType: { select: { name: true } } },
        }),
    ]);
    const branchIds = [...new Set(overtimes.map(r => r.dailySummary?.branchId ?? r.user.branchId).filter((b): b is number => b != null))];
    const branches = branchIds.length === 0 ? [] : await prisma.branch.findMany({ where: { companyId, id: { in: branchIds } }, select: { id: true, name: true } });
    const branchName = new Map(branches.map(b => [b.id, b.name]));
    const otById = new Map(overtimes.map(r => [r.id, r]));
    const lvById = new Map(leaves.map(r => [r.id, r]));

    return rows.map((p): PropuestaVista => {
        const estado = estadoPublico(p, now);
        const base = {
            id: p.id,
            estado,
            tipo: tipoPublico(p.kind),
            decision: decisionPublica(p.decision),
            minutosAprobados: p.approvedMinutes,
            venceEn: p.expiresAt.toISOString(),
            cerradaEn: p.closedAt ? p.closedAt.toISOString() : null,
            mensajeCierre: p.closedMessage,
        };
        if (estado !== 'pendiente') return { ...base, resumen: null, detalle: null };

        if (p.kind === 'OVERTIME') {
            const r = otById.get(p.requestId);
            if (!r) return { ...base, resumen: null, detalle: null };
            const empleado = r.user.name;
            const branchId = r.dailySummary?.branchId ?? r.user.branchId;
            return {
                ...base,
                resumen: { empleado, minutos: p.approvedMinutes ?? r.requestedMinutes, dias: null },
                detalle: {
                    motivoDecision: p.reason,
                    solicitud: {
                        id: r.id, estadoActual: r.status, empleado,
                        puesto: r.user.employee?.jobPosition?.name ?? null,
                        sucursal: branchId != null ? branchName.get(branchId) ?? null : null,
                        fecha: dateKey(r.date), minutosSolicitados: r.requestedMinutes, motivoEmpleado: r.reason,
                    },
                },
            };
        }
        const r = lvById.get(p.requestId);
        if (!r) return { ...base, resumen: null, detalle: null };
        const empleado = r.user.name;
        return {
            ...base,
            resumen: { empleado, minutos: null, dias: leaveNaturalDays(r.startDate, r.endDate) },
            detalle: {
                motivoDecision: p.reason,
                solicitud: {
                    id: r.id, estadoActual: r.status, empleado,
                    puesto: r.user.employee?.jobPosition?.name ?? null,
                    sucursal: r.branch?.name ?? null,
                    desde: dateKey(r.startDate), hasta: dateKey(r.endDate),
                    cantidad: Number(r.requestedAmount), unidad: r.balanceUnit,
                    tipoPermiso: r.leaveType.name, motivoEmpleado: r.reason,
                },
            },
        };
    });
}

// ---------------------------------------------------------------------------
// Resultado por id
// ---------------------------------------------------------------------------

/** Resultado de una fila tal como está ahora en la BD; el texto de cierre es el que guardó el servidor. */
function resultadoDe(p: DotDecisionProposal, now: Date): ResultadoLote {
    switch (estadoPublico(p, now)) {
        case 'confirmada': return { id: p.id, resultado: 'confirmada', mensaje: null };
        case 'descartada': return { id: p.id, resultado: 'descartada', mensaje: null };
        case 'vencida': return { id: p.id, resultado: 'vencida', mensaje: p.closedMessage ?? MSG_VENCIDA };
        case 'cancelada': return { id: p.id, resultado: 'cancelada', mensaje: p.closedMessage };
        case 'fallida': return { id: p.id, resultado: 'fallida', mensaje: p.closedMessage };
        case 'aplicando': return { id: p.id, resultado: 'aplicando', mensaje: MSG_APLICANDO };
        // Volvió a pendiente (otra petición liberó su reclamo): este código no la aplicó.
        case 'pendiente': return { id: p.id, resultado: 'fallida', mensaje: MSG_REINTENTAR };
    }
}

async function currentResult(id: number, scope: ProposalScope, now: Date): Promise<ResultadoLote> {
    const p = await findProposalOfUser(id, scope);
    return p ? resultadoDe(p, now) : { id, resultado: 'no_encontrada', mensaje: MSG_NO_ENCONTRADA };
}

// ---------------------------------------------------------------------------
// Conciliación
// ---------------------------------------------------------------------------

/** ¿La auditoría de la decisión lleva el `proposalId` de esta propuesta (la dejó `applyDecision`)? */
async function decidedByThisProposal(row: DotDecisionProposal): Promise<boolean> {
    const updates = await prisma.auditLog.findMany({
        where: {
            companyId: row.companyId, action: 'UPDATE', entityId: row.requestId,
            entityType: row.kind === 'OVERTIME' ? 'OvertimeRequest' : 'LeaveRequest',
        },
        select: { details: true },
    });
    return updates.some(u => {
        const d = u.details as { via?: unknown; proposalId?: unknown } | null;
        return d !== null && typeof d === 'object' && d.via === 'dot' && d.proposalId === row.id;
    });
}

/**
 * Compara contra `firstApplyingAt` y cierra por sí misma (C9). Con
 * `still_pending` deja la fila en APPLYING: el llamador hace `releaseClaim`.
 * No reaplica nada.
 */
export async function reconcile(
    p: DotDecisionProposal, now: Date,
): Promise<'confirmed' | 'resolved_elsewhere' | 'still_pending'> {
    const scope = scopeOf(p);
    // Fila fresca: la que recibe el llamador puede ser anterior al reclamo.
    const row = await findProposalOfUser(p.id, scope);
    if (!row || row.status !== 'APPLYING') return 'still_pending';
    const since = row.firstApplyingAt ?? row.applyingAt ?? row.createdAt;

    const request = await loadRequest(row);
    if (!request || request.status === 'PENDING') return 'still_pending';

    const sameDecision = request.status === row.decision;
    const sameMinutes = row.kind !== 'OVERTIME' || row.decision !== 'APPROVED'
        || (request as Overtime).approvedMinutes === (row.approvedMinutes ?? (request as Overtime).requestedMinutes);
    const byUs = request.decidedById === row.userId && request.decidedAt !== null && request.decidedAt.getTime() >= since.getTime();

    // Solo esta propuesta pudo dejar su marca en la auditoría de la decisión: una decisión igual tomada a mano en RH no cuenta.
    if (byUs && sameDecision && sameMinutes && await decidedByThisProposal(row)) {
        const minutosAprobados = row.kind === 'OVERTIME' ? (request as Overtime).approvedMinutes ?? null : null;
        await closeProposal(row.id, scope, 'CONFIRMED', ['APPLYING'],
            { resultJson: { estadoFinal: row.decision, minutosAprobados } }, now);
        return 'confirmed';
    }
    await closeProposal(row.id, scope, 'CANCELLED', ['APPLYING'],
        { closedCode: 'YA_RESUELTA', closedMessage: CLOSED_MESSAGES.YA_RESUELTA }, now);
    return 'resolved_elsewhere';
}

// ---------------------------------------------------------------------------
// Confirmar
// ---------------------------------------------------------------------------

function applyDecision(user: DecisionUser, p: DotDecisionProposal): Promise<unknown> {
    // Se pide el módulo en cada llamada (C14): sin ciclos de carga y con espías en las pruebas.
    const hr = require('../../controllers/hr-workforce.controller') as typeof import('../../controllers/hr-workforce.controller');
    const auditExtra = { via: 'dot', proposalId: p.id };
    const reason = MOTIVO_PREFIX + p.reason;
    if (p.kind === 'OVERTIME') {
        return hr.applyOvertimeDecision(
            user, p.requestId,
            { decision: p.decision, ...(p.approvedMinutes !== null ? { approvedMinutes: p.approvedMinutes } : {}), reason },
            'dot:' + sha256Hex(String(p.id)), auditExtra,
        );
    }
    return hr.applyLeaveDecision(user, p.requestId, { decision: p.decision, reason }, auditExtra);
}

/** Después de `reconcile` sin decisión: libera el reclamo y describe cómo quedó la fila. */
async function releaseAndReport(p: DotDecisionProposal, now: Date): Promise<ResultadoLote> {
    await releaseClaim(p.id, scopeOf(p), now);
    return currentResult(p.id, scopeOf(p), now);
}

async function afterReconcile(p: DotDecisionProposal, now: Date): Promise<ResultadoLote> {
    const outcome = await reconcile(p, now);
    if (outcome === 'confirmed') return { id: p.id, resultado: 'confirmada', mensaje: null };
    if (outcome === 'resolved_elsewhere') return { id: p.id, resultado: 'cancelada', mensaje: CLOSED_MESSAGES.YA_RESUELTA };
    return releaseAndReport(p, now);
}

async function confirmOne(user: DecisionUser, id: number, now: Date): Promise<ResultadoLote> {
    const scope: ProposalScope = { companyId: user.companyId, userId: user.userId };
    const p = await findProposalOfUser(id, scope);
    if (!p) return { id, resultado: 'no_encontrada', mensaje: MSG_NO_ENCONTRADA };
    if (p.status !== 'PENDING_CONFIRMATION') return resultadoDe(p, now);

    // Persiste también el vencimiento y la cancelación por conexión vencida o revocada.
    const claim = await claimProposal(id, scope, now);
    if (claim !== 'claimed') return currentResult(id, scope, now);

    // Desde aquí toda salida cierra, concilia o libera, incluso si algo lanza.
    let applied = false;
    try {
        const request = await loadRequest(p);
        const caps = await readDotCaps(user.companyId);
        const cap = exceedsCap(
            p.kind,
            request ? ('requestedMinutes' in request ? { requestedMinutes: request.requestedMinutes } : { startDate: request.startDate, endDate: request.endDate }) : {},
            p.decision, p.approvedMinutes, caps,
        );
        if (cap.over) {
            await closeProposal(id, scope, 'FAILED', ['APPLYING'], { closedCode: 'TOPE', closedMessage: CLOSED_MESSAGES.TOPE }, now);
            return { id, resultado: 'fallida', mensaje: CLOSED_MESSAGES.TOPE };
        }

        const result = await applyDecision(user, p);
        // La decisión de RH ya se confirmó: un fallo posterior nunca debe presentarse como «fallida».
        applied = true;
        const approved = (result as { approvedMinutes?: unknown } | null)?.approvedMinutes;
        const minutosAprobados = p.kind === 'OVERTIME' && typeof approved === 'number' ? approved : null;
        await closeProposal(id, scope, 'CONFIRMED', ['APPLYING'], { resultJson: { estadoFinal: p.decision, minutosAprobados } }, now);
        return { id, resultado: 'confirmada', mensaje: null };
    } catch (error) {
        if (error instanceof HrWorkforceError) {
            if (error.code === 'HR_OWNER_SCOPE_REQUIRED') {
                // Carrera con un cambio de rol: sigue pendiente y no se pierde.
                await releaseClaim(id, scope, now);
                return { id, resultado: 'fallida', mensaje: MSG_OWNER_SCOPE };
            }
            if (error.code === 'HR_WORKFLOW_CAS_CONFLICT') return afterReconcile(p, now);
            const closedCode = error.code.slice(0, 64);
            const closedMessage = FAILURE_MESSAGES[error.code] ?? MSG_GENERICO;
            await closeProposal(id, scope, 'FAILED', ['APPLYING'], { closedCode, closedMessage }, now);
            return { id, resultado: 'fallida', mensaje: closedMessage };
        }
        logDot('propuesta_aplicar_fallo', { proposalId: id, applied, error: error instanceof Error ? error.name : 'desconocido' });
        try {
            return await afterReconcile(p, now);
        } catch (reconcileError) {
            // Con RH ya aplicado, la fila queda en APPLYING y el mantenimiento la cierra como confirmada.
            if (applied) return { id, resultado: 'aplicando', mensaje: MSG_APLICANDO };
            throw reconcileError;
        }
    }
}

/** Una a una y en secuencia; un error inesperado en un id no pierde los resultados de los demás. */
async function eachId(
    user: DecisionUser, ids: number[], now: Date, one: (user: DecisionUser, id: number, now: Date) => Promise<ResultadoLote>,
): Promise<ResultadoLote[]> {
    const out: ResultadoLote[] = [];
    for (const id of ids) {
        try {
            out.push(await one(user, id, now));
        } catch (error) {
            logDot('propuesta_lote_fallo', { proposalId: id, error: error instanceof Error ? error.name : 'desconocido' });
            // Si la fila quedó en APPLYING la decisión pudo aplicarse: se informa su estado real, no «fallida».
            let fallback: ResultadoLote = { id, resultado: 'fallida', mensaje: MSG_REINTENTAR };
            try {
                const current = await findProposalOfUser(id, { companyId: user.companyId, userId: user.userId });
                if (current?.status === 'APPLYING') fallback = { id, resultado: 'aplicando', mensaje: MSG_APLICANDO };
            } catch { /* sin lectura posible: se mantiene el mensaje de reintento */ }
            out.push(fallback);
        }
    }
    return out;
}

/** El step-up ya está verificado; solo se tocan estos ids y solo los del usuario de la sesión. */
export function confirmProposals(user: DecisionUser, ids: number[], now: Date): Promise<ResultadoLote[]> {
    return eachId(user, ids, now, confirmOne);
}

// ---------------------------------------------------------------------------
// Rechazar
// ---------------------------------------------------------------------------

async function declineOne(user: DecisionUser, id: number, now: Date): Promise<ResultadoLote> {
    const scope: ProposalScope = { companyId: user.companyId, userId: user.userId };
    const p = await findProposalOfUser(id, scope);
    if (!p) return { id, resultado: 'no_encontrada', mensaje: MSG_NO_ENCONTRADA };
    if (p.status !== 'PENDING_CONFIRMATION') return resultadoDe(p, now);
    // Solo desde PENDING_CONFIRMATION: una APPLYING ya pasó por el step-up y no se descarta. No llama a RH.
    const expired = p.expiresAt.getTime() <= now.getTime();
    const closed = await closeProposal(
        id, scope, expired ? 'EXPIRED' : 'DECLINED', ['PENDING_CONFIRMATION'], expired ? { closedMessage: MSG_VENCIDA } : {}, now,
    );
    if (!closed) return currentResult(id, scope, now);
    return expired ? { id, resultado: 'vencida', mensaje: MSG_VENCIDA } : { id, resultado: 'descartada', mensaje: null };
}

export function declineProposals(user: DecisionUser, ids: number[], now: Date): Promise<ResultadoLote[]> {
    return eachId(user, ids, now, declineOne);
}

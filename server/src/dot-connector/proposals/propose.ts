import type { DotDecisionProposal } from '@prisma/client';
import prisma from '../../utils/prisma';
import { DotToolError, type DecisionDeps, type ToolCtx } from '../tools/registry';
import { untrustedFields } from '../tools/untrusted';
import { exceedsCap, readDotCaps } from './caps';
import { decisionPublica, estadoPublico, tipoPublico } from './public';
import { openProposal, proposalFingerprint, proposalUrl, type ProposalScope } from './repo';

export interface ProposeInput {
    kind: 'OVERTIME' | 'LEAVE';
    requestId: number;
    decision: 'APPROVED' | 'REJECTED';
    approvedMinutes: number | null;
    reason: string;
}

type Out = { resumen: string; datos: Record<string, unknown> };

/** Solicitud de RH ya leída, con lo mínimo que necesitan los avisos previos. */
interface RequestRow {
    status: string;
    userId: number;
    employeeName: string | null;
    requestedMinutes: number | null;
    startDate?: Date;
    endDate?: Date;
}

async function loadRequest(kind: ProposeInput['kind'], id: number, companyId: number): Promise<RequestRow | null> {
    if (kind === 'OVERTIME') {
        const r = await prisma.overtimeRequest.findFirst({ where: { id, companyId }, include: { user: { select: { name: true } } } });
        return r ? { status: r.status, userId: r.userId, employeeName: r.user?.name ?? null, requestedMinutes: r.requestedMinutes } : null;
    }
    const r = await prisma.leaveRequest.findFirst({ where: { id, companyId }, include: { user: { select: { name: true } } } });
    return r
        ? { status: r.status, userId: r.userId, employeeName: r.user?.name ?? null, requestedMinutes: null, startDate: r.startDate, endDate: r.endDate }
        : null;
}

/** Estado de la solicitud de RH con el nombre que ve el asistente (no el valor interno de la BD). */
function estadoSolicitud(status: string): string {
    switch (status) {
        case 'APPROVED': return 'aprobada';
        case 'REJECTED': return 'rechazada';
        case 'CANCELLED': return 'cancelada';
        default: return 'ya no está pendiente';
    }
}

/** `dd/mm HH:MM` en la zona de la empresa. */
function venceTexto(d: Date, tz: string): string {
    const parts = (zone: string) => {
        const fmt = new Intl.DateTimeFormat('es-MX', {
            timeZone: zone, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
        });
        return Object.fromEntries(fmt.formatToParts(d).map(p => [p.type, p.value]));
    };
    let p: Record<string, string>;
    try {
        p = parts(tz);
    } catch {
        p = parts('UTC');
    }
    return `${p.day}/${p.month} ${p.hour}:${p.minute}`;
}

export async function proposeDecision(input: ProposeInput, t: ToolCtx, d: DecisionDeps): Promise<Out> {
    const { companyId, userId } = t.ctx;
    const scope: ProposalScope = { companyId, userId };
    const now = d.now();

    const row = await loadRequest(input.kind, input.requestId, companyId);
    if (!row) throw new DotToolError('Solicitud no encontrada');
    if (row.status === 'DRAFT') throw new DotToolError('La solicitud todavía no se ha enviado');
    if (row.status !== 'PENDING') throw new DotToolError(`Esta solicitud ya se resolvió en MiaPitza (estado: ${estadoSolicitud(row.status)})`);
    if (row.userId === userId) throw new DotToolError('No puedes decidir tu propia solicitud');
    if (input.decision === 'REJECTED' && input.approvedMinutes !== null) {
        throw new DotToolError('minutosAprobados solo aplica al aprobar');
    }
    if (input.approvedMinutes !== null && row.requestedMinutes !== null && input.approvedMinutes > row.requestedMinutes) {
        throw new DotToolError(`No puedes aprobar más minutos de los solicitados (${row.requestedMinutes})`);
    }
    const caps = await readDotCaps(companyId);
    const cap = exceedsCap(input.kind, row, input.decision, input.approvedMinutes, caps);
    if (cap.over) {
        throw new DotToolError(`Esta solicitud debe decidirse en MiaPitza: supera el tope del asistente (${cap.limite} ${cap.unidad})`);
    }

    const opened = await openProposal({
        ...scope,
        familyId: t.familyId,
        clientId: t.clientId,
        kind: input.kind,
        requestId: input.requestId,
        decision: input.decision,
        approvedMinutes: input.approvedMinutes,
        reason: input.reason,
        caps,
    }, now);
    if (opened.status === 'over_cap') {
        const ventana = opened.ventana === 'hora' ? 'hora' : 'día';
        throw new DotToolError(`Llegaste al máximo de propuestas por ${ventana} (${opened.limite}); decide en MiaPitza o espera`);
    }
    if (opened.status === 'grant_revoked') throw new DotToolError('La conexión fue revocada o venció');

    const proposal = opened.proposal;
    const reused = opened.status === 'reused';
    // `reused` también llega con una fila APPLYING aunque su huella sea otra: no se le dice al modelo que es lo que pidió.
    const mismatch =
        proposal.fingerprint !== proposalFingerprint(input.kind, input.requestId, input.decision, input.approvedMinutes, input.reason);
    if (reused && mismatch) {
        throw new DotToolError(
            `Ya hay una propuesta #${proposal.id} para esta solicitud que se está aplicando en MiaPitza; no se creó otra. Consulta estado_propuesta más tarde`,
        );
    }
    return describe(proposal, reused, row, t, d, now);
}

function describe(p: DotDecisionProposal, reused: boolean, row: RequestRow, t: ToolCtx, d: DecisionDeps, now: Date): Out {
    const enlace = proposalUrl(d.cfg, p.id);
    const estado = estadoPublico(p, now);
    const vence = venceTexto(p.expiresAt, t.tz);
    const base =
        `Propuesta #${p.id} creada. No se aplicó nada: solo el dueño puede confirmarla en MiaPitza › Asistente IA › Propuestas, ` +
        `con su código de verificación; tú no puedes confirmarla ni aplicarla. ` +
        `Enlace: ${enlace} (ábrelo solo si empieza con ${d.cfg.webAppUrl}). Vence ${vence}.`;
    const sinPrefijo = base.replace(/^Propuesta #\d+ creada\. /, '');
    const aplicando = `Ya existe la propuesta #${p.id} con los mismos datos y el dueño ya la confirmó: se está aplicando en MiaPitza. Enlace: ${enlace}.`;
    const resumen = !reused
        ? base
        : estado === 'aplicando'
            ? aplicando
            : `Ya existe la propuesta #${p.id} con los mismos datos y sigue pendiente. ${sinPrefijo}`;
    return {
        resumen,
        datos: {
            propuestaId: p.id,
            estado,
            aplicada: false,
            requiereConfirmacionDelDueno: true,
            enlace,
            venceEn: p.expiresAt.toISOString(),
            solicitud: {
                tipo: tipoPublico(p.kind),
                id: p.requestId,
                decision: decisionPublica(p.decision),
                minutosAprobados: p.approvedMinutes,
            },
            textoNoConfiable: untrustedFields({ empleado: row.employeeName }),
        },
    };
}

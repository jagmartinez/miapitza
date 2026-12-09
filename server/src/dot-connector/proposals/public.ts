import type { DotDecisionProposal, DotProposalDecision, DotProposalKind } from '@prisma/client';

/** Única fuente de los mapeos entre la BD y lo que ven el asistente y la pantalla. */
export type EstadoPublico = 'pendiente' | 'aplicando' | 'confirmada' | 'descartada' | 'vencida' | 'cancelada' | 'fallida';

export function estadoPublico(p: Pick<DotDecisionProposal, 'status' | 'expiresAt'>, now: Date): EstadoPublico {
    switch (p.status) {
        case 'PENDING_CONFIRMATION': return p.expiresAt.getTime() <= now.getTime() ? 'vencida' : 'pendiente';
        case 'APPLYING': return 'aplicando';
        case 'CONFIRMED': return 'confirmada';
        case 'DECLINED': return 'descartada';
        case 'EXPIRED': return 'vencida';
        case 'CANCELLED': return 'cancelada';
        case 'FAILED': return 'fallida';
    }
}

export function tipoPublico(k: DotProposalKind): 'HORAS_EXTRA' | 'PERMISO' {
    return k === 'OVERTIME' ? 'HORAS_EXTRA' : 'PERMISO';
}

export function decisionPublica(d: DotProposalDecision): 'APROBAR' | 'RECHAZAR' {
    return d === 'APPROVED' ? 'APROBAR' : 'RECHAZAR';
}

export function decisionInterna(d: 'APROBAR' | 'RECHAZAR'): DotProposalDecision {
    return d === 'APROBAR' ? 'APPROVED' : 'REJECTED';
}

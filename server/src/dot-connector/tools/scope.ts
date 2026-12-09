import prisma from '../../utils/prisma';
import { DotToolError, type ToolCtx } from './registry';

/**
 * Comprueba que cada sucursal pertenece a la empresa del token **antes** de
 * llamar a un servicio. Sin ids devuelve `[]` (sin filtro de sucursal).
 */
export async function resolveBranchIds(t: ToolCtx, ids?: number[]): Promise<number[]> {
    if (!ids || ids.length === 0) return [];
    const unique = [...new Set(ids)];
    for (const id of unique) {
        if (!Number.isInteger(id) || id <= 0) throw new DotToolError('Sucursal no encontrada');
        const row = await prisma.branch.findFirst({ where: { id, companyId: t.ctx.companyId }, select: { id: true } });
        if (!row) throw new DotToolError('Sucursal no encontrada');
    }
    return unique;
}

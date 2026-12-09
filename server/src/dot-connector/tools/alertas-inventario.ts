import { z } from 'zod';
import prisma from '../../utils/prisma';
import { StockAlertService } from '../../services/stock-alert.service';
import { DotToolError, type ReadToolDef } from './registry';
import { resolveBranchIds } from './scope';
import { untrustedFields } from './untrusted';
import { MAX_ID } from './common';

const shape = {
    sucursalId: z.number().int().positive().max(MAX_ID).optional().describe('Solo existencias de esta sucursal y de las bodegas centrales'),
    bodegaId: z.number().int().positive().max(MAX_ID).optional().describe('Solo existencias de esta bodega'),
    pagina: z.number().int().min(1).max(10_000).default(1).describe('Página, desde 1'),
    porPagina: z.number().int().min(1).max(100).default(25).describe('Productos por página'),
};

export const alertasInventario: ReadToolDef<typeof shape> = {
    name: 'alertas_inventario',
    title: 'Alertas de inventario',
    description: 'Lista los productos por debajo de su existencia mínima (total de todas las bodegas), con paginación.',
    inputSchema: shape,
    gate: { tipo: 'autenticado', requiereEmpresa: true },
    async run(args, t) {
        const companyId = t.ctx.companyId;
        const [branchId] = await resolveBranchIds(t, args.sucursalId ? [args.sucursalId] : undefined);
        if (args.bodegaId) {
            const wh = await prisma.warehouse.findFirst({ where: { id: args.bodegaId, companyId }, select: { id: true } });
            if (!wh) throw new DotToolError('Bodega no encontrada');
        }
        const skip = (args.pagina - 1) * args.porPagina;
        const page = await StockAlertService.getLowStockProductsPaged(companyId, { skip, take: args.porPagina }, args.bodegaId, branchId);
        const productos = page.items.map(p => ({
            productoId: p.productId,
            existencia: p.currentStock,
            minimo: p.minStock,
            criticidad: p.currentStock <= 0 ? 'CRITICA' : 'BAJA',
            textoNoConfiable: untrustedFields({ producto: p.productName }),
        }));
        const criticos = productos.filter(p => p.criticidad === 'CRITICA').length;
        return {
            resumen: `${page.total} producto(s) bajo su existencia mínima; en esta página ${productos.length}, ${criticos} sin existencia.`,
            datos: { total: page.total, pagina: args.pagina, porPagina: args.porPagina, productos },
        };
    },
};

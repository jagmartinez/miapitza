import { Request, Response, NextFunction } from 'express';
import { PurchaseOrderService, PURCHASE_ORDER_STATUSES, type PurchaseOrderStatusFilter } from '../services/purchase-order.service';
import { buildPagination, parsePagination, sendPaged } from '../utils/pagination';
import { InvalidQueryDateError, parseOptionalQueryDateFrom, parseOptionalQueryDateTo } from '../utils/date-range';
import { getErrorMessage } from '../utils/error';
import { resolveBranchScope, assertBranchAccess, BranchScopeError } from '../utils/branch-scope';
import path from 'path';
import fs from 'fs';
import { getUploadsDir } from '../utils/storage';

export class PurchaseOrderController {
    private static invoicePath(invoiceUrl?: string | null): string | null {
        if (!invoiceUrl?.startsWith('/uploads/invoices/')) return null;
        const filename = path.basename(invoiceUrl);
        if (!/^invoice-\d+-\d+\.(pdf|jpg|png|webp)$/i.test(filename)) return null;
        const root = path.resolve(getUploadsDir('invoices'));
        const resolved = path.resolve(root, filename);
        return resolved.startsWith(`${root}${path.sep}`) ? resolved : null;
    }

    private static async removeInvoiceFile(invoiceUrl?: string | null, context = 'cleanup'): Promise<void> {
        const filePath = PurchaseOrderController.invoicePath(invoiceUrl);
        if (!filePath) return;
        try {
            await fs.promises.unlink(filePath);
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== 'ENOENT') {
                console.error('[PurchaseOrderInvoice] File cleanup failed', {
                    context,
                    filename: path.basename(filePath),
                    code,
                });
            }
        }
    }

    /** Load a purchase order and assert the caller's branch may access it. */
    private static async assertOrderBranch(req: Request, orderId: number) {
        const order = await PurchaseOrderService.getById(orderId, req.user!.companyId);
        assertBranchAccess(req.user!, (order as { branchId: number | null }).branchId);
        return order;
    }

    static async getAll(req: Request, res: Response, next: NextFunction) {
        try {
            const companyId = req.user!.companyId;
            const filters: {
                branchId?: number;
                supplierId?: number;
                status?: 'DRAFT' | 'ISSUED' | 'PARTIALLY_RECEIVED' | 'RECEIVED' | 'CANCELLED';
                search?: string;
            } = {};

            const requested = req.query.branchId ? parseInt(req.query.branchId as string) : undefined;
            filters.branchId = resolveBranchScope(req.user!, requested);

            if (req.query.supplierId) {
                filters.supplierId = parseInt(req.query.supplierId as string);
            }

            if (req.query.status) {
                filters.status = req.query.status as NonNullable<typeof filters.status>;
            }

            if (req.query.search) {
                filters.search = req.query.search as string;
            }

            const pg = parsePagination(req.query as Record<string, unknown>);
            if (pg) {
                // Paginado opt-in (web): búsqueda/fechas/pago/conteos en el servidor.
                const tz = req.user!.timezone;
                const rawStatus = typeof req.query.status === 'string' ? req.query.status : '';
                const status = (PURCHASE_ORDER_STATUSES as readonly string[]).includes(rawStatus)
                    ? rawStatus as PurchaseOrderStatusFilter
                    : undefined;
                // Igual que GET /products: `search` gana sobre `q` si llegan ambos.
                const rawQ = typeof req.query.search === 'string' && req.query.search.trim()
                    ? req.query.search
                    : typeof req.query.q === 'string' ? req.query.q : '';
                const payment = req.query.payment === 'due' || req.query.payment === 'overdue' ? req.query.payment : undefined;
                const supplierId = filters.supplierId && Number.isInteger(filters.supplierId) && filters.supplierId > 0
                    ? filters.supplierId
                    : undefined;
                const result = await PurchaseOrderService.getPaged(companyId, {
                    branchId: filters.branchId,
                    supplierId,
                    status,
                    search: rawQ,
                    startDate: parseOptionalQueryDateFrom(typeof req.query.startDate === 'string' ? req.query.startDate : undefined, tz),
                    endDate: parseOptionalQueryDateTo(typeof req.query.endDate === 'string' ? req.query.endDate : undefined, tz),
                    payment,
                }, pg);
                return sendPaged(res, result.items, buildPagination(pg.page, pg.limit, result.total), { counts: result.counts });
            }

            const orders = await PurchaseOrderService.getAll(companyId, filters);
            res.json({
                success: true,
                data: orders
            });
        } catch (error: unknown) {
            if (error instanceof BranchScopeError) return next(error);
            if (error instanceof InvalidQueryDateError) return next({ statusCode: 400, message: error.message });
            next({ statusCode: 500, message: getErrorMessage(error) });
        }
    }

    static async getById(req: Request, res: Response, next: NextFunction) {
        try {
            const id = parseInt(req.params.id);
            const companyId = req.user!.companyId;
            const order = await PurchaseOrderService.getById(id, companyId);
            assertBranchAccess(req.user!, (order as { branchId: number | null }).branchId);
            res.json({
                success: true,
                data: order
            });
        } catch (error: unknown) {
            if (error instanceof BranchScopeError) return next(error);
            next({ statusCode: 404, message: getErrorMessage(error) });
        }
    }

    static async downloadInvoice(req: Request, res: Response, next: NextFunction) {
        try {
            const id = parseInt(req.params.id);
            const order = await PurchaseOrderController.assertOrderBranch(req, id) as {
                invoicePdf?: string | null;
                invoiceNumber?: string | null;
            };
            if (!order.invoicePdf) return next({ statusCode: 404, message: 'La orden no tiene factura adjunta' });

            const uploadsRoot = getUploadsDir('invoices');
            const relativeName = path.basename(order.invoicePdf);
            const absolutePath = path.resolve(uploadsRoot, relativeName);
            if (!absolutePath.startsWith(`${uploadsRoot}${path.sep}`) || !fs.existsSync(absolutePath)) {
                return next({ statusCode: 404, message: 'Archivo de factura no encontrado' });
            }
            res.download(absolutePath, `Factura-${id}${path.extname(relativeName).toLowerCase()}`);
        } catch (error: unknown) {
            if (error instanceof BranchScopeError) return next(error);
            next({ statusCode: 404, message: getErrorMessage(error) });
        }
    }

    static async create(req: Request, res: Response, next: NextFunction) {
        let invoicePersisted = false;
        try {
            const companyId = req.user!.companyId;

            // Parse fields if they come as strings (common with FormData)
            if (req.body.branchId && typeof req.body.branchId === 'string') req.body.branchId = parseInt(req.body.branchId);
            if (req.body.supplierId && typeof req.body.supplierId === 'string') req.body.supplierId = parseInt(req.body.supplierId);
            if (typeof req.body.items === 'string') {
                try {
                    req.body.items = JSON.parse(req.body.items);
                } catch {
                    await PurchaseOrderController.removeInvoiceFile(
                        req.file ? `/uploads/invoices/${req.file.filename}` : null,
                        'create-invalid-items',
                    );
                    return next({ statusCode: 400, message: 'Formato de artículos inválido' });
                }
            }

            // Ensure numeric types for items if they exist
            if (req.body.items && Array.isArray(req.body.items)) {
                req.body.items = req.body.items.map((item: Record<string, unknown>) => ({
                    ...item,
                    productId: item.productId != null ? Number(item.productId) : undefined,
                    quantity: item.quantity != null ? Number(item.quantity) : 0,
                    cost: item.cost != null ? Number(item.cost) : 0,
                    purchaseUnit: item.purchaseUnit || undefined
                }));
            }

            // Non-superadmin users are pinned to their active branch.
            const requestedBranch = req.body.branchId ? Number(req.body.branchId) : req.user?.branchId;
            const branchId = resolveBranchScope(req.user!, requestedBranch);
            if (!branchId) {
                await PurchaseOrderController.removeInvoiceFile(
                    req.file ? `/uploads/invoices/${req.file.filename}` : null,
                    'create-missing-branch',
                );
                return next({ statusCode: 400, message: 'ID de sucursal requerido' });
            }
            req.body.branchId = branchId;

            // Attachment ownership is server-generated; never accept a client
            // supplied path that could point this tenant at another invoice.
            delete req.body.invoicePdf;
            if (req.file) {
                req.body.invoicePdf = `/uploads/invoices/${req.file.filename}`;
            }

            const order = await PurchaseOrderService.create(companyId, req.body);
            invoicePersisted = true;
            res.status(201).json({
                success: true,
                message: 'Orden de compra creada exitosamente',
                data: order
            });
        } catch (error: unknown) {
            if (!invoicePersisted) {
                await PurchaseOrderController.removeInvoiceFile(
                    req.file ? `/uploads/invoices/${req.file.filename}` : null,
                    'create-failed',
                );
            }
            if (error instanceof BranchScopeError) return next(error);
            next({ statusCode: 400, message: getErrorMessage(error) });
        }
    }

    static async update(req: Request, res: Response, next: NextFunction) {
        let invoicePersisted = false;
        try {
            const id = parseInt(req.params.id);
            const companyId = req.user!.companyId;
            await PurchaseOrderController.assertOrderBranch(req, id);

            // Parse fields if they come as strings
            if (req.body.branchId && typeof req.body.branchId === 'string') req.body.branchId = parseInt(req.body.branchId);
            if (req.body.supplierId && typeof req.body.supplierId === 'string') req.body.supplierId = parseInt(req.body.supplierId);
            if (typeof req.body.items === 'string') {
                try {
                    req.body.items = JSON.parse(req.body.items);
                } catch {
                    await PurchaseOrderController.removeInvoiceFile(
                        req.file ? `/uploads/invoices/${req.file.filename}` : null,
                        'update-invalid-items',
                    );
                    return next({ statusCode: 400, message: 'Formato de artículos inválido' });
                }
            }

            // Ensure numeric types for items if they exist
            if (req.body.items && Array.isArray(req.body.items)) {
                req.body.items = req.body.items.map((item: Record<string, unknown>) => ({
                    ...item,
                    productId: item.productId != null ? Number(item.productId) : undefined,
                    quantity: item.quantity != null ? Number(item.quantity) : 0,
                    cost: item.cost != null ? Number(item.cost) : 0,
                    purchaseUnit: item.purchaseUnit || undefined
                }));
            }

            delete req.body.invoicePdf;
            if (req.file) {
                req.body.invoicePdf = `/uploads/invoices/${req.file.filename}`;
            }

            // A branch-scoped user cannot move a PO to another branch.
            if (req.body.branchId !== undefined) {
                assertBranchAccess(req.user!, Number(req.body.branchId));
            }
            const order = await PurchaseOrderService.update(id, companyId, req.body);
            invoicePersisted = true;
            res.json({
                success: true,
                message: 'Orden de compra actualizada exitosamente',
                data: order
            });
        } catch (error: unknown) {
            if (!invoicePersisted) {
                await PurchaseOrderController.removeInvoiceFile(
                    req.file ? `/uploads/invoices/${req.file.filename}` : null,
                    'update-failed',
                );
            }
            if (error instanceof BranchScopeError) return next(error);
            next({ statusCode: 400, message: getErrorMessage(error) });
        }
    }

    static async delete(req: Request, res: Response, next: NextFunction) {
        try {
            const id = parseInt(req.params.id);
            const companyId = req.user!.companyId;
            await PurchaseOrderController.assertOrderBranch(req, id);
            await PurchaseOrderService.delete(id, companyId);
            res.json({
                success: true,
                message: 'Orden de compra eliminada exitosamente'
            });
        } catch (error: unknown) {
            if (error instanceof BranchScopeError) return next(error);
            next({ statusCode: 400, message: getErrorMessage(error) });
        }
    }

    static async receive(req: Request, res: Response, next: NextFunction) {
        try {
            const id = parseInt(req.params.id);
            const companyId = req.user!.companyId;
            const warehouseId = Number(req.body?.warehouseId);

            if (!Number.isInteger(warehouseId) || warehouseId <= 0) {
                return next({ statusCode: 400, message: 'warehouseId es requerido' });
            }

            // Optional per-line quantities (purchase unit). Omitted = receive
            // every line's remaining balance.
            const rawItems = req.body?.items;
            let items: Array<{ itemId: number; quantity: number }> | undefined;
            if (rawItems !== undefined && rawItems !== null) {
                if (!Array.isArray(rawItems) || rawItems.length > 500) {
                    return next({ statusCode: 400, message: 'Formato de líneas de recepción inválido' });
                }
                items = rawItems.map((line: Record<string, unknown>) => ({
                    itemId: Number(line?.itemId),
                    quantity: Number(line?.quantity)
                }));
            }
            const rawKey = req.headers['x-idempotency-key'];
            const idempotencyKey = typeof rawKey === 'string' ? rawKey : undefined;

            await PurchaseOrderController.assertOrderBranch(req, id);
            const order = await PurchaseOrderService.receive(id, companyId, req.user?.userId!, warehouseId, {
                items,
                idempotencyKey
            });
            res.json({
                success: true,
                message: order.status === 'PARTIALLY_RECEIVED'
                    ? 'Recepción parcial registrada. Inventario actualizado.'
                    : 'Orden de compra recibida exitosamente. Inventario actualizado.',
                data: order
            });
        } catch (error: unknown) {
            if (error instanceof BranchScopeError) return next(error);
            next({ statusCode: 400, message: getErrorMessage(error) });
        }
    }

    static async addItem(req: Request, res: Response, next: NextFunction) {
        try {
            const orderId = parseInt(req.params.id);
            const companyId = req.user!.companyId;
            await PurchaseOrderController.assertOrderBranch(req, orderId);
            const item = await PurchaseOrderService.addItem(orderId, companyId, req.body);
            res.status(201).json({
                success: true,
                message: 'Artículo agregado exitosamente',
                data: item
            });
        } catch (error: unknown) {
            if (error instanceof BranchScopeError) return next(error);
            next({ statusCode: 400, message: getErrorMessage(error) });
        }
    }

    static async removeItem(req: Request, res: Response, next: NextFunction) {
        try {
            const itemId = parseInt(req.params.itemId);
            const companyId = req.user!.companyId;
            // A14: this route only carries itemId, so resolve the owning PO's branch
            // to enforce the same branch-scope guard used on other mutating routes.
            const branchId = await PurchaseOrderService.getItemOrderBranch(itemId, companyId);
            assertBranchAccess(req.user!, branchId);
            await PurchaseOrderService.removeItem(itemId, companyId);
            res.json({
                success: true,
                message: 'Artículo eliminado exitosamente'
            });
        } catch (error: unknown) {
            if (error instanceof BranchScopeError) return next(error);
            next({ statusCode: 400, message: getErrorMessage(error) });
        }
    }

    static async addPayment(req: Request, res: Response, next: NextFunction) {
        try {
            const purchaseOrderId = parseInt(req.params.id);
            const companyId = req.user!.companyId;
            const { amount, date, bank, referenceNumber, observations } = req.body;

            if (!amount || amount <= 0) {
                return next({ statusCode: 400, message: 'El monto debe ser mayor a 0' });
            }

            // A14: enforce branch-scope before registering a payment.
            await PurchaseOrderController.assertOrderBranch(req, purchaseOrderId);

            const payment = await PurchaseOrderService.addPayment(purchaseOrderId, companyId, {
                amount: Number(amount),
                date,
                bank,
                referenceNumber,
                observations
            });

            res.status(201).json({
                success: true,
                message: 'Pago registrado exitosamente',
                data: payment
            });
        } catch (error: unknown) {
            if (error instanceof BranchScopeError) return next(error);
            next({ statusCode: 400, message: getErrorMessage(error) });
        }
    }

    static async getPayments(req: Request, res: Response, next: NextFunction) {
        try {
            const purchaseOrderId = parseInt(req.params.id);
            const companyId = req.user!.companyId;
            await PurchaseOrderController.assertOrderBranch(req, purchaseOrderId);
            const payments = await PurchaseOrderService.getPayments(purchaseOrderId, companyId);
            res.json({
                success: true,
                data: payments
            });
        } catch (error: unknown) {
            if (error instanceof BranchScopeError) return next(error);
            next({ statusCode: 500, message: getErrorMessage(error) });
        }
    }

    static async reverseReceipt(req: Request, res: Response, next: NextFunction) {
        try {
            const id = parseInt(req.params.id);
            const companyId = req.user!.companyId;
            await PurchaseOrderController.assertOrderBranch(req, id);
            const order = await PurchaseOrderService.reverseReceipt(
                id,
                companyId,
                req.user!.userId,
                String(req.body.reason || '')
            );
            res.json({ success: true, message: 'Recepción revertida correctamente', data: order });
        } catch (error: unknown) {
            if (error instanceof BranchScopeError) return next(error);
            next({ statusCode: 400, message: getErrorMessage(error) });
        }
    }

    static async closeRemaining(req: Request, res: Response, next: NextFunction) {
        try {
            const id = parseInt(req.params.id);
            const companyId = req.user!.companyId;
            await PurchaseOrderController.assertOrderBranch(req, id);
            const order = await PurchaseOrderService.closeRemaining(
                id,
                companyId,
                req.user!.userId,
                String(req.body?.reason || '')
            );
            res.json({ success: true, message: 'Saldo de la orden cerrado sin afectar inventario', data: order });
        } catch (error: unknown) {
            if (error instanceof BranchScopeError) return next(error);
            next({ statusCode: 400, message: getErrorMessage(error) });
        }
    }

    static async reversePayment(req: Request, res: Response, next: NextFunction) {
        try {
            const purchaseOrderId = parseInt(req.params.id);
            const paymentId = parseInt(req.params.paymentId);
            const companyId = req.user!.companyId;
            await PurchaseOrderController.assertOrderBranch(req, purchaseOrderId);

            const result = await PurchaseOrderService.reversePayment(
                purchaseOrderId,
                paymentId,
                companyId,
                req.user!.userId,
                String(req.body.reason || '')
            );
            res.json({ success: true, message: 'Pago revertido correctamente', data: result });
        } catch (error: unknown) {
            if (error instanceof BranchScopeError) return next(error);
            next({ statusCode: 400, message: getErrorMessage(error) });
        }
    }
}

import type { NextFunction, Request, Response } from 'express';
import { PedidosYaService } from '../services/pedidosya.service';
import { buildPagination, parsePagination, sendPaged } from '../utils/pagination';
import { resolveBranchScope } from '../utils/branch-scope';

export class PedidosYaController {
    static async getConfig(req: Request, res: Response, next: NextFunction) {
        try {
            const companyId = req.user!.companyId;
            const branchId = resolveBranchScope(
                req.user!,
                req.query.branchId ? Number(req.query.branchId) : undefined
            );
            const config = await PedidosYaService.getMaskedConfig(companyId, branchId);
            res.json({ success: true, data: config });
        } catch (error: unknown) {
            next(error);
        }
    }

    static async upsertConfig(req: Request, res: Response, next: NextFunction) {
        try {
            const companyId = req.user!.companyId;
            const userId = req.user!.userId;
            const branchId = resolveBranchScope(req.user!, req.body.branchId ? Number(req.body.branchId) : undefined);
            await PedidosYaService.upsertConfig(companyId, { ...req.body, branchId }, userId);
            const config = await PedidosYaService.getMaskedConfig(companyId, branchId);
            res.json({ success: true, data: config });
        } catch (error: unknown) {
            next(error);
        }
    }

    static async testConnection(req: Request, res: Response, next: NextFunction) {
        try {
            const companyId = req.user!.companyId;
            const result = await PedidosYaService.testConnection(companyId);
            res.json({ success: true, data: result });
        } catch (error: unknown) {
            next(error);
        }
    }

    static async getMappings(req: Request, res: Response, next: NextFunction) {
        try {
            const companyId = req.user!.companyId;
            const mappings = await PedidosYaService.getMappings(companyId);
            res.json({ success: true, data: mappings });
        } catch (error: unknown) {
            next(error);
        }
    }

    static async upsertMapping(req: Request, res: Response, next: NextFunction) {
        try {
            const companyId = req.user!.companyId;
            const mapping = await PedidosYaService.upsertMapping(companyId, req.body);
            res.json({ success: true, data: mapping });
        } catch (error: unknown) {
            next(error);
        }
    }

    static async deleteMapping(req: Request, res: Response, next: NextFunction) {
        try {
            const companyId = req.user!.companyId;
            await PedidosYaService.deleteMapping(companyId, Number(req.params.id));
            res.json({ success: true, message: 'Mapping eliminado' });
        } catch (error: unknown) {
            next(error);
        }
    }

    static async getWebhookLogs(req: Request, res: Response, next: NextFunction) {
        try {
            const companyId = req.user!.companyId;
            const status = req.query.status as string | undefined;
            const pg = parsePagination(req.query);
            if (pg) {
                const q = typeof req.query.q === 'string' ? req.query.q : typeof req.query.search === 'string' ? req.query.search : undefined;
                const page = await PedidosYaService.getWebhookLogsPage(companyId, { status, q }, pg);
                return sendPaged(res, page.items, buildPagination(pg.page, pg.limit, page.total), { counts: page.counts });
            }
            const limit = req.query.limit ? Number(req.query.limit) : undefined;
            const logs = await PedidosYaService.getWebhookLogs(companyId, { status, limit });
            res.json({ success: true, data: logs });
        } catch (error: unknown) {
            next(error);
        }
    }

    static async getOrderSyncs(req: Request, res: Response, next: NextFunction) {
        try {
            const companyId = req.user!.companyId;
            const pg = parsePagination(req.query);
            if (pg) {
                const q = typeof req.query.q === 'string' ? req.query.q : typeof req.query.search === 'string' ? req.query.search : undefined;
                const page = await PedidosYaService.getOrderSyncsPage(companyId, { q }, pg);
                return sendPaged(res, page.items, buildPagination(pg.page, pg.limit, page.total));
            }
            const limit = req.query.limit ? Number(req.query.limit) : undefined;
            const syncs = await PedidosYaService.getOrderSyncs(companyId, { limit });
            res.json({ success: true, data: syncs });
        } catch (error: unknown) {
            next(error);
        }
    }

    static async syncMenu(req: Request, res: Response, next: NextFunction) {
        try {
            const companyId = req.user!.companyId;
            const result = await PedidosYaService.syncMenu(companyId);
            res.json({ success: true, data: result });
        } catch (error: unknown) {
            next(error);
        }
    }

    // ── Webhook Endpoint (public, signature-validated) ──
    static async webhook(req: Request, res: Response) {
        try {
            const signature = req.headers['x-pedidosya-signature'] as string | undefined;
            const companyId = Number(req.params.companyId);

            if (!companyId || isNaN(companyId)) {
                res.status(400).json({ error: 'Invalid company ID' });
                return;
            }

            let config;
            try {
                config = await PedidosYaService.resolveWebhookConfig(companyId, req.body);
            } catch {
                config = null;
            }
            if (!config?.webhookSecret) {
                // Do not reveal whether a tenant/configuration exists.
                res.status(401).json({ error: 'Invalid signature' });
                return;
            }

            // Signature is mandatory: reject if the header is missing or invalid.
            const secret = PedidosYaService.decryptSecret(config.webhookSecret);
            const rawBody = (req as Request & { rawBody?: string }).rawBody ?? JSON.stringify(req.body);
            if (!signature || !secret || !PedidosYaService.validateWebhookSignature(rawBody, signature, secret)) {
                res.status(401).json({ error: 'Invalid signature' });
                return;
            }

            const eventType = req.body.event || req.body.type || 'UNKNOWN';
            const result = await PedidosYaService.processWebhook(companyId, eventType, req.body);

            res.status(200).json({ received: true, ...result });
        } catch (error: unknown) {
            console.error('[PedidosYa Webhook] Error:', (error as Error).message);
            res.status(500).json({ success: false, message: 'No se pudo procesar el webhook de PedidosYa' });
        }
    }
}

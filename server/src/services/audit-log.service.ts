import prisma from '../utils/prisma';
import type { Prisma } from '@prisma/client';

export type AuditAction = 'CREATE' | 'UPDATE' | 'DELETE' | 'CANCEL' | 'TRANSFER' | 'REVERSE' | 'REVERSE_RECEIPT' | 'RECEIVE' | 'CLOSE_REMAINING' | 'LOGIN' | 'PIN_LOGIN' | 'DEVICE_LOGIN' | 'PIN_CHANGE' | 'PIN_SET_BY_ADMIN' | 'DISCOUNT_AUTHORIZED' | 'DISCOUNT_AUTH_REJECTED' | 'LOGOUT' | 'PASSWORD_CHANGE' | 'PERMISSION_CHANGE' | 'OPERATIONAL_DEVICE_REGISTERED' | 'OPERATIONAL_DEVICE_REVOKED' | 'DOT_CONNECTED' | 'DOT_REVOKED' | 'DOT_TOOL_READ' | 'DOT_DECISION_PROPOSED' | 'DOT_DECISION_CONFIRMED' | 'DOT_DECISION_DECLINED' | 'DOT_DECISION_EXPIRED' | 'DOT_DECISION_CANCELLED' | 'DOT_DECISION_FAILED' | 'DOT_TOOL_CALL' | 'DOT_STEP_UP_FAILED';

export interface AuditLogEntry {
    companyId: number;
    userId: number;
    entityType: string;
    entityId: number;
    action: AuditAction;
    details?: Record<string, unknown>;
}

type AuditLogClient = Pick<Prisma.TransactionClient, 'auditLog'>;

export class AuditLogService {
    private static asJson(details?: Record<string, unknown>): Prisma.InputJsonValue | undefined {
        return details as Prisma.InputJsonValue | undefined;
    }

    static async log(entry: AuditLogEntry, db: AuditLogClient = prisma) {
        return db.auditLog.create({
            data: {
                companyId: entry.companyId,
                userId: entry.userId,
                entityType: entry.entityType,
                entityId: entry.entityId,
                action: entry.action,
                details: AuditLogService.asJson(entry.details),
            },
        });
    }

    static async logBatch(entries: AuditLogEntry[], db: AuditLogClient = prisma) {
        if (entries.length === 0) return;
        return db.auditLog.createMany({
            data: entries.map(e => ({
                companyId: e.companyId,
                userId: e.userId,
                entityType: e.entityType,
                entityId: e.entityId,
                action: e.action,
                details: AuditLogService.asJson(e.details),
            })),
        });
    }

    static buildDiff(oldData: Record<string, unknown>, newData: Record<string, unknown>): Record<string, { from: unknown; to: unknown }> {
        const diff: Record<string, { from: unknown; to: unknown }> = {};
        for (const key of Object.keys(newData)) {
            if (newData[key] !== undefined && oldData[key] !== newData[key]) {
                diff[key] = { from: oldData[key], to: newData[key] };
            }
        }
        return diff;
    }
}

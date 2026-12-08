import { afterEach, describe, expect, it, jest } from '@jest/globals';

import prisma from '../../utils/prisma';
import { InvoiceService } from '../../services/invoice.service';
import { integrationUsernameFor, resolveIntegrationUser } from '../../services/delivery.service';
import { CashArqueoService, ShiftCloseForbiddenError } from '../../services/cash-arqueo.service';
import { ExportRangeError, MAX_EXPORT_RANGE_DAYS, resolveExportRange } from '../../controllers/export.controller';
import { formatTicketDate } from '../../services/ticket-printing.service';

afterEach(() => {
    jest.restoreAllMocks();
});

describe('invoice list', () => {
    it('searches number/customer/NIT server-side and returns page and global totals', async () => {
        const rawKeys = jest.spyOn(prisma, '$queryRaw').mockResolvedValue([
            { kind: 'ORDER', id: 1 },
            { kind: 'SPLIT', id: 70 },
            { kind: 'ORDER', id: 2 },
        ] as never);
        jest.spyOn(prisma.order, 'findMany').mockResolvedValue([
            { id: 2, total: 50.5, invoiceFiscalStatus: 'ISSUED', fiscalCreditNotes: [{ number: 'NC-1' }] },
            { id: 1, total: 100, invoiceFiscalStatus: 'ISSUED', fiscalCreditNotes: [] },
        ] as never);
        jest.spyOn(prisma.splitInvoice, 'findMany').mockResolvedValue([{
            id: 70, orderId: 5, splitIndex: 2, payerName: 'Ana', invoiceNumber: 'FAC-3-000070', invoicedAt: new Date(),
            total: 25, customerName: 'Ana SA', customerTaxId: null, fiscalStatus: 'ISSUED', cancelledAt: null,
            cancellationReason: null, cancelledBy: null,
            order: { id: 5, total: 50, payments: [{ id: 1, payerName: 'ana ', amount: 25 }, { id: 2, payerName: 'Luis', amount: 25 }] },
        }] as never);
        jest.spyOn(prisma.orderSplitPlan, 'findMany').mockResolvedValue([{ orderId: 5, payers: [{}, {}] }] as never);
        const count = jest.spyOn(prisma.order, 'count').mockResolvedValue(40 as never);
        jest.spyOn(prisma.splitInvoice, 'count').mockResolvedValue(2 as never);
        const aggregate = jest.spyOn(prisma.order, 'aggregate')
            .mockResolvedValueOnce({ _sum: { total: 2000 } } as never)
            .mockResolvedValueOnce({ _sum: { total: 300 } } as never);
        jest.spyOn(prisma.splitInvoice, 'aggregate')
            .mockResolvedValueOnce({ _sum: { total: 100 } } as never)
            .mockResolvedValueOnce({ _sum: { total: 25 } } as never);

        const result = await InvoiceService.listInvoices(4, { search: ' J001 ', page: 2, limit: 20, branchId: 3 });

        expect(rawKeys).toHaveBeenCalledTimes(1);
        const where = (count.mock.calls[0][0] as { where: Record<string, unknown> }).where;
        expect(where).toEqual(expect.objectContaining({
            companyId: 4,
            branchId: 3,
            invoiceNumber: { not: null },
            OR: [
                { invoiceNumber: { contains: 'J001' } },
                { customerName: { contains: 'J001' } },
                { customerTaxId: { contains: 'J001' } },
            ],
        }));
        expect(aggregate).toHaveBeenCalledTimes(2);
        expect(result.pagination).toEqual({ page: 2, limit: 20, total: 42, totalPages: 3 });
        expect(result.totals).toEqual({ pageTotal: 175.5, aggregateTotal: 2100, aggregateNetTotal: 1775 });
        // Rows keep the UNION order (date desc) across both tables.
        expect(result.data.map((row) => [row.kind, row.id])).toEqual([['ORDER', 1], ['SPLIT', 5], ['ORDER', 2]]);
        expect(result.data[2].fiscalCreditNote).toEqual({ number: 'NC-1' });
        expect(result.data[1]).toEqual(expect.objectContaining({
            kind: 'SPLIT', orderId: 5, splitInvoiceId: 70, payerName: 'Ana', fiscalStatus: 'ISSUED',
            splitIndex: 2, splitCount: 2, invoiceNumber: 'FAC-3-000070', fiscalCreditNote: null,
        }));
        expect((result.data[1] as { payments: Array<{ id: number }> }).payments.map((p) => p.id)).toEqual([1]);
    });
});

describe('delivery integration user', () => {
    it('looks up the per-company integration user inside the tenant', async () => {
        const findFirst = jest.spyOn(prisma.user, 'findFirst').mockResolvedValue({ id: 77 } as never);
        await expect(resolveIntegrationUser(5, 'UBER_EATS')).resolves.toEqual({ id: 77 });
        expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({
            where: { companyId: 5, username: { in: [integrationUsernameFor(5), 'system'] }, status: 'ACTIVE' }
        }));
        expect(integrationUsernameFor(5)).toBe('system-5');
    });

    it('falls back to the oldest active company user with a warning', async () => {
        jest.spyOn(prisma.user, 'findFirst')
            .mockResolvedValueOnce(null as never)
            .mockResolvedValueOnce({ id: 3 } as never);
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        await expect(resolveIntegrationUser(5)).resolves.toEqual({ id: 3 });
        expect(warn).toHaveBeenCalled();
    });

    it('fails when the company has no active user', async () => {
        jest.spyOn(prisma.user, 'findFirst').mockResolvedValue(null as never);
        await expect(resolveIntegrationUser(5)).rejects.toThrow('No active user');
    });
});

describe('cash shift close authorization', () => {
    it('forbids a cashier from closing another cashier shift', async () => {
        jest.spyOn(prisma.cashShift, 'findFirst').mockResolvedValue({ userId: 99 } as never);
        const tx = jest.spyOn(prisma, '$transaction');
        await expect(CashArqueoService.closeShiftWithArqueo(1, 1, 100, ['CAJERO'], 7))
            .rejects.toBeInstanceOf(ShiftCloseForbiddenError);
        expect(tx).not.toHaveBeenCalled();
    });

    it('lets ADMIN close any shift without the owner lookup', async () => {
        const lookup = jest.spyOn(prisma.cashShift, 'findFirst');
        const preview = jest.spyOn(CashArqueoService, 'previewClose').mockRejectedValue(new Error('stop') as never);
        await expect(CashArqueoService.closeShiftWithArqueo(1, 1, 100, ['ADMIN'], 7)).rejects.toThrow('stop');
        expect(lookup).not.toHaveBeenCalled();
        expect(preview).toHaveBeenCalled();
    });
});

describe('export date range', () => {
    const now = new Date('2026-11-18T12:00:00.000Z');

    it('defaults to the last 366 days ending now', () => {
        const { startDate, endDate } = resolveExportRange(undefined, undefined, 'UTC', now);
        expect(endDate).toEqual(now);
        expect(now.getTime() - startDate.getTime()).toBe(MAX_EXPORT_RANGE_DAYS * 86_400_000);
    });

    it('accepts a full calendar year', () => {
        expect(() => resolveExportRange('2024-01-01', '2024-12-31', 'UTC', now)).not.toThrow();
    });

    it('rejects ranges longer than 366 days, inverted ranges and invalid dates with 400', () => {
        expect(() => resolveExportRange('2024-01-01', '2025-06-30', 'UTC', now)).toThrow(ExportRangeError);
        expect(() => resolveExportRange('2025-02-01', '2025-01-01', 'UTC', now)).toThrow(/posterior/);
        expect(() => resolveExportRange('2025-02-30', undefined, 'UTC', now)).toThrow(ExportRangeError);
    });
});

describe('ticket dates', () => {
    it('renders in the company timezone, not the server one', () => {
        expect(formatTicketDate(new Date('2026-07-14T12:00:00.000Z'), 'America/Managua')).toContain('06:00:00');
        expect(formatTicketDate(new Date('2026-07-14T12:00:00.000Z'), 'Europe/Madrid')).toContain('14:00:00');
    });
});

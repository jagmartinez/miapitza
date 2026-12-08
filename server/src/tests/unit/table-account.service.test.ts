import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, jest } from '@jest/globals';
import { Prisma } from '@prisma/client';
import prisma from '../../utils/prisma';
import { KitchenPrintService } from '../../services/kitchen-print.service';
import { allocatePartialFinancials, mergeDiscountMetadata, TableAccountService } from '../../services/table-account.service';
import { assertCompatiblePhysicalGroups, validateTableGroupSelection, validateUpdatedGroupMembers } from '../../services/table-group.service';

describe('Table account operations', () => {
    it('rejects ambiguous or duplicate table selections before opening a transaction', async () => {
        await expect(TableAccountService.transfer(1, 9, {
            sourceTableId: 2,
            destinationTableId: 2,
            orderId: 10
        })).rejects.toThrow(/destino diferente/i);

        await expect(TableAccountService.consolidate(1, 9, {
            destinationTableId: 1,
            sourceTableIds: [2, 2]
        })).rejects.toThrow(/repita mesas/i);

        await expect(TableAccountService.updateLayout(1, 1, 9, [
            { id: 1, x: 0, y: 0, width: 120, height: 80, expectedVersion: 0 },
            { id: 1, x: 10, y: 10, width: 120, height: 80, expectedVersion: 0 }
        ])).rejects.toThrow(/repita mesas/i);
    });

    it('rejects invalid physical groups and cross-group account moves before mutation', () => {
        expect(() => validateTableGroupSelection({ primaryTableId: 1, memberTableIds: [] })).toThrow(/adicional/i);
        expect(() => validateTableGroupSelection({ primaryTableId: 1, memberTableIds: [1] })).toThrow(/principal/i);
        expect(() => validateTableGroupSelection({ primaryTableId: 1, memberTableIds: [2, 2] })).toThrow(/repita/i);
        expect(validateTableGroupSelection({ primaryTableId: 3, memberTableIds: [2, 1] })).toEqual([1, 2, 3]);
        expect(() => assertCompatiblePhysicalGroups([
            { activeTableGroupId: 10 },
            { activeTableGroupId: null }
        ], 'cambiar el consumo')).toThrow(/separe primero/i);
        expect(() => assertCompatiblePhysicalGroups([
            { activeTableGroupId: 10 },
            { activeTableGroupId: 11 }
        ], 'consolidar')).toThrow(/separe primero/i);
        expect(() => assertCompatiblePhysicalGroups([
            { activeTableGroupId: 10 },
            { activeTableGroupId: 10 }
        ], 'consolidar')).not.toThrow();
        expect(() => validateUpdatedGroupMembers([2], 2)).toThrow(/dos mesas/i);
        expect(() => validateUpdatedGroupMembers([2, 3], 1)).toThrow(/principal/i);
        expect(() => validateUpdatedGroupMembers([1, 2, 2], 1)).toThrow(/repita/i);
        expect(validateUpdatedGroupMembers([3, 1, 2], 1)).toEqual([1, 2, 3]);
    });

    it('keeps the critical mutations behind granular backend permissions', () => {
        const routes = fs.readFileSync(path.resolve(__dirname, '../../routes/table.routes.ts'), 'utf8');
        expect(routes).toContain("requirePermission('tables.map.edit'");
        expect(routes).toContain("requirePermission('tables.transfer'");
        expect(routes).toContain("requirePermission('tables.consolidate'");
        expect(routes).toContain("router.patch('/groups/:id', requirePermission('tables.group.manage'");
        expect(routes).not.toContain('router.post(\'/consolidate\', requireRole');
    });

    it('ships provenance, optimistic locking and production permission grants in one migration', () => {
        const migration = fs.readFileSync(
            path.resolve(__dirname, '../../../prisma/migrations/20260714_add_table_map_and_account_operations/migration.sql'),
            'utf8'
        );
        expect(migration).toContain('`mapVersion` INTEGER NOT NULL DEFAULT 0');
        expect(migration).toContain('`originOrderId` INTEGER NULL');
        expect(migration).toContain("'tables.transfer'");
        expect(migration).toContain('INSERT IGNORE INTO `_PermissionToRole`');
    });

    it('persists physical groups separately from financial consolidation and closes them from terminal order flows', () => {
        const migration = fs.readFileSync(
            path.resolve(__dirname, '../../../prisma/migrations/20260719_add_physical_table_groups/migration.sql'),
            'utf8'
        );
        const groupService = fs.readFileSync(path.resolve(__dirname, '../../services/table-group.service.ts'), 'utf8');
        const orderService = fs.readFileSync(path.resolve(__dirname, '../../services/order.service.ts'), 'utf8');
        expect(migration).toContain('CREATE TABLE `TableGroup`');
        expect(migration).toContain('`activeTableGroupId` INTEGER NULL');
        expect(migration).toContain("'tables.group.manage'");
        expect(groupService).toContain("action: 'TABLE_GROUP_CREATE'");
        expect(groupService).toContain("action: 'TABLE_GROUP_CLOSE'");
        expect(groupService).toContain("action: 'TABLE_GROUP_UPDATE'");
        expect(groupService).toContain('expectedMemberTableIds');
        expect(groupService).toContain('expectedPrimaryTableId');
        expect(orderService).toContain('reconcileTableGroupForTable');
    });

    it('derives the moved total from independently rounded financial components', () => {
        const allocation = allocatePartialFinancials({
            originalTotalCents: 10_003,
            sourceSubtotalCents: 9_999,
            movedSubtotalCents: 3_333,
            discountCents: 101,
            taxCents: 107,
            tipCents: 109
        });

        expect(allocation.movedTotalCents).toBe(
            3_333 - allocation.movedDiscountCents + allocation.movedTaxCents + allocation.movedTipCents
        );
        expect(allocation.sourceTotalCents + allocation.movedTotalCents).toBe(10_003);
    });

    it('preserves first-origin provenance before moving consolidated items', () => {
        const service = fs.readFileSync(
            path.resolve(__dirname, '../../services/table-account.service.ts'),
            'utf8'
        );
        expect(service).toContain('originOrderId: null');
        expect(service).toContain('originTableId: null');
        expect(service).toContain('data: { orderId: primary.id }');
        expect(service).not.toContain('orderId: primary.id,\n                            originOrderId: source.id');
    });

    describe('mergeDiscountMetadata (M1)', () => {
        const part = (discount: number, by: number | null, percent: number | null, reason: string | null = 'Error de cocina') => ({
            discount, discountReason: reason, discountAuthorizedById: by, discountAuthorizedPercent: percent,
        });

        it('carries reason, authorizer and percent when only one order has a discount', () => {
            expect(mergeDiscountMetadata([part(0, null, null, null), part(20, 50, 12)])).toEqual({
                discountReason: 'Error de cocina', discountAuthorizedById: 50, discountAuthorizedPercent: 12, stampCleared: false,
            });
        });

        it('keeps a shared stamp with the highest authorized percent', () => {
            expect(mergeDiscountMetadata([part(20, 50, 12), part(5, 50, 20)])).toMatchObject({
                discountAuthorizedById: 50, discountAuthorizedPercent: 20, stampCleared: false,
            });
        });

        it('clears the stamp and percent when the stamps differ, keeping the reason', () => {
            expect(mergeDiscountMetadata([part(20, 50, 12, 'Cortesía'), part(5, 51, 20)])).toEqual({
                discountReason: 'Cortesía', discountAuthorizedById: null, discountAuthorizedPercent: null, stampCleared: true,
            });
        });

        it('clears the stamp when a stamped discount is merged with an unstamped one', () => {
            expect(mergeDiscountMetadata([part(20, 50, 12), part(5, null, null)])).toMatchObject({
                discountAuthorizedById: null, discountAuthorizedPercent: null, stampCleared: true,
            });
        });

        it('drops a stamp whose percent is unknown rather than inventing one', () => {
            expect(mergeDiscountMetadata([part(20, 50, null), part(5, 50, 20)])).toMatchObject({
                discountAuthorizedById: null, discountAuthorizedPercent: null, stampCleared: true,
            });
        });

        it('has no metadata when nobody has a discount', () => {
            expect(mergeDiscountMetadata([part(0, 50, 12), part(0, null, null)])).toEqual({
                discountReason: null, discountAuthorizedById: null, discountAuthorizedPercent: null, stampCleared: false,
            });
        });
    });

    describe('transfer kitchen CAMBIO_MESA notice', () => {
        function transferTx(items: Array<Record<string, unknown>> = []) {
            const order = {
                id: 10, companyId: 1, branchId: 3, tableId: 2, status: 'SENT_TO_KITCHEN', financialStatus: 'UNPAID',
                invoiceNumber: null, preInvoicedAt: null, discountCode: null, payments: [], items
            };
            return {
                $queryRaw: jest.fn(async (_strings: TemplateStringsArray) => [] as unknown[]),
                table: {
                    findMany: jest.fn(async () => [
                        { id: 2, number: '4', branchId: 3, status: 'OCCUPIED', activeTableGroupId: null },
                        { id: 5, number: '12', branchId: 3, status: 'AVAILABLE', activeTableGroupId: null }
                    ]),
                    findFirst: jest.fn(async () => ({ activeTableGroupId: 1, status: 'OCCUPIED' })),
                    update: jest.fn(async (_args: unknown) => ({}))
                },
                order: {
                    findFirst: jest.fn(async () => order),
                    update: jest.fn(async (_args: unknown) => ({ ...order, tableId: 5 }))
                },
                user: { findUnique: jest.fn(async (_args: unknown) => ({ name: 'Mesera Rosa' })) },
                auditLog: { create: jest.fn(async (_args: unknown) => ({})) }
            };
        }

        function useTx(tx: ReturnType<typeof transferTx>) {
            return jest.spyOn(prisma, '$transaction')
                .mockImplementation((async (callback: (db: typeof tx) => unknown) => callback(tx)) as never);
        }

        it('a full transfer records the table change with the display numbers, after the Order lock', async () => {
            const tx = transferTx();
            useTx(tx);
            const record = jest.spyOn(KitchenPrintService, 'recordFullTransfer').mockResolvedValue();

            const result = await TableAccountService.transfer(1, 9, { sourceTableId: 2, destinationTableId: 5, orderId: 10 });

            expect(result.mode).toBe('FULL');
            expect(record).toHaveBeenCalledTimes(1);
            expect(record).toHaveBeenCalledWith(tx as never, {
                companyId: 1, orderId: 10, fromTable: '4', toTable: '12', actorName: 'Mesera Rosa'
            });
            expect(tx.user.findUnique).toHaveBeenCalledWith({ where: { id: 9 }, select: { name: true } });
            const orderLocks = tx.$queryRaw.mock.calls
                .map((call, index) => ({ sql: (call[0] as TemplateStringsArray).join('?'), at: tx.$queryRaw.mock.invocationCallOrder[index] }))
                .filter((entry) => /FROM `Order` WHERE id/.test(entry.sql));
            expect(orderLocks.length).toBeGreaterThan(0);
            expect(record.mock.invocationCallOrder[0]).toBeGreaterThan(Math.max(...orderLocks.map((entry) => entry.at)));
        });

        it('a partial transfer records no table change notice', async () => {
            const tx = transferTx([{ id: 70, quantity: 1, price: 10, subtotal: 10, kitchenBatchId: 7, modifiers: [] }]);
            useTx(tx);
            const record = jest.spyOn(KitchenPrintService, 'recordFullTransfer').mockResolvedValue();

            await expect(TableAccountService.transfer(1, 9, {
                sourceTableId: 2, destinationTableId: 5, orderId: 10, items: [{ orderItemId: 70, quantity: 1 }]
            })).rejects.toThrow(/comandado/i);

            expect(record).not.toHaveBeenCalled();
        });

        it('replays the whole transfer on a deadlock (1213) instead of failing', async () => {
            const tx = transferTx();
            const deadlock = new Prisma.PrismaClientKnownRequestError('Deadlock found when trying to get lock', {
                code: 'P2010', clientVersion: Prisma.prismaVersion.client, meta: { code: '1213' }
            });
            let attempts = 0;
            jest.spyOn(prisma, '$transaction').mockImplementation((async (callback: (db: typeof tx) => unknown) => {
                attempts += 1;
                if (attempts === 1) throw deadlock;
                return callback(tx);
            }) as never);
            jest.spyOn(KitchenPrintService, 'recordFullTransfer').mockResolvedValue();

            await expect(TableAccountService.transfer(1, 9, { sourceTableId: 2, destinationTableId: 5, orderId: 10 }))
                .resolves.toEqual(expect.objectContaining({ mode: 'FULL' }));
            expect(attempts).toBe(2);
        });
    });
});

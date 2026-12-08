jest.mock('../../utils/prisma', () => {
    const model = () => ({ findMany: jest.fn(), count: jest.fn() });
    return {
        __esModule: true,
        default: {
            hrTravelRequest: model(),
            hrLoan: model(),
            hrDeduction: model(),
            hrDeductionVersion: { findMany: jest.fn(), groupBy: jest.fn() },
            payrollRun: model(),
            payrollAnomaly: { groupBy: jest.fn() },
        },
    };
});

import prisma from '../../utils/prisma';
import { HrDeductionService, HrLoanService, HrTravelService } from '../../services/hr-benefits.service';
import { PayrollRunService } from '../../services/hr-payroll.service';

type MockModel = { findMany: jest.Mock; count: jest.Mock };
const db = prisma as unknown as Record<'hrTravelRequest' | 'hrLoan' | 'hrDeduction' | 'payrollRun', MockModel>;

function prime(model: MockModel, total = 0) {
    model.findMany.mockResolvedValue([]);
    model.count.mockResolvedValue(total);
}

describe('HR list search and stable paging (server-side)', () => {
    it('travel: search matches code, destination or employee and pages with a stable order', async () => {
        prime(db.hrTravelRequest, 41);
        const result = await HrTravelService.list({ companyId: 1, actorId: 1 }, { search: '  Leon ', page: '2', limit: '20', status: 'SUBMITTED' });
        const args = db.hrTravelRequest.findMany.mock.calls[0][0];
        expect(args.where.OR).toEqual([
            { code: { contains: 'Leon' } },
            { destination: { contains: 'Leon' } },
            { user: { name: { contains: 'Leon' } } },
        ]);
        expect(args.where.status).toBe('SUBMITTED');
        expect(args.orderBy).toEqual([{ updatedAt: 'desc' }, { id: 'desc' }]);
        expect(args.skip).toBe(20);
        expect(args.take).toBe(20);
        expect(db.hrTravelRequest.count.mock.calls[0][0].where).toBe(args.where);
        expect(result.pagination).toEqual({ page: 2, pageSize: 20, total: 41, totalPages: 3 });
    });

    it('loans accept q as alias and deductions search the version name; empty search adds no OR', async () => {
        prime(db.hrLoan);
        prime(db.hrDeduction);
        const versions = (prisma as unknown as { hrDeductionVersion: { findMany: jest.Mock; groupBy: jest.Mock } }).hrDeductionVersion;
        versions.findMany.mockResolvedValueOnce([{ deductionId: 7 }]).mockResolvedValueOnce([{ deductionId: 7 }]);
        versions.groupBy.mockResolvedValue([{ deductionId: 7, _max: { version: 3 } }]);
        await HrLoanService.list({ companyId: 1, actorId: 1 }, { q: 'PR-7' });
        expect(db.hrLoan.findMany.mock.calls[0][0].where.OR).toEqual([
            { code: { contains: 'PR-7' } },
            { purpose: { contains: 'PR-7' } },
            { user: { name: { contains: 'PR-7' } } },
        ]);
        await HrDeductionService.list({ companyId: 1, actorId: 1 }, { search: 'INSS', pageSize: '10' });
        const deduction = db.hrDeduction.findMany.mock.calls[0][0];
        expect(deduction.where.OR).toContainEqual({ id: { in: [7] } });
        expect(deduction.take).toBe(10);

        db.hrLoan.findMany.mockClear();
        await HrLoanService.list({ companyId: 1, actorId: 1 }, { search: '   ' });
        expect(db.hrLoan.findMany.mock.calls[0][0].where.OR).toBeUndefined();
    });

    it('payroll runs: search by run code, period code or exact year, and createdBefore for the previous run', async () => {
        prime(db.payrollRun, 3);
        const result = await PayrollRunService.list(1, 'REGULAR', { search: '2026', createdBefore: '2026-10-15T12:00:00.000Z', page: '1', limit: '25' });
        const args = db.payrollRun.findMany.mock.calls[0][0];
        expect(args.where.OR).toEqual([
            { code: { contains: '2026' } },
            { period: { is: { code: { contains: '2026' } } } },
            { year: 2026 },
        ]);
        expect(args.where.createdAt).toEqual({ lt: new Date('2026-10-15T12:00:00.000Z') });
        expect(args.orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }]);
        expect(result.pagination).toEqual({ page: 1, pageSize: 25, total: 3, totalPages: 1 });

        db.payrollRun.findMany.mockClear();
        await PayrollRunService.list(1, 'AGUINALDO', { q: 'AG-1', createdBefore: 'not-a-date' });
        const second = db.payrollRun.findMany.mock.calls[0][0];
        expect(second.where.OR).toEqual([{ code: { contains: 'AG-1' } }, { period: { is: { code: { contains: 'AG-1' } } } }]);
        expect(second.where.createdAt).toBeUndefined();
    });

    it('payroll runs: excludeStatus, aguinaldo year inside a longer term and date terms', async () => {
        prime(db.payrollRun, 0);
        await PayrollRunService.list(1, 'AGUINALDO', { search: 'Aguinaldo 2025', excludeStatus: 'VOID,DRAFT,BOGUS', limit: '1' });
        const args = db.payrollRun.findMany.mock.calls[0][0];
        expect(args.where.status).toEqual({ notIn: ['VOID', 'DRAFT'] });
        expect(args.where.OR).toContainEqual({ year: 2025 });

        db.payrollRun.findMany.mockClear();
        await PayrollRunService.list(1, 'REGULAR', { search: '2026-03' });
        const dated = db.payrollRun.findMany.mock.calls[0][0].where.OR;
        const range = { gte: new Date(Date.UTC(2026, 2, 1)), lt: new Date(Date.UTC(2026, 3, 1)) };
        expect(dated).toContainEqual({ period: { is: { payDate: range } } });
        expect(dated).toContainEqual({ cutoffDate: range });
    });
});

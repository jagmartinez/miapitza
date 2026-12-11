import { Router, Request, Response, NextFunction } from 'express';
import { CashArqueoService, ShiftCloseForbiddenError } from '../services/cash-arqueo.service';
import { authMiddleware, requireRole } from '../middlewares/auth';
import { CASHIERS } from '../constants/roles';
import prisma from '../utils/prisma';
import { assertBranchAccess, BranchScopeError } from '../utils/branch-scope';
import { validate } from '../middlewares/validate';
import * as s from '../middlewares/validate-schemas';
import { getErrorMessage } from '../utils/error';
import { CashError } from '../services/cash-errors';
import { isBlindCashier, redactBlindCount, redactBlindDetails, redactBlindReport } from '../services/cash-blind';

const router = Router();

router.use(authMiddleware);
// Cash counting/closing is cash-handling: restrict to cashiers and admins.
router.use(requireRole(...CASHIERS));

/** Blind count applies only while the shift is still open (R2). */
async function redactIfShiftOpen<T extends object>(
    data: T,
    shiftId: number,
    companyId: number,
    user: NonNullable<Request['user']>
): Promise<Partial<T>> {
    if (!isBlindCashier(user)) return data;
    const shift = await prisma.cashShift.findFirst({ where: { id: shiftId, companyId }, select: { endDate: true } });
    return shift?.endDate ? data : redactBlindCount(data, user);
}

// Every endpoint below is shift-addressed. Enforce branch scope once here so a
// cashier cannot inspect, count, close or export another branch's shift.
router.param('shiftId', async (req: Request, _res: Response, next: NextFunction, rawId: string) => {
    try {
        const shiftId = parseInt(rawId, 10);
        const shift = await prisma.cashShift.findFirst({
            where: { id: shiftId, companyId: req.user!.companyId },
            select: { cashRegister: { select: { branchId: true } } }
        });
        if (!shift) return next({ statusCode: 404, message: 'Turno de caja no encontrado' });
        assertBranchAccess(req.user!, shift.cashRegister.branchId);
        next();
    } catch (error: unknown) {
        if (error instanceof BranchScopeError) return next(error);
        next({ statusCode: 500, message: getErrorMessage(error) });
    }
});

/**
 * @swagger
 * /api/cash-arqueo/{shiftId}:
 *   get:
 *     summary: Get detailed cash breakdown for a shift
 *     tags: [Cash Register]
 */
router.get('/:shiftId', validate(s.shiftIdParam), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const companyId = req.user!.companyId;
        const shiftId = parseInt(req.params.shiftId);

        const details = await CashArqueoService.getShiftDetails(shiftId, companyId);

        res.json({
            success: true,
            data: redactBlindDetails(details, req.user!)
        });
    } catch (error: unknown) {
        console.error('[CASH-ARQUEO] Error getting shift details:', getErrorMessage(error));
        if (error instanceof Error && error.stack) {
            console.error('[CASH-ARQUEO] Stack trace:', error.stack);
        }
        next({ statusCode: 500, message: getErrorMessage(error) });
    }
});

/**
 * @swagger
 * /api/cash-arqueo/{shiftId}/count:
 *   post:
 *     summary: Perform cash count (arqueo)
 *     tags: [Cash Register]
 */
router.post('/:shiftId/count', validate(s.cashCount), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const companyId = req.user!.companyId;
        const shiftId = parseInt(req.params.shiftId);
        const { bills, coins, usdBills, exchangeRate, notes } = req.body;

        const result = await CashArqueoService.performArqueo(shiftId, companyId, { bills, coins, usdBills, exchangeRate, notes });

        res.json({
            success: true,
            data: await redactIfShiftOpen(result, shiftId, companyId, req.user!)
        });
    } catch (error: unknown) {
        if (error instanceof CashError) return next(error);
        next({ statusCode: 500, message: getErrorMessage(error) });
    }
});

router.post('/:shiftId/preview-close', validate(s.closeShift), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const companyId = req.user!.companyId;
        const shiftId = parseInt(req.params.shiftId);
        const { endAmount, notes, bills, coins, usdBills, exchangeRate } = req.body;

        const result = await CashArqueoService.previewClose(shiftId, companyId, {
            // Same cent rounding as closeShift, so preview and close classify alike.
            endAmount: typeof endAmount === 'number' ? Math.round(endAmount * 100) / 100 : endAmount,
            notes,
            bills,
            coins,
            usdBills,
            exchangeRate
        });

        const closeReasonRequired = await CashArqueoService.closeReasonRequired(
            shiftId, companyId, req.user!.roles || [req.user!.role], req.user!.userId
        );
        res.json({
            success: true,
            data: { ...(await redactIfShiftOpen(result, shiftId, companyId, req.user!)), closeReasonRequired }
        });
    } catch (error: unknown) {
        if (error instanceof CashError) return next(error);
        next({ statusCode: 500, message: getErrorMessage(error) });
    }
});

/**
 * @swagger
 * /api/cash-arqueo/{shiftId}/close:
 *   post:
 *     summary: Close shift with final count
 *     tags: [Cash Register]
 */
router.post('/:shiftId/close', validate(s.closeShift), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const companyId = req.user!.companyId;
        const shiftId = parseInt(req.params.shiftId);
        const { endAmount, notes, bills, coins, usdBills, exchangeRate, forceClose } = req.body;

        const result = await CashArqueoService.closeShiftWithArqueo(
            shiftId,
            companyId,
            endAmount,
            req.user!.roles || [req.user!.role],
            req.user!.userId,
            notes,
            { bills, coins, usdBills, exchangeRate },
            { forceClose, actorBranchId: req.user!.branchId }
        );

        res.json({
            success: true,
            message: 'Turno cerrado exitosamente',
            data: result
        });
    } catch (error: unknown) {
        if (error instanceof ShiftCloseForbiddenError) return next({ statusCode: 403, message: error.message });
        if (error instanceof CashError) return next(error);
        next({ statusCode: 500, message: getErrorMessage(error) });
    }
});

/**
 * @swagger
 * /api/cash-arqueo/{shiftId}/report:
 *   get:
 *     summary: Generate shift report
 *     tags: [Cash Register]
 */
router.get('/:shiftId/report', validate(s.shiftIdParam), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const companyId = req.user!.companyId;
        const shiftId = parseInt(req.params.shiftId);

        const report = await CashArqueoService.generateShiftReport(shiftId, companyId);

        res.json({
            success: true,
            data: redactBlindReport(report, req.user!)
        });
    } catch (error: unknown) {
        next({ statusCode: 500, message: getErrorMessage(error) });
    }
});

export default router;

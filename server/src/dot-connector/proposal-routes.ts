import express, { type NextFunction, type Request, type RequestHandler, type Response, type Router } from 'express';
import type { DecisionUser } from '../controllers/hr-workforce.controller';
import { HR_DECIDE_PERMISSION } from '../constants/hr-decide-rules';
import { ROLES } from '../constants/roles';
import { requirePermission } from '../middlewares/auth';
import { validate } from '../middlewares/validate';
import { isCompanyWide } from '../utils/branch-scope';
import { MAX_BATCH } from './constants';
import { confirmProposals, declineProposals, listProposals } from './proposals/confirm';
import { StepUpError, assert2fa, verifyStepUp } from './proposals/step-up';

/**
 * Propuestas del asistente para la web (`/api/dot-connector/proposals`). Se monta
 * en `buildDotWebRouter` tras su `authMiddleware` + `requireRole('SUPERADMIN','ADMIN')`,
 * así que no repite la autenticación. Confirmar y rechazar exigen un código 2FA
 * verificado en la misma petición (un código por petición, varios ids).
 */

const ID_MAX = 2_147_483_647;

/** `requireCompanyOwnerOf` lanza; aquí es un middleware que responde 403. */
const ownerWide: RequestHandler = (req, res, next) => {
    if (!isCompanyWide(req.user!)) {
        res.status(403).json({
            success: false,
            code: 'HR_OWNER_SCOPE_REQUIRED',
            message: 'Esta operación de RH requiere alcance Owner sobre toda la empresa',
        });
        return;
    }
    next();
};

const bodyRules = {
    body: {
        ids: { type: 'array', required: true, min: 1, max: MAX_BATCH, items: { type: 'number', integer: true, min: 1 } },
        codigo: { type: 'string', required: true, min: 1, max: 64 },
    },
} as const;

/**
 * `validate` convierte cadenas y omite `null` sin cambiar el cuerpo: aquí cada id
 * debe ser ya un número entero seguro; se quitan los repetidos conservando el orden.
 */
function strictIds(raw: unknown): number[] | null {
    if (!Array.isArray(raw)) return null;
    const out: number[] = [];
    for (const v of raw) {
        if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1 || v > ID_MAX) return null;
        if (!out.includes(v)) out.push(v);
    }
    return out.length >= 1 && out.length <= MAX_BATCH ? out : null;
}

function sendStepUpError(e: StepUpError, res: Response): void {
    res.status(e.status).json({ success: false, status: e.status, code: e.code, message: e.message });
}

export function buildDotProposalRouter(deps: { now?: () => Date } = {}): Router {
    const clock = deps.now ?? (() => new Date());
    const router = express.Router();
    const approve = requirePermission(HR_DECIDE_PERMISSION, ROLES.SUPERADMIN);

    const route = (fn: (req: Request, res: Response) => Promise<void>): RequestHandler =>
        (req: Request, res: Response, next: NextFunction) => {
            fn(req, res).catch(e => (e instanceof StepUpError ? sendStepUpError(e, res) : next(e)));
        };

    router.get('/', approve, ownerWide, route(async (req, res) => {
        const user = req.user as DecisionUser;
        await assert2fa(user.userId);
        res.json({ propuestas: await listProposals(user, clock()) });
    }));

    const batch = (action: typeof confirmProposals) => route(async (req, res) => {
        const ids = strictIds(req.body?.ids);
        if (!ids) {
            res.status(400).json({
                success: false,
                message: 'Error de validación',
                errors: [{ field: 'body.ids', message: `Debe ser una lista de 1 a ${MAX_BATCH} ids enteros` }],
            });
            return;
        }
        const user = req.user as DecisionUser;
        // Primero el código: si falla, no se reclama nada.
        await verifyStepUp(user, req.body.codigo, req.ip);
        res.json({ resultados: await action(user, ids, clock()) });
    });

    router.post('/confirm', approve, ownerWide, validate(bodyRules), batch(confirmProposals));
    router.post('/decline', approve, ownerWide, validate(bodyRules), batch(declineProposals));
    return router;
}

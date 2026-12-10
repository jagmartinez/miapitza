import { Router } from 'express';
import { UserController } from '../controllers/user.controller';
import { authMiddleware, requireRole } from '../middlewares/auth';
import { validate } from '../middlewares/validate';
import * as s from '../middlewares/validate-schemas';
import { ADMINS } from '../constants/roles';

const router = Router();

router.use(authMiddleware);

router.get('/', requireRole(...ADMINS), UserController.getAll);
router.get('/profile', UserController.getProfile);
router.get('/me/preferences', UserController.getMyPreferences);
router.put('/me/preferences', UserController.updateMyPreferences);
router.get('/:id', validate(s.idParam), UserController.getById);
router.put('/profile', UserController.updateMe);
router.post('/', requireRole(...ADMINS), validate(s.createUser), UserController.create);
router.put('/:id', requireRole(...ADMINS), validate(s.updateUser), UserController.update);
// Temporary tablet PIN; the person replaces it on first sign-in on a tablet.
router.put('/:id/pin',
    requireRole(...ADMINS),
    validate({
        params: { id: { type: 'number', required: true, min: 1 } },
        body: { pin: { type: 'string', required: true, max: 6 } },
    }),
    UserController.setTemporaryPin
);
router.delete('/:id', requireRole(...ADMINS), validate(s.idParam), UserController.delete);

export default router;

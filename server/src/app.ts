import express, { Express, Request, Response } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import dotenv from 'dotenv';
import authRoutes from './routes/auth.routes';
import userRoutes from './routes/user.routes';
import branchRoutes from './routes/branch.routes';
import tableRoutes from './routes/table.routes';
import reservationRoutes from './routes/reservation.routes';
import productRoutes from './routes/product.routes';
import menuItemRoutes from './routes/menu-item.routes';
import warehouseRoutes from './routes/warehouse.routes';
import inventoryMovementRoutes from './routes/inventory-movement.routes';
import supplierRoutes from './routes/supplier.routes';
import purchaseOrderRoutes from './routes/purchase-order.routes';
import orderRoutes from './routes/order.routes';
import paymentRoutes from './routes/payment.routes';
import cashRegisterRoutes from './routes/cash-register.routes';
import cashShiftRoutes from './routes/cash-shift.routes';
import reportRoutes from './routes/report.routes';
import settingRoutes from './routes/setting.routes';
import roleRoutes from './routes/role.routes';
import permissionRoutes from './routes/permission.routes';
import uploadRoutes from './routes/upload.routes';
import backupRoutes from './routes/backup.routes';
import exportRoutes from './routes/export.routes';
import modifierRoutes from './routes/modifier.routes';
import companyRoutes from './routes/company.routes';
import deliveryRoutes from './routes/delivery.routes';
import pedidosYaRoutes from './routes/pedidosya.routes';
import stockAlertRoutes from './routes/stock-alert.routes';
import promotionRoutes from './routes/promotion.routes';
import cashArqueoRoutes from './routes/cash-arqueo.routes';
import splitBillRoutes from './routes/split-bill.routes';
import advancedFeaturesRoutes from './routes/advanced-features.routes';
import cateringRoutes from './routes/catering.routes';
import categoryRoutes from './routes/category.routes';
import menuBrandRoutes from './routes/menu-brand.routes';
import { apiNotFoundHandler, errorHandler } from './middlewares/errorHandler';
import { idempotency, preAuthenticateIdempotentRequest } from './middlewares/idempotency';
import { csrfProtection } from './middlewares/csrf';
import { createDeviceAuthLimiter, createSessionAuthLimiter, isDeviceAuthPath, isLenientSessionPath, isSessionCredentialPath } from './middlewares/device-rate-limit';
import { createApiRateLimiter, parseTrustProxy } from './middlewares/api-rate-limit';
import swaggerUi from 'swagger-ui-express';
import { swaggerSpec } from './utils/swagger';
import invoiceRoutes from './routes/invoice.routes';
import kardexRoutes from './routes/kardex.routes';
import v1Router from './routes/v1.router';
import unitConversionRoutes from './routes/unit-conversion.routes';
import salesChannelRoutes from './routes/sales-channel.routes';
import productionRecipeRoutes from './routes/production-recipe.routes';
import productionOrderRoutes from './routes/production-order.routes';
import productionReportRoutes from './routes/production-report.routes';
import adminRoutes from './routes/admin.routes';
import kitchenNotificationRoutes from './routes/kitchen-notification.routes';
import { getUploadsDir } from './utils/storage';
import prisma from './utils/prisma';
import { isDotConnectorPath } from './dot-connector/paths';
import type { DotConnectorHandle } from './dot-connector';
import { buildDotWebRouter } from './dot-connector/web-routes';
import { parseDotConnectorFlag } from './dot-connector/flag';

dotenv.config();

const app: Express = express();

// Conector dot (ChatGPT): apagado por defecto. Apagado, nada se monta ni se
// carga su configuración y la app se comporta igual que antes.
// Mismo criterio que la validación del entorno (true/1, sin importar mayúsculas).
const dotEnabled = parseDotConnectorFlag(process.env.DOT_CONNECTOR_ENABLED) === true;
/** Encendido el conector, sus rutas saltan `mw`: traen su propio CORS y sus parsers. */
const bypassForDot = (mw: express.RequestHandler): express.RequestHandler =>
    dotEnabled ? (req, res, next) => (isDotConnectorPath(req.path) ? next() : mw(req, res, next)) : mw;
export let dotConnector: DotConnectorHandle | null = null;

// Liveness for load balancers (Railway, etc.) — minimal stack, no DB
app.get('/health', (_req, res) => {
    res.status(200).type('text/plain').send('ok');
});

// Trust proxy for correct IP detection behind reverse proxy. TRUST_PROXY accepts
// a hop count, true/false or a subnet list; default is one hop.
app.set('trust proxy', parseTrustProxy(process.env.TRUST_PROXY));

// Middleware
app.use(helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' } // Allow uploads to be served cross-origin
}));
const allowedOrigins = (process.env.CLIENT_URL || 'http://localhost:5173')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

const corsMiddleware = cors({
    origin(origin, callback) {
        if (!origin || allowedOrigins.includes(origin)) {
            callback(null, true);
            return;
        }
        callback(new Error(`CORS blocked for origin: ${origin}`));
    },
    credentials: true,
    exposedHeaders: ['X-CSRF-Token'],
});
app.use(bypassForDot(corsMiddleware));

// Generous global per-IP ceiling for the whole API, applied before body
// parsing. Health checks, websocket upgrades and HMAC webhooks are exempt.
app.use('/api', createApiRateLimiter());
app.use(bypassForDot(express.json({
    limit: '1mb',
    verify: (req, _res, buf) => {
        (req as Request).rawBody = buf.toString('utf8');
    }
})));
app.use(bypassForDot(express.urlencoded({ extended: true, limit: '1mb' })));

// Conector dot: después de `trust proxy` (los limitadores por IP de /authorize
// usan la IP real) y antes de las rutas /api. Solo atiende sus rutas.
if (dotEnabled) {
    // Carga diferida: con el conector apagado no se carga ni su código.
    const dot = require('./dot-connector') as typeof import('./dot-connector');
    const { loadDotConfig } = require('./dot-connector/config') as typeof import('./dot-connector/config');
    dotConnector = dot.createDotConnector(loadDotConfig(process.env));
    app.use(dotConnector.router);
}

// CSRF protection (double-submit cookie) — skips API-key requests
app.use('/api', csrfProtection);

// Idempotency — deduplicates POST/PUT/PATCH with X-Idempotency-Key header
app.use('/api', preAuthenticateIdempotentRequest);
app.use('/api', idempotency);

// Protect uploads with authentication — require valid JWT to access uploaded files
import { auth as authMiddlewareForUploads } from './middlewares/auth';
// Purchase invoices are private tenant documents and are only served through
// the scoped /api/purchase-orders/:id/invoice endpoint, never by filename.
app.use('/uploads/invoices', (_req, res) => res.status(404).json({ success: false, message: 'Archivo no encontrado' }));
app.use('/uploads', authMiddlewareForUploads, async (req, res, next) => {
    try {
        // Runtime uploads are tenant-owned. Authentication alone is insufficient:
        // a guessed filename must not expose another company's logo/file.
        const relativePath = req.path.replace(/^\/+/, '');
        if (!relativePath || relativePath.includes('/') || relativePath.includes('\\')) {
            return res.status(404).json({ success: false, message: 'Archivo no encontrado' });
        }
        const expectedUrl = `/uploads/${relativePath}`;
        const ownsFile = await prisma.company.findFirst({
            where: { id: req.user!.companyId, logo: expectedUrl },
            select: { id: true }
        });
        if (!ownsFile) {
            return res.status(404).json({ success: false, message: 'Archivo no encontrado' });
        }
        next();
    } catch (error) {
        next(error);
    }
}, express.static(getUploadsDir(), {
    fallthrough: false,
    dotfiles: 'deny',
    index: false
}));

// Swagger docs — protected by basic auth in production
const swaggerAuth = (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (process.env.NODE_ENV !== 'production') return next();

    const docsUser = process.env.DOCS_USER || 'admin';
    const docsPassword = process.env.DOCS_PASSWORD;

    // Fail closed: never serve docs in production without an explicitly configured password.
    if (!docsPassword) {
        return res.status(503).send('API docs are disabled: DOCS_PASSWORD is not configured');
    }

    const auth = req.headers.authorization;
    if (!auth || !auth.startsWith('Basic ')) {
        res.set('WWW-Authenticate', 'Basic realm="API Docs"');
        return res.status(401).send('Authentication required');
    }
    const [user, pass] = Buffer.from(auth.slice(6), 'base64').toString().split(':');
    if (user === docsUser && pass === docsPassword) {
        return next();
    }
    res.set('WWW-Authenticate', 'Basic realm="API Docs"');
    return res.status(401).send('Invalid credentials');
};
app.use('/api/docs', swaggerAuth, swaggerUi.serve, swaggerUi.setup(swaggerSpec));

// Validate :id params globally (reject NaN before hitting controllers)
app.param('id', (req, res, next, value) => {
    const parsed = parseInt(value, 10);
    if (isNaN(parsed) || parsed <= 0) {
        return res.status(400).json({ success: false, code: 'INVALID_ID', message: 'ID inválido: debe ser un número entero positivo' });
    }
    next();
});

// Rate limiting for auth endpoints (prevent brute force).
// Always active; non-production uses a much higher ceiling so local dev / e2e
// runs are not locked out while still exercising the limiter behaviour.
const isProd = process.env.NODE_ENV === 'production';
const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: isProd ? 20 : 1000,
    message: { success: false, code: 'RATE_LIMITED', message: 'Demasiados intentos. Espera unos minutos e intenta de nuevo.' },
    standardHeaders: true,
    legacyHeaders: false,
    // Device-token routes have their own per-device limiter below.
    skip: (req) => isDeviceAuthPath(req.path) || isLenientSessionPath(req.path) || isSessionCredentialPath(req.path),
});
// Tablets share the restaurant NAT IP: limit per device token, with room for shift changes.
const deviceAuthLimiter = createDeviceAuthLimiter(isProd ? 120 : 2000);
const deviceAuthOnly: express.RequestHandler = (req, res, next) =>
    isDeviceAuthPath(req.path) ? deviceAuthLimiter(req, res, next) : next();
// Logout / session check / session list: per session token, not the shared login bucket.
const sessionAuthLimiter = createSessionAuthLimiter(isProd ? 600 : 5000);
const sessionAuthOnly: express.RequestHandler = (req, res, next) =>
    isLenientSessionPath(req.path) ? sessionAuthLimiter(req, res, next) : next();
// PIN change of a signed-in session: strict, per session token (not the shared NAT IP).
const sessionCredentialLimiter = createSessionAuthLimiter(isProd ? 15 : 1000);
const sessionCredentialOnly: express.RequestHandler = (req, res, next) =>
    isSessionCredentialPath(req.path) ? sessionCredentialLimiter(req, res, next) : next();
const webhookLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: isProd ? 120 : 2000,
    message: { success: false, code: 'RATE_LIMITED', message: 'Demasiadas solicitudes de webhook. Intenta de nuevo más tarde.' },
    standardHeaders: true,
    legacyHeaders: false
});

// Routes
app.use('/api/auth', deviceAuthOnly, sessionAuthOnly, sessionCredentialOnly, authLimiter, authRoutes);
app.use('/api/users', userRoutes);
app.use('/api/branches', branchRoutes);
app.use('/api/tables', tableRoutes);
app.use('/api/reservations', reservationRoutes);
app.use('/api/products', productRoutes);
app.use('/api/menu-items', menuItemRoutes);
app.use('/api/warehouses', warehouseRoutes);
app.use('/api/inventory-movements', inventoryMovementRoutes);
app.use('/api/suppliers', supplierRoutes);
app.use('/api/purchase-orders', purchaseOrderRoutes);
app.use('/api/orders', orderRoutes);
app.use('/api/kitchen-notifications', kitchenNotificationRoutes);
app.use('/api/payments', paymentRoutes);
app.use('/api/cash-registers', cashRegisterRoutes);
app.use('/api/cash-shifts', cashShiftRoutes);
app.use('/api/reports/kardex', kardexRoutes);
app.use('/api/reports/production', productionReportRoutes);
app.use('/api/reports', reportRoutes);
app.use('/api/settings', settingRoutes);
app.use('/api/roles', roleRoutes);
app.use('/api/permissions', permissionRoutes);
app.use('/api/upload', uploadRoutes);
app.use('/api/backup', backupRoutes);
app.use('/api/export', exportRoutes);
app.use('/api/modifiers', modifierRoutes);
app.use('/api/companies', companyRoutes);
app.use('/api/invoices', invoiceRoutes);
app.use('/api/delivery/webhook', webhookLimiter);
app.use('/api/delivery', deliveryRoutes);
app.use('/api/pedidosya/webhook', webhookLimiter);
app.use('/api/pedidosya', pedidosYaRoutes);
app.use('/api/stock-alerts', stockAlertRoutes);
app.use('/api/promotions', promotionRoutes);
app.use('/api/cash-arqueo', cashArqueoRoutes);
app.use('/api/split-bill', splitBillRoutes);
app.use('/api/advanced', advancedFeaturesRoutes);
app.use('/api/categories', categoryRoutes);
app.use('/api/menu-brands', menuBrandRoutes);
app.use('/api/catering', cateringRoutes);
app.use('/api/units', unitConversionRoutes);
app.use('/api/sales-channels', salesChannelRoutes);
app.use('/api/production-recipes', productionRecipeRoutes);
app.use('/api/production-orders', productionOrderRoutes);
app.use('/api/admin', adminRoutes);
// Asistente IA (dot) para la web: siempre montado; apagado responde { habilitado: false } y 404.
app.use('/api/dot-connector', buildDotWebRouter(dotConnector));

// API v1 versioned router (new endpoints go here)
app.use('/api/v1', v1Router);

// Health check — do not expose internal operational details
app.get('/api/health', (req: Request, res: Response) => {
    res.json({
        status: 'ok',
        message: 'Restaurant System API is running',
        timestamp: new Date().toISOString()
    });
});

// Unknown API routes answer JSON so clients can show a readable message.
app.use('/api', apiNotFoundHandler);

// Error handling middleware (must be last)
app.use(errorHandler);

export default app;


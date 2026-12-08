import { createCache } from './cache';
import { createOfflineQueue } from './offlineQueue';
import { createWaiterApi, dinerInvoicesOf } from './waiterApi';
import { makeEnv, sessionFor } from './testkit';
import { SessionChangedError } from './types';

async function setup() {
    const env = makeEnv();
    await env.sessions.save(sessionFor(1));
    const queue = createOfflineQueue({ db: env.db, http: env.http, sessions: env.sessions, isOnline: env.isOnline });
    const api = createWaiterApi({ http: env.http, sessions: env.sessions, cache: createCache(env.db), queue, isOnline: env.isOnline });
    return { ...env, api };
}

describe('waiterApi.invoicePdf', () => {
    it('GETs /invoices/:orderId/pdf as a blob with the session token', async () => {
        const { api, seen, reply } = await setup();
        let responseType: unknown;
        reply((_req, config) => {
            responseType = config.responseType;
            return { data: new Blob(['%PDF'], { type: 'application/pdf' }) };
        });
        const blob = await api.invoicePdf(102);
        expect(blob).toBeInstanceOf(Blob);
        expect(seen[0]).toMatchObject({ method: 'GET', url: '/invoices/102/pdf', auth: 'Bearer jwt-1' });
        expect(responseType).toBe('blob');
    });

    it('needs a connection and a server order id', async () => {
        const { api, seen, setOnline } = await setup();
        setOnline(false);
        await expect(api.invoicePdf(102)).rejects.toThrow('Requiere conexión');
        expect(seen).toHaveLength(0);
        setOnline(true);
        await expect(api.invoicePdf('order-temp-1')).rejects.toBeTruthy(); // still only in the offline queue
    });

    it('a session change while it downloads refuses the answer', async () => {
        const { api, reply, sessions } = await setup();
        reply(async () => {
            await sessions.save(sessionFor(2));
            return { data: new Blob(['%PDF']) };
        });
        await expect(api.invoicePdf(102)).rejects.toBeInstanceOf(SessionChangedError);
    });
});

describe('waiterApi diner invoices', () => {
    it('splitInvoices GETs /orders/:id/split-invoices and unwraps the envelope', async () => {
        const { api, seen, reply } = await setup();
        const rows = [{ id: 7, splitInvoiceId: 7, invoiceNumber: 'FAC-1', payerName: 'Ana', fiscalStatus: 'ISSUED', data: {} }];
        reply(() => ({ data: { success: true, data: rows } }));
        await expect(api.splitInvoices(102)).resolves.toEqual(rows);
        expect(seen[0]).toMatchObject({ method: 'GET', url: '/orders/102/split-invoices' });
    });

    it('splitInvoicePdf GETs /invoices/split/:id/pdf as a blob, online only, refused on a session change', async () => {
        const { api, seen, reply, setOnline, sessions } = await setup();
        let responseType: unknown;
        reply((_req, config) => {
            responseType = config.responseType;
            return { data: new Blob(['%PDF'], { type: 'application/pdf' }) };
        });
        await expect(api.splitInvoicePdf(7)).resolves.toBeInstanceOf(Blob);
        expect(seen[0]).toMatchObject({ method: 'GET', url: '/invoices/split/7/pdf', auth: 'Bearer jwt-1' });
        expect(responseType).toBe('blob');
        setOnline(false);
        await expect(api.splitInvoicePdf(7)).rejects.toThrow('Requiere conexión');
        await expect(api.splitInvoices(102)).rejects.toThrow('Requiere conexión');
        setOnline(true);
        reply(async () => {
            await sessions.save(sessionFor(2));
            return { data: new Blob(['%PDF']) };
        });
        await expect(api.splitInvoicePdf(7)).rejects.toBeInstanceOf(SessionChangedError);
    });

    it('dinerInvoicesOf reads both shapes and skips cancelled invoices', () => {
        expect(
            dinerInvoicesOf([
                { splitInvoiceId: 7, invoiceNumber: 'FAC-1', payerName: 'Ana', splitIndex: 1, splitCount: 2 },
                { id: 8, invoiceNumber: 'FAC-2', payerName: 'Luis', fiscalStatus: 'CANCELLED' },
                { id: 9, splitInvoiceId: 9, invoiceNumber: 'FAC-3', payerName: 'Eva', fiscalStatus: 'ISSUED' },
                { invoiceNumber: 'F-1' },
            ]),
        ).toEqual([
            { splitInvoiceId: 7, number: 'FAC-1', payerName: 'Ana' },
            { splitInvoiceId: 9, number: 'FAC-3', payerName: 'Eva' },
        ]);
        expect(dinerInvoicesOf(null)).toEqual([]);
    });
});

describe('waiterApi.getSplitPlan', () => {
    it('GETs /orders/:id/split-plan and reads data: null as no plan', async () => {
        const { api, seen, reply } = await setup();
        reply(() => ({ data: { success: true, data: null } }));
        await expect(api.getSplitPlan(102)).resolves.toBeNull();
        expect(seen[0]).toMatchObject({ method: 'GET', url: '/orders/102/split-plan' });
        const plan = { orderId: 102, strategy: 'by-amount', payers: [{ payerName: 'Comensal 1', amount: 115 }] };
        reply(() => ({ data: { success: true, data: plan } }));
        await expect(api.getSplitPlan(102)).resolves.toEqual(plan);
        expect(seen.every((r) => r.method === 'GET')).toBe(true); // read only
    });
});

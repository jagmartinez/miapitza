import type { AxiosInstance } from 'axios';
import { createKitchenApi } from './kitchenApi';

const batch = { id: 7, kitchenBatchId: 3 };
const httpWith = (post: unknown, get: unknown = vi.fn()) => ({ post, get }) as unknown as AxiosInstance;
const fail = (status: number | undefined, data?: object) => Object.assign(new Error('x'), status ? { response: { status, data } } : {});

describe('kitchenApi', () => {
    it('sends kitchenBatchId and idempotency header', async () => {
        const post = vi.fn(async () => ({ data: { success: true, data: {} } }));
        await createKitchenApi(httpWith(post)).ready(batch, 'k-1');
        expect(post).toHaveBeenCalledWith('/orders/7/kitchen/ready', { kitchenBatchId: 3 }, { headers: { 'X-Idempotency-Key': 'k-1' } });
    });

    it('maps KITCHEN_BATCH_RELEASED to already-done', async () => {
        const post = vi.fn(async () => {
            throw fail(409, { code: 'KITCHEN_BATCH_RELEASED', message: 'ya liberada' });
        });
        await expect(createKitchenApi(httpWith(post)).release(batch, 'k')).rejects.toMatchObject({ kind: 'already-done', code: 'KITCHEN_BATCH_RELEASED' });
        await expect(createKitchenApi(httpWith(post)).start(batch, 'k')).rejects.toMatchObject({ kind: 'rejected' });
    });

    it('a 200 with the real {success,data} body (order in data) resolves', async () => {
        const post = vi.fn(async () => ({ data: { success: true, message: 'x', data: { id: 1 } } }));
        await expect(createKitchenApi(httpWith(post)).start(batch, 'k')).resolves.toBeUndefined();
    });

    it('maps 401 to auth, timeout/5xx to network, other 4xx to rejected', async () => {
        const run = (e: unknown) =>
            createKitchenApi(
                httpWith(
                    vi.fn(async () => {
                        throw e;
                    }),
                ),
            ).ready(batch, 'k');
        await expect(run(fail(401))).rejects.toMatchObject({ kind: 'auth' });
        await expect(run(fail(undefined))).rejects.toMatchObject({ kind: 'network' });
        await expect(run(fail(503))).rejects.toMatchObject({ kind: 'network' });
        await expect(run(fail(409, { code: 'KITCHEN_BATCH_NOT_READY', message: 'm' }))).rejects.toMatchObject({
            kind: 'rejected',
            code: 'KITCHEN_BATCH_NOT_READY',
        });
    });

    it('maps IDEMPOTENCY_IN_PROGRESS to retryable network', async () => {
        const post = vi.fn(async () => {
            throw fail(409, { code: 'IDEMPOTENCY_IN_PROGRESS', message: 'en curso' });
        });
        await expect(createKitchenApi(httpWith(post)).ready(batch, 'k')).rejects.toMatchObject({ kind: 'network' });
    });

    it('reads config, queue and recent', async () => {
        const get = vi.fn(async (url: string) => ({
            data: { data: url.endsWith('config') ? { warningMinutes: 3, urgentMinutes: 10, clockStartsAt: 'x' } : [{ id: 1 }] },
        }));
        const api = createKitchenApi(httpWith(vi.fn(), get));
        expect(await api.config()).toEqual({ warningMinutes: 3, urgentMinutes: 10 });
        expect(await api.queue()).toHaveLength(1);
        await api.recent();
        expect(get).toHaveBeenLastCalledWith('/orders/kitchen/recent', { params: { limit: 10 } });
    });
});

describe('kitchenApi print jobs', () => {
    it('maps pending/claim/confirm/reprint to the kitchen print routes', async () => {
        const get = vi.fn(async () => ({ data: { success: true, data: [{ id: 1, createdAt: 'x' }] } }));
        const post = vi
            .fn()
            .mockResolvedValueOnce({ data: { data: { claimed: false } } })
            .mockResolvedValueOnce({ data: { data: { ok: true } } })
            .mockResolvedValueOnce({ data: { data: { jobId: 9, payload: {}, token: null } } });
        const api = createKitchenApi(httpWith(post, get));
        await expect(api.pending(3)).resolves.toEqual([{ id: 1, createdAt: 'x' }]);
        expect(get).toHaveBeenCalledWith('/orders/kitchen/print-jobs/pending', { params: { branchId: 3 } });
        await expect(api.claim(5, 3)).resolves.toEqual({ claimed: false });
        expect(post).toHaveBeenNthCalledWith(1, '/orders/kitchen/print-jobs/5/claim', { branchId: 3 });
        await expect(api.confirm(5, 'tok')).resolves.toBe(true);
        expect(post).toHaveBeenNthCalledWith(2, '/orders/kitchen/print-jobs/5/printed', { token: 'tok' });
        await expect(api.reprintBatch(8, 3)).resolves.toMatchObject({ jobId: 9, token: null });
        expect(post).toHaveBeenNthCalledWith(3, '/orders/kitchen/batches/8/reprint', { branchId: 3 });
    });

    it('release posts the claim token to the release route', async () => {
        const post = vi.fn().mockResolvedValueOnce({ data: { data: { ok: true } } });
        const api = createKitchenApi(httpWith(post, vi.fn()));
        await expect(api.releaseClaim!(5, 'tok')).resolves.toBe(true);
        expect(post).toHaveBeenCalledWith('/orders/kitchen/print-jobs/5/release', { token: 'tok' });
    });
});

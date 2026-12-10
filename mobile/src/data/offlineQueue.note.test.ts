import { createOfflineQueue } from './offlineQueue';
import { makeEnv, sessionFor } from './testkit';

async function setup() {
    const env = makeEnv();
    await env.sessions.save(sessionFor(1));
    let t = 1000;
    const queue = createOfflineQueue({ db: env.db, http: env.http, sessions: env.sessions, isOnline: env.isOnline, now: () => (t += 10) });
    return { ...env, queue };
}

const add = { url: '/orders/5/items', method: 'POST' as const, data: { menuItemId: 1, quantity: 1, notes: 'vieja' }, operationType: 'ADD_ORDER_ITEM' as const, meta: { name: 'Pizza' } };

describe('offlineQueue line notes', () => {
    it('a queued line never sent takes the new note, and the replay sends it', async () => {
        const { queue, seen } = await setup();
        const item = await queue.enqueue({ ...add, idempotencyKey: 'k1' });
        const listener = vi.fn();
        queue.subscribe(listener);
        expect((await queue.queuedLines(5))[0]).toMatchObject({ notes: 'vieja', noteEditable: true });
        await expect(queue.setQueuedNote(item.id!, '  sin mariscos  ')).resolves.toBe(true);
        expect(listener).toHaveBeenCalled();
        expect((await queue.queuedLines(5))[0].notes).toBe('sin mariscos');
        await queue.process();
        expect(seen[0].data).toMatchObject({ menuItemId: 1, notes: 'sin mariscos' });
    });

    it('an empty note clears it', async () => {
        const { queue, db } = await setup();
        const item = await queue.enqueue({ ...add });
        await queue.setQueuedNote(item.id!, '   ');
        expect((await db.syncQueue.get(item.id!))?.data).not.toHaveProperty('notes');
        expect((await queue.queuedLines(5))[0].notes).toBe('');
    });

    it('a line already tried (it may have reached the server) or being sent keeps its note', async () => {
        const { queue, db } = await setup();
        const tried = await queue.enqueue({ ...add });
        await db.syncQueue.update(tried.id!, { retryCount: 1 });
        const flying = await queue.enqueue({ ...add, url: '/orders/6/items' });
        await db.syncQueue.update(flying.id!, { status: 'processing' });
        const offline = await queue.enqueue({ ...add, url: '/orders/7/items' });
        await db.syncQueue.update(offline.id!, { networkFailures: 1 });
        for (const row of [tried, flying, offline]) {
            await expect(queue.setQueuedNote(row.id!, 'nueva')).resolves.toBe(false);
            expect(((await db.syncQueue.get(row.id!))?.data as { notes?: string }).notes).toBe('vieja');
        }
        expect((await queue.queuedLines(5))[0].noteEditable).toBe(false);
    });
});

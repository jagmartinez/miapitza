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

    it('an attempt marks the row, so a row recovered after a kill or reset for retry keeps its note (it may be on the server)', async () => {
        const { queue, db, reply } = await setup();
        const item = await queue.enqueue({ ...add });
        let during: unknown;
        reply(async () => {
            during = (await db.syncQueue.get(item.id!))?.attempted;
            return { network: true };
        });
        await queue.process();
        expect(during).toBe(true);
        // A manual retry clears the failure counters but not the attempt.
        await db.syncQueue.update(item.id!, { networkFailures: 0, retryCount: 0, nextAttemptAt: null });
        await expect(queue.setQueuedNote(item.id!, 'nueva')).resolves.toBe(false);
        expect((await queue.queuedLines(5))[0].noteEditable).toBe(false);
    });

    it('a row left processing by a killed app is reset to pending but stays read-only', async () => {
        const { queue, db, reply } = await setup();
        const first = await queue.enqueue({ ...add, url: '/orders/4/items' });
        const killed = await queue.enqueue({ ...add });
        await db.syncQueue.update(killed.id!, { status: 'processing', attempted: true });
        reply(() => ({ network: true }));
        await queue.process(); // the earlier item fails on network, the pass stops before the recovered row
        expect((await db.syncQueue.get(killed.id!))?.status).toBe('pending');
        expect((await db.syncQueue.get(first.id!))?.networkFailures).toBe(1);
        await expect(queue.setQueuedNote(killed.id!, 'nueva')).resolves.toBe(false);
        expect(((await db.syncQueue.get(killed.id!))?.data as { notes?: string }).notes).toBe('vieja');
    });

    it('line breaks and repeated spaces collapse to one space', async () => {
        const { queue, db } = await setup();
        const item = await queue.enqueue({ ...add });
        await queue.setQueuedNote(item.id!, ' sin\n\nmariscos   y\tsin queso ');
        expect(((await db.syncQueue.get(item.id!))?.data as { notes?: string }).notes).toBe('sin mariscos y sin queso');
    });
});

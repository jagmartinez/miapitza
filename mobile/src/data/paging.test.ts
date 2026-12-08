import { mergeById, nextPageOf, toPage } from './paging';

describe('toPage', () => {
    it('reads { data, pagination } (total from the server, not the page length)', () => {
        expect(toPage({ success: true, data: [{ id: 1 }], pagination: { page: 1, limit: 1, pageSize: 1, total: 7, totalPages: 7 } })).toEqual({ items: [{ id: 1 }], total: 7 });
        // HR workforce: { page, limit, total, totalPages } without pageSize
        expect(toPage({ data: [{ id: 1 }, { id: 2 }], pagination: { page: 1, limit: 2, total: 3, totalPages: 2 } }).total).toBe(3);
    });

    it('reads { items, total }, also inside the envelope', () => {
        expect(toPage({ items: [{ id: 1 }], total: 4 })).toEqual({ items: [{ id: 1 }], total: 4 });
        expect(toPage({ success: true, data: { items: [{ id: 1 }], total: 4 } })).toEqual({ items: [{ id: 1 }], total: 4 });
    });

    it('a plain array (server without pagination) is the whole list', () => {
        expect(toPage([{ id: 1 }, { id: 2 }])).toEqual({ items: [{ id: 1 }, { id: 2 }], total: 2 });
        expect(toPage({ success: true, data: [{ id: 1 }] })).toEqual({ items: [{ id: 1 }], total: 1 });
    });

    it('anything else is empty', () => {
        expect(toPage(null)).toEqual({ items: [], total: 0 });
        expect(toPage({ success: true, data: null })).toEqual({ items: [], total: 0 });
        expect(toPage({ data: [], pagination: { total: 'x' } })).toEqual({ items: [], total: 0 });
    });
});

describe('nextPageOf / mergeById', () => {
    it('asks from the loaded count, so rows removed meanwhile are re-read instead of skipped', () => {
        expect(nextPageOf(0, 20)).toBe(1);
        expect(nextPageOf(20, 20)).toBe(2);
        expect(nextPageOf(19, 20)).toBe(1); // one row of page 1 was decided: page 1 again, its tail is new
        expect(nextPageOf(40, 20)).toBe(3);
    });

    it('appends only rows not already shown', () => {
        const idOf = (r: { id: number }) => r.id;
        expect(mergeById([{ id: 1 }, { id: 2 }], [{ id: 2 }, { id: 3 }, { id: 3 }], idOf)).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
    });
});

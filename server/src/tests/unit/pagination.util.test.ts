import { buildPagination, parsePagination, sendPaged, wantsPagination } from '../../utils/pagination';

describe('parsePagination', () => {
    it('devuelve null sin page/limit/pageSize (modo legado)', () => {
        expect(parsePagination({})).toBeNull();
        expect(parsePagination(undefined)).toBeNull();
        expect(parsePagination({ q: 'pollo', status: 'OPEN' })).toBeNull();
        expect(wantsPagination({ search: 'x' })).toBe(false);
    });

    it('usa defaults cuando solo viene page', () => {
        expect(parsePagination({ page: '3' })).toEqual({ page: 3, limit: 25, skip: 50, take: 25 });
    });

    it('acepta limit o pageSize; limit gana si vienen ambos', () => {
        expect(parsePagination({ pageSize: '10' })).toEqual({ page: 1, limit: 10, skip: 0, take: 10 });
        expect(parsePagination({ limit: '20', pageSize: '10', page: '2' })).toEqual({ page: 2, limit: 20, skip: 20, take: 20 });
        expect(parsePagination({ limit: 'abc', pageSize: '10' })?.limit).toBe(10);
    });

    it('recorta al máximo y respeta opciones', () => {
        expect(parsePagination({ limit: '1000' })?.limit).toBe(100);
        expect(parsePagination({ limit: '1000' }, { maxLimit: 500 })?.limit).toBe(500);
        expect(parsePagination({ page: '1' }, { defaultLimit: 100, maxLimit: 500 })?.limit).toBe(100);
        // defaultLimit nunca supera maxLimit
        expect(parsePagination({ page: '1' }, { defaultLimit: 50, maxLimit: 10 })?.limit).toBe(10);
    });

    it('ignora valores inválidos: vacío, NaN, 0, negativos', () => {
        expect(parsePagination({ page: '' })).toEqual({ page: 1, limit: 25, skip: 0, take: 25 });
        expect(parsePagination({ page: 'x', limit: '0' })).toEqual({ page: 1, limit: 25, skip: 0, take: 25 });
        expect(parsePagination({ page: '-2', limit: '-5' })).toEqual({ page: 1, limit: 25, skip: 0, take: 25 });
        expect(parsePagination({ page: '2.7', limit: '10.9' })).toEqual({ page: 2, limit: 10, skip: 10, take: 10 });
        expect(parsePagination({ page: ['4', '9'], limit: 5 })).toEqual({ page: 4, limit: 5, skip: 15, take: 5 });
    });
});

describe('buildPagination', () => {
    it('calcula totalPages y expone pageSize como alias de limit', () => {
        expect(buildPagination(2, 25, 51)).toEqual({ page: 2, limit: 25, pageSize: 25, total: 51, totalPages: 3 });
        expect(buildPagination(1, 25, 0)).toEqual({ page: 1, limit: 25, pageSize: 25, total: 0, totalPages: 0 });
    });
});

describe('sendPaged', () => {
    it('envía data + pagination como hermanos y no deja que extra los pise', () => {
        const json = jest.fn();
        const res = { json } as never;
        sendPaged(res, [{ id: 1 }], buildPagination(1, 25, 1), { counts: { OPEN: 1 }, data: 'nope', success: false });
        expect(json).toHaveBeenCalledWith({
            counts: { OPEN: 1 },
            success: true,
            data: [{ id: 1 }],
            pagination: { page: 1, limit: 25, pageSize: 25, total: 1, totalPages: 1 },
        });
    });
});

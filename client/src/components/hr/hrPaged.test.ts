import { describe, expect, it, vi } from 'vitest';
import { hrCount, hrPaged } from './hrPaged';

describe('hrPaged', () => {
  it('usa el total del servidor y cae a la longitud si no hay paginación', () => {
    expect(hrPaged({ items: [1, 2], pagination: { total: 40 } })).toEqual({ items: [1, 2], total: 40 });
    expect(hrPaged({ items: [1, 2, 3] })).toEqual({ items: [1, 2, 3], total: 3 });
  });

  it('cuenta pidiendo una sola fila al servidor', async () => {
    const load = vi.fn().mockResolvedValue({ items: [{ id: 1 }], pagination: { total: 17 } });
    await expect(hrCount(load)).resolves.toBe(17);
    expect(load).toHaveBeenCalledWith({ page: 1, limit: 1 });
  });
});

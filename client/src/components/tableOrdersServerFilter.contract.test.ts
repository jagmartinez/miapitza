import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const tablesSource = readFileSync(new URL('../pages/Tables.tsx', import.meta.url), 'utf8');
const modalSource = readFileSync(new URL('./TableOperationModal.tsx', import.meta.url), 'utf8');

describe('órdenes por mesa filtradas en el servidor', () => {
    it('Tables pide solo las cuentas abiertas de la mesa con límite explícito (no el default de 50)', () => {
        const call = tablesSource.slice(tablesSource.indexOf('ordersAPI.getAll({'), tablesSource.indexOf('ordersAPI.getAll({') + 200);
        expect(call).toContain('tableId: table.id');
        expect(call).toContain("openAccount: 'true'");
        expect(call).toContain('limit: 200');
    });

    it('TableOperationModal pide las órdenes activas de la mesa origen por estado en el servidor', () => {
        expect(modalSource).toContain("ordersAPI.getAll({ tableId: Number(sourceTableId), statuses: ACTIVE_ORDER_STATUSES.join(','), limit: 200 })");
    });
});

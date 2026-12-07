import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from '@jest/globals';
import { OrderService } from '../../services/order.service';

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, rel), 'utf8').replace(/\r\n/g, '\n');

describe('Silla por línea (OrderItem.seat)', () => {
    it('assertSeat acepta vacío como mesa y sillas de 1 a 50', () => {
        expect(OrderService.assertSeat(undefined)).toBeNull();
        expect(OrderService.assertSeat(null)).toBeNull();
        expect(OrderService.assertSeat(3)).toBe(3);
        expect(OrderService.assertSeat(50)).toBe(50);
    });

    it('assertSeat rechaza valores fuera de rango o no enteros', () => {
        for (const bad of [0, 51, 2.5, 'x', -1]) {
            expect(() => OrderService.assertSeat(bad)).toThrow('La silla debe ser un número entre 1 y 50');
        }
    });

    it('guarda la silla en las tres altas de líneas y ships su migración', () => {
        const service = read('../../services/order.service.ts');
        expect(service.match(/seat: this\.assertSeat\(/g)?.length).toBe(3);
        const migration = read('../../../prisma/migrations/20261207000000_order_item_seat/migration.sql');
        expect(migration).toContain('ADD COLUMN `seat` INTEGER NULL');
        expect(read('../../../prisma/schema.prisma')).toMatch(/model OrderItem \{[\s\S]*?\n {2}seat +Int\?/);
    });

    it('la anulación parcial conserva la silla de la línea', () => {
        const service = read('../../services/order.service.ts');
        expect(service).toContain('seat: item.seat,\n                        voidedFromItemId: item.id');
    });

    it('el traslado parcial copia la silla y la lee', () => {
        const service = read('../../services/table-account.service.ts');
        expect(service).toContain('originTableId: item.originTableId ?? sourceTableId,\n                            seat: item.seat,');
        expect(service).toMatch(/notes: true,\s*\n\s*seat: true,/);
    });
});

import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, rel), 'utf8').replace(/\r\n/g, '\n');

describe('Cobro por silla', () => {
    it('ofrece "Cada silla paga lo suyo" con el plan por sillas, sin pisar un plan guardado', () => {
        const modal = read('./PaymentModal.tsx');
        expect(modal).toContain('seatMode && currentTableId && !storedPlan');
        expect(modal).toContain('buildSeatSplitPlan(');
        expect(modal).toContain('Cada silla paga lo suyo');
        expect(modal).toContain('Cobrar toda la mesa');
        expect(modal).toContain('Asigna los productos de la mesa');
        expect(modal).toContain('setItemUnitOwners(seatPlan.owners)');
    });

    it('las pantallas que cobran mesas le pasan las sillas', () => {
        for (const page of ['../pages/Tables.tsx', '../pages/POS.tsx']) {
            const source = read(page);
            expect(source).toMatch(/<PaymentModal[\s\S]*?seatMode=\{[\s\S]*?currentTableId=\{[\s\S]*?tableNumberById=\{/);
        }
    });
});

describe('Cobro por silla sin carreras', () => {
    it('ofrece las sillas solo con saldo y métodos cargados, y el plan retomado invalida la vista previa', () => {
        const modal = read('./PaymentModal.tsx');
        expect(modal).toContain('seatPlan && !balanceLoading && !methodsLoading && usableMethodOptions.length > 0 && (');
        expect(modal).toContain('resumeAppliedRef.current = true;\n        // Invalida una vista previa en curso');
        expect(modal).toContain('previewSequenceRef.current += 1;');
        expect(read('../pages/POS.tsx')).toContain('useSeatAccounts(paymentOrder?.branchId ?? null)');
    });
});

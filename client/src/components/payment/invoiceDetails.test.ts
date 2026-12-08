import { describe, expect, it } from 'vitest';
import {
    buildSplitPlanPayers, draftFromOrder, invoiceDetailsError, ownersFromPlan, pendingCentsByPayer, toInvoiceOptions,
} from './invoiceDetails';

describe('datos de factura del cobro', () => {
    it('un RUC exige nombre y viaja con su tipo, igual para la orden y para cada comensal', () => {
        expect(invoiceDetailsError({ customerName: '', customerTaxId: 'J031' })).toContain('nombre');
        expect(invoiceDetailsError({ customerName: 'Empresa SA', customerTaxId: 'J031' })).toBeNull();
        const draft = { customerName: ' Empresa SA ', customerTaxId: ' J031 ', summary: true };
        expect(toInvoiceOptions(draft)).toEqual({
            customerName: 'Empresa SA', customerTaxId: 'J031', customerTaxIdType: 'RUC', displayMode: 'SUMMARY',
        });
        expect(buildSplitPlanPayers({
            strategy: 'by-items',
            payers: [{ id: 'a', payerName: 'Ana', amount: 10, units: [{ orderItemId: 1, quantity: 1 }] }],
            details: { a: draft },
        })).toEqual([{
            payerName: 'Ana', amount: 10, customerName: 'Empresa SA', customerTaxId: 'J031', customerTaxIdType: 'RUC',
            displayMode: 'SUMMARY', units: [{ orderItemId: 1, quantity: 1 }],
        }]);
    });

    it('con la orden cargada envía nombre y RUC explícitos: un nombre nuevo no conserva el RUC anterior', () => {
        const order = { customerName: 'Vieja SA', customerTaxId: 'J031', customerTaxIdType: 'NIT' };
        expect(draftFromOrder(order)).toEqual({ customerName: 'Vieja SA', customerTaxId: 'J031', summary: false });
        expect(draftFromOrder({ customerName: 'Consumidor Final' }).customerName).toBe('');
        // Sin tocar nada se reenvía lo mismo (y se conserva el tipo de identificación de la orden).
        expect(toInvoiceOptions(draftFromOrder(order), order)).toEqual({
            customerName: 'Vieja SA', customerTaxId: 'J031', customerTaxIdType: 'NIT', displayMode: 'DETAILED',
        });
        // Sólo nombre: el RUC viaja vacío para que el server lo borre.
        expect(toInvoiceOptions({ customerName: 'Nueva SA', customerTaxId: '', summary: false }, order)).toEqual({
            customerName: 'Nueva SA', customerTaxId: '', displayMode: 'DETAILED',
        });
        expect(toInvoiceOptions({ customerName: '', customerTaxId: '', summary: false })).toBeUndefined();
    });

    it('retoma un plan sólo si los pagos son de sus comensales y por no más de su parte', () => {
        const payers = [{ payerName: 'Ana', amount: 10 }, { payerName: 'Luis', amount: 5.5 }];
        expect(pendingCentsByPayer(payers, [{ payerName: ' ana ', amount: '10.00' }])).toEqual([0, 550]);
        expect(pendingCentsByPayer(payers, [{ payerName: null, amount: 3 }])).toBeNull();
        expect(pendingCentsByPayer(payers, [{ payerName: 'Pedro', amount: 3 }])).toBeNull();
        expect(pendingCentsByPayer(payers, [{ payerName: 'Luis', amount: 6 }])).toBeNull();
    });

    it('reconstruye el dueño de cada unidad desde el plan guardado', () => {
        expect(ownersFromPlan([{ id: 1, quantity: 3 }, { id: 2, quantity: 1 }], [
            { payerName: 'Ana', amount: 1, units: [{ orderItemId: 1, quantity: 2 }] },
            { payerName: 'Luis', amount: 1, units: [{ orderItemId: 1, quantity: 1 }, { orderItemId: 2, quantity: 1 }] },
        ])).toEqual({ 1: [0, 0, 1], 2: [1] });
    });
});

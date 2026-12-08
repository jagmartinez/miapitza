import type { NextFunction, Request, Response } from 'express';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { PaymentController } from '../../controllers/payment.controller';
import { InvoiceService } from '../../services/invoice.service';
import { OrderService } from '../../services/order.service';
import { PaymentService } from '../../services/payment.service';
import { WebSocketService } from '../../services/websocket.service';

afterEach(() => {
    jest.restoreAllMocks();
});

function paymentRequest(): Request {
    return {
        body: { orderId: 41, paymentMethodId: 3, amount: 100 },
        headers: { 'x-idempotency-key': 'payment-41-final' },
        user: {
            userId: 7,
            companyId: 1,
            branchId: 2,
            role: 'CAJERO',
            roles: ['CAJERO'],
            timezone: 'America/Managua',
        },
    } as unknown as Request;
}

function responseRecorder() {
    const json = jest.fn();
    const response = { status: jest.fn(), json } as unknown as Response;
    (response.status as unknown as jest.Mock).mockReturnValue(response);
    return { response, json };
}

describe('payment to final invoice controller handoff', () => {
    it('issues and returns the original fiscal invoice after the payment settles the order', async () => {
        jest.spyOn(OrderService, 'getById')
            .mockResolvedValueOnce({ id: 41, branchId: 2, financialStatus: 'UNPAID' } as never)
            .mockResolvedValueOnce({ id: 41, branchId: 2, financialStatus: 'PAID' } as never)
            .mockResolvedValueOnce({
                id: 41,
                branchId: 2,
                financialStatus: 'PAID',
                invoiceNumber: 'FAC-2-000041',
            } as never);
        jest.spyOn(PaymentService, 'create').mockResolvedValue({ id: 8, orderId: 41 } as never);
        jest.spyOn(InvoiceService, 'shouldIssueSplit').mockResolvedValue(false);
        const fiscalInvoice = {
            orderId: 41,
            invoiceNumber: 'FAC-2-000041',
            total: 100,
        };
        const issue = jest.spyOn(InvoiceService, 'generateInvoice').mockResolvedValue(fiscalInvoice as never);
        jest.spyOn(WebSocketService, 'broadcastOrderUpdate').mockImplementation(() => undefined);
        const { response, json } = responseRecorder();
        const next = jest.fn() as unknown as NextFunction;

        await PaymentController.create(paymentRequest(), response, next);

        expect(issue).toHaveBeenCalledWith(41, 1, 7);
        expect(response.status).toHaveBeenCalledWith(201);
        expect(json).toHaveBeenCalledWith(expect.objectContaining({
            success: true,
            fiscalInvoice,
            fiscalInvoices: [],
            fiscalInvoiceError: null,
        }));
        expect(next).not.toHaveBeenCalled();
    });

    it('keeps the confirmed payment successful when fiscal issuance needs an idempotent retry', async () => {
        jest.spyOn(OrderService, 'getById')
            .mockResolvedValueOnce({ id: 41, branchId: 2, financialStatus: 'UNPAID' } as never)
            .mockResolvedValueOnce({ id: 41, branchId: 2, financialStatus: 'PAID' } as never);
        jest.spyOn(PaymentService, 'create').mockResolvedValue({ id: 8, orderId: 41 } as never);
        jest.spyOn(InvoiceService, 'shouldIssueSplit').mockResolvedValue(false);
        jest.spyOn(InvoiceService, 'generateInvoice').mockRejectedValue(new Error('Secuencia fiscal temporalmente no disponible'));
        jest.spyOn(WebSocketService, 'broadcastOrderUpdate').mockImplementation(() => undefined);
        const { response, json } = responseRecorder();
        const next = jest.fn() as unknown as NextFunction;

        await PaymentController.create(paymentRequest(), response, next);

        expect(response.status).toHaveBeenCalledWith(201);
        expect(json).toHaveBeenCalledWith(expect.objectContaining({
            success: true,
            fiscalInvoice: null,
            fiscalInvoiceError: 'Secuencia fiscal temporalmente no disponible',
        }));
        expect(next).not.toHaveBeenCalled();
    });

    it('returns one invoice per diner when the order was settled with a split plan', async () => {
        jest.spyOn(OrderService, 'getById')
            .mockResolvedValueOnce({ id: 41, branchId: 2, financialStatus: 'PARTIAL' } as never)
            .mockResolvedValueOnce({ id: 41, branchId: 2, financialStatus: 'PAID' } as never)
            .mockResolvedValueOnce({ id: 41, branchId: 2, financialStatus: 'PAID', invoiceNumber: null } as never);
        jest.spyOn(PaymentService, 'create').mockResolvedValue({ id: 9, orderId: 41 } as never);
        jest.spyOn(InvoiceService, 'shouldIssueSplit').mockResolvedValue(true);
        const split = [
            { orderId: 41, invoiceNumber: 'FAC-2-000050', total: 60, splitIndex: 1, splitCount: 2 },
            { orderId: 41, invoiceNumber: 'FAC-2-000051', total: 40, splitIndex: 2, splitCount: 2 },
        ];
        const issueSplit = jest.spyOn(InvoiceService, 'issueSplitInvoices').mockResolvedValue(split as never);
        const issueOrder = jest.spyOn(InvoiceService, 'generateInvoice');
        jest.spyOn(WebSocketService, 'broadcastOrderUpdate').mockImplementation(() => undefined);
        const { response, json } = responseRecorder();
        const next = jest.fn() as unknown as NextFunction;

        await PaymentController.create(paymentRequest(), response, next);

        expect(issueSplit).toHaveBeenCalledWith(41, 1, 7);
        expect(issueOrder).not.toHaveBeenCalled();
        expect(json).toHaveBeenCalledWith(expect.objectContaining({
            success: true,
            fiscalInvoice: null,
            fiscalInvoices: split,
            fiscalInvoiceError: null,
        }));
    });
});

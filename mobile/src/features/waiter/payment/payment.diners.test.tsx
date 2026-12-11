import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MobileDB } from '../../../data/cache';
import { createPaymentPlans } from '../../../data/paymentPlans';
import { ownerKeyOf } from '../../../data/types';
import { userSession } from '../order/testkit';
import { httpError, makeServer } from './payment.fake';
import { PaymentDone, resetAutoPrinted, type DoneData } from './PaymentDone';
import PaymentScreen from './PaymentScreen';

const CASHIER = ['orders.view', 'payments.process', 'invoices.issue', 'bills.split'];
const VIEWER = [...CASHIER, 'invoices.view'];
let n = 0;

function world(permissions: string[], opts: Parameters<typeof makeServer>[0] = { diners: ['Ana', 'Luis'] }) {
    const server = makeServer(opts);
    const session = userSession(permissions);
    const owner = ownerKeyOf(session)!;
    const plans = createPaymentPlans(new MobileDB(`diners-${++n}-${Date.now()}`));
    const mount = () => render(<PaymentScreen api={server.api} user={session.user} orderId={102} ownerKey={owner} plans={plans} onClose={vi.fn()} onFinished={vi.fn()} />);
    return { ...server, mount };
}

const ready = () => screen.findByText('Cobrar · Mesa 2');
const payByCard = () => {
    fireEvent.click(screen.getByRole('button', { name: 'Tarjeta' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cobrar C$ 230' }));
};

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
});

describe('diner invoices on the payment done screen', () => {
    it('lists each diner invoice from the payment answer and shares its own PDF', async () => {
        const w = world(VIEWER);
        w.mount();
        await ready();
        payByCard();
        expect(await screen.findByText('Mesa 2 cobrada')).toBeInTheDocument();
        const list = screen.getByRole('list', { name: 'Facturas por comensal' });
        expect(within(list).getByText('Factura FAC-10 · Ana')).toBeInTheDocument();
        expect(within(list).getByText('Factura FAC-11 · Luis')).toBeInTheDocument();
        expect(w.api.splitInvoices).not.toHaveBeenCalled(); // the answer already brought them
        // there is no order invoice: its actions are not offered
        expect(screen.queryByRole('button', { name: /^(Imprimir|Enviar)$/ })).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: 'Compartir factura FAC-11' }));
        await waitFor(() => expect(w.api.splitInvoicePdf).toHaveBeenCalledWith(51));
    });

    it('without invoices.view the numbers show but nothing can be shared', async () => {
        const w = world(CASHIER);
        w.mount();
        await ready();
        payByCard();
        expect(await screen.findByText('Factura FAC-10 · Ana')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /Compartir factura/ })).toBeNull();
    });

    it('a resumed plan whose order is already settled per diner reads the invoices from the server', async () => {
        const w = world(VIEWER);
        const first = w.mount();
        await ready();
        w.state.loseNext = 1; // applied, answer lost
        payByCard();
        await screen.findByRole('alert');
        first.unmount();
        w.mount();
        expect(await screen.findByText('Mesa 2 cobrada')).toBeInTheDocument();
        expect(await screen.findByText('Factura FAC-10 · Ana')).toBeInTheDocument();
        expect(w.api.splitInvoices).toHaveBeenCalledWith(102);
        expect(w.state.payments).toHaveLength(1);
    });

    it('reopening an order already settled per diner (no saved plan) shows its diner invoices', async () => {
        const w = world(VIEWER);
        const first = w.mount();
        await ready();
        payByCard();
        await screen.findByText('Factura FAC-10 · Ana');
        first.unmount();
        w.mount(); // the plan was cleared on success
        expect(await screen.findByText('Mesa 2 cobrada')).toBeInTheDocument();
        expect(await screen.findByText('Factura FAC-11 · Luis')).toBeInTheDocument();
        expect(w.api.splitInvoices).toHaveBeenCalledTimes(1);
        expect(screen.queryByRole('button', { name: /^Cobrar/ })).toBeNull();
    });

    it('a failing list still shows the payment as done', async () => {
        const w = world(VIEWER);
        w.api.splitInvoices.mockRejectedValue(httpError(500, 'boom'));
        const first = w.mount();
        await ready();
        w.state.loseNext = 1;
        payByCard();
        await screen.findByRole('alert');
        first.unmount();
        w.mount();
        expect(await screen.findByText('Mesa 2 cobrada')).toBeInTheDocument();
        expect(screen.queryByRole('list', { name: 'Facturas por comensal' })).toBeNull();
    });

    it('an order with one invoice keeps the single-invoice path', async () => {
        const w = world(VIEWER, {});
        w.mount();
        await ready();
        payByCard();
        expect(await screen.findByText('Factura F-1')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Imprimir' })).toBeInTheDocument();
        expect(screen.queryByRole('list', { name: 'Facturas por comensal' })).toBeNull();
        expect(w.api.splitInvoices).not.toHaveBeenCalled();
    });
});

describe('PaymentDone diner invoices', () => {
    const DONE: DoneData = {
        tableLabel: 'Mesa 2',
        invoiceNumber: null,
        invoiceError: null,
        dinerInvoices: [
            { splitInvoiceId: 7, number: 'FAC-1', payerName: 'Ana' },
            { splitInvoiceId: 8, number: 'FAC-2', payerName: 'Luis' },
        ],
        methods: 'Tarjeta',
        change: 0,
    };

    it('a double tap shares once and a download failure offers a retry of that invoice', async () => {
        const sharePdf = vi.fn().mockResolvedValue(undefined);
        const load = vi.fn().mockRejectedValueOnce(Object.assign(new Error('Network Error'), { code: 'ERR_NETWORK' })).mockResolvedValue(new Blob(['%PDF']));
        render(<PaymentDone data={DONE} onFinish={vi.fn()} dinerInvoice={{ load }} printer={{ sharePdf }} />);
        const button = screen.getByRole('button', { name: 'Compartir factura FAC-2' });
        fireEvent.click(button);
        fireEvent.click(button);
        expect(await screen.findByRole('alert')).toHaveTextContent('No se pudo descargar la factura');
        expect(load).toHaveBeenCalledTimes(1);
        fireEvent.click(screen.getByRole('button', { name: 'Reintentar' }));
        await waitFor(() => expect(sharePdf).toHaveBeenCalledTimes(1));
        expect(load).toHaveBeenLastCalledWith(8);
        expect(sharePdf.mock.calls[0][1]).toBe('factura-FAC-2.pdf');
    });

    it('a fiscal invoice error hides the diner invoices', () => {
        render(<PaymentDone data={{ ...DONE, invoiceError: 'Sin secuencia fiscal' }} onFinish={vi.fn()} dinerInvoice={{ load: vi.fn() }} />);
        expect(screen.queryByRole('list', { name: 'Facturas por comensal' })).toBeNull();
        expect(screen.getByRole('status')).toHaveTextContent('Sin secuencia fiscal');
    });
});

describe('rejected payment', () => {
    it.each([
        [409, 'message', { message: 'La orden ya fue pagada por otro cajero' }],
        [409, 'error', { error: 'La orden ya fue pagada por otro cajero' }],
        [400, 'message', { message: 'La orden ya fue pagada por otro cajero' }],
    ])('shows the server text (%i, %s)', async (status, _shape, body) => {
        const w = world(VIEWER, {});
        w.api.payLeg.mockRejectedValueOnce(Object.assign(new Error(String(status)), { isAxiosError: true, response: { status, data: body } }));
        w.mount();
        await ready();
        payByCard();
        expect(await screen.findByRole('alert')).toHaveTextContent('La orden ya fue pagada por otro cajero');
    });
});

describe('an answer without the invoice re-reads the order', () => {
    it('(a) the order is already settled per diner: the diner invoices are read and listed', async () => {
        const w = world(VIEWER);
        w.state.silentNext = 1;
        w.mount();
        await ready();
        payByCard();
        expect(await screen.findByText('Mesa 2 cobrada')).toBeInTheDocument();
        expect(await screen.findByText('Factura FAC-11 · Luis')).toBeInTheDocument();
        expect(w.api.splitInvoices).toHaveBeenCalledWith(102);
    });

    it('(b) the re-read order has its invoice: that number shows', async () => {
        const w = world(VIEWER, {});
        w.state.silentNext = 1;
        w.mount();
        await ready();
        payByCard();
        expect(await screen.findByText('Factura F-1')).toBeInTheDocument();
        expect(w.api.splitInvoices).not.toHaveBeenCalled();
    });
});

describe('a split plan saved on the web', () => {
    const PLAN = [
        { payerName: 'Comensal 1', amount: 115 },
        { payerName: 'Comensal 2', amount: 115 },
    ];
    const planWorld = () => world(VIEWER, { diners: ['Comensal 1', 'Comensal 2'], webPlan: PLAN });

    it('(c) preloads its diners locked and charges each with the plan name and amount', async () => {
        const w = planWorld();
        w.mount();
        expect(await screen.findByText('División guardada en caja: 2 comensales')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Dividir' })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('textbox', { name: 'Nombre de la persona 1' })).toBeDisabled();
        expect(screen.getByRole('textbox', { name: 'Nombre de la persona 1' })).toHaveValue('Comensal 1');
        expect(screen.queryByRole('textbox', { name: /^Monto de/ })).toBeNull();
        expect(screen.queryByRole('button', { name: '+ Persona' })).toBeNull();
        expect(screen.getByRole('button', { name: 'Por monto' })).toBeDisabled();
        fireEvent.change(screen.getByRole('combobox', { name: 'Método de Comensal 2' }), { target: { value: '2' } });
        fireEvent.click(screen.getByRole('button', { name: 'Cobrar a Comensal 1' }));
        await waitFor(() => expect(w.state.payments).toHaveLength(1));
        fireEvent.click(await screen.findByRole('button', { name: 'Cobrar a Comensal 2' }));
        expect(await screen.findByText('Mesa 2 cobrada')).toBeInTheDocument();
        expect(w.api.payLeg.mock.calls.map((c) => c[0])).toEqual([
            { orderId: 102, paymentMethodId: 1, amount: 115, payerName: 'Comensal 1' },
            { orderId: 102, paymentMethodId: 2, amount: 115, payerName: 'Comensal 2' },
        ]);
        expect(w.api.splitByAmount).not.toHaveBeenCalled();
        expect(screen.getByText('Factura FAC-10 · Comensal 1')).toBeInTheDocument();
    });

    it('(d) after one diner invoice was annulled only that diner is offered', async () => {
        const w = planWorld();
        w.state.preinvoiced = true;
        w.state.splitIssued = true;
        w.state.payments.push(
            { id: 1, amount: '115.00', status: 'ACTIVE', paymentMethodId: 2, payerName: 'Comensal 1' },
            { id: 2, amount: '115.00', status: 'REVERSED', paymentMethodId: 2, payerName: 'comensal 2 ' },
        );
        w.mount();
        expect(await screen.findByText('División guardada en caja: 1 de 2 comensales pendientes')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Cobrar a Comensal 1' })).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: 'Cobrar a Comensal 2' }));
        expect(await screen.findByText('Mesa 2 cobrada')).toBeInTheDocument();
        expect(w.api.payLeg).toHaveBeenCalledTimes(1);
        expect(w.api.payLeg.mock.calls[0][0]).toMatchObject({ amount: 115, payerName: 'Comensal 2' });
    });

    it('no plan, a refused read or no bills.split keeps the tablet split as today', async () => {
        const w = world(VIEWER, {});
        w.api.getSplitPlan.mockRejectedValue(httpError(403, 'Sin permiso'));
        w.mount();
        await ready();
        expect(screen.getByRole('button', { name: 'Un pago' })).toHaveAttribute('aria-pressed', 'true');
        fireEvent.click(screen.getByRole('button', { name: 'Dividir' }));
        expect(screen.getByRole('textbox', { name: 'Nombre de la persona 1' })).toHaveValue('Persona 1');
        expect(screen.queryByText(/División guardada en caja/)).toBeNull();
        cleanup();
        const v = planWorld();
        render(<PaymentScreen api={v.api} user={userSession(['orders.view', 'payments.process', 'invoices.issue']).user} orderId={102} onClose={vi.fn()} onFinished={vi.fn()} />);
        await ready();
        expect(v.api.getSplitPlan).not.toHaveBeenCalled();
    });
});

describe('the web plan cannot be read', () => {
    it.each([
        ['network', Object.assign(new Error('Network Error'), { code: 'ERR_NETWORK' })],
        ['timeout', Object.assign(new Error('timeout of 15000ms exceeded'), { code: 'ECONNABORTED' })],
        ['5xx', httpError(503, 'Servicio no disponible')],
    ])('%s: no fallback to «Persona N»; the load error offers a retry', async (_kind, failure) => {
        const w = world(VIEWER, { diners: ['Comensal 1', 'Comensal 2'], webPlan: [{ payerName: 'Comensal 1', amount: 115 }, { payerName: 'Comensal 2', amount: 115 }] });
        w.api.getSplitPlan.mockRejectedValueOnce(failure);
        w.mount();
        expect(await screen.findByRole('alert')).toBeInTheDocument();
        expect(screen.queryByText('Cobrar · Mesa 2')).toBeNull();
        expect(screen.queryByRole('button', { name: /^Cobrar/ })).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: 'Reintentar' }));
        expect(await screen.findByText('División guardada en caja: 2 comensales')).toBeInTheDocument();
        expect(w.api.getSplitPlan).toHaveBeenCalledTimes(2);
    });

    it('404 keeps the tablet split as today', async () => {
        const w = world(VIEWER, {});
        w.api.getSplitPlan.mockRejectedValue(httpError(404, 'No existe'));
        w.mount();
        await ready();
        expect(screen.queryByRole('alert')).toBeNull();
    });
});

describe('a device plan against a web plan', () => {
    const PLAN = [
        { payerName: 'Comensal 1', amount: 115 },
        { payerName: 'Comensal 2', amount: 115 },
    ];
    /** First visit with no web plan yet: a «Iguales» split whose first leg never reached the server (pending on the device). */
    const leavePendingLeg = async (w: ReturnType<typeof world>, names?: string[]) => {
        w.api.getSplitPlan.mockResolvedValueOnce(null);
        const first = w.mount();
        await ready();
        fireEvent.click(screen.getByRole('button', { name: 'Dividir' }));
        fireEvent.click(screen.getByRole('button', { name: 'Iguales' }));
        names?.forEach((name, i) => fireEvent.change(screen.getByRole('textbox', { name: `Nombre de la persona ${i + 1}` }), { target: { value: name } }));
        const who = names?.[0] ?? 'Persona 1';
        await waitFor(() => expect(screen.getByRole('button', { name: `Cobrar a ${who}` })).toBeEnabled());
        w.state.dropNext = 1;
        fireEvent.click(screen.getByRole('button', { name: `Cobrar a ${who}` }));
        await screen.findByRole('alert');
        first.unmount();
        return w.api.payLeg.mock.calls[0][1] as string;
    };

    it('pending «Persona N» legs are discarded and the web plan is used', async () => {
        const w = world(VIEWER, { diners: ['Comensal 1', 'Comensal 2'], webPlan: PLAN });
        const oldKey = await leavePendingLeg(w);
        w.mount();
        expect(await screen.findByText('División guardada en caja: 2 comensales')).toBeInTheDocument();
        expect(screen.queryByText(/Cobro en curso retomado/)).toBeNull();
        expect(screen.queryByRole('button', { name: 'Cobrar a Persona 1' })).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: 'Cobrar a Comensal 1' }));
        await waitFor(() => expect(w.state.payments).toHaveLength(1));
        const last = w.api.payLeg.mock.calls[w.api.payLeg.mock.calls.length - 1];
        expect(last[0]).toMatchObject({ amount: 115, payerName: 'Comensal 1' });
        expect(last[1]).not.toBe(oldKey);
    });

    it('pending legs that name the plan diners resume as today, with their key', async () => {
        const w = world(VIEWER, { diners: ['Comensal 1', 'Comensal 2'], webPlan: PLAN });
        const oldKey = await leavePendingLeg(w, ['Comensal 1', 'Comensal 2']);
        w.mount();
        expect(await screen.findByText(/Cobro en curso retomado/)).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Cobrar a Comensal 1' }));
        await waitFor(() => expect(w.state.payments).toHaveLength(1));
        const last = w.api.payLeg.mock.calls[w.api.payLeg.mock.calls.length - 1];
        expect(last[0]).toMatchObject({ amount: 115, payerName: 'Comensal 1' });
        expect(last[1]).toBe(oldKey);
    });
});

describe('PaymentDone factura del cobro', () => {
    const snapshot = { orderId: 102, invoiceNumber: 'F-200', items: [] } as never;
    const DONE: DoneData = { tableLabel: 'Mesa 1', invoiceNumber: 'F-200', invoiceError: null, methods: 'Tarjeta', change: 0, snapshot };

    it('imprime sola la factura que trajo el cobro aunque el usuario no pueda ver facturas', async () => {
        resetAutoPrinted();
        const printInvoice = vi.fn().mockResolvedValue(undefined);
        render(<PaymentDone data={DONE} onFinish={vi.fn()} invoice={{ fileName: 'f.pdf', loadSnapshot: () => Promise.resolve(snapshot) }} printer={{ sharePdf: vi.fn(), printInvoice }} />);
        await waitFor(() => expect(printInvoice).toHaveBeenCalledTimes(1));
        expect(printInvoice.mock.calls[0][1]).toBe('factura');
        expect(await printInvoice.mock.calls[0][0]()).toBe(snapshot);
        expect(screen.queryByRole('button', { name: 'Enviar' })).toBeNull();
    });

    it('sin forma de imprimir lo dice en vez de quedarse callada', () => {
        render(<PaymentDone data={{ ...DONE, snapshot: null }} onFinish={vi.fn()} printer={{ sharePdf: vi.fn() }} />);
        expect(screen.getByText(/No se puede imprimir la factura desde esta tablet/)).toBeInTheDocument();
    });
});

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { PrinterError } from '@web/printing/transport';
import { PaymentDone, resetAutoPrinted, type DoneData } from './PaymentDone';

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
});

const DONE: DoneData = { tableLabel: 'Mesa 2', invoiceNumber: 'F-100', invoiceError: null, methods: 'Efectivo', change: 0 };
const PDF = new Blob(['%PDF-1.4'], { type: 'application/pdf' });

function setup(over: { load?: () => Promise<Blob>; data?: Partial<DoneData>; withInvoice?: boolean } = {}) {
    const load = vi.fn(over.load ?? (async () => PDF));
    const printer = { sharePdf: vi.fn().mockResolvedValue(undefined) };
    render(<PaymentDone data={{ ...DONE, ...over.data }} onFinish={vi.fn()} invoice={over.withInvoice === false ? undefined : { load, fileName: 'factura-F-100.pdf' }} printer={printer as never} />);
    return { load, printer };
}

describe('PaymentDone invoice PDF', () => {
    it('PaymentDone shows Imprimir and Enviar and shares the invoice PDF', async () => {
        const { load, printer } = setup();
        const print = screen.getByRole('button', { name: 'Imprimir' });
        const send = screen.getByRole('button', { name: 'Enviar' });
        // a double tap shares once, and the other action waits too
        fireEvent.click(print);
        fireEvent.click(print);
        expect(print).toBeDisabled();
        expect(send).toBeDisabled();
        await waitFor(() => expect(printer.sharePdf).toHaveBeenCalledTimes(1));
        expect(load).toHaveBeenCalledTimes(1);
        expect(printer.sharePdf).toHaveBeenCalledWith(PDF, 'factura-F-100.pdf');
        await waitFor(() => expect(send).toBeEnabled());
        fireEvent.click(send);
        await waitFor(() => expect(printer.sharePdf).toHaveBeenCalledTimes(2));
    });

    it('pdf download failure shows a retry message', async () => {
        const load = vi.fn().mockRejectedValueOnce(new Error('Network Error')).mockResolvedValue(PDF);
        const { printer } = setup({ load });
        fireEvent.click(screen.getByRole('button', { name: 'Enviar' }));
        const alert = await screen.findByRole('alert');
        expect(alert).toHaveTextContent('No se pudo descargar la factura');
        expect(printer.sharePdf).not.toHaveBeenCalled();
        // the buttons are usable again, and "Reintentar" repeats the same action
        fireEvent.click(screen.getByRole('button', { name: 'Reintentar' }));
        await waitFor(() => expect(printer.sharePdf).toHaveBeenCalledTimes(1));
        expect(load).toHaveBeenCalledTimes(2);
        expect(screen.queryByRole('alert')).toBeNull();
    });

    it('a failure of the share sheet itself is reported too', async () => {
        const printer = { sharePdf: vi.fn().mockRejectedValue(new Error('sin app')) };
        render(<PaymentDone data={DONE} onFinish={vi.fn()} invoice={{ load: async () => PDF, fileName: 'f.pdf' }} printer={printer as never} />);
        fireEvent.click(screen.getByRole('button', { name: 'Imprimir' }));
        expect(await screen.findByRole('alert')).toHaveTextContent('No se pudo compartir la factura');
    });

    it('has no Imprimir / Enviar without the permission, the invoice or when the fiscal invoice failed', () => {
        setup({ withInvoice: false });
        expect(screen.queryByRole('button', { name: /Imprimir|Enviar/ })).toBeNull();
        cleanup();
        setup({ data: { invoiceError: 'DGI fuera de línea', invoiceNumber: null } });
        expect(screen.queryByRole('button', { name: /Imprimir|Enviar/ })).toBeNull();
    });

    it('is disabled while offline', () => {
        vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
        setup();
        expect(screen.getByRole('button', { name: 'Imprimir' })).toBeDisabled();
        expect(screen.getByText('Requiere conexión')).toBeInTheDocument();
    });
});

describe('PaymentDone Bluetooth print', () => {
    beforeEach(() => resetAutoPrinted());
    const SNAP = { invoiceNumber: 'F-100' } as never;
    function setupBt(printInvoice: ReturnType<typeof vi.fn>) {
        const printer = { sharePdf: vi.fn().mockResolvedValue(undefined), printInvoice };
        const loadSnapshot = vi.fn().mockResolvedValue(SNAP);
        render(<PaymentDone data={DONE} onFinish={vi.fn()} invoice={{ load: async () => PDF, fileName: 'factura-F-100.pdf', loadSnapshot }} printer={printer as never} />);
        return { printer, loadSnapshot };
    }

    it('prints the factura on arrival and says so', async () => {
        const printInvoice = vi.fn().mockResolvedValue(undefined);
        const { printer, loadSnapshot } = setupBt(printInvoice);
        await waitFor(() => expect(printInvoice).toHaveBeenCalledTimes(1));
        expect(printInvoice.mock.calls[0][0]).toBe(loadSnapshot);
        expect(printInvoice.mock.calls[0][1]).toBe('factura');
        expect(await screen.findByText('Factura impresa')).toBeInTheDocument();
        expect(printer.sharePdf).not.toHaveBeenCalled();
    });

    it('cobro completado aunque la impresión falle: warning with Reintentar and Usar método anterior', async () => {
        const printInvoice = vi.fn().mockRejectedValueOnce(new PrinterError('unavailable')).mockResolvedValue(undefined);
        const { printer } = setupBt(printInvoice);
        const alert = await screen.findByRole('alert');
        expect(screen.getByText('Mesa 2 cobrada')).toBeInTheDocument();
        expect(screen.getByText('Factura F-100')).toBeInTheDocument();
        expect(alert).toHaveTextContent('Impresora apagada o fuera de alcance');
        expect(screen.getByRole('button', { name: 'Liberar mesa y volver' })).toBeEnabled();
        fireEvent.click(screen.getByRole('button', { name: 'Reintentar' }));
        await waitFor(() => expect(printInvoice).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
        expect(printer.sharePdf).not.toHaveBeenCalled();
    });

    it('Usar método anterior shares the PDF', async () => {
        const printInvoice = vi.fn().mockRejectedValue(new PrinterError('io'));
        const { printer } = setupBt(printInvoice);
        await screen.findByRole('alert');
        fireEvent.click(screen.getByRole('button', { name: 'Usar método anterior' }));
        await waitFor(() => expect(printer.sharePdf).toHaveBeenCalledWith(PDF, 'factura-F-100.pdf'));
    });

    it('without a configured printer nothing is shown and Imprimir shares the PDF as before', async () => {
        const printInvoice = vi.fn().mockRejectedValue(new PrinterError('not-configured'));
        const { printer } = setupBt(printInvoice);
        await waitFor(() => expect(printInvoice).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(screen.getByRole('button', { name: 'Imprimir' })).toBeEnabled());
        expect(screen.queryByRole('alert')).toBeNull();
        expect(printer.sharePdf).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole('button', { name: 'Imprimir' }));
        await waitFor(() => expect(printer.sharePdf).toHaveBeenCalledTimes(1));
        expect(screen.queryByRole('alert')).toBeNull();
    });

    it('auto-prints at most once per invoice even if the screen remounts; manual Imprimir still prints', async () => {
        const printInvoice = vi.fn().mockResolvedValue(undefined);
        const first = setupBt(printInvoice);
        await waitFor(() => expect(printInvoice).toHaveBeenCalledTimes(1));
        cleanup();
        setupBt(printInvoice);
        await screen.findByText('Factura F-100');
        await new Promise((r) => setTimeout(r, 20));
        expect(printInvoice).toHaveBeenCalledTimes(1);
        fireEvent.click(screen.getByRole('button', { name: 'Imprimir' }));
        await waitFor(() => expect(printInvoice).toHaveBeenCalledTimes(2));
        expect(first.printer.sharePdf).not.toHaveBeenCalled();
    });
});

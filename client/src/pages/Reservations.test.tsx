// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

const { upcoming, rows } = vi.hoisted(() => { const future = (h: number) => new Date(Date.now() + h * 3600000).toISOString(); return { upcoming: vi.fn(), rows: [
    { id: 1, customerName: 'Luis Pérez', phone: '8888', date: future(2), peopleCount: 4, status: 'CONFIRMED', branchId: 1, table: { id: 9, number: '9', capacity: 4 } },
    { id: 2, customerName: 'Marta Gómez', phone: '7777', date: future(30), peopleCount: 2, status: 'PENDING', branchId: 1, table: null },
] }; });
vi.mock('../services/api', () => ({
    reservationsAPI: {
        // Contrato paginado del servidor: estado y búsqueda se filtran allá; los conteos de pestañas vienen en `counts`.
        getAll: vi.fn().mockImplementation(async (params: { status?: string; page?: number } = {}) => {
            const data = params.status ? rows.filter((r) => r.status === params.status) : rows;
            if (!params.page) return { data: { success: true, data } };
            return { data: { success: true, data, pagination: { page: 1, limit: 25, pageSize: 25, total: data.length, totalPages: 1 }, counts: { all: 2, PENDING: 1, CONFIRMED: 1, COMPLETED: 0, CANCELLED: 0, NO_SHOW: 0 } } };
        }),
        getUpcoming: (...a: unknown[]) => upcoming(...a),
    },
    branchesAPI: { getAll: vi.fn().mockResolvedValue({ data: { data: [{ id: 1, name: 'Centro' }] } }) },
    tablesAPI: { getAll: vi.fn().mockResolvedValue({ data: { data: [{ id: 9, number: '9', status: 'OCCUPIED', branchId: 1 }] } }) },
}));
const auth = vi.hoisted(() => ({ user: { id: 1, branchId: 1, roles: [{ name: 'ADMIN' }], role: { name: 'ADMIN' } } }));
vi.mock('../hooks/useAuth', () => ({ useAuth: () => auth }));
const toast = vi.hoisted(() => ({ error: vi.fn(), warning: vi.fn(), success: vi.fn() }));
vi.mock('../context/ToastContext', () => ({ useAppToast: () => toast }));
const confirmCtx = vi.hoisted(() => ({ confirm: vi.fn().mockResolvedValue(true) }));
vi.mock('../context/ConfirmContext', () => ({ useConfirmDialog: () => confirmCtx }));
vi.mock('../hooks/useCurrency', () => ({ useCurrency: () => ({ symbol: 'C$', formatMoney: (n: number) => String(n) }) }));

import Reservations from './Reservations';

describe('Reservations (design system)', () => {
    it('usa el patrón estándar: PageHeader, pestañas de estado con conteo, vista solo-icono y DataTable sin tarjetas', async () => {
        upcoming.mockResolvedValue({ data: { data: rows } });
        render(<Reservations />);
        expect(await screen.findByRole('heading', { level: 1, name: 'Reservaciones' })).toBeInTheDocument();
        const table = await screen.findByRole('table', { name: 'Reservaciones' });
        expect(within(table).getByText('Luis Pérez')).toBeInTheDocument();
        const tabs = screen.getByRole('tablist', { name: 'Estado de la reservación' });
        expect(within(tabs).getByRole('tab', { name: 'Todas 2' })).toHaveAttribute('aria-selected', 'true');
        expect(within(tabs).getByRole('tab', { name: 'Pendientes 1' })).toBeInTheDocument();
        expect(within(tabs).getByRole('tab', { name: 'Confirmadas 1' })).toBeInTheDocument();
        const views = screen.getByRole('group', { name: 'Vista de reservaciones' });
        expect(within(views).getByRole('button', { name: 'Tabla' })).toBeInTheDocument();
        expect(within(views).getByRole('button', { name: 'Calendario' })).toBeInTheDocument();
        // Las métricas del salón viven en el dashboard, no en la vista operativa.
        expect(screen.queryByRole('group', { name: 'Indicadores del salón' })).toBeNull();
        expect(screen.queryByRole('region', { name: 'Próxima reserva' })).toBeNull();
        expect(upcoming).not.toHaveBeenCalled();
        // La tabla pide la página al servidor (próximas primero) y no descarga todo el historial.
        const { reservationsAPI } = await import('../services/api');
        expect(reservationsAPI.getAll).toHaveBeenCalledWith(expect.objectContaining({ page: 1, limit: 25, sort: 'upcoming' }));
    });

    it('filtra por estado con las pestañas', async () => {
        render(<Reservations />);
        const table = await screen.findByRole('table', { name: 'Reservaciones' });
        await within(table).findByText('Luis Pérez');
        await userEvent.click(screen.getByRole('tab', { name: 'Pendientes 1' }));
        expect(within(table).queryByText('Luis Pérez')).toBeNull();
        expect(await within(table).findByText('Marta Gómez')).toBeInTheDocument();
        const { reservationsAPI } = await import('../services/api');
        expect(reservationsAPI.getAll).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'PENDING', page: 1 }));
    });

    it('abre el formulario en FullScreenModal en un solo bloque, sin pestañas', async () => {
        upcoming.mockResolvedValue({ data: { data: [] } });
        render(<Reservations />);
        await userEvent.click(await screen.findByRole('button', { name: /Nueva reservación/ }));
        expect(await screen.findByRole('dialog')).toBeInTheDocument();
        expect(screen.queryByRole('tab', { name: 'Reserva' })).toBeNull();
        expect(screen.getByLabelText(/Nombre del cliente/)).toBeInTheDocument();
        expect(screen.getByLabelText(/Número de personas/)).toBeInTheDocument();
        expect(screen.getByLabelText(/Notas adicionales/)).toBeInTheDocument();
    });
});

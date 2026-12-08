// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';

const emp = { id: 5, legalName: 'Ana López', employeeCode: 'E-5', status: 'ACTIVE', hireDate: '2025-01-01', jobPosition: { id: 1, name: 'Cajera' } };
const getEmployee = vi.fn();
vi.mock('../../components/hr/hrClient', () => ({
  hrClient: {
    getEmployee: (...a: unknown[]) => getEmployee(...a),
    getEmployees: async () => ({ items: [emp], pagination: { page: 1, limit: 25, total: 1, totalPages: 1 } }),
    getOrganization: async () => ({ departments: [], positions: [], costCenters: [], branches: [], users: [] }),
  },
  getHrErrorMessage: (_e: unknown, fallback: string) => fallback,
}));
vi.mock('../../context/ConfirmContext', () => ({ useConfirmDialog: () => ({ confirm: vi.fn() }) }));
vi.mock('../../context/ToastContext', () => ({ useAppToast: () => ({ error: vi.fn(), success: vi.fn() }) }));
vi.mock('../../components/hr/EmployeeRecordPanel', () => ({ default: () => null }));

import Employees from './Employees';

describe('Employees expediente sin permiso sensible', () => {
  it('ante 403 muestra el resumen de la lista, sin reintento ni pestañas sensibles', async () => {
    getEmployee.mockRejectedValue({ response: { status: 403, data: { message: 'Forbidden' } } });
    render(<MemoryRouter><Employees /></MemoryRouter>);
    await userEvent.click(await screen.findByLabelText('Vista de tabla'));
    const row = await screen.findByText('Ana López');
    await userEvent.click(row);
    await waitFor(() => expect(screen.getByText(/Acceso restringido: no tienes permiso/)).toBeTruthy());
    expect(screen.queryByText('Reintentar')).toBeNull();
    expect(screen.queryByRole('tab', { name: 'Contratos' })).toBeNull();
    expect(screen.queryByRole('tab', { name: 'Compensación' })).toBeNull();
    expect(screen.getByRole('tab', { name: 'Datos' })).toBeTruthy();
  });
});

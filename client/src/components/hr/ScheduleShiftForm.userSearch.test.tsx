// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import ScheduleShiftForm from './ScheduleShiftForm';
import type { HrUserSummary } from '../../types/hr';

const ana: HrUserSummary = {
  id: 3,
  name: 'Ana Pérez',
  username: 'ana',
  status: 'ACTIVE',
  employee: { id: 3, employeeCode: 'EMP-3', status: 'ACTIVE' as never, jobPositionId: 5 },
};

describe('ScheduleShiftForm: selector de colaborador con búsqueda en el servidor', () => {
  it('consulta al servidor al escribir en lugar de usar una lista completa', async () => {
    const searchUsers = vi.fn().mockResolvedValue([ana]);
    render(
      <ScheduleShiftForm
        weekStart="2026-11-23"
        users={[]}
        branches={[]}
        positions={[]}
        onCancel={vi.fn()}
        onSubmit={vi.fn()}
        searchUsers={searchUsers}
      />,
    );
    const input = screen.getByLabelText('Usuario');
    fireEvent.change(input, { target: { value: 'ana' } });
    await waitFor(() => expect(searchUsers).toHaveBeenCalledWith('ana'));
    expect(await screen.findByText('Ana Pérez · @ana')).toBeTruthy();
  });

  it('muestra el colaborador del turno editado aunque no esté en la página cargada', () => {
    render(
      <ScheduleShiftForm
        weekStart="2026-11-23"
        shift={{
          id: 9, userId: 3, branchId: 4, jobPositionId: 5, date: '2026-11-24',
          startTime: '08:00', endTime: '16:00', user: ana,
        }}
        users={[]}
        branches={[]}
        positions={[]}
        onCancel={vi.fn()}
        onSubmit={vi.fn()}
        searchUsers={vi.fn().mockResolvedValue([])}
      />,
    );
    expect(screen.getByText('Ana Pérez · @ana')).toBeTruthy();
  });
});

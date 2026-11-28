// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import ScheduleWeekView from './ScheduleWeekView';
import type { HrUserSummary } from '../../types/hr';

const makeWorkers = (from: number, count: number): HrUserSummary[] => Array.from({ length: count }, (_, index) => ({
  id: from + index,
  name: `Colaborador ${String(from + index).padStart(3, '0')}`,
  username: `user${from + index}`,
  status: 'ACTIVE',
  employee: { id: from + index, employeeCode: `EMP-${from + index}`, status: 'ACTIVE' as never, jobPositionId: 1 },
}));

const rowHeaders = () => screen.getAllByRole('rowheader');

describe('ScheduleWeekView con paginación del servidor', () => {
  it('pinta solo la página recibida y pagina con el total del servidor', () => {
    const onChange = vi.fn();
    render(
      <ScheduleWeekView
        weekStart="2026-11-23"
        schedules={[]}
        workers={makeWorkers(26, 25)}
        serverPagination={{ page: 2, pageSize: 25, total: 60, onChange }}
      />,
    );
    expect(rowHeaders()).toHaveLength(25);
    expect(screen.getByRole('navigation', { name: 'Paginación de colaboradores' })).toBeTruthy();
    expect(screen.getByText('26–50 de 60')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /siguiente/i }));
    expect(onChange).toHaveBeenCalledWith(3, 25);
  });

  it('bloquea la paginación mientras hay una mutación o un editor abierto', () => {
    const onChange = vi.fn();
    render(
      <ScheduleWeekView
        weekStart="2026-11-23"
        schedules={[]}
        workers={makeWorkers(1, 25)}
        serverPagination={{ page: 1, pageSize: 25, total: 60, onChange, disabled: true }}
      />,
    );
    const next = screen.getByRole('button', { name: /siguiente/i }) as HTMLButtonElement;
    expect(next.matches(':disabled')).toBe(true);
    fireEvent.click(next);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('usa los conteos por día del servidor (todo el filtro, no solo la página)', () => {
    render(
      <ScheduleWeekView
        weekStart="2026-11-23"
        schedules={[]}
        workers={makeWorkers(1, 3)}
        dayCounts={{ '2026-11-24': 412 }}
        hasAnyShifts
        serverPagination={{ page: 1, pageSize: 25, total: 3, onChange: vi.fn() }}
      />,
    );
    expect(screen.getByText('412 en turno')).toBeTruthy();
    expect(screen.queryByRole('navigation', { name: 'Paginación de colaboradores' })).toBeNull();
  });

  it('avisa en la lista móvil cuando la semana tiene turnos pero la página visible no', () => {
    render(
      <ScheduleWeekView
        weekStart="2026-11-23"
        schedules={[{ id: 9, status: 'DRAFT', revision: 1, version: 1, weekStart: '2026-11-23', shifts: [] }]}
        workers={makeWorkers(1, 25)}
        hasAnyShifts
        serverPagination={{ page: 1, pageSize: 25, total: 60, onChange: vi.fn() }}
      />,
    );
    expect(screen.getByText('Los colaboradores de esta página no tienen turnos esta semana.')).toBeTruthy();
  });

  it('muestra un estado vacío cuando la búsqueda no coincide', () => {
    render(
      <ScheduleWeekView
        weekStart="2026-11-23"
        schedules={[]}
        workers={[]}
        search="zzz"
        serverPagination={{ page: 1, pageSize: 25, total: 0, onChange: vi.fn() }}
      />,
    );
    expect(screen.getByText('Ningún colaborador coincide con la búsqueda.')).toBeTruthy();
  });

  it('construye la leyenda con las jornadas de toda la semana, no solo de la página', () => {
    render(
      <ScheduleWeekView
        weekStart="2026-11-23"
        schedules={[]}
        workers={makeWorkers(1, 3)}
        hasAnyShifts
        legendEntries={[
          { shiftTemplateId: 3, templateName: 'Apertura', templateColor: '#2563EB', startTime: '08:00', endTime: '16:00' },
          { shiftTemplateId: null, templateName: null, templateColor: null, startTime: '22:00', endTime: '06:00' },
        ]}
        serverPagination={{ page: 1, pageSize: 25, total: 3, onChange: vi.fn() }}
      />,
    );
    const legend = screen.getByRole('list', { name: 'Leyenda de colores por jornada' });
    expect(legend.textContent).toContain('Apertura · 08:00–16:00');
    expect(legend.textContent).toContain('Turno sin jornada configurada');
  });

  it('sin paginación del servidor muestra todas las filas (vista personal)', () => {
    render(<ScheduleWeekView weekStart="2026-11-23" schedules={[]} workers={makeWorkers(1, 30)} />);
    expect(rowHeaders()).toHaveLength(30);
    expect(screen.queryByRole('navigation', { name: 'Paginación de colaboradores' })).toBeNull();
  });
});

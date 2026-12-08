// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { FullScreenModal } from '@/ui';
import ScheduleShiftForm from './ScheduleShiftForm';
import { HrModalFooterSlot } from './HrModalFormShell';

const template = {
  id: 7,
  name: 'Mañana',
  startTime: '07:00:00',
  endTime: '15:00:00',
  breakMinutes: 60,
  branchId: null,
  jobPositionId: null,
  active: true,
};

function renderShiftModal(templates: unknown[] = [template]) {
  return render(
    <FullScreenModal isOpen onClose={() => undefined} title="Asignar jornada" size="compact" footer={<HrModalFooterSlot />}>
      <ScheduleShiftForm
        weekStart="2026-11-23"
        users={[]}
        branches={[]}
        positions={[]}
        templates={templates as never}
        initialAssignment={{ userId: 1, branchId: 2, jobPositionId: 3, date: '2026-11-24' }}
        onCancel={vi.fn()}
        onConfigureTemplates={vi.fn()}
        onSubmit={vi.fn()}
      />
    </FullScreenModal>,
  );
}

describe('Asignar jornada: acciones en el pie del modal', () => {
  it('pinta Cancelar y Asignar jornada dentro del pie del FullScreenModal (sin StrictMode)', () => {
    renderShiftModal();
    const footer = document.querySelector('.ui-fsm__footer');
    const body = document.querySelector('.ui-fsm__body');
    const submit = screen.getByRole('button', { name: 'Asignar jornada' });
    const cancel = screen.getByRole('button', { name: 'Cancelar' });
    expect(footer?.contains(submit)).toBe(true);
    expect(footer?.contains(cancel)).toBe(true);
    expect(body?.contains(submit)).toBe(false);
  });

  it('lleva "Configurar jornadas" al pie cuando no hay jornadas compatibles', () => {
    renderShiftModal([]);
    const footer = document.querySelector('.ui-fsm__footer');
    const configure = screen.getByRole('button', { name: 'Configurar jornadas' });
    expect(footer?.contains(configure)).toBe(true);
  });
});

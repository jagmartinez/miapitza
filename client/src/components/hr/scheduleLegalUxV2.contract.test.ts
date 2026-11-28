import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (relative: string) => fs.readFileSync(path.resolve(__dirname, relative), 'utf8');
const schedules = read('../../pages/hr/Schedules.tsx');
const scheduleStyles = read('../../pages/hr/schedule.css');
const legalSettings = read('../../pages/hr/PayrollLegalSettings.tsx');
const legalPanel = read('./PayrollRuleConfigurationPanel.tsx');
const legalStyles = read('../../pages/hr/payroll-legal.css');

describe('RH UX/UI V2 schedule and legal configuration contract', () => {
  // Layout migrado al design system: las acciones de la semana viven en las acciones de PageHeader y los filtros en TableToolbar.
  it('keeps schedule actions in the page header without a redundant action bar', () => {
    expect(schedules).toMatch(/<PageHeader[\s\S]*Copiar semana[\s\S]*Cancelar semana[\s\S]*Publicar semana[\s\S]*<TableToolbar/);
    expect(schedules).toContain('scheduleClient.cancelSchedule');
    expect(schedules).not.toContain('hr-schedule-actions-bar');
    expect(scheduleStyles).not.toContain('hr-schedule-actions-bar');
  });

  it('uses the shared TableToolbar for schedule filters instead of page-specific widths', () => {
    expect(schedules).toContain('<TableToolbar');
    expect(schedules).toContain('<AppSelect<string> aria-label="Sucursal"');
    expect(scheduleStyles).not.toContain('.hr-schedule-filters');
  });

  // Escala a miles de colaboradores: búsqueda y paginación 25/50/100 en el servidor (roster)
  // y matriz con encabezado de días y columna de colaborador fijos.
  it('scales the weekly schedule with search, pagination and sticky header/column', () => {
    const weekView = read('./ScheduleWeekView.tsx');
    const weekViewStyles = read('./ScheduleWeekView.css');
    expect(schedules).toContain('aria-label="Buscar colaborador"');
    expect(schedules).not.toContain('aria-label="Usuario"');
    expect(schedules).toContain('<AppSelect<string> aria-label="Puesto"');
    expect(schedules).toContain('size="compact"');
    // Paginación y búsqueda en el servidor (roster): la vista no filtra ni pagina en memoria.
    expect(weekView).not.toContain('useTablePagination');
    expect(weekView).toContain('const SCHEDULE_PAGE_SIZE_OPTIONS = [25, 50, 100]');
    expect(weekView).toContain('serverPagination');
    expect(weekView).toContain('dayCounts?.[day]');
    expect(schedules).toContain('scheduleClient.getScheduleRoster({');
    expect(schedules).toContain('SEARCH_DEBOUNCE_MS = 300');
    expect(schedules).toContain('activeRequest !== requestId.current');
    expect(schedules).toContain('disabled: filtersLocked,');
    expect(schedules).toMatch(/onChange=\{\(event\) => setSearch\(event\.target\.value\)\}\s*disabled=\{filtersLocked\}/);
    expect(weekView).toContain('<Pagination');
    expect(weekView).toContain('shiftsByUser');
    expect(weekViewStyles).toMatch(/\.hr-schedule-matrix-row > :first-child \{\s*position: sticky;\s*left: 0;/);
    expect(weekViewStyles).toContain('overflow: auto;');
  });

  it('writes one shift at a time and never re-sends the whole week from paged data', () => {
    expect(schedules).toContain('scheduleClient.addScheduleShift(');
    expect(schedules).toContain('scheduleClient.updateScheduleShift(');
    expect(schedules).toContain('scheduleClient.deleteScheduleShift(');
    expect(schedules).toContain('seedFromPublished: true');
    expect(schedules).not.toContain('scheduleClient.updateSchedule(');
    expect(schedules).not.toContain('scheduleClient.getSchedules(');
    expect(schedules).not.toContain('existingShiftApiInput');
    expect(schedules).not.toContain('seedDraftFromPublished');
  });

  it('hides the positive online payroll notice while preserving the offline warning', () => {
    expect(legalSettings).toContain('{!online && <PayrollOnlineNotice online={online} />}');
    expect(legalSettings).not.toContain('\n      <PayrollOnlineNotice online={online} />');
  });

  // Layout migrado: la identidad de la versión usa las celdas apiladas compartidas (título + subtítulo) de la DataTable.
  it('separates legal version identity in the versions table', () => {
    expect(legalSettings).toContain('Versión {rule.version}');
    expect(legalSettings).toContain('<span className={form.cellTitle}>{rule.name}</span>');
  });

  it('right-aligns editable and read-only legal numeric values', () => {
    expect(legalPanel).toContain('ariaLabel="Tramos de IR vigentes"');
    expect(legalPanel).toContain("type: 'money'");
    expect(legalPanel).toContain('className="ui-input--number"');
    expect(legalStyles).toContain('font-variant-numeric: tabular-nums');
  });

  it('organizes legal settings as a control center with one selected-version workspace', () => {
    // Layout plano: centro de control sin tarjeta, versión abierta con pestañas (Resumen / Parámetros / Versiones),
    // tasas como lista de definición y tabla progresiva de IR como DataTable; activar va en un modal con pie.
    expect(legalSettings).toContain('aria-label="Centro de control legal de nómina"');
    expect(legalSettings).toContain('aria-label="Espacio de trabajo de la versión abierta"');
    expect(legalSettings).not.toContain('className={form.split}');
    expect(legalSettings).not.toContain('className={form.panel}');
    expect(legalSettings).toContain('<Tabs');
    expect(legalSettings).toContain('ariaLabel="Tabla progresiva de IR laboral"');
    expect(legalSettings).toContain("header: 'Sobre exceso'");
    expect(legalSettings).toContain('className="hr-legal-rates"');
    expect(legalSettings).toMatch(/<FullScreenModal\s+size="compact"[\s\S]*footer=\{\([\s\S]*Activar versión legal/);
    expect(legalStyles).toContain('.hr-legal-readonly-operational dl');
    expect(legalStyles).toContain('.hr-legal-rates dd');
  });
});

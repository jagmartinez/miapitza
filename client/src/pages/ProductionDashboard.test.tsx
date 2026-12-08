// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ProductionDashboard, { pointsDelta, varianceTone, yieldTone } from './ProductionDashboard';

const mocks = vi.hoisted(() => ({ dashboard: vi.fn(), branches: vi.fn() }));

vi.mock('../hooks/useAuth', () => ({ useAuth: () => ({ user: { id: 1, role: 'ADMIN', roles: ['ADMIN'] } }) }));
vi.mock('../services/api', () => ({
  productionReportsAPI: { getDashboard: (...a: unknown[]) => mocks.dashboard(...a) },
  branchesAPI: { getAll: () => mocks.branches() },
}));

const kpis = (over: Record<string, number | null> = {}) => ({
  total: 4, finished: 3, cancelled: 0,
  totalEstimatedCost: 300, totalRealCost: 330, costVariance: 30, costVariancePct: 10, avgYieldPct: 95, realizedOrders: 3,
  scheduledOrders: 4, scheduledFinished: 3, plannedValue: 400, producedValue: 360, planCompliancePct: 90,
  yieldPct: 96, yieldLossValue: 12, overrunCost: 30, overdueOrders: 2, inProgressOpen: 1, staleDrafts: 3, ...over,
});
const dashboard = (k: ReturnType<typeof kpis>, extra: Record<string, unknown> = {}) => ({
  data: { data: { kpis: k, previous: null, timeSeries: [], branchComparison: [], recipes: [], componentDeviations: [], attentionOrders: [], ...extra } },
});

describe('ProductionDashboard', () => {
  beforeEach(() => {
    mocks.branches.mockReset().mockResolvedValue({ data: { data: [] } });
    mocks.dashboard.mockReset();
  });

  it('muestra cumplimiento del plan, variación, rendimiento y atrasos con su contexto', async () => {
    mocks.dashboard.mockResolvedValue(dashboard(kpis()));
    render(<MemoryRouter><ProductionDashboard /></MemoryRouter>);
    const plan = await screen.findByRole('region', { name: 'Cumplimiento del plan' });
    expect(plan).toHaveTextContent('90.00 %');
    expect(plan).toHaveTextContent('3 de 4 órdenes confirmadas finalizadas (sin borradores)');
    const variation = screen.getByRole('region', { name: 'Variación de costo' });
    expect(variation).toHaveTextContent('+10.00 %');
    expect(variation).toHaveTextContent('Real C$ 330.00 vs estándar C$ 300.00');
    expect(screen.getByRole('region', { name: 'Rendimiento real vs teórico' })).toHaveTextContent('Pérdida de producción valorada en C$ 12.00');
    const overdue = screen.getByRole('region', { name: 'Órdenes atrasadas' });
    expect(overdue).toHaveTextContent('2');
    expect(overdue).toHaveTextContent('Confirmadas, creadas antes de hoy y sin finalizar');
    expect(overdue).toHaveTextContent('3 borradores de días anteriores sin confirmar (no cuentan)');
    expect(within(overdue).getByRole('button', { name: 'Ver órdenes' })).toBeInTheDocument();
  });

  it('sin producciones finalizadas no muestra ceros: N/D', async () => {
    mocks.dashboard.mockResolvedValue(dashboard(kpis({ realizedOrders: 0, totalRealCost: 0, totalEstimatedCost: 0, costVariance: 0, avgYieldPct: 0, yieldPct: null, planCompliancePct: null })));
    render(<MemoryRouter><ProductionDashboard /></MemoryRouter>);
    expect(await screen.findByRole('region', { name: 'Variación de costo' })).toHaveTextContent('N/D');
    expect(screen.getByRole('region', { name: 'Rendimiento real vs teórico' })).toHaveTextContent('N/D');
    expect(screen.getByRole('region', { name: 'Cumplimiento del plan' })).toHaveTextContent('N/D');
  });

  it('lista recetas con desviación y órdenes que requieren atención', async () => {
    mocks.dashboard.mockResolvedValue(dashboard(kpis(), {
      recipes: [
        { productId: 1, name: 'Masa', unit: 'kg', orders: 2, produced: 20, planned: 20, producedValue: 200, realCost: 200, estimatedCost: 200, costVariance: 0, costVariancePct: 0, yieldPct: 100, yieldLossValue: 0 },
        { productId: 2, name: 'Salsa', unit: 'kg', orders: 1, produced: 9, planned: 10, producedValue: 90, realCost: 130, estimatedCost: 100, costVariance: 30, costVariancePct: 30, yieldPct: 90, yieldLossValue: 10 },
      ],
      attentionOrders: [
        { id: 5, code: 'PRD-5', productName: 'Pesto', status: 'PENDING', date: '2026-01-01T00:00:00.000Z', finishedAt: null, issue: 'OVERDUE', daysLate: 3, yieldPct: null, costVariancePct: null, impact: 20 },
      ],
    }));
    render(<MemoryRouter><ProductionDashboard /></MemoryRouter>);
    const table = await screen.findByRole('table', { name: 'Desviación por receta' });
    const rows = within(table).getAllByRole('row');
    expect(rows[1]).toHaveTextContent('Salsa');
    expect(rows[1]).toHaveTextContent('+30.00 %');
    const attention = screen.getByRole('table', { name: 'Órdenes que requieren atención' });
    expect(attention).toHaveTextContent('PRD-5');
    expect(attention).toHaveTextContent('Atrasada');
    expect(attention).toHaveTextContent('3 días de atraso');
  });

  it('conserva el aviso de sucursales no cargadas y el reintento si falla el panel', async () => {
    mocks.branches.mockRejectedValue(new Error('x'));
    mocks.dashboard.mockRejectedValue(new Error('boom'));
    render(<MemoryRouter><ProductionDashboard /></MemoryRouter>);
    expect(await screen.findByText(/No se pudieron cargar las sucursales/)).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Reintentar' })).toBeInTheDocument();
  });

  it('umbrales de tono y delta en puntos porcentuales', () => {
    expect(yieldTone(99)).toBe('success');
    expect(yieldTone(96)).toBe('warning');
    expect(yieldTone(90)).toBe('danger');
    expect(varianceTone(-3)).toBe('success');
    expect(varianceTone(8)).toBe('danger');
    expect(pointsDelta(92, 90)).toMatch(/^\+2.0 pp/);
    expect(pointsDelta(null, 90)).toBeNull();
  });
});

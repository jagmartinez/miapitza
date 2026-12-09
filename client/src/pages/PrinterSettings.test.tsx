// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import PrinterSettings from './PrinterSettings';

const h = vi.hoisted(() => ({
  enable: vi.fn(async () => undefined),
  confirm: vi.fn(async () => true),
  saveConfig: vi.fn(),
  config: { role: 'COCINA', codePage: 'CP850', codePageIndex: 2, branchId: 3 } as null | { role: string; codePage: string; codePageIndex: number; branchId: number | null },
  manage: true,
}));

vi.mock('../services/api', () => ({ kitchenPrintAPI: { enableAutoPrint: h.enable } }));
vi.mock('../hooks/useAuth', () => ({ useAuth: () => ({ user: { id: 1, branchId: 3 } }) }));
vi.mock('../utils/authz', () => ({ canManagePrinters: () => h.manage }));
vi.mock('../context/ConfirmContext', () => ({ useConfirmDialog: () => ({ confirm: h.confirm }) }));
vi.mock('../printing/usePrintService', () => ({
  usePrintService: () => ({ supported: true, paired: true, config: h.config, saveConfig: h.saveConfig, pair: vi.fn(), printTest: vi.fn() }),
}));
vi.mock('@/ui', async () => {
  const React = await import('react');
  return {
    AppSelect: () => null,
    Badge: ({ children }: { children: React.ReactNode }) => React.createElement('span', null, children),
    Button: ({ children, onClick, disabled }: { children: React.ReactNode; onClick?: () => void; disabled?: boolean }) =>
      React.createElement('button', { onClick, disabled }, children),
    Field: ({ children }: { children: React.ReactNode }) => React.createElement('div', null, children),
    FormGrid: ({ children }: { children: React.ReactNode }) => React.createElement('div', null, children),
    FormSection: ({ children, actions }: { children: React.ReactNode; actions?: React.ReactNode }) => React.createElement('section', null, actions, children),
    PageContent: ({ children }: { children: React.ReactNode }) => React.createElement('div', null, children),
    PageHeader: ({ title, actions }: { title: string; actions?: React.ReactNode }) =>
      React.createElement('header', null, React.createElement('h1', null, title), actions),
  };
});

describe('PrinterSettings (cocina)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.config = { role: 'COCINA', codePage: 'CP850', codePageIndex: 2, branchId: 3 };
    h.manage = true;
  });

  it('guardar con rol COCINA activa la impresión automática de la sucursal y luego guarda', async () => {
    render(<PrinterSettings />);
    await userEvent.click(screen.getByRole('button', { name: 'Guardar' }));
    await waitFor(() => expect(h.saveConfig).toHaveBeenCalled());
    expect(h.enable).toHaveBeenCalledWith(3);
  });

  it('si el servidor rechaza la activación no guarda la configuración', async () => {
    h.enable.mockRejectedValueOnce(Object.assign(new Error('x'), { response: { status: 403, data: { message: 'Sin permiso' } } }));
    render(<PrinterSettings />);
    await userEvent.click(screen.getByRole('button', { name: 'Guardar' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(h.saveConfig).not.toHaveBeenCalled();
  });

  it('Reiniciar impresión automática confirma y envía reset:true', async () => {
    render(<PrinterSettings />);
    await userEvent.click(screen.getByRole('button', { name: 'Reiniciar impresión automática' }));
    expect(h.confirm).toHaveBeenCalledWith('Las comandas pendientes anteriores a este momento no se imprimirán.', expect.anything());
    await waitFor(() => expect(h.enable).toHaveBeenCalledWith(3, true));
  });

  it('sin confirmar no reinicia', async () => {
    h.confirm.mockResolvedValueOnce(false);
    render(<PrinterSettings />);
    await userEvent.click(screen.getByRole('button', { name: 'Reiniciar impresión automática' }));
    expect(h.enable).not.toHaveBeenCalled();
  });

  it('sin printers.manage no aparece el botón de reinicio', () => {
    h.manage = false;
    render(<PrinterSettings />);
    expect(screen.queryByRole('button', { name: 'Reiniciar impresión automática' })).toBeNull();
  });

  it('con impresora de salón no aparece el botón de reinicio', () => {
    h.config = { role: 'SALON', codePage: 'CP850', codePageIndex: 2, branchId: 3 };
    render(<PrinterSettings />);
    expect(screen.queryByRole('button', { name: 'Reiniciar impresión automática' })).toBeNull();
  });
});

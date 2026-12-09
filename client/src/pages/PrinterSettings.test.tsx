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
  removePrinter: vi.fn(async () => undefined),
  userBranch: 3 as number | null,
  branches: vi.fn(async () => ({ data: { data: [{ id: 4, name: 'Centro' }, { id: 7, name: 'Norte' }] } })),
}));

vi.mock('../services/api', () => ({ kitchenPrintAPI: { enableAutoPrint: h.enable }, branchesAPI: { getAll: h.branches } }));
vi.mock('../hooks/useAuth', () => ({ useAuth: () => ({ user: { id: 1, branchId: h.userBranch } }) }));
vi.mock('../utils/authz', () => ({ canManagePrinters: () => h.manage }));
vi.mock('../context/ConfirmContext', () => ({ useConfirmDialog: () => ({ confirm: h.confirm }) }));
vi.mock('../printing/usePrintService', () => ({
  usePrintService: () => ({ supported: true, paired: true, config: h.config, saveConfig: h.saveConfig, removePrinter: h.removePrinter, pair: vi.fn(), printTest: vi.fn() }),
}));
vi.mock('@/ui', async () => {
  const React = await import('react');
  return {
    // Solo el selector de sucursal se vuelve un <select> nativo para poder elegir en la prueba.
    AppSelect: ({ inputId, options, value, onChange }: { inputId?: string; options: Array<{ value: unknown; label: string }>; value: unknown; onChange: (v: unknown) => void }) =>
      inputId !== 'printer-branch'
        ? null
        : React.createElement('select', { 'aria-label': 'Sucursal', value: value == null ? '' : String(value), onChange: (e: { target: { value: string } }) => onChange(e.target.value ? Number(e.target.value) : null) },
          React.createElement('option', { value: '' }, '-'),
          ...options.map((o) => React.createElement('option', { key: String(o.value), value: String(o.value) }, o.label))),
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
    h.userBranch = 3;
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

describe('PrinterSettings: quitar impresora', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.config = { role: 'SALON', codePage: 'CP850', codePageIndex: 2, branchId: 3 };
    h.manage = true;
    h.userBranch = 3;
  });

  it('con confirmación quita la configuración (vuelve el método anterior)', async () => {
    render(<PrinterSettings />);
    await userEvent.click(screen.getByRole('button', { name: 'Quitar impresora' }));
    expect(h.confirm).toHaveBeenCalled();
    await waitFor(() => expect(h.removePrinter).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('Impresora quitada de este equipo')).toBeInTheDocument();
  });

  it('sin confirmar no quita nada', async () => {
    h.confirm.mockResolvedValueOnce(false);
    render(<PrinterSettings />);
    await userEvent.click(screen.getByRole('button', { name: 'Quitar impresora' }));
    expect(h.removePrinter).not.toHaveBeenCalled();
  });

  it('sin printers.manage o sin impresora configurada no aparece', () => {
    h.manage = false;
    const { unmount } = render(<PrinterSettings />);
    expect(screen.queryByRole('button', { name: 'Quitar impresora' })).toBeNull();
    unmount();
    h.manage = true;
    h.config = null;
    render(<PrinterSettings />);
    expect(screen.queryByRole('button', { name: 'Quitar impresora' })).toBeNull();
  });
});

describe('PrinterSettings: administrador sin sucursal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.manage = true;
    h.userBranch = null;
    h.config = null;
  });

  it('elige la sucursal y la usa para activar la cocina y para guardar', async () => {
    // Rol COCINA: el selector de rol está simulado, así que se parte de una config COCINA sin sucursal.
    h.config = { role: 'COCINA', codePage: 'CP850', codePageIndex: 2, branchId: null };
    render(<PrinterSettings />);
    const select = await screen.findByRole('combobox', { name: 'Sucursal' });
    await waitFor(() => expect(screen.getByRole('option', { name: 'Norte' })).toBeInTheDocument());
    expect(h.branches).toHaveBeenCalledWith({ status: 'ACTIVE' });
    await userEvent.selectOptions(select, '7');
    await userEvent.click(screen.getByRole('button', { name: 'Guardar' }));
    await waitFor(() => expect(h.saveConfig).toHaveBeenCalled());
    expect(h.enable).toHaveBeenCalledWith(7);
    expect(h.saveConfig).toHaveBeenCalledWith(expect.objectContaining({ role: 'COCINA', branchId: 7 }));
  });

  it('sin elegir sucursal no activa COCINA y lo pide', async () => {
    h.config = { role: 'COCINA', codePage: 'CP850', codePageIndex: 2, branchId: null };
    render(<PrinterSettings />);
    await screen.findByRole('combobox', { name: 'Sucursal' });
    await userEvent.click(screen.getByRole('button', { name: 'Guardar' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Elige la sucursal de este equipo');
    expect(h.enable).not.toHaveBeenCalled();
    expect(h.saveConfig).not.toHaveBeenCalled();
  });

  it('una sucursal guardada en este equipo viene preseleccionada y se usa para activar', async () => {
    h.config = { role: 'COCINA', codePage: 'CP850', codePageIndex: 2, branchId: 4 };
    render(<PrinterSettings />);
    await screen.findByRole('combobox', { name: 'Sucursal' });
    await userEvent.click(screen.getByRole('button', { name: 'Guardar' }));
    await waitFor(() => expect(h.enable).toHaveBeenCalledWith(4));
    expect(h.saveConfig).toHaveBeenCalledWith(expect.objectContaining({ branchId: 4 }));
  });

  it('un usuario con sucursal no ve el selector ni pide sucursales', () => {
    h.userBranch = 3;
    render(<PrinterSettings />);
    expect(screen.queryByRole('combobox', { name: 'Sucursal' })).toBeNull();
    expect(h.branches).not.toHaveBeenCalled();
  });
});

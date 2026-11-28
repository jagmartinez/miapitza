// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ProductUnitSettings from './ProductUnitSettings';

const mocks = vi.hoisted(() => ({ setProductUnits: vi.fn() }));

vi.mock('../hooks/useAuth', () => ({ useAuth: () => ({ user: { id: 1, role: 'ADMIN', roles: ['ADMIN'] } }) }));
vi.mock('../services/api', () => {
  const ok = (data: unknown) => Promise.resolve({ data: { success: true, data } });
  return {
    productsAPI: { getById: () => ok({ id: 7, name: 'Harina', sku: 'HAR', unit: 'g' }) },
    unitsAPI: {
      getAll: () => ok([
        { id: 1, name: 'Gramo', abbreviation: 'g', measurementType: 'MASS', systemFactor: 1 },
        { id: 2, name: 'Kilogramo', abbreviation: 'kg', measurementType: 'MASS', systemFactor: 1000 },
        { id: 3, name: 'Arroba', abbreviation: 'arr', measurementType: 'MASS', systemFactor: 11339.8 },
      ]),
      getProductUnits: () => ok([
        { unitId: 1, conversionFactor: 1, isBase: true, isDefault: true },
        { unitId: 2, conversionFactor: 1000, isBase: false, isDefault: false },
        { unitId: 3, conversionFactor: 11339.8, isBase: false, isDefault: false },
      ]),
      setProductUnits: (...args: unknown[]) => mocks.setProductUnits(...args),
    },
  };
});

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/inventory/7/units']}>
      <Routes>
        <Route path="/inventory/:productId/units" element={<ProductUnitSettings />} />
        <Route path="/inventory" element={<p>Inventario</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('ProductUnitSettings', () => {
  beforeEach(() => {
    mocks.setProductUnits.mockReset().mockResolvedValue({ data: { success: true } });
  });

  it('muestra cada unidad como fila compacta con su equivalencia y abre un solo editor a la vez', async () => {
    renderPage();
    expect(await screen.findByTestId('puc-summary-3')).toHaveTextContent('1 arr = 11,339.80 g');
    expect(screen.getByTestId('puc-summary-1')).toHaveTextContent('1 g = 1 g');
    // Sin editores abiertos al cargar y la unidad base no tiene editor.
    expect(screen.queryByLabelText('1 kg equivale a')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Editar equivalencia de Gramo' })).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Editar equivalencia de Kilogramo' }));
    expect(screen.getByLabelText('1 kg equivale a')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Editar equivalencia de Arroba' }));
    expect(screen.getByLabelText('1 arr equivale a')).toBeInTheDocument();
    expect(screen.queryByLabelText('1 kg equivale a')).toBeNull();
    expect(screen.getByRole('button', { name: 'Cerrar equivalencia de Arroba' })).toHaveAttribute('aria-expanded', 'true');
  });

  it('mantiene la conversión bidireccional y guarda también las unidades colapsadas con la base en 1', async () => {
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Editar equivalencia de Kilogramo' }));
    fireEvent.change(screen.getByLabelText('1 g equivale a'), { target: { value: '0.002' } });
    expect(screen.getByLabelText('1 kg equivale a')).toHaveValue(500);
    expect(screen.getByTestId('puc-summary-2')).toHaveTextContent('1 kg = 500.00 g');

    await userEvent.click(screen.getByRole('button', { name: 'Guardar conversiones' }));
    await waitFor(() => expect(mocks.setProductUnits).toHaveBeenCalledTimes(1));
    expect(mocks.setProductUnits).toHaveBeenCalledWith(7, {
      baseUnitId: 1,
      allowedUnits: [
        { unitId: 1, conversionFactor: 1, isDefault: true },
        { unitId: 2, conversionFactor: 500, isDefault: false },
        { unitId: 3, conversionFactor: 11339.8, isDefault: false },
      ],
    });
  });

  it('marca la unidad sin equivalencia y abre su editor al intentar guardar', async () => {
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Editar equivalencia de Arroba' }));
    fireEvent.change(screen.getByLabelText('1 arr equivale a'), { target: { value: '' } });
    await userEvent.click(screen.getByRole('button', { name: 'Cerrar equivalencia de Arroba' }));
    expect(screen.getByTestId('puc-summary-3')).toHaveTextContent('Sin equivalencia');

    await userEvent.click(screen.getByRole('button', { name: 'Guardar conversiones' }));
    expect(mocks.setProductUnits).not.toHaveBeenCalled();
    expect(screen.getByLabelText('1 arr equivale a')).toBeInTheDocument();
  });
});

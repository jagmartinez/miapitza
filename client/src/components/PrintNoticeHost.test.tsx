// @vitest-environment jsdom
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PrintNoticeHost from './PrintNoticeHost';
import { getPrintNotice, showPrintNotice } from '../printing/printNotice';

afterEach(() => act(() => showPrintNotice(null)));

describe('PrintNoticeHost', () => {
  it('no muestra nada sin aviso', () => {
    const { container } = render(<PrintNoticeHost />);
    expect(container.textContent).toBe('');
  });

  it('Reintentar, Usar método anterior y Cerrar llaman a su acción', async () => {
    const retry = vi.fn(async () => undefined);
    const legacy = vi.fn();
    render(<PrintNoticeHost />);
    act(() => showPrintNotice({ message: 'No se pudo imprimir la factura: x.', retry, legacy }));
    expect(screen.getByRole('alert').textContent).toContain('No se pudo imprimir la factura: x.');

    await act(async () => { fireEvent.click(screen.getByText('Reintentar')); });
    expect(retry).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByText('Usar método anterior'));
    expect(legacy).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByText('Cerrar'));
    expect(getPrintNotice()).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

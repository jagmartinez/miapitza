// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TabletPinSection } from './TabletPinSection';
import { rolesAllowTabletPin, validateTabletPin } from './tabletPin';

const h = vi.hoisted(() => ({
    setTemporaryPin: vi.fn(async (_id: number, _pin: string) => ({ data: { success: true } })),
    success: vi.fn(),
}));

vi.mock('../../services/api', () => ({ usersAPI: { setTemporaryPin: h.setTemporaryPin } }));
vi.mock('../../context/ToastContext', () => ({ useAppToast: () => ({ success: h.success }) }));

describe('rolesAllowTabletPin', () => {
    it.each([
        [['MESERO'], true],
        [['EMPLEADO', 'CAJERO'], true],
        [['CHEF', 'BODEGA'], true],
        [['EMPLEADO'], false],
        [['MESERO', 'ADMIN'], false],
        [['MESERO', 'COCINA'], false],
        [['SUPERADMIN'], false],
        [[], false],
    ])('%j -> %s', (roles, expected) => {
        expect(rolesAllowTabletPin(roles)).toBe(expected);
    });
});

describe('validateTabletPin', () => {
    it.each(['1111', '1234', '4321', '12a4', '123', ''])('rejects %p', (pin) => expect(validateTabletPin(pin)).not.toBeNull());
    it.each(['2580', '739164'])('accepts %p', (pin) => expect(validateTabletPin(pin)).toBeNull());
});

describe('TabletPinSection', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('shows the PIN status and assigns a temporary PIN, masked by default', async () => {
        const onAssigned = vi.fn();
        render(<TabletPinSection step={4} userId={21} hasPin={false} onAssigned={onAssigned} />);
        expect(screen.getByText('Sin PIN')).toBeTruthy();

        await userEvent.click(screen.getByRole('button', { name: 'Asignar PIN temporal' }));
        const input = screen.getByLabelText('PIN temporal') as HTMLInputElement;
        expect(input.type).toBe('password');
        await userEvent.click(screen.getByRole('button', { name: 'Mostrar PIN' }));
        expect(input.type).toBe('text');

        await userEvent.type(input, '25a80');
        expect(input.value).toBe('2580');
        await userEvent.click(screen.getByRole('button', { name: 'Guardar PIN' }));

        await waitFor(() => expect(h.setTemporaryPin).toHaveBeenCalledWith(21, '2580'));
        expect(h.success).toHaveBeenCalledWith('PIN temporal asignado. Vence 48 horas después de asignarlo; la persona lo cambiará al entrar en la tablet.');
        expect(screen.queryByText('Esta persona ya tiene su propio PIN')).toBeNull();
        expect(onAssigned).toHaveBeenCalled();
        expect(screen.getByText('PIN temporal pendiente de cambio')).toBeTruthy();
        expect(screen.queryByLabelText('PIN temporal')).toBeNull();
    });

    it('validates locally and does not call the API for an easy PIN', async () => {
        render(<TabletPinSection step={4} userId={21} hasPin />);
        expect(screen.getByText('Tiene PIN')).toBeTruthy();
        await userEvent.click(screen.getByRole('button', { name: 'Asignar PIN temporal' }));
        await userEvent.type(screen.getByLabelText('PIN temporal'), '1234');
        await userEvent.click(screen.getByRole('button', { name: 'Reemplazar PIN' }));
        expect(await screen.findByText('El PIN es demasiado fácil de adivinar')).toBeTruthy();
        expect(h.setTemporaryPin).not.toHaveBeenCalled();
    });

    it('Enter in the field saves the PIN without submitting the surrounding user form', async () => {
        const submit = vi.fn((e: { preventDefault: () => void }) => e.preventDefault());
        render(<form onSubmit={submit}><TabletPinSection step={4} userId={21} /></form>);
        await userEvent.click(screen.getByRole('button', { name: 'Asignar PIN temporal' }));
        await userEvent.type(screen.getByLabelText('PIN temporal'), '2580{Enter}');
        await waitFor(() => expect(h.setTemporaryPin).toHaveBeenCalledWith(21, '2580'));
        expect(submit).not.toHaveBeenCalled();
    });

    it('shows the server error message', async () => {
        h.setTemporaryPin.mockRejectedValueOnce({ isAxiosError: true, response: { status: 400, data: { success: false, message: 'El rol de este usuario no puede usar PIN de tablet' } } });
        render(<TabletPinSection step={4} userId={21} />);
        await userEvent.click(screen.getByRole('button', { name: 'Asignar PIN temporal' }));
        await userEvent.type(screen.getByLabelText('PIN temporal'), '2580');
        await userEvent.click(screen.getByRole('button', { name: 'Guardar PIN' }));
        expect(await screen.findByText(/El rol de este usuario no puede usar PIN de tablet/)).toBeTruthy();
        expect(h.success).not.toHaveBeenCalled();
    });

    it('shows a pending temporary PIN from the list data', () => {
        render(<TabletPinSection step={4} userId={21} hasPin pinMustChange />);
        expect(screen.getByText('PIN temporal pendiente de cambio')).toBeTruthy();
    });

    it('warns before replacing a PIN the person chose and labels the button accordingly', async () => {
        render(<TabletPinSection step={4} userId={21} hasPin />);
        await userEvent.click(screen.getByRole('button', { name: 'Asignar PIN temporal' }));
        expect(screen.getByText('Esta persona ya tiene su propio PIN')).toBeTruthy();
        expect(screen.queryByRole('button', { name: 'Guardar PIN' })).toBeNull();
        await userEvent.type(screen.getByLabelText('PIN temporal'), '2580');
        await userEvent.click(screen.getByRole('button', { name: 'Reemplazar PIN' }));
        await waitFor(() => expect(h.setTemporaryPin).toHaveBeenCalledWith(21, '2580'));
    });

    it('shows an expired temporary PIN and lets the admin assign a new one without the replace warning', async () => {
        render(<TabletPinSection step={4} userId={21} hasPin pinMustChange pinTemporaryExpired />);
        expect(screen.getByText('PIN temporal vencido: asigna uno nuevo')).toBeTruthy();
        await userEvent.click(screen.getByRole('button', { name: 'Asignar PIN temporal' }));
        expect(screen.queryByText('Esta persona ya tiene su propio PIN')).toBeNull();
    });

    it('blocks assigning while role changes are unsaved', async () => {
        render(<TabletPinSection step={4} userId={21} rolesUnsaved />);
        await userEvent.click(screen.getByRole('button', { name: 'Asignar PIN temporal' }));
        expect(screen.getByText('Roles sin guardar')).toBeTruthy();
        await userEvent.type(screen.getByLabelText('PIN temporal'), '2580');
        expect((screen.getByRole('button', { name: 'Guardar PIN' }) as HTMLButtonElement).disabled).toBe(true);
        await userEvent.keyboard('{Enter}');
        expect(h.setTemporaryPin).not.toHaveBeenCalled();
    });

    it('does not warn when only a pending temporary PIN exists', async () => {
        render(<TabletPinSection step={4} userId={21} hasPin pinMustChange />);
        await userEvent.click(screen.getByRole('button', { name: 'Asignar PIN temporal' }));
        expect(screen.queryByText('Esta persona ya tiene su propio PIN')).toBeNull();
        expect(screen.getByRole('button', { name: 'Guardar PIN' })).toBeTruthy();
    });
});

import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { TableTile } from './TableTile';

const base = { id: 1, label: 'M1', lines: ['M1'], style: { left: '0%' }, onTap: () => {} };

describe('TableTile color del mesero', () => {
    it('una mesa ocupada lleva el color de su mesero', () => {
        render(<TableTile {...base} state="occupied" waiterColor="#ff0000" />);
        const tile = screen.getByTestId('tile-1');
        expect(tile.className).toContain('tile-waiter');
        expect(tile.style.getPropertyValue('--waiter')).toBe('#ff0000');
    });

    it('una mesa libre, un color inválido o sin color no se pintan', () => {
        for (const [state, waiterColor] of [['free', '#ff0000'], ['occupied', 'red; x'], ['due', null]] as const) {
            const { unmount } = render(<TableTile {...base} state={state} waiterColor={waiterColor} />);
            const tile = screen.getByTestId('tile-1');
            expect(tile.className).not.toContain('tile-waiter');
            expect(tile.style.getPropertyValue('--waiter')).toBe('');
            unmount();
        }
    });
});

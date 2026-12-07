import { describe, expect, it, vi } from 'vitest';
import { computeFitZoom, loadPlanRotation, nextRotation, rotatedFrame, savePlanRotation } from './tableMapView';

describe('nextRotation', () => {
    it('gira 90° en ciclo', () => {
        expect(nextRotation(0)).toBe(90);
        expect(nextRotation(90)).toBe(180);
        expect(nextRotation(180)).toBe(270);
        expect(nextRotation(270)).toBe(0);
    });
});

describe('loadPlanRotation / savePlanRotation', () => {
    it('lee el giro guardado por sucursal', () => {
        const getItem = vi.fn(() => '270');
        expect(loadPlanRotation(5, { getItem })).toBe(270);
        expect(getItem).toHaveBeenCalledWith('tables.plan.rotation.5');
    });

    it('usa 0 con valores inválidos, vacíos o almacenamiento con error', () => {
        expect(loadPlanRotation(5, { getItem: () => '45' })).toBe(0);
        expect(loadPlanRotation(5, { getItem: () => null })).toBe(0);
        expect(loadPlanRotation(5, { getItem: () => { throw new Error('bloqueado'); } })).toBe(0);
        expect(loadPlanRotation(undefined, { getItem: () => '90' })).toBe(0);
    });

    it('guarda el giro y absorbe errores', () => {
        const setItem = vi.fn();
        savePlanRotation(5, 180, { setItem });
        expect(setItem).toHaveBeenCalledWith('tables.plan.rotation.5', '180');
        expect(() => savePlanRotation(5, 90, { setItem: () => { throw new Error('lleno'); } })).not.toThrow();
    });
});

describe('rotatedFrame', () => {
    it('sin giro solo escala', () => {
        expect(rotatedFrame(0, 100, 50, 2)).toEqual({ outerWidth: 200, outerHeight: 100, transform: 'scale(2)' });
    });

    it('90° intercambia ancho y alto y traslada por el alto', () => {
        expect(rotatedFrame(90, 100, 50, 2)).toEqual({
            outerWidth: 100, outerHeight: 200, transform: 'translate(100px, 0px) rotate(90deg) scale(2)',
        });
    });

    it('180° traslada por ancho y alto', () => {
        expect(rotatedFrame(180, 100, 50, 1).transform).toBe('translate(100px, 50px) rotate(180deg) scale(1)');
    });

    it('270° intercambia y traslada por el ancho', () => {
        expect(rotatedFrame(270, 100, 50, 1)).toEqual({
            outerWidth: 50, outerHeight: 100, transform: 'translate(0px, 100px) rotate(270deg) scale(1)',
        });
    });
});

describe('computeFitZoom', () => {
    const base = { availableWidth: 1000, availableHeight: 500, boundsWidth: 1000, boundsHeight: 1000, rotation: 0 as const };

    it('en tablet ajusta el plano completo (ancho y alto)', () => {
        expect(computeFitZoom({ ...base, fitWholePlan: true })).toBe(0.5);
    });

    it('fuera de tablet conserva la prioridad al ancho', () => {
        expect(computeFitZoom({ ...base, fitWholePlan: false })).toBe(0.75);
    });

    it('con 90° usa los límites intercambiados', () => {
        expect(computeFitZoom({ availableWidth: 500, availableHeight: 1000, boundsWidth: 1000, boundsHeight: 500, rotation: 90, fitWholePlan: true })).toBe(1);
    });

    it('limita entre 0.35 (tablet) o 0.5 y 1.15', () => {
        expect(computeFitZoom({ ...base, availableWidth: 100, availableHeight: 100, fitWholePlan: true })).toBe(0.35);
        expect(computeFitZoom({ ...base, availableWidth: 100, availableHeight: 100, fitWholePlan: false })).toBe(0.5);
        expect(computeFitZoom({ ...base, availableWidth: 400, availableHeight: 400, fitWholePlan: true })).toBe(0.4);
        expect(computeFitZoom({ ...base, availableWidth: 5000, availableHeight: 5000, fitWholePlan: true })).toBe(1.15);
    });

    it('devuelve null con tamaños vacíos o no finitos', () => {
        expect(computeFitZoom({ ...base, boundsWidth: 0, fitWholePlan: true })).toBeNull();
        expect(computeFitZoom({ ...base, availableHeight: -3, fitWholePlan: true })).toBeNull();
        expect(computeFitZoom({ ...base, boundsHeight: Number.NaN, fitWholePlan: true })).toBeNull();
    });
});

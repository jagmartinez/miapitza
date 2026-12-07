// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { isFullscreenSupported } from './usePageFullscreen';

describe('isFullscreenSupported', () => {
    it('sí con fullscreenEnabled y requestFullscreen', () => {
        expect(isFullscreenSupported({ fullscreenEnabled: true, documentElement: { requestFullscreen: () => Promise.resolve() } as unknown as HTMLElement })).toBe(true);
    });

    it('no si el navegador lo deshabilita o no existe la API', () => {
        expect(isFullscreenSupported({ fullscreenEnabled: false, documentElement: { requestFullscreen: () => Promise.resolve() } as unknown as HTMLElement })).toBe(false);
        expect(isFullscreenSupported({ fullscreenEnabled: true, documentElement: {} as HTMLElement })).toBe(false);
        expect(isFullscreenSupported(undefined)).toBe(false);
    });
});

describe('useAutoFullscreen', () => {
    it('entra a pantalla completa con un toque y no repite si ya lo está', async () => {
        const { renderHook } = await import('@testing-library/react');
        const { useAutoFullscreen } = await import('./usePageFullscreen');
        const listeners: Record<string, (event?: unknown) => void> = {};
        const requestFullscreen = vi.fn(() => Promise.resolve());
        const doc = {
            fullscreenElement: null as Element | null,
            fullscreenEnabled: true,
            documentElement: { requestFullscreen } as unknown as HTMLElement,
            addEventListener: (type: string, fn: () => void) => { listeners[type] = fn; },
            removeEventListener: vi.fn((type: string) => { delete listeners[type]; }),
            exitFullscreen: vi.fn(() => Promise.resolve()),
        };
        const { unmount } = renderHook(() => useAutoFullscreen(true, doc as unknown as Document));
        listeners.click();
        expect(requestFullscreen).toHaveBeenCalledTimes(1);
        doc.fullscreenElement = {} as Element;
        listeners.click();
        expect(requestFullscreen).toHaveBeenCalledTimes(1);
        unmount();
        expect(listeners.click).toBeUndefined();
        expect(doc.exitFullscreen).toHaveBeenCalledTimes(1);
    });

    it('no escucha toques si está deshabilitado', async () => {
        const { renderHook } = await import('@testing-library/react');
        const { useAutoFullscreen } = await import('./usePageFullscreen');
        const addEventListener = vi.fn();
        renderHook(() => useAutoFullscreen(false, { fullscreenEnabled: true, documentElement: { requestFullscreen: vi.fn() }, addEventListener, removeEventListener: vi.fn(), fullscreenElement: null } as unknown as Document));
        expect(addEventListener).not.toHaveBeenCalled();
    });
});

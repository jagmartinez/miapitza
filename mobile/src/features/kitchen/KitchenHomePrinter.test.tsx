import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { Services } from '../../core/services';
import type { DevicePrinterConfig, Session } from '../../core/session';
import { KitchenHome } from './KitchenHome';

vi.mock('../../core/kiosk', () => ({ enterKiosk: vi.fn(async () => {}), exitKiosk: vi.fn(async () => {}) }));
vi.mock('@capacitor/app', () => ({ App: { addListener: vi.fn(async () => ({ remove: vi.fn(async () => {}) })) } }));
vi.mock('../print/PrinterScreen', () => ({
    PrinterScreen: (p: { onBack: () => void }) => <button onClick={p.onBack}>Volver stub</button>,
}));

const CFG = (role: 'SALON' | 'COCINA'): DevicePrinterConfig => ({ address: 'AA', name: 'P', role, codePage: 'CP850', codePageIndex: 2 });

function services(o: { cfg: DevicePrinterConfig | null; deviceBranch: number | null }) {
    const get = vi.fn(async (url: string) => ({ data: { data: url.endsWith('/queue') ? [] : url.endsWith('/config') ? { warningMinutes: 5, urgentMinutes: 10 } : [] } }));
    const s = {
        http: { get, post: vi.fn() },
        realtime: { subscribe: vi.fn(() => () => {}) },
        printService: { config: vi.fn(async () => o.cfg), printBytes: vi.fn() },
        sessions: {
            branchId: vi.fn(async () => o.deviceBranch),
            pendingPrintConfirms: () => ({ list: async () => [], add: async () => {}, remove: async () => {} }),
        },
    };
    return { s: s as unknown as Services, get };
}
const session = (branchId: number | null) => ({ token: 't', user: { id: 3, name: 'Cocina', roles: ['COCINA'], permissions: [], branchId } }) as unknown as Session;
const pendingCalls = (get: ReturnType<typeof vi.fn>) => get.mock.calls.filter((c) => String(c[0]).includes('print-jobs/pending'));

describe('KitchenHome automatic printing wiring', () => {
    it('with a COCINA config the user branch wins over the device branch', async () => {
        const { s, get } = services({ cfg: CFG('COCINA'), deviceBranch: 9 });
        render(<KitchenHome session={session(4)} services={s} />);
        await waitFor(() => expect(pendingCalls(get).length).toBeGreaterThan(0));
        expect(pendingCalls(get)[0][1]).toEqual({ params: { branchId: 4 } });
    });

    it('falls back to the device branch when the user has none', async () => {
        const { s, get } = services({ cfg: CFG('COCINA'), deviceBranch: 9 });
        render(<KitchenHome session={session(null)} services={s} />);
        await waitFor(() => expect(pendingCalls(get).length).toBeGreaterThan(0));
        expect(pendingCalls(get)[0][1]).toEqual({ params: { branchId: 9 } });
    });

    it('never calls pending with no branch at all', async () => {
        const { s, get } = services({ cfg: CFG('COCINA'), deviceBranch: null });
        render(<KitchenHome session={session(null)} services={s} />);
        await screen.findByText('Sin comandas');
        await new Promise((r) => setTimeout(r, 50));
        expect(pendingCalls(get)).toHaveLength(0);
    });

    it('never calls pending for a SALON or missing printer config', async () => {
        for (const cfg of [CFG('SALON'), null]) {
            const { s, get } = services({ cfg, deviceBranch: 9 });
            const { unmount } = render(<KitchenHome session={session(4)} services={s} />);
            await screen.findByText('Sin comandas');
            await new Promise((r) => setTimeout(r, 50));
            expect(pendingCalls(get)).toHaveLength(0);
            unmount();
        }
    });

    it('keeps the cycle running while the Impresora screen is open', async () => {
        const { s, get } = services({ cfg: CFG('COCINA'), deviceBranch: 9 });
        render(<KitchenHome session={session(4)} services={s} />);
        await waitFor(() => expect(pendingCalls(get).length).toBe(1));
        fireEvent.click(await screen.findByRole('button', { name: 'Impresora' }));
        expect(await screen.findByText('Volver stub')).toBeInTheDocument();
        const subscribe = (s.realtime.subscribe as ReturnType<typeof vi.fn>).mock.calls.filter((c) => c[0] === 'KITCHEN_PRINT_JOB');
        expect(subscribe.length).toBeGreaterThan(0);
        const before = pendingCalls(get).length;
        subscribe.forEach((c) => (c[1] as () => void)()); // job announced while Impresora is open
        await waitFor(() => expect(pendingCalls(get).length).toBeGreaterThan(before));
    });
});

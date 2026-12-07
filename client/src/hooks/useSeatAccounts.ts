import { useEffect, useState } from 'react';
import { fetchResolved } from '../services/settingsScope';

const cache = new Map<number, boolean>();

/** "Cuentas por silla" encendido en la sucursal. Apagado mientras carga o si falla. */
export function useSeatAccounts(branchId: number | null | undefined): boolean {
    const [enabled, setEnabled] = useState<boolean>(() => (branchId != null ? cache.get(branchId) ?? false : false));
    useEffect(() => {
        if (branchId == null) { setEnabled(false); return; }
        if (cache.has(branchId)) { setEnabled(cache.get(branchId) as boolean); return; }
        let alive = true;
        setEnabled(false);
        fetchResolved(branchId)
            .then((payload) => {
                const value = String((payload as { values?: Record<string, { value?: unknown }> })?.values?.['tables.seatAccounts']?.value ?? 'false') === 'true';
                cache.set(branchId, value);
                if (alive) setEnabled(value);
            })
            .catch(() => { if (alive) setEnabled(false); });
        return () => { alive = false; };
    }, [branchId]);
    return enabled;
}

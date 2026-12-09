/** Same lists as the server (constants/roles.ts PIN_ROLES / PIN_COMPANION_ROLES). */
const PIN_ROLES = ['MESERO', 'CAJERO', 'HOST', 'BODEGA', 'CHEF'];
const PIN_COMPANION_ROLES = ['EMPLEADO'];

/** Mirrors PinService.rolesAllowPin: at least one PIN role and nothing outside PIN roles + EMPLEADO. */
export function rolesAllowTabletPin(roleNames: string[]): boolean {
    return roleNames.some((name) => PIN_ROLES.includes(name))
        && roleNames.every((name) => PIN_ROLES.includes(name) || PIN_COMPANION_ROLES.includes(name));
}

/** Same rules and message text as the server (PinService.validateFormat). */
export function validateTabletPin(pin: string): string | null {
    if (!/^\d{4,6}$/.test(pin)) return 'El PIN debe tener entre 4 y 6 dígitos';
    const d = pin.split('').map(Number);
    const run = (step: number) => d.every((x, i) => i === 0 || x - d[i - 1] === step);
    if (d.every((x) => x === d[0]) || run(1) || run(-1)) return 'El PIN es demasiado fácil de adivinar';
    return null;
}

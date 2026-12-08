/** Vista del plano: giro por tablet y ajuste a la pantalla. No modifica el plano guardado. */
export type PlanRotation = 0 | 90 | 180 | 270;

const ROTATIONS: PlanRotation[] = [0, 90, 180, 270];
export const FIT_MIN_ZOOM = 0.5;
/** En tablet el plano completo manda: se permite alejar más (igual que el zoom manual mínimo). */
export const FIT_MIN_ZOOM_WHOLE_PLAN = 0.35;
export const FIT_MAX_ZOOM = 1.15;

const rotationKey = (branchId: number) => `tables.plan.rotation.${branchId}`;

function defaultStorage(): Storage | undefined {
    try {
        return typeof window !== 'undefined' ? window.localStorage : undefined;
    } catch {
        return undefined;
    }
}

export function nextRotation(rotation: PlanRotation): PlanRotation {
    return ROTATIONS[(ROTATIONS.indexOf(rotation) + 1) % ROTATIONS.length];
}

export function loadPlanRotation(
    branchId: number | null | undefined,
    storage: Pick<Storage, 'getItem'> | undefined = defaultStorage(),
): PlanRotation {
    if (!branchId || !storage) return 0;
    try {
        const value = Number(storage.getItem(rotationKey(branchId)));
        return (ROTATIONS as number[]).includes(value) ? (value as PlanRotation) : 0;
    } catch {
        return 0;
    }
}

export function savePlanRotation(
    branchId: number | null | undefined,
    rotation: PlanRotation,
    storage: Pick<Storage, 'setItem'> | undefined = defaultStorage(),
): void {
    if (!branchId || !storage) return;
    try {
        storage.setItem(rotationKey(branchId), String(rotation));
    } catch {
        // Almacenamiento no disponible: el giro dura solo esta visita.
    }
}

/** Marco del lienzo girado: tamaño exterior y transform (origen 0 0) que deja el contenido en el cuadrante positivo. */
export function rotatedFrame(rotation: PlanRotation, boundsWidth: number, boundsHeight: number, zoom: number) {
    const w = boundsWidth * zoom;
    const h = boundsHeight * zoom;
    const swap = rotation === 90 || rotation === 270;
    const outerWidth = swap ? h : w;
    const outerHeight = swap ? w : h;
    if (rotation === 0) return { outerWidth, outerHeight, transform: `scale(${zoom})` };
    const [tx, ty] = rotation === 90 ? [h, 0] : rotation === 180 ? [w, h] : [0, w];
    return { outerWidth, outerHeight, transform: `translate(${tx}px, ${ty}px) rotate(${rotation}deg) scale(${zoom})` };
}

export function computeFitZoom({
    availableWidth, availableHeight, boundsWidth, boundsHeight, rotation, fitWholePlan,
}: {
    availableWidth: number;
    availableHeight: number;
    boundsWidth: number;
    boundsHeight: number;
    rotation: PlanRotation;
    fitWholePlan: boolean;
}): number | null {
    const sizes = [availableWidth, availableHeight, boundsWidth, boundsHeight];
    if (sizes.some((size) => !Number.isFinite(size) || size <= 0)) return null;
    const swap = rotation === 90 || rotation === 270;
    const fitWidth = availableWidth / (swap ? boundsHeight : boundsWidth);
    const fitHeight = availableHeight / (swap ? boundsWidth : boundsHeight);
    // Fuera de tablet se prioriza el ancho (ningún salón oculto) sin encoger las mesas de más; en tablet entra todo el plano.
    const next = fitWholePlan ? Math.min(fitWidth, fitHeight) : Math.min(fitWidth, Math.max(fitHeight, fitWidth * 0.75));
    const clamped = Math.min(FIT_MAX_ZOOM, Math.max(fitWholePlan ? FIT_MIN_ZOOM_WHOLE_PLAN : FIT_MIN_ZOOM, next));
    return Math.round(clamped * 100) / 100;
}

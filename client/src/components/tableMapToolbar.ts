export interface CompactState {
    compact: boolean;
    /** Ancho que necesitó la barra completa la última vez que no cupo. */
    neededWidth: number;
}

/**
 * Decide si la barra del plano va compacta (una fila con "Más") o completa.
 * Histéresis: solo vuelve a la barra completa cuando el espacio alcanza el ancho que ya se midió,
 * así abrir o cerrar el panel de la mesa no la hace parpadear.
 */
export function nextCompactState(state: CompactState, measure: { clientWidth: number; scrollWidth: number }): CompactState {
    if (!state.compact) {
        return measure.scrollWidth > measure.clientWidth + 1
            ? { compact: true, neededWidth: measure.scrollWidth }
            : state;
    }
    return measure.clientWidth >= state.neededWidth ? { compact: false, neededWidth: state.neededWidth } : state;
}

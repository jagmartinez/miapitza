import { TextSheet } from './TextSheet';

/** Before "Imprimir comanda": an optional comment printed on the paper only (orders have no note field). */
export function ComandaSheet({ onPrint, onCancel }: { onPrint: (comment: string) => void; onCancel: () => void }) {
    return (
        <TextSheet
            label="Imprimir comanda"
            title="Imprimir comanda"
            subtitle="El comentario solo sale en el papel."
            fieldLabel="Comentario (opcional)"
            placeholder="Ej. no agregar mariscos, cliente alérgico"
            confirmLabel="Imprimir"
            onConfirm={onPrint}
            onCancel={onCancel}
        />
    );
}

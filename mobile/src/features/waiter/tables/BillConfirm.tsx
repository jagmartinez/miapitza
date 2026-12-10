import { BILL_CONFIRM_TEXT } from '../../print/billPrint';
import './sheets.css';

/** "Imprimir cuenta" confirmation before the pre-invoice is issued (it freezes the order). */
export function BillConfirm({ onCancel, onConfirm }: { onCancel: () => void; onConfirm: () => void }) {
    return (
        <div className="sheet-backdrop" onClick={(e) => e.stopPropagation()}>
            <div className="sheet sheet-confirm" role="alertdialog" aria-modal="true" aria-label="Imprimir cuenta">
                <h2 className="sheet-title">Imprimir cuenta</h2>
                <p className="muted">{BILL_CONFIRM_TEXT}</p>
                <div className="sheet-confirm-actions">
                    <button type="button" className="btn" onClick={onCancel}>
                        Cancelar
                    </button>
                    <button type="button" className="btn btn-primary" onClick={onConfirm}>
                        Continuar
                    </button>
                </div>
            </div>
        </div>
    );
}

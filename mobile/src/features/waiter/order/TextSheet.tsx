import { useState } from 'react';
import { Sheet } from '../tables/Sheet';
import '../tables/sheets.css';

export const NOTE_MAX = 200;

interface TextSheetProps {
    /** Accessible name of the dialog. */
    label: string;
    title: string;
    subtitle?: string;
    fieldLabel: string;
    placeholder: string;
    initial?: string;
    confirmLabel: string;
    onConfirm: (text: string) => void;
    onCancel: () => void;
}

/** Small sheet with one short text (max 200): Cancelar / confirm. The text goes back trimmed; empty is allowed. */
export function TextSheet({ label, title, subtitle, fieldLabel, placeholder, initial = '', confirmLabel, onConfirm, onCancel }: TextSheetProps) {
    const [text, setText] = useState(initial);
    return (
        <Sheet label={label} title={title} subtitle={subtitle} onClose={onCancel}>
            <label className="field">
                {fieldLabel}
                <textarea className="sheet-textarea" value={text} maxLength={NOTE_MAX} rows={3} autoFocus placeholder={placeholder} onChange={(e) => setText(e.target.value)} />
            </label>
            <p className="muted sheet-count" aria-hidden="true">{`${text.length}/${NOTE_MAX}`}</p>
            <div className="sheet-confirm-actions">
                <button type="button" className="btn" onClick={onCancel}>
                    Cancelar
                </button>
                <button type="button" className="btn btn-primary" onClick={() => onConfirm(text.trim())}>
                    {confirmLabel}
                </button>
            </div>
        </Sheet>
    );
}

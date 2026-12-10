import { useEffect, useState } from 'react';
import { Button } from '@/ui';
import { getPrintNotice, showPrintNotice, subscribePrintNotice, type PrintNotice } from '../printing/printNotice';
import './PrintNoticeHost.css';

/** Aviso persistente de fallo de impresión (el cobro/cierre ya quedó hecho). */
export default function PrintNoticeHost() {
  const [notice, setNotice] = useState<PrintNotice | null>(getPrintNotice());
  const [busy, setBusy] = useState(false);
  useEffect(() => subscribePrintNotice(setNotice), []);
  if (!notice) return null;

  const retry = async () => {
    setBusy(true);
    try { await notice.retry(); } finally { setBusy(false); }
  };
  // El propio método anterior limpia el aviso si abre la ventana, o lo cambia si el navegador la bloquea.
  const legacy = () => notice.legacy();

  return (
    <div className="print-notice" role="alert">
      <span className="print-notice__text">{notice.message}</span>
      <div className="print-notice__actions">
        <Button variant="primary" disabled={busy} onClick={() => void retry()}>Reintentar</Button>
        <Button variant="secondary" disabled={busy} onClick={legacy}>Usar método anterior</Button>
        <Button variant="ghost" disabled={busy} onClick={() => showPrintNotice(null)}>Cerrar</Button>
      </div>
    </div>
  );
}

import type { Response } from 'express';

/**
 * Páginas HTML de `/authorize*` del conector dot. Sin scripts ni recursos
 * externos; todo texto variable pasa por `esc`. Nunca muestran `client_name`,
 * `client_id`, contraseñas ni códigos.
 */

export function esc(s: string): string {
    return s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

/** Headers de cada respuesta de `/authorize*`. */
export function setAuthorizeHeaders(res: Response, csp: string): void {
    res.setHeader('Content-Security-Policy', csp);
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'same-origin');
    // Pisa el `same-origin` de helmet: ChatGPT abre el login en una ventana
    // emergente y su página de regreso necesita `window.opener`. El enmarcado
    // sigue prohibido (frame-ancestors 'none' y X-Frame-Options DENY).
    res.setHeader('Cross-Origin-Opener-Policy', 'unsafe-none');
}

const STYLE = 'body{font-family:system-ui,sans-serif;max-width:26rem;margin:3rem auto;padding:0 1rem;color:#1f2937}'
    + 'label{display:block;margin:.75rem 0 .25rem}input[type=text],input[type=password]{width:100%;padding:.5rem;box-sizing:border-box}'
    + 'button{margin-top:1rem;padding:.6rem 1.2rem}.aviso{background:#fff7ed;border:1px solid #fdba74;padding:.6rem;border-radius:.4rem}'
    + '.error{color:#b00020}.check{display:flex;gap:.5rem;align-items:flex-start}';

function layout(title: string, body: string): string {
    return '<!doctype html><html lang="es"><head><meta charset="utf-8">'
        + '<meta name="viewport" content="width=device-width,initial-scale=1">'
        + `<title>${esc(title)}</title><style>${STYLE}</style></head><body>${body}</body></html>`;
}

/** Envía una página con los headers de `/authorize*`. Si ya se enviaron headers, no hace nada. */
export function sendPage(res: Response, status: number, csp: string, title: string, bodyHtml: string): void {
    if (res.headersSent) return;
    setAuthorizeHeaders(res, csp);
    res.status(status).type('html').send(layout(title, bodyHtml));
}

/** Página de error o aviso sin formulario. `html` ya debe venir escapado. */
export function sendMessagePage(res: Response, status: number, csp: string, title: string, html: string): void {
    sendPage(res, status, csp, title, `<h1>${esc(title)}</h1><p>${html}</p>`);
}

/** Casilla «Proponer decisiones» (`dot:hr.decide`); siempre visible. */
export interface DecidirView {
    checked: boolean;
    /** Solo cuando el usuario ya está identificado y no tiene 2FA. */
    disabled: boolean;
    /** Texto plano que se muestra bajo la casilla. */
    aviso?: string;
}

export const DECIDIR_TEXTO = 'Proponer decisiones de horas extra y permisos (tú las confirmas en MiaPitza con tu código de verificación)';

export interface ConsentFormView {
    displayName: string;
    req: string;
    csrf: string;
    usuario?: string;
    /** Mensaje de error (texto plano). */
    error?: string;
    /** Aviso informativo (texto plano), p. ej. pedir el código 2FA. */
    info?: string;
    /** Si hay una conexión activa: fecha ya formateada para la casilla de reemplazo. */
    replaceSince?: string;
    decidir: DecidirView;
}

export function sendConsentForm(res: Response, status: number, csp: string, view: ConsentFormView): void {
    const replace = view.replaceSince !== undefined
        ? '<p class="aviso">Esta empresa ya tiene un asistente conectado. Para continuar, confirma el reemplazo.</p>'
            + '<label class="check"><input type="checkbox" name="reemplazar" value="1" required>'
            + `<span>Desconectar el asistente actual (conectado el ${esc(view.replaceSince)})</span></label>`
        : '';
    const d = view.decidir;
    // Una casilla deshabilitada no se envía: se muestra sin marcar para no aparentar una elección.
    const decidir = '<label class="check"><input type="checkbox" name="decidir" value="1"'
        + (d.checked && !d.disabled ? ' checked' : '') + (d.disabled ? ' disabled' : '') + '>'
        + `<span>${esc(DECIDIR_TEXTO)}</span></label>`
        + (d.aviso ? `<p class="aviso" role="note">${esc(d.aviso)}</p>` : '');
    const body = '<h1>Conectar con MiaPitza</h1>'
        + `<p><strong>${esc(view.displayName)}</strong> quiere acceso a tu empresa para:</p>`
        + '<ul><li>Leer informes y pendientes</li></ul>'
        + '<p class="aviso">Si no iniciaste esto tú desde ChatGPT, pulsa Cancelar.</p>'
        + (view.error ? `<p class="error" role="alert">${esc(view.error)}</p>` : '')
        + (view.info ? `<p role="status">${esc(view.info)}</p>` : '')
        + '<form method="post" action="/authorize/consent" autocomplete="off">'
        + `<input type="hidden" name="req" value="${esc(view.req)}">`
        + `<input type="hidden" name="csrf" value="${esc(view.csrf)}">`
        + '<label for="usuario">Usuario</label>'
        + `<input type="text" id="usuario" name="usuario" autocomplete="username" maxlength="191" required value="${esc(view.usuario ?? '')}">`
        + '<label for="password">Contraseña</label>'
        + '<input type="password" id="password" name="password" autocomplete="current-password" maxlength="200" required>'
        + '<label for="codigo">Código de verificación (si tienes 2FA)</label>'
        + '<input type="text" id="codigo" name="codigo" autocomplete="one-time-code" inputmode="numeric" maxlength="32">'
        + decidir
        + replace
        + '<button type="submit">Autorizar</button></form>'
        // Formulario aparte: sin campos obligatorios, solo la solicitud y su csrf.
        + '<form method="post" action="/authorize/cancel">'
        + `<input type="hidden" name="req" value="${esc(view.req)}">`
        + `<input type="hidden" name="csrf" value="${esc(view.csrf)}">`
        + '<button type="submit">Cancelar</button></form>';
    sendPage(res, status, csp, 'Conectar con MiaPitza', body);
}

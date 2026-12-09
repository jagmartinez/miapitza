/**
 * El conector dot se enciende o apaga solo al reiniciar el servidor: una vez que
 * el estado dice `habilitado: false`, la sesión de la página no vuelve a
 * preguntar (ni al navegar ni al montar el banner de nuevo). Un error de red no cuenta.
 */
let apagadoEnSesion = false;

export const dotApagadoEnSesion = {
    get: (): boolean => apagadoEnSesion,
    recordar: (): void => { apagadoEnSesion = true; },
    /** Solo para pruebas. */
    olvidar: (): void => { apagadoEnSesion = false; },
};

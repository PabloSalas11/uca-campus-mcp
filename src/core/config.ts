/**
 * Constantes del Campus Virtual de la Universidad de Cádiz. Todo lo que depende del CURSO
 * ACADÉMICO vive en `core/semester.ts` (qué es un curso), `core/registry.ts` (cuáles conoce esta
 * instalación) y `core/context.ts` (en cuál estamos ahora); este archivo se queda con lo fijo.
 *
 * La UCA monta un Moodle independiente por curso académico, cada uno en su propio host:
 *   https://av03-25-26.uca.es/moodle, https://av03-26-27.uca.es/moodle, …
 * El prefijo ("av03") depende del centro. Se puede cambiar con la variable UCA_MOODLE_PREFIX si
 * tus asignaturas están en otro (mira la URL a la que te lleva "Acceder al curso").
 *
 * El acceso es por el SSO de la UCA (adAS, https://adas.uca.es), común a todos los cursos.
 */

/** Prefijo del host de Moodle del centro. */
export const MOODLE_PREFIX = (process.env.UCA_MOODLE_PREFIX?.trim() || "av03").toLowerCase();

/** Portal del Campus Virtual (listado de cursos, no es Moodle). */
export const PORTAL_URL = "https://campusvirtual.uca.es";

/** Inicio de sesión del portal (redirige al SSO; si ya hay sesión, al panel del portal). */
export const PORTAL_LOGIN_URL = `${PORTAL_URL}/es/intranet/login`;

/** Lista de cursos del estudiante en el portal (con los enlaces "Acceder al curso"). */
export const PORTAL_COURSES_URL = `${PORTAL_URL}/intranet/es/cursos/actuales/estudiante/`;

/** Host del Single Sign-On de la UCA. */
export const SSO_HOST = "adas.uca.es";

/** Host del Moodle de un curso académico ("26-27" → "av03-26-27.uca.es"). */
export function moodleHostFor(semesterId: string): string {
  return `${MOODLE_PREFIX}-${semesterId}.uca.es`;
}

/** Base del Moodle de un curso académico, sin barra final. */
export function moodleSiteUrlFor(semesterId: string): string {
  return `https://${moodleHostFor(semesterId)}/moodle`;
}

/** true si el host es el de un Moodle del Campus Virtual de la UCA (cualquier curso). */
export function isCampusHost(host: string): boolean {
  return /^[a-z0-9]+-\d{2}-\d{2}\.uca\.es$/i.test(host);
}

/** UA de un Chrome real: algunos SSO devuelven errores a User-Agents de bot. */
export const CHROME_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

// --- Rutas de estado local ---
// Se re-exportan desde `core/paths.ts`, que define el layout completo (global vs. por curso).
export { DATA_DIR, BROWSER_PROFILE_DIR } from "./paths.js";

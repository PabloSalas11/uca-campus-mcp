import { Agent, fetch } from "undici";
import { isCampusHost, SSO_HOST } from "./config.js";
import { SessionExpiredError } from "./errors.js";

/**
 * Dispatcher de undici para las peticiones al Campus Virtual. La UCA usa certificados públicos,
 * así que se verifican con normalidad (a diferencia del proyecto original, que tenía que
 * desactivar la verificación por la CA privada de la UNSA).
 */
export const campusAgent = new Agent({
  headersTimeout: 30_000,
  bodyTimeout: 60_000,
});

/**
 * true si la URL apunta a un Moodle del Campus Virtual de la UCA. Si se pasa `host`, exige
 * además ESE host exacto (el del curso académico de la sesión).
 *
 * Es la PUERTA DE SEGURIDAD de `fetch` (`domain/fetch.ts`): la cookie de sesión sólo se envía a
 * los Moodle del Campus, nunca a otra web.
 */
export function isCampusUrl(url: string, host?: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol !== "https:") return false;
    return host ? u.host === host : isCampusHost(u.host);
  } catch {
    return false;
  }
}

/**
 * fetch contra el Campus Virtual con timeout duro (AbortController). Sin este timeout, una
 * petición colgada bloquea todo el barrido.
 *
 * Con la sesión caducada, Moodle no sirve una página de login propia: redirige al SSO de la UCA
 * (adas.uca.es). Si la petición acaba fuera del Moodle, se traduce a SessionExpiredError para
 * que el llamador renueve la sesión, en vez de parsear la página del SSO como si fuera Moodle.
 */
export async function fetchCampus(
  url: string,
  init: RequestInit = {},
  timeoutMs = 25_000,
): Promise<Response> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      ...init,
      signal: ac.signal,
      dispatcher: campusAgent,
      redirect: init.redirect ?? "follow",
    });
    if (res.redirected) {
      let finalHost = "";
      try {
        finalHost = new URL(res.url).host;
      } catch {
        /* URL ilegible: se trata como fuera del Campus */
      }
      if (finalHost === SSO_HOST || !isCampusHost(finalHost) || /\/login\/index\.php/.test(res.url)) {
        throw new SessionExpiredError();
      }
    }
    return res;
  } catch (err) {
    // Con una sesión muerta, Moodle a veces entra en loop de redirección hacia login/index.php
    // en vez de servir una página de login limpia; undici agota su límite de redirects y lanza
    // un TypeError críptico ("fetch failed" / "redirect count exceeded"). Se traduce a la señal
    // de sesión expirada para que el llamador la renueve, en vez de un fallo de red genérico.
    const msg = String((err as Error)?.cause ?? (err as Error)?.message ?? "");
    const expired = /redirect/i.test(msg);
    if (expired) throw new SessionExpiredError();
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

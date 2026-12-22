import { mkdir } from "node:fs/promises";
import {
  chromium,
  type BrowserContext,
  type Cookie,
  type Page,
} from "playwright";
import {
  BROWSER_PROFILE_DIR,
  CHROME_USER_AGENT,
  DATA_DIR,
  isCampusHost,
  PORTAL_COURSES_URL,
  PORTAL_LOGIN_URL,
  PORTAL_URL,
  SSO_HOST,
} from "./config.js";
import { contextFor, currentContext, type SemesterContext } from "./context.js";
import { upsertSemester } from "./registry.js";
import { semesterFromUrl } from "./semester.js";
import { deriveSiteUrl, saveSession, type Session } from "./session.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** true si la URL (string) apunta al Área personal (/moodle/my/) de un Moodle del Campus. */
function isDashboardUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    return isCampusHost(u.host) && /\/my\/?(index\.php|courses\.php)?$/.test(u.pathname);
  } catch {
    return false;
  }
}

/** Normaliza un dominio de cookie (quita el punto inicial de dominios tipo ".host"). */
function cookieDomainMatchesHost(domain: string, host: string): boolean {
  return domain.replace(/^\./, "") === host;
}

/**
 * Elige la cookie MoodleSession correcta del host del Moodle. Si hubiera varias (p. ej. una de
 * invitado y otra autenticada con path distinto), se prefiere la de path más específico que sea
 * prefijo de la ruta del Área personal.
 */
function pickMoodleCookie(cookies: Cookie[], dashboardPath: string, host: string): Cookie | undefined {
  const candidates = cookies.filter(
    (c) =>
      c.name === "MoodleSession" &&
      cookieDomainMatchesHost(c.domain, host) &&
      c.value.length > 0 &&
      dashboardPath.startsWith((c.path || "/").replace(/\/$/, "") || "/"),
  );
  candidates.sort((a, b) => (b.path?.length ?? 0) - (a.path?.length ?? 0));
  if (candidates.length > 0) return candidates[0];
  // Fallback: cualquier MoodleSession del host, por si el path no encaja.
  return cookies.find(
    (c) => c.name === "MoodleSession" && cookieDomainMatchesHost(c.domain, host) && c.value.length > 0,
  );
}

/**
 * Sondea todas las páginas del contexto (principal y ventanas emergentes del SSO) hasta que alguna
 * aterriza de verdad en el dashboard /my — señal inequívoca de autenticación completada.
 * Tolerante a redirecciones intermedias, popups y a que el usuario tarde en elegir su correo.
 */
async function waitForDashboardPage(
  context: BrowserContext,
  deadline: number,
  onStatus: (msg: string) => void,
  headless: boolean,
  dashboardUrl: string,
  credentials?: { username: string; password: string },
): Promise<Page> {
  let ssoFormSince = 0;
  let credentialsSentAt = 0;
  // Página que lleva un rato fuera del SSO y fuera del Área personal (p. ej. el portal
  // campusvirtual.uca.es, o la portada del Moodle): tras el login el SSO no siempre devuelve
  // a /my/, así que se la reconduce allí. La cookie del SSO ya está puesta, así que entra sola.
  const strandedSince = new Map<Page, number>();
  let lastRedirectAt = 0;
  while (Date.now() < deadline) {
    for (const pg of context.pages()) {
      if (isDashboardUrl(pg.url())) return pg;
    }
    for (const pg of context.pages()) {
      let url: URL;
      try {
        url = new URL(pg.url());
      } catch {
        continue;
      }
      if (url.host === SSO_HOST) {
        strandedSince.delete(pg);
        continue;
      }
      // Cualquier página del Moodle con sesión iniciada vale: se lleva al Área personal.
      if (isCampusHost(url.host) && !/\/login\//.test(url.pathname)) {
        const loggedIn = await pg
          .evaluate(`!!(window.M && M.cfg && M.cfg.sesskey) && !document.body.classList.contains("notloggedin")`)
          .catch(() => false);
        if (loggedIn) {
          await pg.goto(dashboardUrl, { waitUntil: "domcontentloaded", timeout: 60_000 }).catch(() => {});
          continue;
        }
      }
      // Tras el login, el SSO de la UCA suele dejarte en el portal (campusvirtual.uca.es) y no en
      // el Moodle. Desde ahí se entra igual que lo haría una persona: lista de cursos del portal
      // y clic en "Acceder al curso" de una asignatura de este curso académico.
      if (url.host !== new URL(PORTAL_URL).host) {
        strandedSince.delete(pg);
        continue;
      }
      const since = strandedSince.get(pg) ?? Date.now();
      strandedSince.set(pg, since);
      if (Date.now() - since < 3_000 || Date.now() - lastRedirectAt < 15_000) continue;
      lastRedirectAt = Date.now();
      strandedSince.delete(pg);
      const targetHost = new URL(dashboardUrl).host;
      onStatus(`Sesión iniciada en el portal; entrando a Moodle (${targetHost}) desde tu lista de cursos…`);
      try {
        if (!url.pathname.includes("/cursos/actuales")) {
          await pg.goto(PORTAL_COURSES_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });
        }
        // Preferir un enlace "Acceder al curso" (course/view.php): hay otros enlaces al Moodle en
        // menús ocultos de la cabecera que no se pueden pulsar.
        // El listado lo pinta JavaScript (DataTables): se espera a que aparezca algún enlace.
        await pg.waitForSelector(`a[href^="https://${targetHost}/moodle/"]`, { state: "attached", timeout: 15_000 }).catch(() => {});
        const href = (await pg.evaluate(`(() => {
          const links = [...document.querySelectorAll('a[href^="https://${targetHost}/moodle/"]')];
          const course = links.find((a) => a.href.includes("/moodle/course/view.php"));
          return (course || links[0] || {}).href || null;
        })()`)) as string | null;
        if (!href) {
          throw new Error(
            `En tu lista de cursos del portal no hay ninguna asignatura en ${targetHost}. ` +
              "Prueba con otro curso académico (`ucacv semester use …`).",
          );
        }
        // Se navega como si se pulsara el enlace desde el portal (con el portal como referer), lo
        // que funciona igual con ventana y sin ella.
        await pg.goto(href, { referer: pg.url(), waitUntil: "domcontentloaded", timeout: 60_000 });
        onStatus(`Abriendo ${href}…`);
      } catch (err) {
        if (/no hay ninguna asignatura/.test(String((err as Error).message))) throw err;
        onStatus(`No se pudo abrir el curso (${String((err as Error).message).split("\n")[0]}); se reintenta…`);
      }
    }
    // En segundo plano nadie puede escribir la contraseña: si el SSO muestra su formulario de
    // usuario/contraseña unos segundos seguidos, la sesión del SSO ha caducado y no tiene
    // sentido agotar el tiempo de espera.
    if (headless) {
      const onSsoForm = await Promise.all(
        context.pages().map(async (pg) => {
          try {
            return new URL(pg.url()).host === SSO_HOST && (await pg.locator('input[type="password"]').count()) > 0;
          } catch {
            return false;
          }
        }),
      );
      const formIndex = onSsoForm.indexOf(true);
      if (formIndex >= 0 && credentials && !credentialsSentAt) {
        // Rellena el formulario del SSO una sola vez con lo que el usuario escribió en la terminal.
        const pg = context.pages()[formIndex];
        const pwd = pg.locator('input[type="password"]').first();
        const user = pg
          .locator('form:has(input[type="password"]) input:not([type="password"]):not([type="hidden"]):not([type="checkbox"]):not([type="submit"])')
          .first();
        await user.fill(credentials.username);
        await pwd.fill(credentials.password);
        await pwd.press("Enter");
        credentialsSentAt = Date.now();
        onStatus("Credenciales enviadas al SSO de la UCA…");
      } else if (formIndex >= 0) {
        ssoFormSince ||= Date.now();
        if (credentialsSentAt && Date.now() - credentialsSentAt > 10_000) {
          throw new Error("El SSO de la UCA ha rechazado el usuario o la contraseña.");
        }
        if (!credentials && Date.now() - ssoFormSince > 8_000) {
          throw new Error("La sesión del SSO de la UCA ha caducado: hace falta iniciar sesión de nuevo.");
        }
      } else {
        ssoFormSince = 0;
      }
    }
    // Aviso periódico de que seguimos esperando (cada ~20s).
    const remaining = Math.round((deadline - Date.now()) / 1000);
    if (remaining > 0 && remaining % 20 === 0) {
      const where = context
        .pages()
        .map((pg) => {
          try {
            const u = new URL(pg.url());
            return u.host + u.pathname;
          } catch {
            return pg.url();
          }
        })
        .join(", ");
      onStatus(`Esperando a que completes el login… (${remaining}s restantes · ahora en: ${where})`);
    }
    await sleep(1000);
  }
  throw new Error(
    "Tiempo agotado esperando el Área personal de Moodle. ¿Completaste el login con tu usuario de la UCA? " +
      "Vuelve a ejecutar `ucacv login` y termina el inicio de sesión en la ventana.",
  );
}

/** Borra las cookies del Moodle indicado (no toca las del SSO ni las del portal). */
async function clearMoodleCookies(context: BrowserContext, host: string): Promise<void> {
  try {
    await context.clearCookies({ domain: host });
  } catch {
    /* versión de Playwright sin filtro: se sigue igual */
  }
}

/**
 * Extrae el sesskey desde la página cargada. Moodle 4.x inyecta window.M.cfg.sesskey de
 * forma asíncrona vía RequireJS, así que se consultan varias fuentes en orden.
 */
const SESSKEY_SNIPPET = `(() => {
  try { if (window.M && window.M.cfg && window.M.cfg.sesskey) return window.M.cfg.sesskey; } catch (_) {}
  const el = document.querySelector('input[name="sesskey"]');
  if (el && el.value) return el.value;
  const a = document.querySelector('a[href*="logout.php?sesskey="]');
  if (a) { const p = a.href.split('sesskey='); if (p.length > 1) return p[1].split('&')[0]; }
  const node = document.querySelector('[data-sesskey]');
  if (node) return node.getAttribute('data-sesskey');
  return '';
})()`;

/**
 * Lanza el contexto persistente. Por defecto usa el Google Chrome instalado del sistema
 * (channel 'chrome'), evitando descargar el Chromium de Playwright (~184 MB). Si Chrome no
 * está disponible, cae al Chromium empaquetado. Se puede forzar con UCA_BROWSER_CHANNEL
 * ('chrome' | 'msedge' | 'chromium').
 */
async function launchContext(headless: boolean): Promise<BrowserContext> {
  const common = {
    headless,
    userAgent: CHROME_USER_AGENT,
    ignoreHTTPSErrors: false,
    viewport: { width: 1280, height: 800 },
  } as const;

  const preferred = process.env.UCA_BROWSER_CHANNEL?.trim();
  const channels = preferred
    ? [preferred === "chromium" ? undefined : preferred]
    : ["chrome", "msedge", undefined];

  let lastErr: unknown;
  for (const channel of channels) {
    try {
      return await chromium.launchPersistentContext(BROWSER_PROFILE_DIR, {
        ...common,
        ...(channel ? { channel } : {}),
      });
    } catch (err) {
      lastErr = err;
      const msg = String((err as Error)?.message ?? "");
      // Perfil bloqueado: otra instancia de ucacv o un Chrome con este perfil ya está abierto.
      if (/existing browser session|ProcessSingleton|SingletonLock|已经|has been closed/i.test(msg)) {
        throw new Error(
          `El perfil del navegador (${BROWSER_PROFILE_DIR}) ya está en uso. ` +
            `Cierra otras ventanas/instancias de ucacv y reintenta.`,
        );
      }
    }
  }
  throw new Error(
    `No se pudo lanzar un navegador (Chrome/Edge/Chromium). ` +
      `Instala Google Chrome o ejecuta \`npx playwright install chromium\`. Detalle: ${String((lastErr as Error)?.message ?? lastErr)}`,
  );
}

export interface LoginOptions {
  /**
   * Si es true, corre headless (sólo sirve cuando la sesión del SSO de la UCA ya está viva en
   * el perfil persistente y no requiere interacción). Si false, muestra el navegador para
   * que el usuario complete el login de la UCA la primera vez.
   */
  headless?: boolean;
  /** Timeout total para completar el login, en ms. */
  timeoutMs?: number;
  /** Callback opcional para reportar progreso (a stderr en CLI, a log en MCP). */
  onStatus?: (msg: string) => void;
  /** Semestre al que entrar. Por defecto, el del contexto en curso. */
  ctx?: SemesterContext;
  /**
   * Usuario y contraseña de la UCA para rellenar el formulario del SSO en modo headless (equipos
   * sin pantalla, como un servidor). Sólo se usan en memoria durante este login: no se guardan.
   */
  credentials?: { username: string; password: string };
}

/**
 * Lanza un navegador con perfil persistente, deja que el usuario/SSO complete el login de
 * SSO de la UCA, y captura la cookie MoodleSession + el sesskey al llegar al dashboard /my.
 *
 * El perfil persistente en BROWSER_PROFILE_DIR mantiene viva la sesión del SSO de la UCA entre
 * ejecuciones, de modo que las renovaciones futuras normalmente no requieren volver a
 * escribir credenciales.
 */
export async function loginWithPlaywright(opts: LoginOptions = {}): Promise<Session> {
  const { headless = false, timeoutMs = 300_000, onStatus = () => {} } = opts;
  await mkdir(DATA_DIR, { recursive: true });

  const requested = opts.ctx ?? currentContext();
  const loginUrl = requested.loginUrl;
  onStatus(`Abriendo navegador → ${loginUrl} (curso ${requested.id})`);

  const context = await launchContext(headless);
  const deadline = Date.now() + timeoutMs;

  try {
    const page = context.pages()[0] ?? (await context.newPage());
    // Empezar por el PORTAL y no por el Moodle, igual que una persona. Un login que arranca en
    // el Moodle deja allí un estado a medias que hace que el Moodle rebote todas las entradas
    // siguientes al portal; por eso, además, se borran antes las cookies que hubiera del Moodle.
    await clearMoodleCookies(context, new URL(loginUrl).host);
    await page.goto(PORTAL_LOGIN_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });

    onStatus(
      headless
        ? "Renovando sesión en segundo plano…"
        : "En la ventana: entra con tu usuario y contraseña de la UCA si te los pide. " +
            "No cierres la ventana; se cerrará sola al terminar.",
    );

    // Entrar a /my/ sin sesión redirige solo al SSO de la UCA. Si el SSO sigue vivo en el
    // perfil persistente, vuelve solo al Moodle; si no, el usuario escribe sus credenciales
    // en la ventana (nunca pasan por este programa).

    // Esperar (tolerante) a que CUALQUIER página aterrice de verdad en el dashboard /my.
    // No cerramos ni extraemos nada hasta confirmar la autenticación real.
    const dashPage = await waitForDashboardPage(context, deadline, onStatus, headless, loginUrl, opts.credentials);
    onStatus("Login detectado. Capturando sesión…");

    const dashboardUrl = dashPage.url();
    const dashboardPath = new URL(dashboardUrl).pathname;
    const siteUrl = deriveSiteUrl(dashboardUrl, new URL(dashboardUrl).origin);

    // Asegurar que la página del dashboard está estable para leer el sesskey.
    try {
      await dashPage.waitForLoadState("domcontentloaded", { timeout: 15_000 });
    } catch {
      /* ya cargada o navegando; los reintentos de abajo lo cubren */
    }

    // Extraer sesskey con reintentos (RequireJS lo inyecta async).
    let sesskey = "";
    for (const delay of [0, 800, 1600, 2500, 4000, 6000]) {
      if (delay) await sleep(delay);
      try {
        sesskey = String((await dashPage.evaluate(SESSKEY_SNIPPET)) ?? "").trim();
      } catch {
        sesskey = "";
      }
      if (sesskey) break;
    }
    if (!sesskey) {
      throw new Error("No se pudo extraer el sesskey del dashboard de Moodle.");
    }

    // Cookie MoodleSession: leer TODAS las cookies del contexto y elegir la autenticada
    // (path "/{semestre}/"), evitando el filtro por path que dejaba fuera la cookie correcta.
    const allCookies = await context.cookies();
    const moodleCookie = pickMoodleCookie(allCookies, dashboardPath, new URL(dashboardUrl).host);
    if (!moodleCookie?.value) {
      throw new Error("No se encontró la cookie MoodleSession tras el login.");
    }

    const session: Session = {
      moodleSession: moodleCookie.value,
      sesskey,
      siteUrl,
      capturedAt: Date.now(),
      ref: crypto.randomUUID(),
    };
    // El semestre REAL es el que dice la URL del dashboard, no el que se pidió: si el aula
    // redirige a otro período (típico al arrancar un ciclo nuevo, cuando el anterior ya no
    // admite login), la sesión se guarda donde de verdad corresponde en vez de quedar archivada
    // bajo una etiqueta falsa que luego devolvería datos del semestre equivocado.
    const landedId = semesterFromUrl(siteUrl);
    const target = landedId && landedId !== requested.id ? contextFor(landedId, "session") : requested;
    if (target.id !== requested.id) {
      onStatus(`El aula redirigió a ${target.id}; la sesión se guarda en ese semestre.`);
    }
    await saveSession(session, target);
    // Un login exitoso es la prueba MÁS fuerte de que ese período existe: se registra como
    // verificado (sin gastar el sondeo de red del descubrimiento) y se marca como usado, para
    // que aparezca en `ucacv semester list` aunque nadie lo diera de alta a mano.
    try {
      upsertSemester(target.id, { verified: true, lastUsedAt: Date.now() });
    } catch {
      /* el registro es conveniencia: nunca debe tumbar un login que ya funcionó */
    }
    onStatus(`Sesión capturada para ${siteUrl}`);
    return session;
  } finally {
    await context.close();
  }
}

/** Comprueba si el host de trabajo es el esperado (defensa mínima). */
export function isExpectedHost(siteUrl: string): boolean {
  try {
    return isCampusHost(new URL(siteUrl).host);
  } catch {
    return false;
  }
}

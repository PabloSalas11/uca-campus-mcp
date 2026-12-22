import { observeIdentity } from "../domain/identity.js";
import { SessionExpiredError } from "./errors.js";
import { loginWithPlaywright, type LoginOptions } from "./login.js";
import { loadIdentity } from "./identity.js";
import { isValid, loadSession, type Session } from "./session.js";

export type AuthMode =
  /** Renueva sin interacción: sólo intento headless. Falla con SessionExpiredError. Ideal para MCP. */
  | "headless-only"
  /** Intenta headless y, si falla, abre navegador visible para que el usuario inicie sesión. */
  | "interactive"
  /** No renueva; falla de inmediato si no hay sesión válida. */
  | "none";

/**
 * Tras una sesión nueva, anota quién es el usuario en ese curso académico (`domain/identity.ts`).
 * Nunca tumba la renovación: si la observación falla, la sesión sigue siendo buena.
 */
async function rememberIdentity(session: Session): Promise<Session> {
  await observeIdentity(session).catch(() => null);
  return session;
}

/**
 * Observa la identidad la primera vez que hace falta. Las instalaciones anteriores a que ucacv
 * la guardara tienen sesión pero no `identity.json`, y sin eso sus eventos no sabrían de qué
 * cuenta salen. Cuesta una petición, una sola vez por curso académico.
 */
async function ensureIdentityKnown(session: Session): Promise<Session> {
  return loadIdentity() ? session : rememberIdentity(session);
}

/**
 * Devuelve una sesión válida, renovándola según el modo:
 *  - "interactive" (por defecto): headless y, si falla, login visible (reusa el perfil
 *    persistente; SSO de la UCA normalmente vivo → sin reescribir credenciales).
 *  - "headless-only": sólo intento headless silencioso; si el SSO expiró, lanza
 *    SessionExpiredError (el llamador pide correr `ucacv login`).
 *  - "none": nunca renueva.
 *
 * Cada intento de renovación se mide (`auth.renew` / `auth.login`): la caducidad del SSO de
 * el SSO es la primera causa de que ucacv "deje de funcionar".
 */
export async function ensureSession(
  opts: { mode?: AuthMode; login?: LoginOptions; force?: boolean } = {},
): Promise<Session> {
  const { mode = "interactive", login, force = false } = opts;
  // `force`: la sesión guardada parece vigente por fecha, pero el servidor ya la ha rechazado.
  const existing = force ? null : await loadSession();
  if (isValid(existing)) return ensureIdentityKnown(existing);

  if (mode === "none") throw new SessionExpiredError();

  // Intento headless silencioso (funciona si el SSO de la UCA sigue vivo).
  try {
    // 60s: el intento headless ahora sigue el enlace OAuth y hace el viaje completo por
    // SSO de la UCA, que puede encadenar varias redirecciones.
    const session = await loginWithPlaywright({ headless: true, timeoutMs: 60_000, ...login });
    return await rememberIdentity(session);
  } catch (err) {
    if (mode === "headless-only") throw new SessionExpiredError();
    // "interactive": abrir navegador visible para que el usuario complete el login.
    const session = await loginWithPlaywright({ headless: false, ...login });
    return await rememberIdentity(session);
  }
}

/**
 * Envuelve una operación que usa la sesión. Si la operación falla por sesión expirada,
 * renueva una vez y reintenta. Esto absorbe la caducidad del token a mitad de uso.
 */
export async function withSession<T>(
  operation: (session: Session) => Promise<T>,
  opts: { mode?: AuthMode; login?: LoginOptions; force?: boolean } = {},
): Promise<T> {
  let session = await ensureSession(opts);
  try {
    return await operation(session);
  } catch (err) {
    if (err instanceof SessionExpiredError) {
      // El servidor ha rechazado la sesión: hay que renovarla aunque por fecha parezca vigente.
      session = await ensureSession({ ...opts, force: true });
      return await operation(session);
    }
    throw err;
  }
}

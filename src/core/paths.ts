import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SemesterId } from "./semester.js";

/**
 * Layout del estado local en disco. Todo se queda en TU equipo: nada de esto se envía a ningún
 * servidor que no sea el propio Campus Virtual de la UCA.
 *
 *   GLOBAL   — lo que identifica a la PERSONA: el perfil del navegador (sesión del SSO de la UCA)
 *              y el registro de cursos académicos.
 *   SCOPED   — lo que describe un CURSO ACADÉMICO: sesión de Moodle, línea base de cambios, caché.
 *
 *   ~/.uca-campus/
 *     profile/                 perfil persistente de Playwright (SSO de la UCA)  [global]
 *     semesters.json           cursos académicos conocidos + cuál está activo    [global]
 *     semesters/
 *       26-27/
 *         session.json         cookie MoodleSession + sesskey + siteUrl
 *         snapshot.json        línea base de `watch`
 *         identity.json        quién eres en este Moodle (id, nombre)
 *         cache/               caché de scraping
 *       25-26/  ...
 *
 * NUNCA subas esta carpeta a ningún sitio: contiene tu sesión del Campus.
 */

export const DATA_DIR = process.env.UCA_DATA_DIR?.trim() || join(homedir(), ".uca-campus");

// --- Estado global (independiente del curso académico) ---

/** Perfil persistente del navegador Playwright: mantiene viva la sesión del SSO de la UCA. */
export const BROWSER_PROFILE_DIR = join(DATA_DIR, "profile");

/** Registro de cursos académicos conocidos y cuál es el activo. */
export const REGISTRY_FILE = join(DATA_DIR, "semesters.json");

// --- Estado por curso académico ---

export interface ScopedPaths {
  /** Directorio raíz del curso académico. */
  dir: string;
  session: string;
  snapshot: string;
  cacheDir: string;
  /** Quién es el usuario EN ESTE Moodle (id de Moodle, nombre). Ver `core/identity.ts`. */
  identity: string;
}

export function semesterDir(id: SemesterId): string {
  return join(DATA_DIR, "semesters", id);
}

export function scopedPaths(id: SemesterId): ScopedPaths {
  const dir = semesterDir(id);
  return {
    dir,
    session: join(dir, "session.json"),
    snapshot: join(dir, "snapshot.json"),
    cacheDir: join(dir, "cache"),
    identity: join(dir, "identity.json"),
  };
}

/** Crea el directorio del curso académico si no existe (idempotente). */
export function ensureSemesterDir(id: SemesterId): string {
  const dir = semesterDir(id);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Sin layout anterior que migrar en esta versión: se conserva la firma porque `core/context.ts`
 * la llama al arrancar.
 */
export function migrateLegacyLayout(_id: SemesterId): string[] {
  return [];
}

/** Ruta de un `session.json` plano antiguo (no existe en esta versión). */
export const LEGACY_SESSION_FILE = join(DATA_DIR, "session.json");

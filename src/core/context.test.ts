import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";

/**
 * Pruebas de la resolución de contexto. Tocan disco (un
 * directorio temporal) pero nunca la red.
 *
 * `DATA_DIR` se fija al CARGAR el módulo y en ESM no hay forma limpia de recargar el grafo entero
 * —reimportar con `?v=N` sólo invalida el módulo pedido, no sus dependencias—, así que el
 * directorio temporal se prepara ANTES del primer import y los casos controlan el estado del
 * registro entre sí en vez de fingir que arrancan de cero.
 */

const ROOT = mkdtempSync(join(tmpdir(), "ucacv-test-"));
process.env.UCA_DATA_DIR = ROOT;
delete process.env.UCA_SEMESTER;

const { contextFor, resolveSemesterId } = await import("./context.js");
const { clearActiveSemester, setActiveSemester } = await import("./registry.js");

const { loadSession } = await import("./session.js");

beforeEach(() => {
  clearActiveSemester();
  delete process.env.UCA_SEMESTER;
});

after(() => rmSync(ROOT, { recursive: true, force: true }));

test("un override explícito gana a todo lo demás", () => {
  setActiveSemester("26-27");
  process.env.UCA_SEMESTER = "24-25";

  const { id, source } = resolveSemesterId("2023-24");
  assert.equal(id, "23-24");
  assert.equal(source, "override");
});

test("sin override, el entorno gana al activo guardado", () => {
  setActiveSemester("26-27");
  process.env.UCA_SEMESTER = "24-25";

  const { id, source } = resolveSemesterId();
  assert.equal(id, "24-25");
  assert.equal(source, "env");
});

test("sin override ni entorno, manda el semestre activo del registro", () => {
  setActiveSemester("26-27");

  const { id, source } = resolveSemesterId();
  assert.equal(id, "26-27");
  assert.equal(source, "registry");
});

test("sin nada configurado, se deduce de la fecha", () => {
  const { id, source } = resolveSemesterId();
  assert.equal(source, "inferred");
  assert.match(id, /^\d{2}-\d{2}$/);
});

test("un override ilegible no secuestra la resolución: se cae al siguiente nivel", () => {
  setActiveSemester("26-27");
  // Una tool MCP puede recibir `semester: "el ciclo pasado"` de un modelo. Eso no debe
  // convertirse en un directorio con ese nombre ni reventar: simplemente no cuenta como override.
  const { id, source } = resolveSemesterId("el ciclo pasado");
  assert.equal(id, "26-27");
  assert.equal(source, "registry");
});

test("cada semestre tiene su propio directorio de estado", () => {
  const a = contextFor("27-28");
  const b = contextFor("26-27");

  assert.notEqual(a.paths.session, b.paths.session);
  assert.ok(a.paths.session.startsWith(join(ROOT, "semesters", "27-28")));
  assert.ok(b.paths.cacheDir.startsWith(join(ROOT, "semesters", "26-27")));
});

test("la sesión guardada decide el semestre cuando no hay nada configurado", () => {
  const ctx = contextFor("25-26");
  mkdirSync(ctx.paths.dir, { recursive: true });
  writeFileSync(ctx.paths.session, JSON.stringify({ siteUrl: ctx.siteUrl }));
  setActiveSemester("25-26");

  // Con el activo apuntando ahí, la resolución lo confirma contra el disco.
  assert.equal(resolveSemesterId().id, "25-26");
  rmSync(ctx.paths.dir, { recursive: true, force: true });
});

test("una sesión colocada en el semestre equivocado no se acepta", async () => {
  const ctx = contextFor("27-28");
  mkdirSync(ctx.paths.dir, { recursive: true });
  // Sesión de 2025B archivada bajo 2026A (copia manual, restore de backup): usarla devolvería
  // datos del período ajeno sin ningún aviso, así que se descarta.
  writeFileSync(
    ctx.paths.session,
    JSON.stringify({
      moodleSession: "abc",
      sesskey: "xyz",
      siteUrl: "https://av03-25-26.uca.es/moodle",
      capturedAt: Date.now(),
    }),
  );

  assert.equal(await loadSession(ctx), null);

  // La misma sesión bajo su propio semestre sí se lee.
  const right = contextFor("25-26");
  mkdirSync(right.paths.dir, { recursive: true });
  writeFileSync(
    right.paths.session,
    JSON.stringify({
      moodleSession: "abc",
      sesskey: "xyz",
      siteUrl: "https://av03-25-26.uca.es/moodle",
      capturedAt: Date.now(),
    }),
  );
  const loaded = await loadSession(right);
  assert.equal(loaded?.moodleSession, "abc");
});

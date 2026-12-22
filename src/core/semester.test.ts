import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  compareSemesters,
  formatSemesterLabel,
  inferSemesterFromDate,
  latestSemester,
  nextSemester,
  normalizeSemester,
  prevSemester,
  semesterFromUrl,
  semesterRange,
  sortSemesters,
} from "./semester.js";

/**
 * El curso académico es puro, así que se prueba entero sin red ni disco: que todas las formas de
 * escribir un curso colapsen al MISMO id (si no, dos directorios de datos representarían el mismo
 * curso), que el orden cronológico sea correcto, y que lo que dice la URL del servidor mande.
 */

test("normaliza todas las formas en que se escribe un mismo curso", () => {
  for (const raw of ["26-27", "2026-27", "2026/2027", "2026-2027", "26/27", "2026", " 26 - 27 "]) {
    assert.equal(normalizeSemester(raw), "26-27", `falló con "${raw}"`);
  }
});

test("rechaza lo que no es un curso académico", () => {
  for (const raw of ["", "26-28", "2026A", "abc", "1999-2000", "27-26", null, undefined]) {
    assert.equal(normalizeSemester(raw as string), null, `aceptó "${raw}"`);
  }
});

test("ordena cronológicamente", () => {
  const shuffled = ["26-27", "24-25", "25-26"];
  assert.deepEqual(sortSemesters(shuffled), ["24-25", "25-26", "26-27"]);
  assert.ok(compareSemesters("25-26", "26-27") < 0);
  assert.equal(latestSemester(shuffled), "26-27");
});

test("siguiente, anterior y rangos", () => {
  assert.equal(nextSemester("26-27"), "27-28");
  assert.equal(prevSemester("26-27"), "25-26");
  assert.deepEqual(semesterRange("24-25", "26-27"), ["24-25", "25-26", "26-27"]);
  assert.deepEqual(semesterRange("26-27", "24-25"), ["24-25", "25-26", "26-27"]);
  assert.deepEqual(semesterRange("basura", "26-27"), []);
});

test("infiere el curso según el calendario de la UCA (septiembre a agosto)", () => {
  assert.equal(inferSemesterFromDate(new Date("2026-09-01T12:00:00")), "26-27");
  assert.equal(inferSemesterFromDate(new Date("2026-12-22T12:00:00")), "26-27");
  assert.equal(inferSemesterFromDate(new Date("2027-02-10T12:00:00")), "26-27");
  assert.equal(inferSemesterFromDate(new Date("2026-08-31T12:00:00")), "25-26");
});

test("extrae el curso de una URL del Campus (la fuente que manda)", () => {
  assert.equal(semesterFromUrl("https://av03-26-27.uca.es/moodle/my/"), "26-27");
  assert.equal(semesterFromUrl("https://av03-25-26.uca.es/moodle/course/view.php?id=1"), "25-26");
  assert.equal(semesterFromUrl("https://av01-26-27.uca.es/moodle"), "26-27");
  assert.equal(semesterFromUrl("https://campusvirtual.uca.es/intranet/dashboard"), null);
  assert.equal(semesterFromUrl("https://av03-26-27.uca.es.evil.com/moodle"), null);
});

test("etiqueta legible", () => {
  assert.equal(formatSemesterLabel("26-27"), "2026-27");
});

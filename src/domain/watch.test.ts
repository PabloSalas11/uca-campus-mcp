import { test } from "node:test";
import assert from "node:assert/strict";
import { diffSnapshots, mergeSnapshots, type Snapshot } from "./watch.js";

const task = (dueDate: number | null) => ({ name: "P4", courseName: "IA", dueDate, submission: "new", hidden: false });
const grade = (g: string | null) => ({ courseName: "SSI", item: "Tarea 1.1", grade: g });

test("un barrido incompleto no genera avisos falsos", () => {
  const t0: Snapshot = { takenAt: 1000, tasks: { a: task(500) }, grades: { g: grade("7,86") } };
  // Barrido 2: la fecha llega vacía y la nota del curso no llega.
  const s1 = mergeSnapshots(t0, { takenAt: 2000, tasks: { a: task(null) }, grades: {} });
  assert.equal(diffSnapshots(t0, s1).hasChanges, false);
  // Barrido 3: todo vuelve.
  const s2 = mergeSnapshots(s1, { takenAt: 3000, tasks: { a: task(500) }, grades: { g: grade("7,86") } });
  assert.equal(diffSnapshots(s1, s2).hasChanges, false);
});

test("los cambios reales sí se avisan", () => {
  const t0: Snapshot = { takenAt: 1000, tasks: { a: task(500) }, grades: { g: grade(null) } };
  const s1 = mergeSnapshots(t0, { takenAt: 2000, tasks: { a: task(900), b: task(100) }, grades: { g: grade("5,00") } });
  const d = diffSnapshots(t0, s1);
  assert.equal(d.dueDateChanges.length, 1);
  assert.equal(d.newTasks.length, 1);
  assert.equal(d.newGrades.length, 1);
});

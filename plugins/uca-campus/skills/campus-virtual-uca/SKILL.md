---
name: campus-virtual-uca
description: >-
  Consulta el Campus Virtual (Moodle) de la Universidad de Cádiz del usuario: tareas
  pendientes, tareas OCULTAS que no salen en el calendario, cursos, notas, materiales y
  participantes. Úsala SIEMPRE que el usuario mencione el Campus Virtual, la UCA, Moodle, sus
  asignaturas, entregas, prácticas, notas o materiales de clase ("¿qué tengo que entregar?",
  "¿me han puesto la nota de…?", "descarga los apuntes de…"), aunque no nombre el Campus.
---

# Campus Virtual UCA (Moodle)

Esta skill conecta con el Campus Virtual del usuario a través del servidor MCP `uca-campus`
(herramientas `uca_*`) o del CLI `ucacv`.

## Regla de oro: busca también las tareas ocultas

La "línea de tiempo" de Moodle sólo enseña tareas futuras y sin entregar. Una tarea sin fecha de
calendario, o ya vencida, desaparece de esa vista. Cuando el usuario pregunte qué tiene
pendiente, usa el barrido completo: `uca_list_tasks` con `scope: "all"` (o `ucacv tasks --all`).
Prioriza lo que está SIN ENTREGAR y señala las tareas `hidden: true` y las vencidas.

## Flujo recomendado

1. `uca_session_status`. Si no hay sesión, el MCP intenta renovarla en segundo plano. Si no
   puede, llama a `uca_login`: abre Chrome en el ordenador del usuario con el inicio de sesión de
   la UCA y él escribe su usuario y contraseña (o, desde una terminal, `ucacv login`). Nunca le
   pidas la contraseña en el chat.
2. Trae las tareas con barrido completo y empieza por lo urgente ("Tienes N entregas pendientes,
   la más próxima vence el…").
3. Ofrece el siguiente paso: ver el detalle de la tarea (`uca_get_assignment_detail`), el
   contenido del curso (`uca_get_course_contents`) o descargar materiales
   (`uca_list_course_materials`, `uca_download_file`, `uca_read_resource`, `uca_study_course`).

## Cursos académicos: cada uno es un Moodle distinto

La UCA monta un Moodle por curso académico (`av03-25-26.uca.es`, `av03-26-27.uca.es`…), cada uno
con sus asignaturas, tareas y notas. Todas las herramientas aceptan un argumento opcional
`semester` con el curso académico (`"26-27"`, `"25-26"`). Si se omite, usan el curso activo.

Un alumno puede tener asignaturas vivas en dos cursos a la vez (por ejemplo, una asignatura
pendiente del curso anterior). Si el usuario pregunta por "todo lo pendiente", consulta los
cursos que tengan sesión en `uca_semester_list` y junta los resultados.

- `uca_semester_list`: qué cursos académicos hay y cuáles tienen sesión.
- `uca_semester_use`: cambia el curso activo de forma persistente. Para una consulta puntual,
  pasa `semester` y no cambies el activo.
- `uca_semester_discover`: comprueba qué cursos académicos existen en el servidor.

## Privacidad

Todo se ejecuta en el equipo del usuario: la sesión se guarda en `~/.uca-campus/` y sólo se
envía al propio Campus Virtual. Los datos de otras personas (participantes, perfiles) úsalos
sólo para lo que el usuario necesite en ese momento, como escribir a un profesor.

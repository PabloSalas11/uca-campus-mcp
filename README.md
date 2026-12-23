# uca-campus-mcp

Conecta tu **Campus Virtual de la Universidad de Cádiz** (Moodle) con agentes de IA como Claude.
Pregúntale "¿qué tengo que entregar esta semana?", "¿me han puesto ya la nota de la práctica 3?"
o "descárgame los apuntes nuevos de Sistemas Distribuidos" y lo consulta directamente en tu
Campus.

Incluye dos cosas:

- **Un servidor MCP** (`uca-campus-mcp`) para Claude Desktop, Claude Code u otros agentes.
- **Un CLI** (`ucacv`) para usarlo desde la terminal.

> Proyecto no oficial, sin relación con la Universidad de Cádiz. Usa tu propia cuenta y sólo
> accede a lo que tú ya puedes ver en el Campus.

## Qué puede hacer

| Herramienta | Para qué |
|---|---|
| `uca_list_tasks` | Tareas pendientes, **también las ocultas** que no salen en la línea de tiempo |
| `uca_list_courses` | Tus asignaturas |
| `uca_get_course_contents` / `uca_get_course_tasks` | Temas, actividades y tareas de una asignatura |
| `uca_get_assignment_detail` | Enunciado, fechas y estado de entrega de una tarea |
| `uca_get_grades` | Calificaciones |
| `uca_list_course_materials` / `uca_download_file` / `uca_read_resource` | Materiales: listarlos, descargarlos o leerlos como texto |
| `uca_study_course` / `uca_pull_course_files` | Preparar o descargar todo el material de una asignatura |
| `uca_pdf_to_markdown` | Pasar un PDF a Markdown |
| `uca_check_changes` | Novedades desde la última vez (tareas o notas nuevas) |
| `uca_list_participants` / `uca_get_course_teachers` | Participantes y profesorado de una asignatura |
| `uca_semester_*` | Cambiar de curso académico (cada curso es un Moodle distinto) |
| `uca_mail_list` / `uca_mail_read` | Correo interno del Campus: bandeja de entrada y lectura (sin marcar como leído) |
| `uca_my_grades_in_pdf` | Busca solo tu fila en un PDF de notas y te dice tus puntuaciones |
| `uca_login` | Abrir el inicio de sesión de la UCA en Chrome (tú escribes la contraseña) |

## Cómo funciona

El Campus Virtual de la UCA tiene un Moodle por curso académico:
`https://av03-25-26.uca.es/moodle`, `https://av03-26-27.uca.es/moodle`…

1. `ucacv login` abre una ventana del navegador con el **inicio de sesión de la UCA** (SSO). Tú
   escribes tu usuario y contraseña ahí: **el programa nunca los ve ni los guarda**.
2. Al volver al Moodle, guarda la cookie de sesión en tu equipo (`~/.uca-campus/`).
3. A partir de ahí hace las mismas peticiones que hace la web del Campus cuando la usas en el
   navegador. Si la sesión caduca, la renueva sola en segundo plano mientras el SSO siga activo.

No usa ningún servidor intermedio: todo se queda entre tu ordenador y el Campus.

## Instalación rápida (Claude Desktop)

1. Descarga `uca-campus-mcp.mcpb` de la [última versión](https://github.com/PabloSalas11/uca-campus-mcp/releases/latest).
2. Ábrelo con doble clic (o arrástralo a Claude Desktop) y pulsa **Instalar**.
3. Pídele a Claude: *"inicia sesión en el Campus Virtual"*. Se abrirá Chrome con el login de la UCA;
   entra con tu usuario y listo.

Necesitas tener Google Chrome (o Edge) instalado.

## Instalación desde el código (CLI + MCP)

Necesitas [Node.js](https://nodejs.org) 20 o superior y Google Chrome (o Edge).

```bash
git clone https://github.com/PabloSalas11/uca-campus-mcp.git
cd uca-campus-mcp
npm install
npm run build
npm link              # deja disponible el comando `ucacv`
ucacv login           # inicia sesión con tu usuario de la UCA
ucacv setup           # registra el MCP en Claude Code (y en Claude Desktop, si lo encuentra)
```

Reinicia Claude Desktop y ya puedes preguntarle por tu Campus.

> **Windows:** si PowerShell dice que "la ejecución de scripts está deshabilitada", ejecuta una
> vez `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`, o usa `npm.cmd` y `ucacv.cmd` en
> lugar de `npm` y `ucacv`.

### Configuración manual en Claude Desktop

Si prefieres hacerlo a mano, añade esto a `claude_desktop_config.json`
(en Windows: `%APPDATA%\Claude\claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "uca-campus": {
      "command": "node",
      "args": ["C:\\ruta\\a\\uca-campus-mcp\\dist\\mcp\\server.js"]
    }
  }
}
```

## Uso desde la terminal

```bash
ucacv status            # estado de la sesión
ucacv tasks --all       # tareas pendientes, incluidas las ocultas
ucacv courses           # tus asignaturas
ucacv grades            # notas
ucacv semester list     # cursos académicos
ucacv semester use 25-26
ucacv login --terminal  # en un servidor sin pantalla: pide usuario y contraseña aquí
```

En un equipo sin pantalla (por ejemplo, un servidor por SSH), `ucacv login` detecta que no hay
ventana posible y pide el usuario y la contraseña en la terminal. Se usan sólo para ese inicio de
sesión: no se guardan en ningún sitio.

## En un servidor (siempre encendido)

Para tener la sesión siempre lista, `ucacv keepalive` hace una petición ligera al Moodle y, si la
sesión caducó, la renueva en segundo plano mientras el SSO de la UCA siga activo. En
`deploy/systemd/` hay un temporizador de systemd que lo ejecuta cada 10 minutos:

```bash
mkdir -p ~/.config/systemd/user
cp deploy/systemd/ucacv-keepalive.* ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now ucacv-keepalive.timer
sudo loginctl enable-linger "$USER"   # que funcione aunque no tengas sesión SSH abierta
```

### Avisos por Telegram

`ucacv notify` revisa el Campus y te escribe por Telegram **sólo cuando hay algo**: tareas nuevas
(también ocultas), notas publicadas o cambiadas, fechas cambiadas y entregas sin entregar que vencen
en 48 h, 24 h y 3 h. Si la sesión caduca y no puede renovarse, también te avisa.

También vigila el **correo interno del Campus** (el "Correo del curso" de cada asignatura): cada
correo nuevo se clasifica según si te afecta (exámenes, notas, entregas, cambios de fecha o de aula…)
y se resume. Si en el equipo está **Claude Code** con tu sesión iniciada, lo hace Claude (con tu
suscripción, sin herramientas); si no, una regla por palabras clave. Los correos se dejan como no
leídos. También manda las **notificaciones del Campus** (lo mismo que te llega al correo "vía CV UCA"):
los avisos de foros importantes, resumidos, y el resto en una lista corta. Para verlas a mano:
`ucacv avisos` (y `ucacv avisos --enviar 1` para mandar el último a Telegram como prueba). Cada
aviso lleva el enlace al Campus, los enlaces del mensaje y sus archivos adjuntos. Las asignaturas
salen por sus siglas (SSI, PCTR…); para cambiar alguna, `UCA_COURSE_ALIASES="Nombre=SIGLAS"`.
Se desactivan con `UCA_NOTIFY_NOTICES=off`.

**IA local con Ollama.** Clasificar correos y avisos y resumir tu fila de notas lo hace primero un
modelo en tu propio equipo con [Ollama](https://ollama.com) (por defecto `qwen3:4b`; con una
gráfica de 6 GB va sobrado) y, si no responde o contesta mal, Claude Code (`claude -p`). Variables:
`UCA_AI=auto|ollama|claude|off`, `UCA_OLLAMA_MODEL` y `UCA_OLLAMA_URL`.

Si un correo trae un **PDF de calificaciones**, busca tu fila (por tu nombre del Campus o por tu
identificador) y te manda sólo tus puntuaciones; las filas del resto de la clase no salen del
servidor. Para buscar también por DNI o identificador del Campus (incluido el DNI enmascarado tipo
`***4567**`), crea `~/.config/uca-campus/me.env` con `UCA_ID=u12345678` y `chmod 600`.

Opciones: `UCA_NOTIFY_MAIL=off` (no vigilar el correo), `UCA_MAIL_AI=off` (sólo palabras
clave), `UCA_MAIL_ONLY_IMPORTANT=1` (no listar los correos sin importancia).

1. Crea un bot hablando con **@BotFather** en Telegram (`/newbot`) y copia el token.
2. Escríbele `/start` a tu bot.
3. En el servidor:

```bash
printf 'UCA_TELEGRAM_TOKEN=%s\n' 'TU_TOKEN' > ~/.config/uca-campus/telegram.env
chmod 600 ~/.config/uca-campus/telegram.env
set -a; . ~/.config/uca-campus/telegram.env; set +a
ucacv notify --chat-id          # copia la línea UCA_TELEGRAM_CHAT_ID=… al archivo
ucacv notify --test
cp deploy/systemd/ucacv-notify.* ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now ucacv-notify.timer
```

El bot sólo envía mensajes a tu chat: no lee ni responde a nadie.

### Como conector remoto (claude.ai web y móvil)

Con `UCA_HTTP_PORT` y `UCA_HTTP_TOKEN`, `uca-campus-mcp` sirve el MCP por HTTP en
`127.0.0.1:<puerto>/mcp/<token>`, listo para publicarlo con Tailscale Funnel y añadirlo en claude.ai
como conector personalizado.

```bash
mkdir -p ~/.config/uca-campus
printf 'UCA_HTTP_PORT=8799\nUCA_HTTP_TOKEN=%s\n' "$(openssl rand -hex 32)" > ~/.config/uca-campus/http.env
chmod 600 ~/.config/uca-campus/http.env
cp deploy/systemd/uca-campus-http.service ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now uca-campus-http
sudo tailscale funnel --bg 8799
```

La URL del conector es `https://<tu-equipo>.<tu-tailnet>.ts.net/mcp/<token>`. **Quien tenga esa URL
puede leer tu Campus Virtual: trátala como una contraseña** y, si se filtra, genera otro token y
reinicia el servicio.

## Empaquetar la extensión

```bash
npm run build:mcpb    # deja release/uca-campus-mcp.mcpb
```

## Variables de entorno

| Variable | Para qué | Por defecto |
|---|---|---|
| `UCA_SEMESTER` | Fijar el curso académico (`26-27`) | el activo o el de la fecha |
| `UCA_MOODLE_PREFIX` | Prefijo del Moodle de tu centro (mira la URL de "Acceder al curso") | `av03` |
| `UCA_DATA_DIR` | Dónde guardar la sesión | `~/.uca-campus` |
| `UCA_BROWSER_CHANNEL` | Navegador para el login: `chrome`, `msedge` o `chromium` | `chrome` |

## Privacidad y seguridad

- Tu contraseña sólo la escribes en la página oficial del SSO de la UCA.
- La sesión se guarda en `~/.uca-campus/`. **No la compartas ni la subas a ningún sitio.**
- Sin telemetría: el programa no envía datos a ningún servidor que no sea el Campus Virtual.
- Las peticiones sólo pueden ir a los Moodle del Campus (`*.uca.es`), nunca a otra web.

## Créditos

Basado en [DUTIC-MCP](https://github.com/JOSETRA44/dutic-mcp) de **JOSETRA44**, creado para el
aula virtual de la UNSA (Perú). Esta versión lo adapta al Campus Virtual de la UCA: login por el
SSO de la UCA, un Moodle por curso académico, y sin telemetría ni las partes propias de la UNSA
(SISACAD, biblioteca, encuestas).

Licencia MIT.

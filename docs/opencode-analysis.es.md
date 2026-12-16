# Cómo integra opencode Claude, y cómo lo replica este plugin

Fecha de la revisión: 3 de noviembre de 2026.
Repositorio: `anomalyco/opencode`, commit `ff90ed91607cabf420a369e9009539c1aa0932af`.

## 1. La idea en una frase

opencode no "conecta Claude" a través de la API con las credenciales de tu plan.
Añade un proveedor, `claude-agent`, que **ejecuta el programa `claude` que tú ya
tienes instalado y firmado**, usando el **SDK oficial Claude Agent** de Anthropic.
La autenticación, la petición HTTP y el cliente siguen siendo los de Claude Code;
opencode solo aporta la interfaz, las herramientas y el historial.

Esto está escrito por ellos en `specs/v2/claude-agent-provider.md`:

> "opencode runs the user's installed `claude` program through Anthropic's Claude
> Agent SDK."
>
> "It only uses the public SDK. It never sits between Claude Code and Anthropic
> or changes Claude Code's requests."
>
> "opencode never reads Claude Code's saved login. Users sign in with `claude` in
> their terminal. `/connect` only records that they chose this login method."

## 2. Las piezas, archivo por archivo

| Archivo (en `packages/core/src/plugin/provider/claude-agent/`) | Qué hace |
| --- | --- |
| `index.ts` | Registra el plugin. Se salta entornos donde no se pueden lanzar procesos locales (hosted, remotos). |
| `provider.ts` | Declara el proveedor `claude-agent`, su catálogo de modelos y sus precios. |
| `claude/probe.ts` | Arranca `claude` sin enviar prompt, lee versión, cuenta y modelos; mide ventanas de contexto. |
| `claude/query-options.ts` | Construye las `Options` del SDK: aislamiento, tools, hooks, system prompt, modelo, esfuerzo. |
| `claude/session.ts` | Un proceso `claude` vivo, con entrada streaming y lectura por turnos. |
| `claude/sessions.ts` | Un proceso por sesión, con reanudación, espera de herramientas, fork y parada por inactividad. |
| `claude/io.ts` | Todo lo que toca el exterior (buscar el binario, entorno, sesiones en disco, fork). |
| `tools/server.ts` | Servidor MCP en proceso que expone las herramientas de opencode a Claude. |
| `tools/pending.ts` | Empareja cada `tool_use` con su resultado, aunque lleguen en cualquier orden. |
| `tools/hooks.ts` | Hook `PreToolUse` para obtener el id de la llamada; `PostToolUse` para devolver imágenes/PDF. |
| `language-model/convert-*.ts` | Traduce mensajes y stream de Claude al vocabulario de opencode. |
| `sync/*.ts` | Huellas del historial, checkpoints, decisión de continuar/reanudar/ramificar. |
| `instructions.ts` | Mete el rol del agente y las instrucciones de opencode en el prompt de Claude. |
| `integration.ts` | El método de login es "externo": solo registra que el usuario eligió Claude Code. |

## 3. Decisiones concretas que importan

### 3.1 Login

- Busca `claude` en `PATH`, o usa `OPENCODE_CLAUDE_PATH`.
- No lee `~/.claude/.credentials.json`, no abre un flujo OAuth, no pide tokens.
- Cualquier login vale: suscripción, API key, Bedrock, Vertex, cuenta cloud o
  gateway de empresa.
- El usuario inicia sesión con `claude auth login` en su terminal.

### 3.2 Qué ve Claude

- Usa el prompt de sistema de Claude Code (`preset: "claude_code"`), más una nota
  corta de que corre dentro de opencode, más el rol del agente y las
  instrucciones de opencode (AGENTS.md, skills, MCP, referencias).
- Excluye la fecha y el entorno de opencode porque Claude Code ya los escribe.
- Las herramientas nativas de Claude Code están apagadas (`tools: []`).
- Las herramientas de opencode llegan como un servidor MCP (`mcp__opencode__*`).
- Cuando Claude llama a una, opencode la ejecuta como cualquier otra, con su
  sistema de permisos, y le devuelve el resultado al proceso que quedó esperando.
- Si Claude llama a una herramienta que no se le ofreció, Claude Code responde
  con su propio error y el plugin ignora la llamada. Nunca cae a las herramientas
  de Claude Code.
- Si cambia la lista de herramientas, el proceso se reinicia: el SDK no permite
  cambiarlas en caliente.

### 3.3 Aislamiento

Apagan, en cada arranque:

- settings de usuario/proyecto/local (`settingSources: []`), hooks de settings,
  `CLAUDE.md`, MCP propios, skills;
- herramientas nativas;
- auto-compact, auto-memory, away summaries, tool search, advisor,
  non-streaming fallback, refusal fallback.

Y limpian tres variables del shell: `CLAUDE_CODE_SIMPLE` (saltaría el login),
`CLAUDE_CODE_EFFORT_LEVEL` (pisaría el esfuerzo elegido) y `MCP_TOOL_TIMEOUT`
(limitaría las herramientas de opencode).

### 3.4 Configuración

| opencode | Claude Code |
| --- | --- |
| `settings.baseURL` | `ANTHROPIC_BASE_URL` |
| `settings.apiKey` | `ANTHROPIC_API_KEY` |
| `settings.authToken` | `ANTHROPIC_AUTH_TOKEN` |
| `settings.headerTimeout` | `API_TIMEOUT_MS` |
| `settings.chunkTimeout` | `CLAUDE_STREAM_IDLE_TIMEOUT_MS` |
| `headers` | `ANTHROPIC_CUSTOM_HEADERS` |
| `body` | `CLAUDE_CODE_EXTRA_BODY` |
| `effort` | opción del SDK |
| `max output tokens` | `CLAUDE_CODE_MAX_OUTPUT_TOKENS` |

La config del modelo pisa la del proveedor. Todo se pasa al arrancar; cambiar
cualquiera de estos valores reinicia el proceso.

### 3.5 Historial

- El historial de opencode manda. Las respuestas de Claude se guardan como
  cualquier otro mensaje.
- Claude no puede cargar historial que no escribió: al cambiar a Claude se le
  envía lo que no ha visto como un mensaje de usuario envuelto en
  `<conversation-checkpoint>`.
- Al volver a Claude, solo se le envía lo que le falta.
- Tras editar o deshacer, se copia la transcripción de Claude hasta el último
  punto común (`forkSession`) y se continúa desde ahí.
- Tras una respuesta interrumpida, Claude conserva su respuesta parcial y el
  siguiente mensaje continúa la misma sesión.

### 3.6 Procesos

- Un proceso `claude` por sesión, vivo hasta 5 minutos de inactividad.
- Mientras corre una herramienta, el proceso no es "idle": subagentes, permisos y
  preguntas pueden tardar más de 5 minutos.
- Se reinicia si cambian system prompt, herramientas, conexión o límite de
  salida.
- Claude Code reintenta sus propios fallos, así que opencode no reintenta.
- El uso se contabiliza quedándose con el máximo reportado por mensaje y usando
  la última entrada como tamaño de contexto.

## 4. Por qué esto es defendible ante las normas de Anthropic

La página vigente es
[Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance.md).
Dice, literalmente:

> "OAuth authentication is intended exclusively for purchasers of Claude Free,
> Pro, Max, Ultra, Team, and Enterprise subscription plans and is designed to
> support ordinary use of Claude Code and other native Anthropic applications."

> "Developers building products or services that interact with Claude's
> capabilities, including those using the Agent SDK, should use API key
> authentication… Anthropic does not permit third-party developers to offer
> Claude.ai login into their own applications, or to route requests through
> Free, Pro, Max, or Ultra plan credentials on behalf of their users. Moreover,
> developers may not collect, store, or intermediate Claude.ai credentials or
> session tokens — sign-in to a Claude account must complete through Anthropic's
> own flow."

Y, en la sección sobre ofrecer Claude Code dentro de un producto:

> "The Claude Code binary must not be modified. Claude Code must be installed and
> run as published by Anthropic, and customers may not remove, disable, or
> restrict any authentication method built into it."

> "Nor does it prevent an end user from signing in to the unmodified Claude Code
> binary with their own Claude subscription, including where a platform hosts
> Claude Code…"

El diseño de opencode (y el de este plugin) encaja en la excepción, no en la
prohibición:

1. **No ofrece login de Claude.ai.** No hay pantalla de usuario/contraseña, ni
   OAuth, ni recepción de tokens. El login ocurre en `claude`, el cliente de
   Anthropic.
2. **No recoge, guarda ni intermedia credenciales.** El plugin no abre el fichero
   de credenciales ni ve el token.
3. **No enruta peticiones a Anthropic por cuenta de nadie.** Cada petición a
   Anthropic la hace el binario `claude` del usuario, en su máquina, con su
   propia cuenta. El endpoint local de loopback del plugin solo permite que el
   middleware local de Harness inspeccione o reescriba la petición del
   proveedor antes de que la reciba Claude; no maneja credenciales ni reenvía
   tráfico a Anthropic a través de un servicio compartido.
4. **No modifica el binario.** Solo le pasa opciones y variables documentadas.
5. **No desactiva métodos de autenticación.** Al contrario: borra
   `CLAUDE_CODE_SIMPLE`, que precisamente saltaría el login.
6. **Cada usuario se autentica con lo suyo.** Si el plugin se distribuye, cada
   persona usa su propio `claude auth login`; no hay una credencial compartida.

Matiz importante: la guía del SDK dice que quien construye un **producto** sobre
el Agent SDK use API key. Eso apunta a servicios que ofrecen Claude a sus
usuarios. Un plugin local que ejecuta el Claude Code del propio usuario, con su
propio login, es el caso que la propia página legal permite expresamente. Si
mañana este plugin se convierte en un servicio alojado que pone Claude a
disposición de terceros, la ruta correcta pasa a ser API key (o un acuerdo
comercial con Anthropic), no la suscripción del usuario.

Marca: las guías del SDK permiten "Claude Agent" y prohíben "Claude Code" como
nombre de producto. Este plugin se llama **Claude Native** y no usa el nombre ni
el logo de Claude Code.

## 5. Qué replica este plugin, y qué no

Replicado:

- proveedor `claude-native`, nombre "Claude Native";
- binario del usuario, sin leer credenciales;
- SDK oficial como única vía;
- tools de DSH por MCP, con las nativas apagadas;
- emparejamiento por id, con hook `PreToolUse` y entrega desacoplada;
- aislamiento de settings, memoria, skills, compactación, fallbacks y tool search;
- mismas variables de conexión y mismas limpiezas;
- proceso por sesión, reanudación, checkpoints, espera de herramientas, parada por
  inactividad;
- medición de uso con máximos por mensaje y última entrada como contexto;
- catálogo de modelos y esfuerzos descubierto desde Claude.

No replicado (documentado en el README):

- `forkSession` en ediciones: se reinicia la sesión y se manda el checkpoint
  completo;
- llamadas auxiliares (título, compactación) en proceso efímero en vez de copia
  con prefijo cacheado;
- `cwd` por sesión: DSH no lo pasa en `GenerateOptions`; se configura globalmente;
- PDFs como documento nativo: DSH entrega los ficheros como texto con su ruta.

## 6. Verificación realizada

Con Claude Code 2.1.317 y una cuenta con suscripción:

- El SDK arranca, ve la cuenta y lista modelos (`opus`, `sonnet`, `haiku`,
  `claude-opus-5-5`, …).
- `dsh --profile claude-headless` con `provider: claude-native` responde "hola".
- Una tarea que usa `bash` produce `tool_call` → `tool_result` → segunda llamada
  → respuesta final "tool-ok".
- Dos procesos DSH distintos sobre la misma sesión reanudan la transcripción de
  Claude: la segunda respuesta recuerda el dato y muestra `cacheReadTokens`
  alto, señal de que no se reenvió el historial.

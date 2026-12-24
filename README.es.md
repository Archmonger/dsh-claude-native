# Claude Native para DeepSeek Harness

Proveedor `claude-native` para [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) basado en el mismo diseño que **opencode** publicó en su proveedor `claude-agent`: ejecuta el binario `claude` que el usuario ya tiene instalado y firmado, a través del **SDK oficial Claude Agent** de Anthropic. La autenticación, el cliente y la petición siguen siendo los de Claude Code; el plugin aporta la interfaz, las herramientas y el historial de DSH.

En régimen estable consigue **más del 90 % de aciertos de caché de prompt** (96–100 % por ronda de herramienta en nuestras mediciones con Claude Code 2.1.317). Ver [Caché de prompt](#caché-de-prompt).

> No está afiliado, respaldado ni patrocinado por Anthropic, opencode ni DeepSeek. "Claude" y "Claude Agent" se usan de forma descriptiva según las guías de marca de Anthropic; el nombre del producto es Claude Native, no Claude Code.

> Este proyecto autoriza a [DSH Plugin](https://dsh-plugin.org/) a incluir este repositorio y mostrar su información en el sitio.

## Por qué este diseño

La idea corta: **no convertirse en un cliente tercero de credenciales de suscripción.** Deja que el binario no modificado de Claude Code haga la petición.

- El plugin **no lee** `~/.claude/.credentials.json`, no ejecuta ningún flujo OAuth y no tiene pantalla de login.
- Cada petición al modelo la hace el programa `claude` que el usuario instaló y con el que inició sesión, en su máquina y con su cuenta.
- No recoge, guarda, intermedia ni reenvía credenciales: solo pasa opciones y variables documentadas del SDK.
- No modifica el binario ni desactiva métodos de autenticación. Al contrario, limpia `CLAUDE_CODE_SIMPLE`, que saltaría el login.
- La marca sigue las [guías del SDK](https://code.claude.com/docs/en/agent-sdk/overview.md#branding-guidelines): "Claude Agent" está permitido; "Claude Code" como nombre de producto, no.

La página vigente [Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance.md) dice que los tokens OAuth son para "ordinary use of Claude Code and other native Anthropic applications", y que un tercero no puede "offer Claude.ai login into their own applications, or route requests through Free, Pro, Max, or Ultra plan credentials on behalf of their users", ni "collect, store, or intermediate Claude.ai credentials or session tokens". La misma página permite expresamente que un usuario final inicie sesión en el **binario no modificado** de Claude Code con su propia suscripción.

Ese es exactamente el caso de este plugin. Funciona con suscripción, API key, Bedrock, Vertex, Foundry o una gateway de empresa, porque no fuerza ninguna ruta de facturación.

Para un **producto alojado** que ofrezca Claude a terceros, usa API key (o un acuerdo comercial), como recomienda la [guía del SDK](https://code.claude.com/docs/en/agent-sdk/overview.md). Un plugin local que ejecuta el Claude Code del propio usuario es otro caso. El análisis completo, con referencias al spec y al código de opencode, está en [docs/opencode-analysis.es.md](docs/opencode-analysis.es.md).

## Características

- **Modelos de Claude con tu propio login**: Opus, Sonnet, Haiku y los ids explícitos que reporta Claude Code, descubiertos en tiempo de ejecución y cacheados.
- **Herramientas de DSH por MCP**: las nativas de Claude Code están apagadas; los JSON Schema de DSH se envían verbatim a un servidor MCP en proceso.
- **Rondas de herramientas que sobreviven**: el turno de Claude queda aparcado en el límite de la herramienta y se reanuda cuando DSH devuelve el resultado.
- **Historial que se reanuda**: el historial de DSH manda; solo se envía lo que Claude no ha visto y su transcripción se reanuda entre reinicios.
- **Aislamiento**: sin settings, hooks, skills, `CLAUDE.md`, MCP, auto-memory, auto-compact, advisor, tool search ni fallbacks de Claude Code.
- **Uso correcto**: tokens por llamada, incluidos cache read/write, para que DSH muestre el hit real.
- **SDK perezoso**: se carga en el primer uso; el binario puede ser el de `PATH` o uno configurado.

## Requisitos

- DeepSeek Harness 0.2.1 o posterior (el proveedor es un bundle de Host).
- Claude Code **2.1.248 o posterior**, instalado y con sesión iniciada:

  ```sh
  claude --version
  claude auth login
  ```

- `claude` en `PATH`, o `executable` en la config del plugin.

El plugin **no** usa el binario que descarga el SDK; usa el tuyo, para que tu versión y tu login manden.

## Instalación

En DeepSeek Harness Desktop, abre el **Plugin Manager** e instala un bundle desde este directorio. El bundle inserta una fila, `claude-native`, y no desactiva nada más.

En un perfil que no gestione Electron, instala desde npm:

```sh
dsh plugin --profile web add dsh-claude-native
```

O instala una copia local:

```sh
dsh plugin --profile web add /ruta/a/dsh-claude-native
```

Recarga el plugin (o reinicia DSH) tras reemplazar los archivos, para que el Host cargue la nueva generación del módulo.

Después elige **Claude Native** en el selector de modelo, o fíjalo como predeterminado:

```yaml
- id: agent-default-model
  config:
    provider: claude-native
    model: opus          # o sonnet, haiku, claude-opus-5-5, ...
    reasoningEffort: high
```

## Configuración

```yaml
- id: claude-native
  name: 'dsh-claude-native'
  config:
    # Opcional. Por defecto, `claude` en PATH.
    executable: /usr/local/bin/claude
    # Opcional. Directorio de trabajo del proceso.
    cwd: /home/tu-usuario/proyecto
    # Opcional. Límite de salida (CLAUDE_CODE_MAX_OUTPUT_TOKENS).
    maxOutputTokens: 32000
    # Opcional. Lista exacta de modelos permitidos para el selector, en orden.
    # Sin definir o vacía ofrece todos los modelos que reporta Claude.
    # Ids u objetos: models: [opus, { id: sonnet, name: Sonnet, contextWindow: 1000000 }]
    models: [sonnet, opus]
    # Minutos de inactividad antes de parar el proceso (5 por defecto).
    idleMinutes: 5
    # Minutos que se conserva una ronda aparcada esperando herramientas (30).
    parkedMinutes: 30
    # Conexión, mapeada igual que opencode.
    baseURL: https://api.anthropic.com
    apiKey: sk-ant-...
    # authToken, headerTimeout, chunkTimeout, headers, body
```

| Config del plugin | Ajuste de Claude Code |
| --- | --- |
| `baseURL` | `ANTHROPIC_BASE_URL` |
| `apiKey` | `ANTHROPIC_API_KEY` |
| `authToken` | `ANTHROPIC_AUTH_TOKEN` |
| `headerTimeout` | `API_TIMEOUT_MS` |
| `chunkTimeout` | `CLAUDE_STREAM_IDLE_TIMEOUT_MS` |
| `headers` | `ANTHROPIC_CUSTOM_HEADERS` |
| `body` | `CLAUDE_CODE_EXTRA_BODY` |
| `maxOutputTokens` | `CLAUDE_CODE_MAX_OUTPUT_TOKENS` |

Sin conexión explícita, se hereda el entorno y decide el login de `claude`. La config gana sobre el shell.

### Lista de modelos permitidos y tarjeta de ajustes

El plugin exporta el esquema de Ajustes → Modelos y registra una tarjeta
**Modelos de Claude** en esa página. `models` sin definir o vacío ofrece todos
los modelos que reporta Claude. Una lista no vacía es una lista exacta en su
orden: los modelos descubiertos no seleccionados quedan ocultos del selector
pero siguen apareciendo en la tarjeta para volver a habilitarlos, y los ids
diretos siguen resolviéndose para sesiones existentes. Las entradas pueden ser
ids en texto u objetos con `id`/`name`/`description`/`contextWindow`/`efforts`
(y `resolvedModel`), que sustituyen los metadatos descubiertos para ese id.

## Caché de prompt

La caché es la diferencia entre un agente usable y uno caro. El adaptador mantiene estable el prefijo de Claude:

- Un proceso `claude` por sesión; las rondas de herramientas lo aparcan, no lo reinician.
- El system prompt, la lista de herramientas y la conexión se hashean; solo se reinicia si cambian de verdad.
- El historial se huella: solo se añade lo que Claude no ha visto. Si el historial cambió (edición, undo, cambio de modelo), se manda un `<conversation-checkpoint>` una vez en lugar de fingir que el prefijo antiguo sigue valiendo.
- El uso se reporta por mensaje de la API, nunca desde el agregado del turno del SDK.

Medición real de un turno con `claude-haiku` (Claude Code 2.1.317), por paso de DSH:

| Paso | Input cacheado | Cache write | Hit |
| --- | ---: | ---: | ---: |
| 1 (primera llamada del prefijo) | 0 | 24.401 | 0 % |
| 2 | 24.401 | 952 | 96,2 % |
| 3 | 25.353 | 1.422 | 94,7 % |
| 4 (tras un bloque de thinking de 69k) | 24.401 | 71.814 | 25,4 % |
| 5 | 96.215 | 23.337 | 80,5 % |
| 6 | 119.552 | 2.260 | 98,1 % |
| 7 | 121.812 | 683 | 99,4 % |
| 8 | 122.495 | 656 | 99,5 % |
| 9 | 123.151 | 1.011 | 99,2 % |
| 10 | 124.162 | 198 | 99,8 % |
| 11 | 124.360 | 1.312 | 99,0 % |

En el turno completo de 28 pasos de esa sesión, los totales reales son **3.348.680 de input cacheado**, 161.101 de cache write y 110 de input sin caché: **95,4 % global**, y 97–99,8 % desde el paso 6. El log de la sesión registró 6.539.797 de input cacheado para ese mismo turno porque el último paso llevaba el agregado de todo el turno; esa es exactamente la inflación que elimina el segundo arreglo.

Dos detalles importan:

1. **La primera llamada de un prefijo nuevo siempre lo escribe.** Empezar una sesión, o cambiar una conversación grande a Claude Native, paga una escritura completa. Después, ese prefijo se lee.
2. **Un bloque de razonamiento nuevo es prefijo nuevo.** El thinking extendido que se devuelve con una llamada a herramienta hay que cachearlo en la siguiente llamada; ese es el paso del 25 %. Claude Code nativo hace lo mismo; no es un reinicio del plugin.

Dos fallos se encontraron y corrigieron al medir esto, y están en este repositorio:

- El adaptador omitía `totalTokens`. El panel de DSH calcula el hit como `cacheRead / (totalTokens - outputTokens)`, así que mostraba un porcentaje roto o muy bajo incluso con un hit real del 99 %. Ahora reporta `totalTokens = input + cacheRead + cacheWrite + output`.
- El adaptador aplicaba `SDKResultMessage.usage` encima del uso por mensaje. Ese campo es el **agregado de todo el turno de Claude**, así que un turno de varios pasos contaba sus cache reads dos veces. Ahora el resultado solo se usa como respaldo si no llegó uso por mensaje.

## Cómo funciona

```
DeepSeek Harness ──MCP tools──►  `claude` (tu login)  ──►  Anthropic
     historial, UI                SDK oficial
```

- **Herramientas**: los esquemas de DSH se convierten en un servidor MCP `harness`. Un hook `PreToolUse` lleva el id del `tool_use` (con el `_meta` de MCP como respaldo), el adaptador emite un `tool-call` normal, DSH ejecuta la herramienta y el resultado vuelve al proceso aparcado.
- **Historial**: la sesión de DSH manda. La transcripción de Claude se reanuda por id; lo que Claude no vio se manda como checkpoint. Las respuestas se guardan como las de cualquier modelo.
- **Ciclo de vida**: un proceso por sesión, parado tras `idleMinutes`; `parkedMinutes` mientras espera herramientas. Cancelar interrumpe el hijo y conserva lo que Claude ya escribió.
- **Modelos**: `initializationResult().models` da catálogo, alias, ventanas de contexto y esfuerzos; se cachea en `$DSH_HOME/state/claude-native/models.json` para que el selector funcione antes de arrancar un proceso. `models` en la config del plugin (editable desde la tarjeta Ajustes → Modelos) limita el selector a una lista exacta sin perder la caché descubierta.

## Límites

- Sin `forkSession` al editar el historial: se abre una transcripción nueva y se manda un checkpoint. Correcto, pero pierde el prefijo cacheado.
- Títulos y compactación usan un proceso efímero sin herramientas, en vez de una rama cacheada de la conversación.
- `cwd` es global; DSH no pasa el directorio de la sesión en `GenerateOptions`.
- Los PDFs no se mandan como documentos: los adjuntos de DSH llegan como texto con su ruta, igual que a otros proveedores.
- El system prompt completo de DSH se añade al de Claude Code, así que su fecha/entorno pueden aparecer dos veces.
- El plugin sigue las políticas de Anthropic publicadas a fecha de noviembre de 2026. Pueden cambiar; revisa [Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance.md) antes de depender de un flujo con suscripción.

## Verificación

Con Claude Code 2.1.317 y login de suscripción:

- el SDK arranca, reporta la cuenta y 12 modelos;
- un prompt devuelve la respuesta esperada;
- una llamada a `bash` produce `tool_call` → `tool_result` → segunda llamada → respuesta final;
- un segundo proceso DSH sobre la misma sesión reanuda la transcripción (`41` → `42`) con cache read alto;
- el Host de escritorio recarga el bundle y reescribe el catálogo, lo que prueba que el SDK corre dentro de la app.

El repositorio no contiene credenciales ni estado de máquina. Los stores viven en `$DSH_HOME/state/claude-native/` en tiempo de ejecución y no se commitean.

## Licencia

MIT. El SDK oficial Claude Agent es una dependencia con su propia licencia.

## Documentación

- [docs/opencode-analysis.es.md](docs/opencode-analysis.es.md) — análisis de opencode, citas y comparación.
- [README.md](README.md) — versión en inglés (principal).

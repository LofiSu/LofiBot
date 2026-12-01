# Local Trace debugger

Run `pnpm trace:ui`, then open <http://127.0.0.1:8768>. It reads the existing local
Phoenix database without opening the Phoenix dashboard, calling a model, changing
Agent state or sending data to a cloud service. The collector remains the data
source; it can keep collecting while this viewer is closed.

Choose another existing database or port explicitly:

```sh
pnpm trace:ui --db /absolute/path/phoenix.db --port 8768
```

The default database is `~/.local/share/lofibot-phoenix/data/phoenix.db`. A missing
or incompatible database produces a useful unavailable message and is never
created or migrated. This adapter targets the Phoenix 22.1 `projects`, `traces`
and `spans` schema. It opens SQLite read-only for every request.

The task list shows the latest 100 traces. Detail reads are limited to 5,000
steps and 12 MB of attribute data; clipped data and missing parents produce an
explicit incomplete-record indication. Internal steps may be folded in the
page, but remain in the response and can be expanded. Original names, IDs,
attributes, captured inputs and outputs are retained. Existing capture markers
such as `oversized JSON omitted` stay unchanged; missing data is not recreated.

Execution finished, a tool error and an outbound receipt are different facts.
An observer span ending OK does not establish task acceptance. A receipt may be
an acknowledgment rather than the requested final report. Model names are the
configured names recorded in spans, not independent verification of an upstream
provider's actual model identity. Errors may have no captured message because
raw exceptions are deliberately excluded from telemetry.

The server binds only `127.0.0.1`, serves GET-only same-origin APIs and no arbitrary
local files, and loads no external scripts or styles. Trace content can still
contain private prompts, so treat the local database and displayed content as
private. Stop the viewer with Ctrl-C. No production restart is needed.

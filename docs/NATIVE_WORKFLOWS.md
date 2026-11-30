# Native repair workflows

Place an owner-controlled `native-bug-fix.json` in the state directory selected
by `LOFIBOT_HOME`. The profile authorizes a fixed repository, a full Git
baseline commit, and a verification command. An optional implementation command
receives the task as one argument and must commit its changes inside its
isolated checkout.

```json
{
  "id": "project",
  "source": "/absolute/path/to/project",
  "baseline": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "verification": {
    "argv": ["/absolute/path/to/verify", "regression"],
    "environmentRevision": "fixture-v1",
    "expectedFailure": 1
  },
  "implementation": {
    "argv": ["/absolute/path/to/implement"],
    "timeoutMs": 120000
  }
}
```

Protect the configuration and commands with owner-only write permissions. Run
`lofibot workflow bug-fix project "repair the list behavior"`. If another
process owns the Inbox, the CLI queues the request for a resident
`lofibot serve` instance with the same profile.

The verifier runs the configured command at the baseline and at the
candidate in separate read-only Git snapshots. It requires the configured
failure at the baseline and a successful exit at the candidate with the
same tool and environment identity. The candidate remains available in local
artifact storage. The source checkout keeps its original files and refs.

View progress with `lofibot receipt <ticketId>`. A repair without an
implementation adapter waits after baseline verification. An interrupted
implementation with an unknown result waits for reconciliation, since another
implementation attempt could duplicate its effect.

## Inspect CPU profiles

Run `lofibot workflow trace-forensics <file.cpuprofile>` to inspect a saved
Chrome or Node CPU profile. Add `--compare <file.cpuprofile>` to show changes
from the first capture to the second. The command reads local JSON profiles
up to 8 MiB and prints JSON with hot self time, inclusive stack time, and
unattributed time, in microseconds.

Source locations come from the capture's local file and zero-based line
metadata, which the command displays as one-based lines. Frames without a
safe local location still contribute timing. The comparison matches
located frames by file, line, and symbol. Share changes are fractions of
sampled time and are unavailable when either capture has zero sampled
time. Capture the same workload under comparable conditions before
interpreting a difference. A single capture supplies hotspot evidence.

## Runtime forensics

Capture a V8 CPU profile for a standalone Node script you trust.

```sh
lofibot workflow runtime-forensics /absolute/path/reproduce.cjs /absolute/path/capture.cpuprofile --timeout-ms 15000
```

LofiBot runs a read-only snapshot of that script as a new Node process. It
uses a private temporary directory and disables network access. The script
can use Node built-ins under the strict sandbox. On macOS it cannot start
a child process. Use a bundled entry point when the reproduction needs local imports.
This command starts a fresh process. Existing processes remain outside its
scope.

A successful run writes the specified profile exactly once and emits its
SHA-256, the sampled script's SHA-256, the profile size and the Node version
as JSON. The artifact is a standard V8 CPU profile. Frames for the sampled entry
refer to its original script path. Runtime and dependency locations are
preserved. The script must still resolve to the same file path and bytes
at publication. A timeout, failed process,
missing sandbox, oversized artifact or preexisting destination prevents
publication. The default timeout is 30 seconds and the maximum is 120. The
profile size limit is 8 MiB. Use an existing owner-controlled destination
directory. LofiBot validates the profile structure and hashes its bytes.
The workload shares write access to the private capture directory while it
runs. These checks establish the saved artifact's format and identity.
Independent attestation would require a capture boundary outside the workload.

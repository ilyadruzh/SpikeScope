# Reproduce and inspect SpikeScope

Use Linux and Node.js 24. Run from the project root. Each server binds only to loopback. Stop it before switching modes.

## No device

```sh
npm ci --prefix client
npm run build:native --prefix client
SPIKESCOPE_LOOPBACK=1 npm run test:native --prefix client
node host/check-native.mjs --plan
out=$(mktemp -d)
bash scripts/native.sh test "$out/test"
node host/server.mjs --react --rtl "$out/test/native.hex"
```

The last two commands require Icarus Verilog. Open <http://127.0.0.1:8891> and press **Play** or use `node client/scope-cli.mjs replay`. The fixture starts with digit 8 in the lead and ends with digit 7. Only pixels active in step one appear on the input canvas. Running the server without `--react` keeps the original dependency-free viewer.

## Build the Native image

Use a matching FPGA CLI checkout with board implementation profiles, Yosys, nextpnr-himbaechel with GW2A support and Apicula with `gowin_pack` on PATH. The following command only builds files.

```sh
export FPGA_CLI_ROOT="$HOME/src/fpga-cli"
export FPGA_CLI_BIN="$FPGA_CLI_ROOT/target/debug/fpga"
unit=platforms/tang-primer-20k-dock
work=$(mktemp -d)
"$FPGA_CLI_BIN" --build-root "$work" build "$unit" --backend nextpnr \
  --config "$unit/af-ci.native.toml" --board tangprimer20k \
  --target build-bitstream --managed --execute --json --diagnostics off
```

Check the reported status, timing at 27 MHz and the hash of `run/bitstream.fs` under the managed attempt directory. The profile allows up to 7,200 seconds for routing. A successful build does not establish the Dock revision or the current contents of SRAM. The [standalone flow](../TRACE.md) remains available.

## Hardware session

Proceed only on an identified, idle board running the Native image. Keep the JSON record of a successful FPGA CLI programming operation. Select the UART interface by role on the same adapter. Do not infer its role from the port number. A JTAG failure, unidentified FPGA or unknown USB connection stops this procedure.

Set `CONNECTION_ID` to the current FPGA CLI connection ID, `UART_PATH` to the absolute UART path, `PROGRAM_JSON` to that record and `IMAGE` to the corresponding bitstream. A record can establish file and adapter provenance, but cannot prove the image still runs. Stop any other owner of the port. Use Bash with the two FPGA CLI variables above.

```bash
device=(--connection "$CONNECTION_ID" --tty "$UART_PATH" --program "$PROGRAM_JSON" --image "$IMAGE")
node --experimental-transform-types host/check-native.mjs --confirm-hil "${device[@]}" --load-e6 >hil.json
```

This opt-in test replaces **volatile weights** and performs eight inferences. It never programs the FPGA. Omit `--load-e6` to compare already committed weights against the E6 reference. The test checks samples, error counters, every input mask, all 2,048 neuron records and 80 step scores per drawing. Blank and full fields, quantization boundaries, four strokes and a repeated two exercise the protocol. No test estimates classification accuracy. A mismatch stops the run and produces a nonzero exit. Only a complete pass produces a success record.

After the test closes the port, start the viewer in the same shell.

```bash
node --experimental-transform-types host/server.mjs --react "${device[@]}"
```

Inspect the image fingerprint and confirm one drawing. For a CLI run use `node client/scope-cli.mjs status` followed by `node client/scope-cli.mjs run --example 2 --expect-session "$SESSION_ID"` with the reported session ID. The browser and CLI share the same server. Compute time is derived from FPGA cycles. The run round trip includes compute and the eight-page transfer is timed separately. A timeout, CRC failure or stale session invalidates the capture. Recheck the adapter and restart the service before sending another command. No automatic write retries occur.

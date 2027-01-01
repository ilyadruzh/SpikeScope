# SpikeScope

Inspect a spiking digit classifier on a Sipeed Tang Primer 20K Dock. Draw a digit and follow 256 hidden neurons through eight steps. Select a neuron to see its potential before reset, stored value, spike and recovery. The ten output scores show how the decision changes.

The live viewer reads FPGA snapshots over USB–UART. It contains no neuron simulator. The offline test uses synthetic inputs and prints a simulated UART capture. It does not measure recognition accuracy.

## Try it offline

Use Linux, Bash, Icarus Verilog with SystemVerilog support and Node.js 24. Run from the repository root. No npm packages are required.

```sh
out=$(mktemp -d)
bash scripts/native.sh test "$out/test"
node host/server.mjs --rtl "$out/test/native.hex"
```

Open <http://127.0.0.1:8891>. The test fixture has a fixed input. Select **Play** or move the step slider. The first leader is 8 and the final class is 7.

## Use a board

This requires the Native design already running on the board and a local AccelFury FPGA CLI checkout with its matching executable. Older firmware lacks the snapshot commands. The viewer refuses it.

```sh
export FPGA_CLI_ROOT="$HOME/src/fpga-cli"
export FPGA_CLI_BIN="$FPGA_CLI_ROOT/target/release/fpga"
"$FPGA_CLI_BIN" board detect --json
node --experimental-transform-types host/server.mjs \
  --connection "$CONNECTION_ID" --tty "$UART_PATH" --load-e6
```

Set `CONNECTION_ID` and the absolute `UART_PATH` from discovery for the UART interface of the same device. FPGA CLI owns the serial lease and rejects JTAG. The optional `--load-e6` replaces volatile weights with the included MNIST-trained weights. Omit it to use committed weights of unknown identity. No command here programs the FPGA.

## Limits

- Capturing state added zero inference cycles in the tested RTL cases. The board and physical UART have yet to be tested with this revision.
- At 115,200 baud, reading all eight pages takes at least 519 ms. The class result arrives first. Drawings are processed one at a time.
- The network is fixed. The ten outputs are signed scores. Neither weights nor bitstream are authenticated.

For the codec, verification limits and offline routing command see [Native trace](TRACE.md). [Licensing](LICENSING.md) covers the software and source-available hardware separately.

Developed with **FPGA CLI by AccelFury**, a framework for FPGA design, simulation, builds, board access and evidence tracking.

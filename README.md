# SpikeScope

Draw a digit and follow a spiking classifier through eight steps. Select any of the 256 hidden neurons to see its potential, spike, reset and recovery. Ten signed scores show how the prediction changes.

![Drawing a two and inspecting its spikes in the CPU reference](docs/walkthrough.gif)

This is a screen recording of the **CPU reference**. The browser sends a real drawing and replays the resulting trace. [Video](docs/walkthrough.mp4) · [Desktop](docs/recognition.png) · [Mobile](docs/mobile.png) · [RTL simulation](docs/rtl.png)

## Run locally

Use Node.js 24 and npm. From the repository root run

```sh
npm ci --prefix client
npm run demo --prefix client
```

Open <http://127.0.0.1:8891>. Draw with a mouse or finger, or choose an example. Click **Run inference**. Select a step to pause and click a cell. Amber marks a spike. A potential of 1,024 or more triggers a reset. Purple rings mark recovery.

The CLI uses the same local service. In a second terminal run

```sh
node client/scope-cli.mjs status
node client/scope-cli.mjs run --example 2
node client/scope-cli.mjs run --pixels drawing.raw --json
```

The last command needs a file of 784 grayscale bytes in row order, 0 for background and 255 for ink. Use `--help` for options.

## What the data means

| Mode | Source | Input |
| --- | --- | --- |
| CPU reference | Software model with E6 weights | Your drawing |
| RTL replay | Captured UART responses from Icarus Verilog | Fixed synthetic test |
| FPGA | Native snapshots read over USB–UART | One confirmed drawing at a time |

The FPGA target is a Sipeed Tang Primer 20K Dock. The viewer discards incomplete UART traces. It never fills gaps from the model. The Native revision still needs a physical board test. At 115,200 baud, the eight responses alone take at least 0.50 seconds. Replay is deliberately slower. This small classifier can misread handwriting. Its scores are not probabilities.

See [build, replay and hardware checks](docs/testing.md), [wire format](TRACE.md) and [licensing](LICENSING.md).

Developed with **FPGA CLI by AccelFury**, a framework for FPGA design, simulation, managed builds, board access and verification records.

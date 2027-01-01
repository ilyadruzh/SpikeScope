# Native trace

The E6 engine consumes 784 pixels and updates two lanes of 128 hidden cells. Each update writes an independent 18-bit history word. Each step also stores the actual input bitmap and ten accumulated scores. No observation signal drives the compute state machine. A bank is published only after completion. Every inference rotates the bank, including ordinary runs. A legacy run cannot publish a Native tag.

The network is digital. A potential is a signed fixed-point count. The peak is the 17-bit sum after leak and current clipping, before threshold and reset. A held neuron skips integration, so there is no peak in that step. The output layer accumulates class scores and has no spiking neurons. Synaptic currents and separate leak terms are not transmitted.

## UART

One command at a time, 115200 8N1. At 27 MHz the integer divider is 234. A frame contains sync (request A5, reply 5A), command, payload length u16, payload and reflected CRC-32/ISO-HDLC over everything except sync and CRC. Multi-byte values use little endian. The maximum payload is 800 bytes. Read INFO (01) and require SNN1 v1, the E6 geometry, CSR and capability bit 7. STATS (02) must report committed weights. CRC and correlation fields detect transmission errors and stale replies. They provide no authentication.

| Command | Request | Reply |
|---|---|---|
| 0A | sample u16, expected u8 (FF for unlabeled), format u8, fresh nonce u64, pixels | 34-byte RUN result, echoed nonce u64, run ID u32, weight write count u32 |
| 0B | nonce u64, run ID u32, write count u32, sample u16, step u8 | same 19 bytes followed by the 694 bytes below |

Pixel format 1 is 98 bytes, low bit first. Format 2 packs two 3-bit levels per byte in bits 6–4 and 2–0. RUN returns status and winner as bytes, sample u16, ten signed i16 scores, hidden and input event totals u16, cycles u32, expected and match bytes. Step numbers start at zero. A stale page returns FF with the original command and error 8. Snapshot reads are repeatable. Reset, clear, weight changes and commit invalidate old snapshots. A rejected load can also invalidate them. After any failed upload reload all weights. The block preflight prevents partial writes within an invalid CSR block. A complete model upload spans multiple blocks.

| Page offset | Bytes | Field |
|---:|---:|---|
| 19 | 98 | 784 input spikes in pixel order, least significant bit first |
| 117 | 576 | 256 contiguous 18-bit records in neuron order, least significant bit first |
| 693 | 20 | Ten signed i16 scores after this step |

| Bits 17–16 | Bits 15–0 | Stored voltage |
|---|---|---|
| 0 | signed voltage below 1024 | same |
| 1 | unsigned peak from 1024 to 33662, spike | 0 |
| 2 | peak plus 65536, negative saturation | −32768 |
| 3 | remaining recovery steps before update, 1 or 2 | 0 |

The viewer rejects malformed tuples, mismatched page identities, inconsistent recovery, wrong input bitmaps, wrong totals and wrong final scores. A broken trace is discarded. There is no model fallback. The initial class is available before trace verification. The run round trip includes compute. Readout is timed separately. The full eight-page exchange is 5,984 UART bytes including requests, or 519.44 ms at nominal baud. A binary run adds 176 bytes. INFO and STATS preflight, computation, operating system and USB overhead are additional.

## Reproduce

From the project root, use fresh output directories outside the checkout.

```sh
out=$(mktemp -d)
bash scripts/native.sh test "$out/test"
bash scripts/native.sh prove "$out/formal"
bash scripts/native.sh route "$out/route"
```

The test uses Icarus with a synthetic CSR fixture, accelerated bit clock, UART framing, both pixel formats, malformed commands and stale pages. It also runs the Node 24 decoder and loader tests. Set `SPIKESCOPE_LOOPBACK=1` to include local HTTP tests. SymbiYosys and Boolector check the LIF update and the exact packing expression under the E6 recovery bound. This proof does not cover the UART or placement. Routing uses Yosys and nextpnr-himbaechel for GW2A-LV18PG256C8/I7, GW2A-18C, seed 1, target 27 MHz. Inspect the final clock report, resource use and unrouted nets. These commands never program a board.

The synthetic test used 55,691 cycles with and without observation. A separate eight-sample E6 test took 163,018 compute-testbench cycles per input and matched all 23,296 observation reads. The testbench count and the UART counter use different start edges. These are RTL tests. The fixed-clock conversion is not a measurement of the physical clock or UART throughput.

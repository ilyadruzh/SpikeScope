#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Reproducible offline steps. No device discovery, USB access or programming.
set -euo pipefail
base=$(cd -- "$(dirname -- "$0")/.." && pwd)
core="$base/cores/af-snn-compute"
board="$base/platforms/tang-primer-20k-dock"
files=("$core/deps/af_ram_sdp.v" "$core/deps/af_lif.v" "$core/rtl/snn_lane.v"
       "$core/rtl/af_snn_compute.v" "$board/rtl/uart_io.v" "$board/rtl/snn_uart_top.v")
mode=${1:?usage: bash scripts/native.sh test|prove|route NEW_DIRECTORY}
dest=${2:?give a fresh output directory outside the source tree}
mkdir -- "$dest"
cd -- "$dest"
printf 'Output directory %s\n' "$PWD"
sha256sum "${files[@]}" >rtl.sha256
case "$mode" in
  test)
    iverilog -g2012 -s tb_edges -o edges "${files[@]}" "$base/tests/tb_native_edges.sv"
    vvp edges | tee edges.log
    grep -q '^PASS' edges.log
    iverilog -g2012 -s tb_native -o native "${files[@]}" "$base/tests/tb_native.sv"
    vvp native +DUMP | tee uart.log
    grep -q '^PASS packets=65 records=4864 rejected=31' uart.log
    SPIKESCOPE_HEX="$PWD/native.hex" node "$base/tests/native.test.mjs"
    ;;
  prove)
    cp "$core/deps/af_lif.v" "$base/tests/af_lif_properties.sv" .
    # The formal harness binds exactly the implemented packing expression.
    sed -n '/wire clip_low =/,/lif_m_v};/p' "$core/rtl/snn_lane.v" >lane.txt
    sed -n '/wire clip_low =/,/lif_m_v};/p' af_lif_properties.sv >proof.txt
    test -s lane.txt && cmp lane.txt proof.txt
    for kind in prove cover; do
      cat >"$kind.sby" <<CONF
[options]
mode $kind
depth 6
[engines]
smtbmc boolector
[script]
read_verilog -formal -sv af_lif.v af_lif_properties.sv
prep -top af_lif_properties
[files]
af_lif.v
af_lif_properties.sv
CONF
      sby "$kind.sby"
    done
    ;;
  route)
    # Run the normal mapping stages without expensive cosmetic auto-renaming.
    grep -v '^#' "$board/constraints/snn_mnist_dock.cst" >constraints.cst
    {
      printf 'read_verilog -sv'
      for f in "${files[@]}"; do
        [[ "$f" != *'"'* && "$f" != *$'\n'* ]] || exit 2
        printf ' "%s"' "$f"
      done
      printf '\n'
      cat <<'YS'
hierarchy -check -top snn_uart_top -chparam CSR_MODE 1 -chparam NATIVE 1 -chparam LOCAL_CAP 16384 -chparam MAX_SYNAPSES 32768 -chparam ADDR_W 14 -chparam BAUD_RATE_HZ 0 -chparam BAUD_DIV 234
synth_gowin -top snn_uart_top -run :map_cells
techmap -map +/gowin/cells_map.v
opt_lut_ins -tech gowin
hilomap -singleton -hicell VCC V -locell GND G
clean
hierarchy -check
stat
check -noinit
blackbox =A:whitebox
check -assert
write_json synth.json
tee -o synth-stats.json stat -json
YS
    } >synthesis.ys
    yosys -Q -T -s synthesis.ys >yosys.log 2>&1
    sha256sum -c rtl.sha256
    nextpnr-himbaechel --device GW2A-LV18PG256C8/I7 --vopt family=GW2A-18C \
      --vopt cst=constraints.cst --vopt disable_gp_clock_routing --json synth.json \
      --top snn_uart_top --freq 27 --seed 1 --threads 3 --write routed.json \
      --report pnr-report.json --log nextpnr.log
    sha256sum -c rtl.sha256
    ;;
  *) echo 'Expected test, prove or route' >&2; exit 2;;
esac

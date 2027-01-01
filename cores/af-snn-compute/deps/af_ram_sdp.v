// af_ram_sdp — portable inferred simple dual-port RAM.
//
// Verilog-2001 only. No vendor primitives. One write port and one
// independent read port; synchronous read with one-cycle latency.
// Same-address same-cycle write+read returns the previous data
// ("read-first" / "old-data" behaviour). The implementer must keep
// that documented behaviour stable across vendors when synthesising
// against vendor RAM primitives via wrappers outside `rtl/`.

`default_nettype none

module af_ram_sdp
#(
    parameter DATA_BITS = 32,
    parameter ADDR_BITS = 6
)
(
    input  wire                  clk,
    input  wire                  wr_en,
    input  wire [ADDR_BITS-1:0]  wr_addr,
    input  wire [DATA_BITS-1:0]  wr_data,
    input  wire                  rd_en,
    input  wire [ADDR_BITS-1:0]  rd_addr,
    output reg  [DATA_BITS-1:0]  rd_data
);

    localparam DEPTH = (1 << ADDR_BITS);

`ifndef SYNTHESIS
    initial begin : g_param_check
        if (DATA_BITS < 1) $display("ERROR: af_ram_sdp DATA_BITS must be >= 1");
        if (ADDR_BITS < 1) $display("ERROR: af_ram_sdp ADDR_BITS must be >= 1");
    end
`endif

    reg [DATA_BITS-1:0] mem [0:DEPTH-1];

    always @(posedge clk) begin
        if (wr_en) begin
            mem[wr_addr] <= wr_data;
        end
        if (rd_en) begin
            rd_data <= mem[rd_addr];
        end
    end

endmodule

`default_nettype wire

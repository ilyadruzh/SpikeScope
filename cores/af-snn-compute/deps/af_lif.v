// SPDX-License-Identifier: LicenseRef-AccelFury-Source-Available-1.0
`default_nettype none

// SpikeScope adaptation: register read-only pre-reset and hold probes with m_valid.
// One time step. The caller owns the state indexed by dst_id.
module af_lif #(
    parameter integer DATA_BITS  = 16,
    parameter integer LEAK_SHIFT = 3,
    parameter integer THRESHOLD  = 1024,
    parameter integer REFRACTORY = 2
) (
    input  wire                        clk,
    input  wire                        rst,

    input  wire                        s_valid,
    output wire                        s_ready,
    input  wire signed [DATA_BITS-1:0] s_v,
    input  wire signed [DATA_BITS-1:0] s_current,
    input  wire        [7:0]           s_refrac,
    input  wire        [15:0]          s_dst_id,
    input  wire        [31:0]          s_timestamp,

    output reg signed [DATA_BITS:0] observed_sum,
    output reg [1:0] observed_hold,
    output reg                         m_valid,
    input  wire                        m_ready,
    output reg signed  [DATA_BITS-1:0] m_v,
    output reg                         m_spike,
    output reg         [7:0]           m_refrac,
    output reg         [15:0]          m_dst_id,
    output reg         [31:0]          m_timestamp
);

    // Reject illegal configurations at elaboration, including in synthesis.
    generate
        if (DATA_BITS < 2 || DATA_BITS > 24 ||
            LEAK_SHIFT < 0 || LEAK_SHIFT >= DATA_BITS ||
            THRESHOLD < 1 || THRESHOLD >= (32'd1 << (DATA_BITS-1)) ||
            REFRACTORY < 0 || REFRACTORY > 255) begin : g_bad_parameters
            af_lif_invalid_parameters invalid_configuration();
        end
    endgenerate

    localparam signed [DATA_BITS:0] MIN_V = {2'b11, {(DATA_BITS-1){1'b0}}};
    localparam signed [DATA_BITS:0] LEVEL = THRESHOLD[DATA_BITS:0];

    // Round the retained voltage towards zero on either side of rest.
    // The extra sign bit also makes negation of the minimum voltage safe.
    wire signed [DATA_BITS:0] v = {s_v[DATA_BITS-1], s_v};
    wire signed [DATA_BITS:0] current = {s_current[DATA_BITS-1], s_current};
    wire signed [DATA_BITS:0] retained;
    generate
        if (LEAK_SHIFT == 0) begin : g_if
            assign retained = v;
        end else begin : g_lif
            wire signed [DATA_BITS:0] neg_v = -v;
            assign retained = v[DATA_BITS] ? v - (v >>> LEAK_SHIFT)
                                           : v + (neg_v >>> LEAK_SHIFT);
        end
    endgenerate
    wire signed [DATA_BITS:0] sum = retained + current;
    wire refractory = |s_refrac;
    wire spike = !refractory && (sum >= LEVEL);

    // A single result slot may be consumed and replaced at the same edge.
    assign s_ready = !rst && (!m_valid || m_ready);
    always @(posedge clk) begin
        if (rst) begin
            m_valid     <= 1'b0;
            m_v         <= {DATA_BITS{1'b0}};
            m_spike     <= 1'b0;
            m_refrac    <= 8'd0;
            m_dst_id    <= 16'd0;
            m_timestamp <= 32'd0;
        end else if (s_ready) begin
            m_valid <= s_valid;
            if (s_valid) begin
                m_dst_id    <= s_dst_id;
                m_timestamp <= s_timestamp;
                m_spike     <= spike;
                observed_sum <= refractory ? {(DATA_BITS+1){1'b0}} : sum;
                observed_hold <= s_refrac[1:0];
                m_refrac    <= refractory ? s_refrac - 8'd1 :
                               spike ? REFRACTORY[7:0] : 8'd0;
                m_v         <= (refractory || spike) ? {DATA_BITS{1'b0}} :
                               (sum < MIN_V) ? MIN_V[DATA_BITS-1:0] : sum[DATA_BITS-1:0];
            end
        end
    end
endmodule

`default_nettype wire

// SPDX-License-Identifier: Apache-2.0
`default_nettype none

// Baud parameter semantics:
// - BAUD_RATE_HZ == 0 (default): integer divider BAUD_DIV (original clock-count behavior, unchanged).
// - BAUD_RATE_HZ > 0: exact phase-accumulator (DDS) divider from CLK_HZ; mean baud rate equals BAUD_RATE_HZ,
//   bit boundary jitter bounded by < 1 clk period. Supports e.g. 921600 from 27 MHz (29.296875 cycles/bit).
module uart_rx #(
    parameter integer BAUD_DIV = 234,
    parameter integer BAUD_RATE_HZ = 0,
    parameter integer CLK_HZ = 27000000
) (
    input  wire       clk,
    input  wire       rst,
    input  wire       rx,
    output wire       valid,
    output wire [7:0] data
);
    generate
        if (BAUD_RATE_HZ == 0) begin : g_fixed_baud
            reg v_valid;
            reg [7:0] v_data;
            reg [1:0] sync;
            reg [1:0] state;
            reg [15:0] count;
            reg [2:0] bit_index;
            reg [7:0] shift;
            localparam [1:0] IDLE = 2'd0, START = 2'd1, DATA = 2'd2, STOP = 2'd3;

            assign valid = v_valid;
            assign data = v_data;

            always @(posedge clk) begin
                if (rst) begin
                    sync <= 2'b11;
                    state <= IDLE;
                    count <= 16'd0;
                    bit_index <= 3'd0;
                    shift <= 8'd0;
                    v_valid <= 1'b0;
                    v_data <= 8'd0;
                end else begin
                    sync <= {sync[0], rx};
                    v_valid <= 1'b0;
                    case (state)
                        IDLE: begin
                            if (!sync[1]) begin
                                count <= BAUD_DIV/2;
                                state <= START;
                            end
                        end
                        START: begin
                            if (count != 0) count <= count - 1'b1;
                            else if (!sync[1]) begin
                                count <= BAUD_DIV-1;
                                bit_index <= 3'd0;
                                state <= DATA;
                            end else state <= IDLE;
                        end
                        DATA: begin
                            if (count != 0) count <= count - 1'b1;
                            else begin
                                shift[bit_index] <= sync[1];
                                count <= BAUD_DIV-1;
                                if (bit_index == 7) state <= STOP;
                                else bit_index <= bit_index + 1'b1;
                            end
                        end
                        STOP: begin
                            if (count != 0) count <= count - 1'b1;
                            else begin
                                if (sync[1]) begin
                                    v_valid <= 1'b1;
                                    v_data <= shift;
                                end
                                state <= IDLE;
                            end
                        end
                    endcase
                end
            end
        end else begin : g_dds_baud
            localparam [31:0] HALF_THR = CLK_HZ / 2;
            reg v_valid;
            reg [7:0] v_data;
            reg [1:0] sync;
            reg [1:0] state;
            reg [31:0] hacc;
            reg sub_tick;
            reg [2:0] bit_index;
            reg [7:0] shift;
            localparam [1:0] IDLE = 2'd0, START = 2'd1, DATA = 2'd2, STOP = 2'd3;

            assign valid = v_valid;
            assign data = v_data;

            // Half-bit phase tick: acc + BAUD_RATE_HZ >= HALF_THR means half a nominal bit period elapsed.
            wire half_tick = (hacc + BAUD_RATE_HZ >= HALF_THR);

            always @(posedge clk) begin
                if (rst) begin
                    sync <= 2'b11;
                    state <= IDLE;
                    hacc <= 32'd0;
                    sub_tick <= 1'b0;
                    bit_index <= 3'd0;
                    shift <= 8'd0;
                    v_valid <= 1'b0;
                    v_data <= 8'd0;
                end else begin
                    sync <= {sync[0], rx};
                    v_valid <= 1'b0;
                    if (state == IDLE) begin
                        hacc <= 32'd0;
                        if (!sync[1]) begin
                            hacc <= BAUD_RATE_HZ;
                            state <= START;
                            sub_tick <= 1'b0;
                        end
                    end else begin
                        if (half_tick) hacc <= hacc + BAUD_RATE_HZ - HALF_THR;
                        else hacc <= hacc + BAUD_RATE_HZ;

                        case (state)
                            START: begin
                                if (half_tick) begin
                                    if (!sync[1]) begin
                                        sub_tick <= 1'b0;
                                        bit_index <= 3'd0;
                                        state <= DATA;
                                    end else state <= IDLE;
                                end
                            end
                            DATA: begin
                                if (half_tick) begin
                                    if (sub_tick) begin
                                        sub_tick <= 1'b0;
                                        shift[bit_index] <= sync[1];
                                        if (bit_index == 7) state <= STOP;
                                        else bit_index <= bit_index + 1'b1;
                                    end else sub_tick <= 1'b1;
                                end
                            end
                            STOP: begin
                                if (half_tick) begin
                                    if (sub_tick) begin
                                        sub_tick <= 1'b0;
                                        if (sync[1]) begin
                                            v_valid <= 1'b1;
                                            v_data <= shift;
                                        end
                                        state <= IDLE;
                                    end else sub_tick <= 1'b1;
                                end
                            end
                            default: state <= IDLE;
                        endcase
                    end
                end
            end
        end
    endgenerate
endmodule

module uart_tx #(
    parameter integer BAUD_DIV = 234,
    parameter integer BAUD_RATE_HZ = 0,
    parameter integer CLK_HZ = 27000000
) (
    input  wire       clk,
    input  wire       rst,
    input  wire       start,
    input  wire [7:0] data,
    output wire       busy,
    output wire       tx
);
    generate
        if (BAUD_RATE_HZ == 0) begin : g_fixed_baud
            reg b_busy;
            reg b_tx;
            reg [15:0] count;
            reg [3:0] bits_left;
            reg [9:0] frame;

            assign busy = b_busy;
            assign tx = b_tx;

            always @(posedge clk) begin
                if (rst) begin
                    count <= 16'd0;
                    bits_left <= 4'd0;
                    frame <= 10'h3ff;
                    b_busy <= 1'b0;
                    b_tx <= 1'b1;
                end else if (start && !b_busy) begin
                    frame <= {1'b1, data, 1'b0};
                    count <= BAUD_DIV-1;
                    bits_left <= 4'd10;
                    b_busy <= 1'b1;
                    b_tx <= 1'b0;
                end else if (b_busy) begin
                    if (count != 0) count <= count - 1'b1;
                    else begin
                        count <= BAUD_DIV-1;
                        frame <= {1'b1, frame[9:1]};
                        b_tx <= frame[1];
                        if (bits_left == 1) begin
                            b_busy <= 1'b0;
                            b_tx <= 1'b1;
                        end else bits_left <= bits_left - 1'b1;
                    end
                end else b_tx <= 1'b1;
            end
        end else begin : g_dds_baud
            reg b_busy;
            reg b_tx;
            reg [31:0] acc;
            reg [3:0] bits_left;
            reg [9:0] frame;
            wire [31:0] nxt = acc + BAUD_RATE_HZ;
            wire bit_tick = (nxt >= CLK_HZ);

            assign busy = b_busy;
            assign tx = b_tx;

            always @(posedge clk) begin
                if (rst) begin
                    acc <= 32'd0;
                    bits_left <= 4'd0;
                    frame <= 10'h3ff;
                    b_busy <= 1'b0;
                    b_tx <= 1'b1;
                end else if (start && !b_busy) begin
                    frame <= {1'b1, data, 1'b0};
                    acc <= BAUD_RATE_HZ;
                    bits_left <= 4'd10;
                    b_busy <= 1'b1;
                    b_tx <= 1'b0;
                end else if (b_busy) begin
                    if (bit_tick) begin
                        acc <= nxt - CLK_HZ;
                        frame <= {1'b1, frame[9:1]};
                        b_tx <= frame[1];
                        if (bits_left == 1) begin
                            b_busy <= 1'b0;
                            b_tx <= 1'b1;
                        end else bits_left <= bits_left - 1'b1;
                    end else acc <= nxt;
                end else b_tx <= 1'b1;
            end
        end
    endgenerate
endmodule

`default_nettype wire

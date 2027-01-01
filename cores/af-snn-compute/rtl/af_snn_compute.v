// SPDX-License-Identifier: Apache-2.0
`default_nettype none

module af_snn_compute #(
    parameter integer INPUTS = 784,
    parameter integer HIDDEN = 256,
    parameter integer LANES = 2,
    parameter integer TIME_STEPS = 8,
    parameter integer DATA_BITS = 16,
    parameter integer THRESHOLD = 1024,
    parameter integer LEAK_SHIFT = 3,
    parameter integer REFRACTORY = 2,
    parameter integer MAX_SYNAPSES = 16384,
    parameter integer LOCAL_CAP = 8192,
    parameter integer PER_LANE = 128,
    parameter integer ADDR_W = 13,
    parameter integer CSR_MODE = 0
) (
    input  wire                     clk,
    input  wire                     rst,
    input  wire                     load_we,
    input  wire [1:0]               load_lane,
    input  wire [ADDR_W-1:0]        load_addr,
    input  wire [31:0]              load_data,
    input  wire                     counts_we,
    input  wire                     in_we,
    input  wire [ADDR_W-1:0]        in_addr,
    input  wire [17:0]              in_data,
    input  wire                     ptr_we,
    input  wire [7:0]               ptr_addr,
    input  wire [14:0]              ptr_data,
    input  wire                     wout_we,
    input  wire [10:0]              wout_addr,
    input  wire [7:0]               wout_data,
    input  wire [LANES*16-1:0]      lane_counts,
    input  wire                     clear_state,
    input  wire                     start,
    output wire                     busy,
    output reg                      done,
    output reg  [3:0]               class_out,
    output wire [159:0]             scores_bus,
    output reg  [15:0]              hidden_spikes_total,
    output reg  [15:0]              input_spikes_total,
    input  wire [5:0]               trace_addr,
    output wire [31:0]              trace_data,
    output wire [6:0]               trace_count,
    output reg  [9:0]               pixel_addr,
    input wire [7:0] pixel_data,
    input wire [13:0] obs_addr,
    output reg [17:0] obs_data
);
    localparam [4:0] S_IDLE = 5'd0;
    localparam [4:0] S_PIX_ADDR = 5'd1;
    localparam [4:0] S_PIX_WAIT = 5'd2;
    localparam [4:0] S_PIX_SET = 5'd3;
    localparam [4:0] S_IN_START = 5'd4;
    localparam [4:0] S_IN_ARM = 5'd5;
    localparam [4:0] S_IN_WAIT = 5'd6;
    localparam [4:0] S_H_START = 5'd7;
    localparam [4:0] S_H_ARM = 5'd8;
    localparam [4:0] S_H_WAIT = 5'd9;
    localparam [4:0] S_TRACE = 5'd10;
    localparam [4:0] S_OUT_START = 5'd11;
    localparam [4:0] S_OUT_ARM = 5'd12;
    localparam [4:0] S_OUT_WAIT = 5'd13;
    localparam [4:0] S_ACCUM = 5'd14;
    localparam [4:0] S_NEXT = 5'd15;
    localparam [4:0] S_DONE = 5'd16;

    reg [4:0] state;
    reg [4:0] step;
    reg [9:0] pixel_index;
    reg [INPUTS-1:0] input_spikes_reg;
    reg phase_start;
    reg [1:0] phase_code;
    reg clear_pulse;
    reg [LANES*PER_LANE-1:0] lane_spikes_flat;
    wire [HIDDEN-1:0] all_spikes;
    wire [LANES*240-1:0] lane_partial_flat;
    wire [LANES-1:0] lane_done;
    wire [LANES-1:0] lane_busy;
    reg signed [15:0] scores [0:9];
    (* ram_style="distributed" *) reg [31:0] trace_mem [0:63];
    reg [31:0] trace_data_q;
    reg [6:0] trace_len;
    reg [10:0] scan_index;

    // Native E6 taps. Address = bank, region, offset. Cells use {step,id},
    // inputs use step*98 + byte, scores use {step,4'b0,class}.
    // Capture has no ready signal and cannot stall the engine.
    wire [15:0] pixel_threshold = (step + 1) * (256 / TIME_STEPS);
    reg obs_bank;
    reg [13:0] obs_a;
    wire [17:0] cell_out [0:(LANES>1 ? LANES-1 : 1)];
    wire [7:0] pix_out;
    reg [6:0] pix_shift;
    wire [159:0] scores_out;
    wire [6:0] pix_byte=pixel_index[9:3];
    wire [9:0] packed_addr=step[2:0]*10'd98+pix_byte;
    always @(posedge clk) begin
      if(rst) obs_bank <= 1;
      else if(start && !busy) obs_bank <= !obs_bank;
      if(state==S_PIX_SET) pix_shift <= {({8'd0,pixel_data} >= pixel_threshold),pix_shift[6:1]};
      obs_a <= obs_addr;
    end
    af_ram_sdp #(.DATA_BITS(8),.ADDR_BITS(11)) input_history (
      .clk(clk),.wr_en(!rst && state==S_PIX_SET && pixel_index[2:0]==7),
      .wr_addr({obs_bank,packed_addr}),.wr_data({({8'd0,pixel_data} >= pixel_threshold),pix_shift}),
      .rd_en(1'b1),.rd_addr({obs_addr[13],obs_addr[9:0]}),.rd_data(pix_out));
    af_ram_sdp #(.DATA_BITS(160),.ADDR_BITS(4)) score_history (
      .clk(clk),.wr_en(!rst && state==S_NEXT), .wr_addr({obs_bank,step[2:0]}),.wr_data(scores_bus),
      .rd_en(1'b1),.rd_addr({obs_addr[13],obs_addr[10:8]}),.rd_data(scores_out));
    always @* case(obs_a[12:11])
      0: obs_data=obs_a[7]?cell_out[1]:cell_out[0];
      1: obs_data={10'd0,pix_out};
      2: obs_data={2'd0,scores_out[obs_a[3:0]*16 +:16]};
      default: obs_data=0;
    endcase
    assign all_spikes = lane_spikes_flat;
    assign scores_bus = {scores[9], scores[8], scores[7], scores[6], scores[5], scores[4], scores[3], scores[2], scores[1], scores[0]};
    assign trace_data = trace_data_q;
    assign trace_count = trace_len;
    assign busy = (state != S_IDLE) && (state != S_DONE);

    always @(posedge clk) trace_data_q <= trace_mem[trace_addr];


    function signed [15:0] clip16;
        input signed [31:0] value;
        begin
            if (value > 32767) clip16 = 16'sd32767;
            else if (value < -32768) clip16 = -16'sd32768;
            else clip16 = value[15:0];
        end
    endfunction

    genvar l;
    generate
        for (l = 0; l < LANES; l = l + 1) begin : g_lane
            snn_lane #(
                .LANE_ID(l),
                .HIDDEN_TOTAL(HIDDEN),
                .PER_LANE(PER_LANE),
                .LOCAL_CAP(LOCAL_CAP),
                .INPUTS(INPUTS),
                .DATA_BITS(DATA_BITS),
                .THRESHOLD(THRESHOLD),
                .LEAK_SHIFT(LEAK_SHIFT),
                .REFRACTORY(REFRACTORY),
                .ADDR_W(ADDR_W),
                .CSR_MODE(CSR_MODE)
            ) lane (
                .clk(clk),
                .rst(rst),
                .load_we(load_we && (load_lane == l)),
                .load_addr(load_addr),
                .load_data(load_data),
                .counts_we(counts_we),
                .count_value(lane_counts[l*16 +: 16]),
                .in_we(in_we && (load_lane == l)), .in_addr(in_addr), .in_data(in_data),
                .ptr_we(ptr_we && (load_lane == l)), .ptr_addr(ptr_addr), .ptr_data(ptr_data),
                .wout_we(wout_we && (load_lane == l)), .wout_addr(wout_addr), .wout_data(wout_data),
                .clear_state(clear_state || clear_pulse),
                .wr_step({obs_bank,step[2:0]}), .obs_read({obs_addr[13],obs_addr[10:8],obs_addr[6:0]}),
                .obs_cell(cell_out[l]),.phase_start(phase_start),
                .phase_code(phase_code),
                .input_spikes(input_spikes_reg),
                .hidden_spikes_bus(all_spikes),
                .busy(lane_busy[l]),
                .done(lane_done[l]),
                .local_spikes(lane_spikes_flat[l*PER_LANE +: PER_LANE]),
                .partial_scores(lane_partial_flat[l*240 +: 240]),
                .lane_count()
            );
        end
    endgenerate

    reg signed [31:0] step_sum [0:9];
    integer k, s;
    always @* begin
        for (k = 0; k < 10; k = k + 1) begin
            step_sum[k] = 0;
            for (s = 0; s < LANES; s = s + 1)
                step_sum[k] = step_sum[k] + $signed(lane_partial_flat[(s*10+k)*24 +: 24]);
        end
    end

    integer best_i;
    reg [3:0] best_class;
    always @* begin
        best_class = 4'd0;
        for (best_i = 1; best_i < 10; best_i = best_i + 1)
            if ($signed(scores[best_i]) > $signed(scores[best_class])) best_class = best_i[3:0];
    end

    integer j;
    always @(posedge clk) begin
        if (rst) begin
            state <= S_IDLE;
            step <= 5'd0;
            pixel_index <= 10'd0;
            pixel_addr <= 10'd0;
            input_spikes_reg <= {INPUTS{1'b0}};
            phase_start <= 1'b0;
            phase_code <= 2'd0;
            clear_pulse <= 1'b0;
            done <= 1'b0;
            class_out <= 4'd0;
            hidden_spikes_total <= 16'd0;
            input_spikes_total <= 16'd0;
            trace_len <= 7'd0;
            scan_index <= 11'd0;
            for (j = 0; j < 10; j = j + 1) scores[j] <= 16'sd0;
        end else begin
            phase_start <= 1'b0;
            clear_pulse <= 1'b0;
            if (clear_state) begin
                for (j = 0; j < 10; j = j + 1) scores[j] <= 16'sd0;
                trace_len <= 7'd0;
                hidden_spikes_total <= 16'd0;
                input_spikes_total <= 16'd0;
                class_out <= 4'd0;
            end
            if (start && !busy) begin
                clear_pulse <= 1'b1;
                done <= 1'b0;
                step <= 5'd0;
                pixel_index <= 10'd0;
                pixel_addr <= 10'd0;
                input_spikes_reg <= {INPUTS{1'b0}};
                hidden_spikes_total <= 16'd0;
                input_spikes_total <= 16'd0;
                trace_len <= 7'd0;
                scan_index <= 11'd0;
                for (j = 0; j < 10; j = j + 1) scores[j] <= 16'sd0;
                state <= S_PIX_ADDR;
            end else begin
                case (state)
                    S_IDLE: done <= 1'b0;
                    S_PIX_ADDR: begin
                        pixel_addr <= pixel_index;
                        state <= S_PIX_WAIT;
                    end
                    S_PIX_WAIT: state <= S_PIX_SET;
                    S_PIX_SET: begin
                        input_spikes_reg[pixel_index] <= ({8'd0, pixel_data} >= pixel_threshold);
                        if ({8'd0, pixel_data} >= pixel_threshold)
                            input_spikes_total <= input_spikes_total + 16'd1;
                        if (pixel_index + 1 >= INPUTS) state <= S_IN_START;
                        else begin
                            pixel_index <= pixel_index + 1'b1;
                            state <= S_PIX_ADDR;
                        end
                    end
                    S_IN_START: begin
                        phase_code <= 2'd0;
                        phase_start <= 1'b1;
                        state <= S_IN_ARM;
                    end
                    S_IN_ARM: state <= S_IN_WAIT;
                    S_IN_WAIT: begin
                        if (lane_done == {LANES{1'b1}}) state <= S_H_START;
                    end
                    S_H_START: begin
                        phase_code <= 2'd1;
                        phase_start <= 1'b1;
                        state <= S_H_ARM;
                    end
                    S_H_ARM: state <= S_H_WAIT;
                    S_H_WAIT: begin
                        if (lane_done == {LANES{1'b1}}) begin
                            scan_index <= 11'd0;
                            state <= S_TRACE;
                        end
                    end
                    S_TRACE: begin
                        if (scan_index >= HIDDEN) state <= S_OUT_START;
                        else begin
                            if (all_spikes[scan_index[9:0]]) begin
                                hidden_spikes_total <= hidden_spikes_total + 1'b1;
                                if (trace_len < 7'd64) begin
                                    trace_mem[trace_len[5:0]] <= (scan_index * 32'd256) | {27'd0, step};
                                    trace_len <= trace_len + 1'b1;
                                end
                            end
                            scan_index <= scan_index + 1'b1;
                        end
                    end
                    S_OUT_START: begin
                        phase_code <= 2'd2;
                        phase_start <= 1'b1;
                        state <= S_OUT_ARM;
                    end
                    S_OUT_ARM: state <= S_OUT_WAIT;
                    S_OUT_WAIT: begin
                        if (lane_done == {LANES{1'b1}}) state <= S_ACCUM;
                    end
                    S_ACCUM: begin
                        for (j = 0; j < 10; j = j + 1) scores[j] <= clip16(scores[j] + step_sum[j]);
                        state <= S_NEXT;
                    end
                    S_NEXT: begin
                        if (step + 1 >= TIME_STEPS) state <= S_DONE;
                        else begin
                            step <= step + 1'b1;
                            pixel_index <= 10'd0;
                            pixel_addr <= 10'd0;
                            input_spikes_reg <= {INPUTS{1'b0}};
                            state <= S_PIX_ADDR;
                        end
                    end
                    S_DONE: begin
                        class_out <= best_class;
                        done <= 1'b1;
                        state <= S_IDLE;
                    end
                    default: state <= S_IDLE;
                endcase
            end
        end
    end
endmodule

`default_nettype wire

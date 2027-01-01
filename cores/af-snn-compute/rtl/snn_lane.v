// SPDX-License-Identifier: Apache-2.0
`default_nettype none

module snn_lane #(
    parameter integer LANE_ID = 0,
    parameter integer HIDDEN_TOTAL = 256,
    parameter integer PER_LANE = 128,
    parameter integer LOCAL_CAP = 8192,
    parameter integer INPUTS = 784,
    parameter integer DATA_BITS = 16,
    parameter integer THRESHOLD = 1024,
    parameter integer LEAK_SHIFT = 3,
    parameter integer REFRACTORY = 2,
    parameter integer ADDR_W = 13,
    parameter integer CSR_MODE = 0
) (
    input  wire                    clk,
    input  wire                    rst,
    input  wire                    load_we,
    input  wire [ADDR_W-1:0]       load_addr,
    input  wire [31:0]             load_data,
    input  wire                    counts_we,
    input  wire [15:0]             count_value,
    input  wire                    in_we,
    input  wire [ADDR_W-1:0]       in_addr,
    input  wire [17:0]             in_data,
    input  wire                    ptr_we,
    input  wire [7:0]              ptr_addr,
    input  wire [14:0]             ptr_data,
    input  wire                    wout_we,
    input  wire [10:0]             wout_addr,
    input  wire [7:0]              wout_data,
    input  wire                    clear_state,
    input wire [3:0] wr_step,
    input wire [10:0] obs_read,
    output wire [17:0] obs_cell,
    input  wire                    phase_start,
    input  wire [1:0]              phase_code,
    input  wire [INPUTS-1:0]       input_spikes,
    input  wire [HIDDEN_TOTAL-1:0] hidden_spikes_bus,
    output wire                    busy,
    output reg                     done,
    output wire [PER_LANE-1:0]     local_spikes,
    output wire [239:0]            partial_scores,
    output wire [15:0]             lane_count
);
    localparam integer P_W = $clog2(PER_LANE);
    localparam [5:0] S_IDLE = 6'd0;
    localparam [5:0] S_IN_CLEAR = 6'd1;
    localparam [5:0] S_IN_PIPE = 6'd2;
    localparam [5:0] S_OUT_PIPE = 6'd3;
    localparam [5:0] S_H_RADDR = 6'd6;
    localparam [5:0] S_H_CUR = 6'd7;
    localparam [5:0] S_H_ISSUE = 6'd8;
    localparam [5:0] S_H_WAIT = 6'd9;
    localparam [5:0] S_FINISH = 6'd12;
    localparam [5:0] S_SCAN_ADDR = 6'd4;
    localparam [5:0] S_SCAN_WAIT = 6'd5;
    localparam [5:0] S_C_IN_PTR0_W = 6'd16;
    localparam [5:0] S_C_IN_PTR0_L = 6'd17;
    localparam [5:0] S_C_IN_PTR_ADDR = 6'd21;
    localparam [5:0] S_C_IN_PTR_WAIT = 6'd22;
    localparam [5:0] S_C_IN_PTR_LAT = 6'd23;
    localparam [5:0] S_C_IN_STREAM = 6'd24;
    localparam [5:0] S_C_IN_NEXT = 6'd25;
    localparam [5:0] S_C_OUT_STREAM = 6'd26;

    reg [5:0] state;
    reg [15:0] syn_count;
    reg [15:0] in_count;
    reg weights_dirty;
    reg in_count_valid;
    reg scan_done;
    reg [ADDR_W-1:0] index;
    reg [15:0] proc_index;
    reg pipe_valid;
    reg [P_W-1:0] clr_idx;
    reg [9:0] h_index;
    reg signed [DATA_BITS-1:0] v_q;
    reg [7:0] r_q;
    wire [31:0] word_q;
    reg signed [23:0] cur_mem [0:PER_LANE-1];
    (* ram_style="distributed" *) reg signed [DATA_BITS-1:0] v_mem [0:PER_LANE-1];
    reg [7:0] r_mem [0:PER_LANE-1];
    reg [PER_LANE-1:0] state_valid;
    reg [PER_LANE-1:0] spikes_reg;
    reg signed [23:0] out_acc [0:9];

    wire [3:0] rec_kind = word_q[31:28];
    wire [9:0] rec_src = word_q[27:18];
    wire [8:0] rec_dst = word_q[17:9];
    wire signed [7:0] rec_weight = $signed(word_q[8:1]);
    wire signed [23:0] weight_ext = {{16{rec_weight[7]}}, rec_weight};
    wire [P_W-1:0] local_index = rec_dst[P_W-1:0];
    wire in_lane_match = (rec_kind == 4'd0) && (rec_dst < HIDDEN_TOTAL) &&
                         ((rec_dst / PER_LANE) == LANE_ID) && (rec_src < INPUTS) &&
                         input_spikes[rec_src[9:0]];
    wire current_hidden = (rec_src < HIDDEN_TOTAL) && hidden_spikes_bus[rec_src[9:0]];

    wire signed [23:0] cur_q;
    wire [17:0] in_word_q;
    wire [14:0] ptr_word_q;
    wire signed [7:0] wout_word_q;
    reg [ADDR_W-1:0] csr_in_rd_addr;
    reg [7:0] ptr_rd_addr;
    reg [10:0] wout_rd_addr;
    reg in_v;
    reg [15:0] in_issue_left;
    reg [P_W-1:0] ldst;
    reg [14:0] grp_start_q;
    reg signed [23:0] grp_acc;
    reg [15:0] w_issue_left;
    reg w_v;
    reg [3:0] w_oc;
    reg [3:0] w_oc_d;
    reg [7:0] w_oh;
    reg w_hs_d;

    wire signed [23:0] in_w_ext = {{16{in_word_q[7]}}, in_word_q[7:0]};
    wire signed [23:0] in_w_delta = ((in_word_q[17:8] < INPUTS) && input_spikes[in_word_q[17:8]]) ? in_w_ext : 24'sd0;
    wire signed [23:0] wout_w_ext = {{16{wout_word_q[7]}}, wout_word_q};
    wire [PER_LANE-1:0] my_hidden_spikes = hidden_spikes_bus[LANE_ID*PER_LANE +: PER_LANE];
    wire [14:0] csr_grp_end_eff = (ptr_word_q > grp_start_q) ? ptr_word_q : grp_start_q;
    wire signed [23:0] grp_final_sum = grp_acc + in_w_delta;

    wire [P_W-1:0] cur_addr_c = (CSR_MODE == 0 && state == S_IN_PIPE) ? local_index : h_index[P_W-1:0];
    assign cur_q = cur_mem[cur_addr_c];
    wire cur_we_c = (CSR_MODE != 0)
        ? ((state == S_C_IN_PTR_LAT && csr_grp_end_eff == grp_start_q) ||
           (state == S_C_IN_STREAM && in_v && in_issue_left == 16'd0))
        : ((state == S_IN_CLEAR) || ((state == S_IN_PIPE) && pipe_valid && in_lane_match));
    wire [P_W-1:0] cur_waddr_c = (CSR_MODE != 0) ? ldst
        : ((state == S_IN_CLEAR) ? clr_idx : local_index);
    wire signed [23:0] cur_wdata_c = (CSR_MODE != 0)
        ? ((state == S_C_IN_PTR_LAT) ? 24'sd0 : grp_final_sum)
        : ((state == S_IN_CLEAR) ? 24'sd0 : (cur_q + weight_ext));

    generate
        if (CSR_MODE == 0) begin : g_syn32
            reg [31:0] syn_mem [0:LOCAL_CAP-1];
            reg [31:0] word_q_r;
            assign word_q = word_q_r;
            always @(posedge clk) begin
                if (load_we) syn_mem[load_addr] <= load_data;
                word_q_r <= syn_mem[index];
            end
        end else begin : g_no_syn32
            assign word_q = 32'd0;
        end
        if (CSR_MODE != 0) begin : g_csr_mem
            reg [17:0] in_mem [0:LOCAL_CAP-1];
            reg [14:0] ptr_mem [0:PER_LANE];
            reg signed [7:0] w_out_mem [0:PER_LANE*10-1];
            reg [17:0] in_word_q_r;
            reg [14:0] ptr_word_q_r;
            reg signed [7:0] wout_word_q_r;
            assign in_word_q = in_word_q_r;
            assign ptr_word_q = ptr_word_q_r;
            assign wout_word_q = wout_word_q_r;
            always @(posedge clk) begin
                if (in_we) in_mem[in_addr] <= in_data;
                in_word_q_r <= in_mem[csr_in_rd_addr];
            end
            always @(posedge clk) begin
                if (ptr_we) ptr_mem[ptr_addr] <= ptr_data;
                ptr_word_q_r <= ptr_mem[ptr_rd_addr];
            end
            always @(posedge clk) begin
                if (wout_we) w_out_mem[wout_addr] <= wout_data;
                wout_word_q_r <= w_out_mem[wout_rd_addr];
            end
        end else begin : g_no_csr_mem
            assign in_word_q = 18'd0;
            assign ptr_word_q = 15'd0;
            assign wout_word_q = 8'sd0;
        end
    endgenerate

    always @(posedge clk) begin
        if (cur_we_c) cur_mem[cur_waddr_c] <= cur_wdata_c;
    end

    function signed [15:0] clip16;
        input signed [23:0] value;
        begin
            if (value > 32767) clip16 = 16'sd32767;
            else if (value < -32768) clip16 = -16'sd32768;
            else clip16 = value[15:0];
        end
    endfunction

    wire lif_s_ready;
    wire signed [DATA_BITS-1:0] lif_m_v;
    wire lif_m_spike;
    wire [7:0] lif_m_refrac;
    wire lif_m_valid;
    wire [15:0] lif_m_dst_id;
    wire [31:0] lif_m_timestamp;
    wire signed [15:0] current_clipped = clip16(cur_q);

    wire signed [16:0] observed_sum;
    wire [1:0] observed_hold;
    // Valid for fixed E6 domain. Tuple compression only. No repeated integration.
    wire clip_low = observed_sum < -17'sd32768;
    wire [17:0] obs_pack = (|observed_hold) ? {2'd3,14'd0,observed_hold} :
                           lif_m_spike ? {2'd1,observed_sum[15:0]} :
                           clip_low ? {2'd2,observed_sum[15:0]} : {2'd0,lif_m_v};
    af_ram_sdp #(.DATA_BITS(18),.ADDR_BITS(11)) history (
      .clk(clk), .wr_en(!rst && state==S_H_WAIT && lif_m_valid),
      .wr_addr({wr_step,h_index[6:0]}),
      .wr_data(obs_pack),
      .rd_en(1'b1), .rd_addr(obs_read),.rd_data(obs_cell));
    af_lif #(
        .DATA_BITS(DATA_BITS),
        .LEAK_SHIFT(LEAK_SHIFT),
        .THRESHOLD(THRESHOLD),
        .REFRACTORY(REFRACTORY)
    ) lif (
        .clk(clk),
        .rst(rst),
        .s_valid(state == S_H_ISSUE),
        .s_ready(lif_s_ready),
        .s_v(state_valid[h_index[P_W-1:0]] ? v_q : {DATA_BITS{1'b0}}),
        .s_current(current_clipped),
        .s_refrac(state_valid[h_index[P_W-1:0]] ? r_q : 8'd0),
        .s_dst_id({6'd0, h_index}),
        .s_timestamp(32'd0),
        .observed_sum(observed_sum), .observed_hold(observed_hold), .m_valid(lif_m_valid),
        .m_ready(1'b1),
        .m_v(lif_m_v),
        .m_spike(lif_m_spike),
        .m_refrac(lif_m_refrac),
        .m_dst_id(lif_m_dst_id),
        .m_timestamp(lif_m_timestamp)
    );

    always @(posedge clk) begin
        if (state == S_H_RADDR) begin
            v_q <= v_mem[h_index[P_W-1:0]];
            r_q <= r_mem[h_index[P_W-1:0]];
        end
    end

    assign busy = (state != S_IDLE);
    assign local_spikes = spikes_reg;
    assign lane_count = syn_count;

    genvar g;
    generate
        for (g = 0; g < 10; g = g + 1) begin : g_scores
            assign partial_scores[g*24 +: 24] = out_acc[g];
        end
    endgenerate

    always @(posedge clk) begin
        if (rst) syn_count <= 16'd0;
        else if (counts_we) syn_count <= count_value > LOCAL_CAP ? LOCAL_CAP[15:0] : count_value;
    end

    always @(posedge clk) begin
        if (rst) begin
            weights_dirty <= 1'b1;
            in_count_valid <= 1'b0;
        end else if (load_we) begin
            weights_dirty <= 1'b1;
        end
    end

    integer i;
    always @(posedge clk) begin
        if (rst) begin
            state <= S_IDLE;
            index <= {ADDR_W{1'b0}};
            proc_index <= 16'd0;
            pipe_valid <= 1'b0;
            clr_idx <= {P_W{1'b0}};
            h_index <= 10'd0;
            done <= 1'b1;
            state_valid <= {PER_LANE{1'b0}};
            spikes_reg <= {PER_LANE{1'b0}};
            for (i = 0; i < 10; i = i + 1) out_acc[i] <= 24'sd0;
            csr_in_rd_addr <= {ADDR_W{1'b0}};
            ptr_rd_addr <= 8'd0;
            wout_rd_addr <= 11'd0;
            in_v <= 1'b0;
            in_issue_left <= 16'd0;
            ldst <= {P_W{1'b0}};
            grp_start_q <= 15'd0;
            grp_acc <= 24'sd0;
            w_issue_left <= 16'd0;
            w_v <= 1'b0;
            w_oc <= 4'd0;
            w_oc_d <= 4'd0;
            w_oh <= 8'd0;
            w_hs_d <= 1'b0;
        end else begin
            if (clear_state) begin
                state_valid <= {PER_LANE{1'b0}};
                spikes_reg <= {PER_LANE{1'b0}};
            end
            if (phase_start) begin
                done <= 1'b0;
                pipe_valid <= 1'b0;
                if (phase_code == 2'd0) begin
                    in_v <= 1'b0;
                    if (CSR_MODE != 0) begin
                        ptr_rd_addr <= 8'd0;
                        state <= S_C_IN_PTR0_W;
                    end else if (weights_dirty || !in_count_valid) begin
                        index <= {ADDR_W{1'b0}};
                        in_count <= 16'd0;
                        scan_done <= 1'b0;
                        state <= S_SCAN_ADDR;
                    end else begin
                        clr_idx <= {P_W{1'b0}};
                        state <= S_IN_CLEAR;
                    end
                end else if (phase_code == 2'd1) begin
                    h_index <= 10'd0;
                    spikes_reg <= {PER_LANE{1'b0}};
                    state <= S_H_RADDR;
                end else if (phase_code == 2'd2) begin
                    for (i = 0; i < 10; i = i + 1) out_acc[i] <= 24'sd0;
                    if (CSR_MODE != 0) begin
                        wout_rd_addr <= 11'd0;
                        w_issue_left <= PER_LANE*10;
                        w_v <= 1'b0;
                        w_oc <= 4'd0;
                        w_oh <= 8'd0;
                        state <= S_C_OUT_STREAM;
                    end else if (syn_count <= in_count) begin
                        state <= S_FINISH;
                    end else begin
                        index <= in_count[ADDR_W-1:0];
                        proc_index <= in_count;
                        pipe_valid <= 1'b0;
                        state <= S_OUT_PIPE;
                    end
                end
            end else begin
                case (state)
                    S_IDLE: done <= 1'b1;
                    S_SCAN_ADDR: begin
                        if (syn_count == 16'd0 || index >= syn_count[ADDR_W-1:0]) begin
                            in_count_valid <= 1'b1;
                            weights_dirty <= 1'b0;
                            clr_idx <= {P_W{1'b0}};
                            state <= S_IN_CLEAR;
                        end else begin
                            state <= S_SCAN_WAIT;
                        end
                    end
                    S_SCAN_WAIT: begin
                        if (word_q[31:28] == 4'd0) begin
                            in_count <= index + 16'd1;
                            index <= index + 1'b1;
                            state <= S_SCAN_ADDR;
                        end else begin
                            in_count_valid <= 1'b1;
                            weights_dirty <= 1'b0;
                            clr_idx <= {P_W{1'b0}};
                            state <= S_IN_CLEAR;
                        end
                    end
                    S_IN_CLEAR: begin
                        if (clr_idx + 1 >= PER_LANE) begin
                            if (syn_count == 0 || in_count == 0) begin
                                state <= S_FINISH;
                            end else begin
                                index <= {ADDR_W{1'b0}};
                                proc_index <= 16'd0;
                                pipe_valid <= 1'b0;
                                state <= S_IN_PIPE;
                            end
                        end else clr_idx <= clr_idx + 1'b1;
                    end
                    S_IN_PIPE: begin
                        if (index < in_count[ADDR_W-1:0] || index < syn_count[ADDR_W-1:0]) begin
                            if (proc_index < in_count) index <= index + 1'b1;
                        end
                        if (pipe_valid) begin
                            if (proc_index + 16'd1 >= in_count) begin
                                pipe_valid <= 1'b0;
                                state <= S_FINISH;
                            end else begin
                                proc_index <= proc_index + 16'd1;
                            end
                        end else begin
                            pipe_valid <= 1'b1;
                        end
                    end
                    S_C_IN_PTR0_W: state <= S_C_IN_PTR0_L;
                    S_C_IN_PTR0_L: begin
                        grp_start_q <= ptr_word_q;
                        ldst <= {P_W{1'b0}};
                        state <= S_C_IN_PTR_ADDR;
                    end
                    S_C_IN_PTR_ADDR: begin
                        ptr_rd_addr <= {1'b0, ldst} + 8'd1;
                        state <= S_C_IN_PTR_WAIT;
                    end
                    S_C_IN_PTR_WAIT: state <= S_C_IN_PTR_LAT;
                    S_C_IN_PTR_LAT: begin
                        csr_in_rd_addr <= grp_start_q[ADDR_W-1:0];
                        in_issue_left <= {1'd0, csr_grp_end_eff} - {1'd0, grp_start_q};
                        grp_start_q <= csr_grp_end_eff;
                        grp_acc <= 24'sd0;
                        in_v <= 1'b0;
                        if (csr_grp_end_eff == grp_start_q) state <= S_C_IN_NEXT;
                        else state <= S_C_IN_STREAM;
                    end
                    S_C_IN_STREAM: begin
                        if (in_issue_left != 16'd0) begin
                            csr_in_rd_addr <= csr_in_rd_addr + 1'b1;
                            in_issue_left <= in_issue_left - 16'd1;
                            in_v <= 1'b1;
                        end else begin
                            in_v <= 1'b0;
                        end
                        if (in_v) begin
                            if (in_issue_left == 16'd0) state <= S_C_IN_NEXT;
                            else grp_acc <= grp_acc + in_w_delta;
                        end
                    end
                    S_C_IN_NEXT: begin
                        in_v <= 1'b0;
                        if (ldst >= PER_LANE - 1) state <= S_FINISH;
                        else begin
                            ldst <= ldst + 1'b1;
                            state <= S_C_IN_PTR_ADDR;
                        end
                    end
                    S_C_OUT_STREAM: begin
                        if (w_issue_left != 16'd0) begin
                            wout_rd_addr <= wout_rd_addr + 11'd1;
                            w_issue_left <= w_issue_left - 16'd1;
                            w_oc_d <= w_oc;
                            w_hs_d <= my_hidden_spikes[w_oh];
                            w_v <= 1'b1;
                            if (w_oc == 4'd9) begin
                                w_oc <= 4'd0;
                                w_oh <= w_oh + 8'd1;
                            end else begin
                                w_oc <= w_oc + 4'd1;
                            end
                        end else begin
                            w_v <= 1'b0;
                        end
                        if (w_v) begin
                            if (w_hs_d) out_acc[w_oc_d] <= out_acc[w_oc_d] + wout_w_ext;
                            if (w_issue_left == 16'd0) state <= S_FINISH;
                        end
                    end
                    S_H_RADDR: state <= S_H_CUR;
                    S_H_CUR: state <= S_H_ISSUE;
                    S_H_ISSUE: state <= S_H_WAIT;
                    S_H_WAIT: begin
                        if (lif_m_valid) begin
                            v_mem[h_index[P_W-1:0]] <= lif_m_v;
                            r_mem[h_index[P_W-1:0]] <= lif_m_refrac;
                            state_valid[h_index[P_W-1:0]] <= 1'b1;
                            spikes_reg[h_index[P_W-1:0]] <= lif_m_spike;
                            if (h_index + 1 >= PER_LANE) state <= S_FINISH;
                            else begin
                                h_index <= h_index + 1'b1;
                                state <= S_H_RADDR;
                            end
                        end
                    end
                    S_OUT_PIPE: begin
                        if (proc_index < syn_count && index < syn_count[ADDR_W-1:0])
                            index <= index + 1'b1;
                        if (pipe_valid) begin
                            if (rec_kind == 4'd1 && rec_dst < 10 && current_hidden)
                                out_acc[rec_dst[3:0]] <= out_acc[rec_dst[3:0]] + weight_ext;
                            if (proc_index + 16'd1 >= syn_count) begin
                                pipe_valid <= 1'b0;
                                state <= S_FINISH;
                            end else begin
                                proc_index <= proc_index + 16'd1;
                            end
                        end else begin
                            pipe_valid <= 1'b1;
                        end
                    end
                    S_FINISH: begin
                        done <= 1'b1;
                        pipe_valid <= 1'b0;
                        state <= S_IDLE;
                    end
                    default: state <= S_IDLE;
                endcase
            end
        end
    end
endmodule

`default_nettype wire

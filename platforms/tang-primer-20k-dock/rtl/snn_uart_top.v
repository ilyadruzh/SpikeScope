// SPDX-License-Identifier: Apache-2.0
`default_nettype none

module snn_uart_top #(
    parameter integer BAUD_DIV = 234,
    parameter integer HIDDEN = 256,
    parameter integer LANES = 2,
    parameter integer TIME_STEPS = 8,
    parameter integer THRESHOLD = 1024,
    parameter integer LEAK_SHIFT = 3,
    parameter integer REFRACTORY = 2,
    parameter integer MAX_SYNAPSES = 16384,
    parameter integer LOCAL_CAP = 8192,
    parameter integer ADDR_W = 13,
    parameter integer BAUD_RATE_HZ = 0,
    parameter integer CSR_MODE = 0,
    parameter integer INPUTS = 784,
    parameter integer RX_IDLE_TIMEOUT_CLKS = 135000,
    parameter integer NATIVE = 0
) (
    input  wire       clk,
    input  wire       rst_n,
    input  wire       uart_rx,
    output wire       uart_tx,
    output wire [5:0] led
);
    localparam [7:0] CMD_INFO = 8'h01;
    localparam [7:0] CMD_STATS = 8'h02;
    localparam [7:0] CMD_LOAD_COUNTS = 8'h03;
    localparam [7:0] CMD_LOAD_BLOCK = 8'h04;
    localparam [7:0] CMD_COMMIT = 8'h05;
    localparam [7:0] CMD_RUN = 8'h06;
    localparam [7:0] CMD_TRACE = 8'h07;
    localparam [7:0] CMD_CLEAR = 8'h08;
    localparam [7:0] CMD_RUN_FMT = 8'h09;
    localparam [7:0] CMD_NATIVE_RUN = 8'h0a;
    localparam [7:0] CMD_NATIVE_PAGE = 8'h0b;
    // The 18-bit tuple codec and the page layout are specific to E6.
    generate
        if (NATIVE && (CSR_MODE != 1 || LANES != 2 || HIDDEN != 256 ||
                INPUTS != 784 || TIME_STEPS != 8 || THRESHOLD != 1024 ||
                LEAK_SHIFT != 3 || REFRACTORY != 2 || ADDR_W != 14 ||
                LOCAL_CAP != 16384 || MAX_SYNAPSES != 32768)) begin : g_bad_native
            invalid_spikescope_native_configuration bad_config();
        end
    endgenerate
    localparam [7:0] CMD_ERROR = 8'hff;

    localparam [5:0] L_RX_SYNC = 6'd0;
    localparam [5:0] L_RX_BODY = 6'd1;
    localparam [5:0] L_DISPATCH = 6'd2;
    localparam [5:0] L_RD_ADDR = 6'd3;
    localparam [5:0] L_RD_WAIT = 6'd4;
    localparam [5:0] L_RD_STORE = 6'd5;
    localparam [5:0] L_COUNTS_APPLY = 6'd6;
    localparam [5:0] L_BLOCK_CHECK = 6'd7;
    localparam [5:0] L_BLOCK_WORD = 6'd8;
    localparam [5:0] L_BLOCK_WRITE_WORD = 6'd9;
    localparam [5:0] L_COMMIT_CHECK = 6'd10;
    localparam [5:0] L_RUN_CHECK = 6'd11;
    localparam [5:0] L_RUN_ARM = 6'd12;
    localparam [5:0] L_RUN_WAIT = 6'd13;
    localparam [5:0] L_FILL = 6'd14;
    localparam [5:0] L_TR_HDR = 6'd15;
    localparam [5:0] L_TR_ADDR = 6'd16;
    localparam [5:0] L_TR_WAIT = 6'd17;
    localparam [5:0] L_TR_LATCH = 6'd18;
    localparam [5:0] L_TR_WRITE = 6'd19;
    localparam [5:0] L_TX_SYNC = 6'd20;
    localparam [5:0] L_TX_SYNC_ARM = 6'd21;
    localparam [5:0] L_TX_B_WAIT = 6'd22;
    localparam [5:0] L_TX_B_ARM = 6'd23;
    localparam [5:0] L_TX_CRC_PREP = 6'd24;
    localparam [5:0] L_TX_CRC_WAIT = 6'd25;
    localparam [5:0] L_RELEASE = 6'd26;
    localparam [5:0] L_CLR_CHECK = 6'd27;
    localparam [5:0] L_RUN_FMT_CHECK = 6'd28;
    localparam [5:0] L_PAGE_CHECK = 29, L_PAGE_HEADER = 30,
                     L_PAGE_WAIT = 31, L_PAGE_STREAM = 32;
    localparam integer PER_LANE_L = HIDDEN / LANES;

    localparam [2:0] RK_ACK = 3'd0;
    localparam [2:0] RK_ERROR = 3'd1;
    localparam [2:0] RK_INFO = 3'd2;
    localparam [2:0] RK_STATS = 3'd3;
    localparam [2:0] RK_RUN = 3'd4;

    reg [7:0] por_q = 8'd0;
    wire por_done = &por_q;
    wire arst = !(rst_n & por_done);
    reg [2:0] rst_sync = 3'b111;
    wire rst = rst_sync[2];
    always @(posedge clk) begin
        if (!por_done) por_q <= por_q + 8'd1;
    end
    always @(posedge clk or posedge arst) begin
        if (arst) rst_sync <= 3'b111;
        else rst_sync <= {rst_sync[1:0], 1'b0};
    end
    wire rx_valid;
    wire [7:0] rx_byte;
    reg tx_start;
    reg [7:0] tx_data;
    wire tx_busy;
    reg [5:0] link_state;

    uart_rx #(.BAUD_DIV(BAUD_DIV), .BAUD_RATE_HZ(BAUD_RATE_HZ)) u_rx (
        .clk(clk), .rst(rst), .rx(uart_rx), .valid(rx_valid), .data(rx_byte)
    );
    uart_tx #(.BAUD_DIV(BAUD_DIV), .BAUD_RATE_HZ(BAUD_RATE_HZ)) u_tx (
        .clk(clk), .rst(rst), .start(tx_start), .data(tx_data), .busy(tx_busy), .tx(uart_tx)
    );

    function [31:0] crc32_byte;
        input [31:0] crc;
        input [7:0] data;
        reg [31:0] c;
        integer b;
        begin
            c = crc ^ data;
            for (b = 0; b < 8; b = b + 1)
                c = c[0] ? (32'hedb88320 ^ (c >> 1)) : (c >> 1);
            crc32_byte = c;
        end
    endfunction

    reg [7:0] rx_mem [0:807];
    reg [7:0] tx_buf [0:(NATIVE ? 715 : 259)];
    reg [15:0] rx_count;
    reg [15:0] expected_total;
    reg [15:0] rx_len;
    reg [31:0] rx_idle_cnt;
    reg [7:0] len_lo;
    reg [7:0] cmd_byte;
    reg [31:0] rx_crc;
    reg [31:0] rx_tail;
    wire [31:0] stored_crc = {rx_tail[7:0], rx_tail[15:8], rx_tail[23:16], rx_tail[31:24]};

    wire rx_wr_en = (link_state == L_RX_BODY) && rx_valid && (rx_count < 16'd808);
    reg [10:0] rd_addr_reg;
    reg [7:0] rx_rd_data;
    wire [9:0] engine_pixel_addr;
    wire engine_busy;
    reg [1:0] run_frame_mode;
    wire native_run = NATIVE && cmd_byte == CMD_NATIVE_RUN;
    wire [10:0] pixel_base = native_run ? 11'd15 : 11'd7;
    wire [10:0] pix_mem_index = (run_frame_mode == 2'd1) ? ({4'd0, engine_pixel_addr[9:3]} + pixel_base)
                                : (run_frame_mode == 2'd2) ? ({2'd0, engine_pixel_addr[9:1]} + pixel_base)
                                : ({1'b0, engine_pixel_addr} + 11'd6);
    wire [10:0] rx_rd_addr = engine_busy ? pix_mem_index : rd_addr_reg;
    wire bmp_bit = rx_rd_data[engine_pixel_addr[2:0]];
    wire [2:0] lvl3 = engine_pixel_addr[0] ? rx_rd_data[2:0] : rx_rd_data[6:4];
    wire [7:0] pixel_data_mux = (run_frame_mode == 2'd1) ? (bmp_bit ? 8'd255 : 8'd0)
                                : (run_frame_mode == 2'd2) ? {lvl3, 5'd0}
                                : rx_rd_data;

    always @(posedge clk) begin
        if (rx_wr_en) rx_mem[rx_count[9:0]] <= rx_byte;
        rx_rd_data <= rx_mem[rx_rd_addr];
    end

    reg [9:0] tx_rd_addr;
    reg [7:0] tx_rd_data;
    reg [8:0] fill_idx;
    reg [15:0] resp_len_reg;
    reg [2:0] resp_kind;
    reg [7:0] ack_cmd_reg;
    reg [15:0] ack_val_reg;
    reg [7:0] err_code_reg;
    reg [15:0] tx_body_len;
    reg [31:0] tx_crc;
    reg [31:0] crc_out;

    reg [1:0] hdr_idx;
    reg [5:0] trace_return;
    reg [5:0] fill_index;
    reg [1:0] tr_byte;
    reg [31:0] word_hold;
    wire [15:0] trace_body_len16 = 16'd1 + {10'd0, trace_return} * 16'd4;
    wire [7:0] tr_word_base = {fill_index[4:0], 2'b00} + 8'd4;

    reg [63:0] uptime;
    reg [31:0] samples_count;
    reg [31:0] spikes_counter;
    reg [31:0] weight_writes;
    reg [15:0] frame_errors;
    reg [15:0] cmd_errors;
    reg weights_ready;
    reg [31:0] syn_sum;
    reg [15:0] sample_id_reg;
    reg [7:0] expected_class_reg;
    reg [31:0] cycles_reg;
    wire [3:0] engine_class;
    wire [159:0] engine_scores;
    wire [15:0] engine_hidden_spikes;
    wire [15:0] engine_input_spikes;

    reg [7:0] arg_buf [0:7];
    // The normal argument buffer retains its first eight bytes. Shift in the
    // entire request identity separately, LSB first, without widening its mux.
    reg [151:0] page_key;
    wire [63:0] run_nonce = page_key[151:88]; // last 8 bytes of the 12-byte RUN header
    reg [143:0] tags [0:1];
    reg [1:0] valid_banks;
    wire selected_bank = !page_key[64]; // run IDs count from 1, banks from 0
    wire [2:0] page_step = page_key[146:144];
    reg [9:0] page_pos;
    reg [13:0] obs_addr;
    wire [17:0] obs_data;
    reg [23:0] packed_bits;
    reg [4:0] bit_count;
    wire [4:0] word_size = obs_addr[12] ? 16 : (obs_addr[11] ? 8 : 18);
    reg tx_wr_en_c;
    reg [9:0] tx_wr_addr_c;
    reg [7:0] tx_wr_data_c;
    reg [7:0] fill_byte;

    always @* begin
        fill_byte = 8'd00;
        case (resp_kind)
            RK_ACK: begin
                case (fill_idx)
                    9'd0: fill_byte = ack_cmd_reg;
                    9'd1: fill_byte = 8'd4;
                    9'd2: fill_byte = 8'd0;
                    9'd3: fill_byte = 8'd0;
                    9'd4: fill_byte = ack_val_reg[7:0];
                    9'd5: fill_byte = ack_val_reg[15:8];
                    default: fill_byte = 8'd0;
                endcase
            end
            RK_ERROR: begin
                case (fill_idx)
                    9'd0: fill_byte = CMD_ERROR;
                    9'd1: fill_byte = 8'd2;
                    9'd2: fill_byte = 8'd0;
                    9'd3: fill_byte = cmd_byte;
                    default: fill_byte = err_code_reg;
                endcase
            end
            RK_INFO: begin
                case (fill_idx)
                    9'd0: fill_byte = CMD_INFO;
                    9'd1: fill_byte = 8'd20;
                    9'd2: fill_byte = 8'd0;
                    9'd3: fill_byte = 8'h53;
                    9'd4: fill_byte = 8'h4e;
                    9'd5: fill_byte = 8'h4e;
                    9'd6: fill_byte = 8'h31;
                    9'd7: fill_byte = 8'd1;
                    9'd8: fill_byte = 8'd1;
                    9'd9: fill_byte = LANES[7:0];
                    9'd10: fill_byte = TIME_STEPS[7:0];
                    9'd11: fill_byte = HIDDEN[7:0];
                    9'd12: fill_byte = HIDDEN[15:8];
                    9'd13: fill_byte = LOCAL_CAP[7:0];
                    9'd14: fill_byte = LOCAL_CAP[15:8];
                    9'd15: fill_byte = MAX_SYNAPSES[7:0];
                    9'd16: fill_byte = MAX_SYNAPSES[15:8];
                    9'd17: fill_byte = THRESHOLD[7:0];
                    9'd18: fill_byte = THRESHOLD[15:8];
                    9'd19: fill_byte = LEAK_SHIFT[7:0];
                    9'd20: fill_byte = REFRACTORY[7:0];
                    9'd21: fill_byte = NATIVE ? 8'hff : (CSR_MODE != 0) ? 8'h7f : 8'h3f;
                    default: fill_byte = 8'h00;
                endcase
            end
            RK_STATS: begin
                if (fill_idx == 9'd0) fill_byte = CMD_STATS;
                else if (fill_idx == 9'd1) fill_byte = 8'd28;
                else if (fill_idx == 9'd2) fill_byte = 8'd0;
                else if (fill_idx >= 9'd3 && fill_idx < 9'd11)
                    fill_byte = uptime[((fill_idx - 9'd3)*8) +: 8];
                else if (fill_idx >= 9'd11 && fill_idx < 9'd15)
                    fill_byte = samples_count[((fill_idx - 9'd11)*8) +: 8];
                else if (fill_idx >= 9'd15 && fill_idx < 9'd19)
                    fill_byte = spikes_counter[((fill_idx - 9'd15)*8) +: 8];
                else if (fill_idx >= 9'd19 && fill_idx < 9'd23)
                    fill_byte = weight_writes[((fill_idx - 9'd19)*8) +: 8];
                else if (fill_idx >= 9'd23 && fill_idx < 9'd25)
                    fill_byte = frame_errors[((fill_idx - 9'd23)*8) +: 8];
                else if (fill_idx >= 9'd25 && fill_idx < 9'd27)
                    fill_byte = cmd_errors[((fill_idx - 9'd25)*8) +: 8];
                else if (fill_idx == 9'd27) fill_byte = {7'd0, engine_busy};
                else if (fill_idx == 9'd28) fill_byte = {7'd0, weights_ready};
                else if (fill_idx == 9'd29) fill_byte = syn_sum[7:0];
                else fill_byte = syn_sum[15:8];
            end
            RK_RUN: begin
                if (fill_idx == 9'd0) fill_byte = native_run ? CMD_NATIVE_RUN : CMD_RUN;
                else if (fill_idx == 9'd1) fill_byte = native_run ? 8'd50 : 8'd34;
                else if (fill_idx == 9'd2) fill_byte = 8'd0;
                else if (fill_idx == 9'd3) fill_byte = 8'd0;
                else if (fill_idx == 9'd4) fill_byte = {4'd0, engine_class};
                else if (fill_idx == 9'd5) fill_byte = sample_id_reg[7:0];
                else if (fill_idx == 9'd6) fill_byte = sample_id_reg[15:8];
                else if (fill_idx >= 9'd7 && fill_idx < 9'd27)
                    fill_byte = engine_scores[((fill_idx - 9'd7)*8) +: 8];
                else if (fill_idx == 9'd27) fill_byte = engine_hidden_spikes[7:0];
                else if (fill_idx == 9'd28) fill_byte = engine_hidden_spikes[15:8];
                else if (fill_idx == 9'd29) fill_byte = engine_input_spikes[7:0];
                else if (fill_idx == 9'd30) fill_byte = engine_input_spikes[15:8];
                else if (fill_idx >= 9'd31 && fill_idx < 9'd35)
                    fill_byte = cycles_reg[((fill_idx - 9'd31)*8) +: 8];
                else if (fill_idx == 9'd35) fill_byte = expected_class_reg;
                else if (fill_idx == 36) fill_byte = (expected_class_reg == 8'hff) ? 8'd0 :
                                 ((expected_class_reg == {4'd0, engine_class}) ? 8'd1 : 8'd0);
                else if (fill_idx < 45) fill_byte = run_nonce[(fill_idx-37)*8 +: 8];
                else if (fill_idx < 49) fill_byte = samples_count[(fill_idx-45)*8 +: 8];
                else fill_byte = weight_writes[(fill_idx-49)*8 +: 8];
            end
            default: fill_byte = 8'd0;
        endcase

        tx_wr_en_c = 1'b0;
        tx_wr_addr_c = 8'd0;
        tx_wr_data_c = 8'd0;
        if (link_state == L_FILL) begin
            tx_wr_en_c = 1'b1;
            tx_wr_addr_c = fill_idx[7:0];
            tx_wr_data_c = fill_byte;
        end else if (NATIVE && link_state == L_PAGE_HEADER) begin
            tx_wr_en_c = 1;
            tx_wr_addr_c = page_pos;
            case (page_pos)
                0: tx_wr_data_c = CMD_NATIVE_PAGE;
                1: tx_wr_data_c = 8'hc9; // 713 bytes
                2: tx_wr_data_c = 8'h02;
                default: tx_wr_data_c = page_key[(page_pos-3)*8 +: 8];
            endcase
        end else if (NATIVE && link_state == L_PAGE_STREAM && bit_count >= 8) begin
            tx_wr_en_c = 1;
            tx_wr_addr_c = page_pos;
            tx_wr_data_c = packed_bits[7:0];
        end else if (link_state == L_TR_HDR) begin
            tx_wr_en_c = 1'b1;
            tx_wr_addr_c = {6'd0, hdr_idx};
            case (hdr_idx)
                2'd0: tx_wr_data_c = CMD_TRACE;
                2'd1: tx_wr_data_c = trace_body_len16[7:0];
                2'd2: tx_wr_data_c = trace_body_len16[15:8];
                default: tx_wr_data_c = {2'd0, trace_return};
            endcase
        end else if (link_state == L_TR_WRITE) begin
            tx_wr_en_c = 1'b1;
            tx_wr_addr_c = tr_word_base + {6'd0, tr_byte};
            case (tr_byte)
                2'd0: tx_wr_data_c = word_hold[7:0];
                2'd1: tx_wr_data_c = word_hold[15:8];
                2'd2: tx_wr_data_c = word_hold[23:16];
                default: tx_wr_data_c = word_hold[31:24];
            endcase
        end
    end

    always @(posedge clk) begin
        if (tx_wr_en_c) tx_buf[tx_wr_addr_c] <= tx_wr_data_c;
        tx_rd_data <= tx_buf[tx_rd_addr];
    end

    reg [15:0] count_reg [0:LANES-1];
    reg counts_we;
    reg load_we;
    reg [1:0] load_lane;
    reg [ADDR_W-1:0] load_addr;
    reg [31:0] load_data;
    reg in_we;
    reg [ADDR_W-1:0] in_waddr;
    reg [17:0] in_wdata;
    reg ptr_we;
    reg [7:0] ptr_waddr;
    reg [14:0] ptr_wdata;
    reg wout_we;
    reg [10:0] wout_waddr;
    reg [7:0] wout_wdata;
    reg clear_engine;
    reg run_start;

    wire [LANES*16-1:0] lane_counts_bus;
    genvar l;
    generate
        for (l = 0; l < LANES; l = l + 1) begin : g_counts
            assign lane_counts_bus[l*16 +: 16] = count_reg[l];
        end
    endgenerate

    integer cs;
    always @* begin
        syn_sum = 32'd0;
        for (cs = 0; cs < LANES; cs = cs + 1) syn_sum = syn_sum + {16'd0, count_reg[cs]};
    end

    wire engine_done;
    wire [6:0] engine_trace_count;
    reg [5:0] engine_trace_addr;
    wire [31:0] engine_trace_data;

    af_snn_compute #(
        .HIDDEN(HIDDEN), .LANES(LANES), .TIME_STEPS(TIME_STEPS), .THRESHOLD(THRESHOLD),
        .LEAK_SHIFT(LEAK_SHIFT), .REFRACTORY(REFRACTORY), .MAX_SYNAPSES(MAX_SYNAPSES),
        .LOCAL_CAP(LOCAL_CAP), .PER_LANE(HIDDEN/LANES), .ADDR_W(ADDR_W),
        .INPUTS(INPUTS), .CSR_MODE(CSR_MODE)
    ) compute (
        .clk(clk), .rst(rst),
        .load_we(load_we), .load_lane(load_lane), .load_addr(load_addr), .load_data(load_data),
        .counts_we(counts_we), .lane_counts(lane_counts_bus),
        .in_we(in_we), .in_addr(in_waddr), .in_data(in_wdata),
        .ptr_we(ptr_we), .ptr_addr(ptr_waddr), .ptr_data(ptr_wdata),
        .wout_we(wout_we), .wout_addr(wout_waddr), .wout_data(wout_wdata),
        .clear_state(clear_engine), .start(run_start),
        .busy(engine_busy), .done(engine_done), .class_out(engine_class),
        .scores_bus(engine_scores), .hidden_spikes_total(engine_hidden_spikes),
        .input_spikes_total(engine_input_spikes),
        .trace_addr(engine_trace_addr), .trace_data(engine_trace_data), .trace_count(engine_trace_count),
        .obs_addr(obs_addr), .obs_data(obs_data),
        .pixel_addr(engine_pixel_addr), .pixel_data(pixel_data_mux)
    );

    // Dock LEDs are active-low: pin 0 lights the LED.
    assign led[0] = ~engine_busy;
    assign led[1] = ~weights_ready;
    assign led[2] = ~tx_busy;
    assign led[3] = ~engine_done;
    assign led[4] = ~rst_n;
    assign led[5] = ~((frame_errors != 0) || (cmd_errors != 0));

    reg [10:0] rd_base;
    reg [4:0] rd_count;
    reg [4:0] rd_idx;
    reg [5:0] rd_return;


    reg [15:0] blk_addr;
    reg [4:0] blk_left;
    reg [4:0] blk_total;
    reg [4:0] blk_word_idx;
    reg blk_preflight;
    reg [1:0] blk_lane;
    reg [63:0] run_epoch;
    wire [15:0] blk_addr_inc = blk_addr + 16'd1;
    wire [10:0] blk_word_base = 11'd7 + {6'd0, blk_word_idx} * 11'd4;

    integer total_counts;
    integer bad_cap;
    integer pval15;
    integer isrc;
    integer pstart;
    integer pcnt;
    integer off14;
    integer berr;
    integer i;

    task begin_ack;
        input [7:0] cmd;
        input [15:0] value;
        begin
            ack_cmd_reg <= cmd;
            ack_val_reg <= value;
            resp_kind <= RK_ACK;
            resp_len_reg <= 16'd4;
            fill_idx <= 9'd0;
            link_state <= L_FILL;
        end
    endtask

    task start_error;
        input [7:0] error_code;
        begin
            cmd_errors <= cmd_errors + 1'b1;
            err_code_reg <= error_code;
            resp_kind <= RK_ERROR;
            resp_len_reg <= 16'd2;
            fill_idx <= 9'd0;
            link_state <= L_FILL;
        end
    endtask

    task begin_read;
        input [10:0] base;
        input [4:0] count;
        input [5:0] ret;
        begin
            rd_base <= base;
            rd_count <= count;
            rd_idx <= 5'd0;
            rd_return <= ret;
            link_state <= L_RD_ADDR;
        end
    endtask

    always @(posedge clk) begin
        if (rst) begin
            link_state <= L_RX_SYNC;
            rx_count <= 16'd0;
            expected_total <= 16'd0;
            rx_len <= 16'd0;
            rx_idle_cnt <= 32'd0;
            len_lo <= 8'd0;
            cmd_byte <= 8'd0;
            rx_crc <= 32'hffffffff;
            rx_tail <= 32'd0;
            rd_addr_reg <= 11'd0;
            tx_start <= 1'b0;
            tx_data <= 8'd0;
            tx_rd_addr <= 8'd0;
            tx_body_len <= 16'd0;
            tx_crc <= 32'hffffffff;
            crc_out <= 32'd0;
            fill_idx <= 9'd0;
            resp_len_reg <= 16'd0;
            resp_kind <= RK_ACK;
            ack_cmd_reg <= 8'd0;
            ack_val_reg <= 16'd0;
            err_code_reg <= 8'd0;
            hdr_idx <= 2'd0;
            trace_return <= 6'd0;
            fill_index <= 6'd0;
            tr_byte <= 2'd0;
            word_hold <= 32'd0;
            counts_we <= 1'b0;
            load_we <= 1'b0;
            load_lane <= 2'd0;
            load_addr <= {ADDR_W{1'b0}};
            load_data <= 32'd0;
            in_we <= 1'b0;
            in_waddr <= {ADDR_W{1'b0}};
            in_wdata <= 18'd0;
            ptr_we <= 1'b0;
            ptr_waddr <= 8'd0;
            ptr_wdata <= 15'd0;
            wout_we <= 1'b0;
            wout_waddr <= 11'd0;
            wout_wdata <= 8'd0;
            clear_engine <= 1'b0;
            run_start <= 1'b0;
            engine_trace_addr <= 6'd0;
            rd_base <= 11'd0;
            rd_count <= 5'd0;
            rd_idx <= 5'd0;
            rd_return <= L_RX_SYNC;
            blk_addr <= 16'd0;
            blk_left <= 5'd0;
            blk_total <= 5'd0;
            blk_word_idx <= 5'd0;
            blk_lane <= 2'd0;
            sample_id_reg <= 16'd0;
            expected_class_reg <= 8'hff;
            cycles_reg <= 32'd0;
            run_epoch <= 64'd0;
            run_frame_mode <= 2'd0;
            uptime <= 64'd0;
            samples_count <= 32'd0;
            valid_banks <= 0;
            spikes_counter <= 32'd0;
            weight_writes <= 32'd0;
            frame_errors <= 16'd0;
            cmd_errors <= 16'd0;
            weights_ready <= 1'b0;
            for (i = 0; i < LANES; i = i + 1) count_reg[i] <= 16'd0;
        end else begin
            tx_start <= 1'b0;
            counts_we <= 1'b0;
            load_we <= 1'b0;
            in_we <= 1'b0;
            ptr_we <= 1'b0;
            wout_we <= 1'b0;
            clear_engine <= 1'b0;
            run_start <= 1'b0;
            if (link_state != L_RX_BODY) rx_idle_cnt <= 32'd0;
            uptime <= uptime + 1'b1;

            case (link_state)
                L_RX_SYNC: begin
                    if (rx_valid && rx_byte == 8'ha5) begin
                        rx_count <= 16'd0;
                        expected_total <= 16'd0;
                        rx_len <= 16'd0;
                        len_lo <= 8'd0;
                        rx_crc <= 32'hffffffff;
                        rx_tail <= 32'd0;
                        link_state <= L_RX_BODY;
                    end
                end
                L_RX_BODY: begin
                    if (rx_valid) begin
                        rx_idle_cnt <= 32'd0;
                        rx_tail <= {rx_tail[23:0], rx_byte};
                        if (rx_count == 0) cmd_byte <= rx_byte;
                        if (rx_count == 1) len_lo <= rx_byte;
                        if (rx_count == 2) begin
                            rx_len <= {rx_byte, len_lo};
                            expected_total <= {rx_byte, len_lo} + 16'd7;
                        end
                        if (rx_count < 3 || rx_count < (rx_len + 3))
                            rx_crc <= crc32_byte(rx_crc, rx_byte);
                        rx_count <= rx_count + 1'b1;
                        if (rx_count == 2 && ({rx_byte, len_lo} > 16'd800)) begin
                            frame_errors <= frame_errors + 1'b1;
                            link_state <= L_RX_SYNC;
                        end else if (rx_count >= 16'd807) begin
                            frame_errors <= frame_errors + 1'b1;
                            link_state <= L_RX_SYNC;
                        end else if (expected_total != 0 && (rx_count + 1 >= expected_total))
                            link_state <= L_DISPATCH;
                    end else if (rx_idle_cnt >= RX_IDLE_TIMEOUT_CLKS - 1) begin
                        rx_idle_cnt <= 32'd0;
                        frame_errors <= frame_errors + 1'b1;
                        link_state <= L_RX_SYNC;
                    end else begin
                        rx_idle_cnt <= rx_idle_cnt + 1'b1;
                    end
                end
                L_DISPATCH: begin
                    if (stored_crc != ~rx_crc) begin
                        frame_errors <= frame_errors + 1'b1;
                        err_code_reg <= 8'd1;
                        resp_kind <= RK_ERROR;
                        resp_len_reg <= 16'd2;
                        fill_idx <= 9'd0;
                        link_state <= L_FILL;
                    end else if (engine_busy) begin
                        start_error(8'd4);
                    end else begin
                        case (cmd_byte)
                            CMD_INFO: begin
                                if (rx_len != 0) start_error(8'd7);
                                else begin
                                    resp_kind <= RK_INFO;
                                    resp_len_reg <= 16'd20;
                                    fill_idx <= 9'd0;
                                    link_state <= L_FILL;
                                end
                            end
                            CMD_STATS: begin
                                if (rx_len != 0) start_error(8'd7);
                                else begin
                                    resp_kind <= RK_STATS;
                                    resp_len_reg <= 16'd28;
                                    fill_idx <= 9'd0;
                                    link_state <= L_FILL;
                                end
                            end
                            CMD_LOAD_COUNTS: begin
                                if (rx_len != LANES*2) start_error(8'd7);
                                else begin_read(11'd3, LANES*2, L_COUNTS_APPLY);
                            end
                            CMD_LOAD_BLOCK: begin
                                if (rx_len < 8 || rx_len > 68) start_error(8'd3);
                                else begin_read(11'd3, 5'd4, L_BLOCK_CHECK);
                            end
                            CMD_COMMIT: begin
                                if (rx_len != 2) start_error(8'd7);
                                else begin_read(11'd3, 5'd2, L_COMMIT_CHECK);
                            end
                            CMD_RUN: begin
                                if (rx_len != 787) start_error(8'd7);
                                else if (!weights_ready) start_error(8'd5);
                                else begin_read(11'd3, 5'd3, L_RUN_CHECK);
                            end
                            CMD_RUN_FMT: begin
                                if (rx_len != 16'd102 && rx_len != 16'd396) start_error(8'd7);
                                else if (!weights_ready) start_error(8'd5);
                                else begin_read(11'd3, 5'd4, L_RUN_FMT_CHECK);
                            end
                            CMD_NATIVE_RUN: begin
                                if (!NATIVE) start_error(8'd2);
                                else if (rx_len != 110 && rx_len != 404) start_error(8'd7);
                                else if (!weights_ready) start_error(8'd5);
                                else begin_read(11'd3, 5'd12, L_RUN_FMT_CHECK);
                            end
                            CMD_NATIVE_PAGE: begin
                                if (!NATIVE) start_error(8'd2);
                                else if (rx_len != 19) start_error(8'd7);
                                else begin_read(11'd3, 5'd19, L_PAGE_CHECK);
                            end
                            CMD_TRACE: begin
                                if (rx_len != 0) start_error(8'd7);
                                else begin
                                    trace_return <= engine_trace_count > 7'd32 ? 6'd32 : engine_trace_count[5:0];
                                    hdr_idx <= 2'd0;
                                    link_state <= L_TR_HDR;
                                end
                            end
                            CMD_CLEAR: begin
                                if (rx_len != 1) start_error(8'd7);
                                else begin_read(11'd3, 5'd1, L_CLR_CHECK);
                            end
                            default: start_error(8'd2);
                        endcase
                    end
                end
                L_RD_ADDR: begin
                    rd_addr_reg <= rd_base + {6'd0, rd_idx};
                    link_state <= L_RD_WAIT;
                end
                L_RD_WAIT: link_state <= L_RD_STORE;
                L_RD_STORE: begin
                    if (rd_idx < 8) arg_buf[rd_idx[2:0]] <= rx_rd_data;
                    if (NATIVE) page_key <= {rx_rd_data, page_key[151:8]};
                    if (rd_idx + 1 >= rd_count) link_state <= rd_return;
                    else begin
                        rd_idx <= rd_idx + 1'b1;
                        link_state <= L_RD_ADDR;
                    end
                end
                L_COUNTS_APPLY: begin
                    valid_banks <= 0;
                    total_counts = 0;
                    bad_cap = 0;
                    for (i = 0; i < LANES; i = i + 1) begin
                        total_counts = total_counts + {arg_buf[i*2+1], arg_buf[i*2]};
                        if ({arg_buf[i*2+1], arg_buf[i*2]} > LOCAL_CAP) bad_cap = 1;
                    end
                    if (bad_cap != 0 || total_counts > MAX_SYNAPSES) start_error(8'd6);
                    else begin
                        for (i = 0; i < LANES; i = i + 1)
                            count_reg[i] <= {arg_buf[i*2+1], arg_buf[i*2]};
                        counts_we <= 1'b1;
                        weights_ready <= 1'b0;
                        begin_ack(CMD_LOAD_COUNTS, total_counts[15:0]);
                    end
                end
                L_BLOCK_CHECK: begin
                    valid_banks <= 0;
                    if (arg_buf[3] < 5'd1 || arg_buf[3] > 5'd16 || arg_buf[0] >= LANES ||
                        rx_len != (16'd4 + {11'd0, arg_buf[3]}*16'd4)) begin
                        start_error(8'd3);
                    end else if (CSR_MODE == 0) begin
                        if (({8'd0, arg_buf[2], arg_buf[1]} + {16'd0, arg_buf[3]}) > LOCAL_CAP)
                            start_error(8'd3);
                        else begin
                            load_lane <= arg_buf[0][1:0];
                            blk_lane <= arg_buf[0][1:0];
                            blk_addr <= {arg_buf[2], arg_buf[1]};
                            blk_left <= arg_buf[3][4:0];
                            blk_total <= arg_buf[3][4:0];
                            blk_preflight <= (CSR_MODE != 0);
                            blk_word_idx <= 5'd0;
                            link_state <= L_BLOCK_WORD;
                        end
                    end else begin
                        off14 = arg_buf[2][5:0]*256 + arg_buf[1];
                        pcnt = arg_buf[3];
                        if (arg_buf[2][7:6] == 2'd3) start_error(8'd3);
                        else if (arg_buf[2][7:6] == 2'd0 && off14 + pcnt > LOCAL_CAP) start_error(8'd6);
                        else if (arg_buf[2][7:6] == 2'd1 && off14 + pcnt > PER_LANE_L + 1) start_error(8'd6);
                        else if (arg_buf[2][7:6] == 2'd2 && off14 + pcnt > PER_LANE_L*10) start_error(8'd6);
                        else begin
                            weights_ready <= 1'b0;
                            load_lane <= arg_buf[0][1:0];
                            blk_lane <= arg_buf[0][1:0];
                            blk_addr <= {arg_buf[2], arg_buf[1]};
                            blk_left <= arg_buf[3][4:0];
                            blk_total <= arg_buf[3][4:0];
                            blk_preflight <= (CSR_MODE != 0);
                            blk_word_idx <= 5'd0;
                            link_state <= L_BLOCK_WORD;
                        end
                    end
                end
                L_BLOCK_WORD: begin_read(blk_word_base, 5'd4, L_BLOCK_WRITE_WORD);
                L_BLOCK_WRITE_WORD: begin
                    berr = 0;
                    if (CSR_MODE == 0) begin
                        load_we <= 1'b1;
                        load_lane <= blk_lane;
                        load_addr <= blk_addr[ADDR_W-1:0];
                        load_data <= {arg_buf[3], arg_buf[2], arg_buf[1], arg_buf[0]};
                    end else if (blk_addr[15:14] == 2'd0) begin
                        isrc = arg_buf[2][1:0]*256 + arg_buf[1];
                        if (arg_buf[3] != 8'd0 || (arg_buf[2] & 8'hfc) != 8'd0 || isrc >= INPUTS) berr = 3;
                        else begin
                            in_we <= !blk_preflight;
                            in_waddr <= blk_addr[ADDR_W-1:0];
                            in_wdata <= {arg_buf[2][1:0], arg_buf[1], arg_buf[0]};
                        end
                    end else if (blk_addr[15:14] == 2'd1) begin
                        pval15 = arg_buf[1]*256 + arg_buf[0];
                        if (arg_buf[3] != 8'd0 || arg_buf[2] != 8'd0 || pval15 > LOCAL_CAP) berr = 6;
                        else begin
                            ptr_we <= !blk_preflight;
                            ptr_waddr <= blk_addr[7:0];
                            ptr_wdata <= {arg_buf[1][6:0], arg_buf[0]};
                        end
                    end else begin
                        if (arg_buf[3] != 8'd0 || arg_buf[2] != 8'd0 || arg_buf[1] != 8'd0) berr = 3;
                        else begin
                            wout_we <= !blk_preflight;
                            wout_waddr <= blk_addr[10:0];
                            wout_wdata <= arg_buf[0];
                        end
                    end
                    if (berr != 0) begin
                        weights_ready <= 1'b0;
                        start_error(berr[7:0]);
                    end else if (CSR_MODE && blk_preflight) begin
                        // Validate the entire immutable RX block before any write.
                        // No partial model update if a later CSR word is invalid.
                        if (blk_word_idx + 1 >= blk_total) begin
                            blk_preflight <= 0;
                            blk_word_idx <= 0;
                        end else blk_word_idx <= blk_word_idx + 1'b1;
                        link_state <= L_BLOCK_WORD;
                    end else begin
                        blk_addr <= blk_addr_inc;
                        if (blk_left <= 5'd1) begin
                            weights_ready <= 1'b0;
                            weight_writes <= weight_writes + {27'd0, blk_total};
                            begin_ack(CMD_LOAD_BLOCK, {blk_addr_inc[7:0], {6'd0, blk_lane}});
                        end else begin
                            blk_left <= blk_left - 1'b1;
                            blk_word_idx <= blk_word_idx + 1'b1;
                            link_state <= L_BLOCK_WORD;
                        end
                    end
                end
                L_COMMIT_CHECK: begin
                    valid_banks <= 0;
                    total_counts = 0;
                    for (i = 0; i < LANES; i = i + 1) total_counts = total_counts + count_reg[i];
                    if (total_counts == 0 || {arg_buf[1], arg_buf[0]} != total_counts[15:0]) begin
                        start_error(8'd3);
                    end else begin
                        weights_ready <= 1'b1;
                        clear_engine <= 1'b1;
                        begin_ack(CMD_COMMIT, total_counts[15:0]);
                    end
                end
                L_RUN_CHECK: begin
                    if (arg_buf[2] != 8'hff && arg_buf[2] > 8'd9) start_error(8'd3);
                    else begin
                        sample_id_reg <= {arg_buf[1], arg_buf[0]};
                        expected_class_reg <= arg_buf[2];
                        run_frame_mode <= 2'd0;
                        run_epoch <= uptime;
                        run_start <= 1'b1;
                        link_state <= L_RUN_ARM;
                    end
                end
                L_RUN_FMT_CHECK: begin
                    if (arg_buf[2] != 8'hff && arg_buf[2] > 8'd9) start_error(8'd3);
                    else if (arg_buf[3] == 8'd1 && rx_len != (native_run ? 110 : 102)) start_error(8'd7);
                    else if (arg_buf[3] == 8'd2 && rx_len != (native_run ? 404 : 396)) start_error(8'd7);
                    else if (arg_buf[3] != 8'd1 && arg_buf[3] != 8'd2) start_error(8'd3);
                    else begin
                        sample_id_reg <= {arg_buf[1], arg_buf[0]};
                        expected_class_reg <= arg_buf[2];
                        run_frame_mode <= arg_buf[3][1:0];
                        run_epoch <= uptime;
                        run_start <= 1'b1;
                        link_state <= L_RUN_ARM;
                    end
                end
                L_RUN_ARM: link_state <= L_RUN_WAIT;
                L_RUN_WAIT: begin
                    if (engine_done) begin
                        // Every run rotates the engine bank, including legacy requests.
                        valid_banks[samples_count[0]] <= native_run;
                        tags[samples_count[0]] <= {sample_id_reg, weight_writes, samples_count + 32'd1, run_nonce};
                        samples_count <= samples_count + 1'b1;
                        spikes_counter <= spikes_counter + {16'd0, engine_hidden_spikes};
                        cycles_reg <= uptime[31:0] - run_epoch[31:0];
                        resp_kind <= RK_RUN;
                        resp_len_reg <= native_run ? 16'd50 : 16'd34;
                        fill_idx <= 9'd0;
                        link_state <= L_FILL;
                    end
                end
                L_PAGE_CHECK: begin
                    if (!NATIVE || page_key[151:144] >= 8) start_error(8'd3);
                    else if (!valid_banks[selected_bank] || tags[selected_bank] != page_key[143:0])
                        start_error(8'd8);
                    else begin
                        page_pos <= 0;
                        obs_addr <= {selected_bank, 2'd1, 1'b0, page_step * 10'd98};
                        packed_bits <= 0;
                        bit_count <= 0;
                        link_state <= L_PAGE_HEADER;
                    end
                end
                L_PAGE_HEADER: begin
                    page_pos <= page_pos + 1'b1;
                    if (page_pos == 21) link_state <= L_PAGE_STREAM;
                end
                L_PAGE_WAIT: link_state <= L_PAGE_STREAM; // synchronous memory read
                L_PAGE_STREAM: begin
                    // Drain full bytes before appending the next little-endian word.
                    // All region boundaries are byte aligned. At most 6+18 bits live.
                    if (bit_count >= 8) begin
                        packed_bits <= packed_bits >> 8;
                        bit_count <= bit_count - 8;
                        page_pos <= page_pos + 1'b1;
                        if (page_pos == 715) begin
                            tx_body_len <= 716;
                            link_state <= L_TX_SYNC;
                        end
                    end else begin
                        packed_bits <= packed_bits | ({6'd0,obs_data} << bit_count[2:0]);
                        bit_count <= bit_count + word_size;
                        if (page_pos == 119)
                            obs_addr <= {selected_bank, 2'd0, page_step, 8'd0};
                        else if (obs_addr[12:11] == 0 && obs_addr[7:0] == 255)
                            obs_addr <= {selected_bank, 2'd2, page_step, 8'd0};
                        else obs_addr <= obs_addr + 1'b1;
                        link_state <= L_PAGE_WAIT;
                    end
                end
                L_CLR_CHECK: begin
                    valid_banks <= 0;
                    if (arg_buf[0] > 8'd1) start_error(8'd3);
                    else begin
                        clear_engine <= 1'b1;
                        if (arg_buf[0] == 8'd1) begin
                            weights_ready <= 1'b0;
                            for (i = 0; i < LANES; i = i + 1) count_reg[i] <= 16'd0;
                            counts_we <= 1'b1;
                        end
                        begin_ack(CMD_CLEAR, 16'd0);
                    end
                end
                L_FILL: begin
                    if ({7'd0, fill_idx} >= resp_len_reg + 16'd2) begin
                        tx_body_len <= resp_len_reg + 16'd3;
                        link_state <= L_TX_SYNC;
                    end else fill_idx <= fill_idx + 1'b1;
                end
                L_TR_HDR: begin
                    if (hdr_idx == 2'd3) begin
                        if (trace_return == 0) begin
                            tx_body_len <= 16'd4;
                            link_state <= L_TX_SYNC;
                        end else begin
                            fill_index <= 6'd0;
                            link_state <= L_TR_ADDR;
                        end
                    end else hdr_idx <= hdr_idx + 1'b1;
                end
                L_TR_ADDR: begin
                    engine_trace_addr <= fill_index;
                    link_state <= L_TR_WAIT;
                end
                L_TR_WAIT: link_state <= L_TR_LATCH;
                L_TR_LATCH: begin
                    word_hold <= engine_trace_data;
                    tr_byte <= 2'd0;
                    link_state <= L_TR_WRITE;
                end
                L_TR_WRITE: begin
                    if (tr_byte == 2'd3) begin
                        if (fill_index + 1 >= trace_return) begin
                            tx_body_len <= trace_body_len16 + 16'd3;
                            link_state <= L_TX_SYNC;
                        end else begin
                            fill_index <= fill_index + 1'b1;
                            link_state <= L_TR_ADDR;
                        end
                    end else tr_byte <= tr_byte + 1'b1;
                end
                L_TX_SYNC: begin
                    if (!tx_busy && !tx_start) begin
                        tx_start <= 1'b1;
                        tx_data <= 8'h5a;
                        tx_crc <= 32'hffffffff;
                        tx_rd_addr <= 8'd0;
                        link_state <= L_TX_SYNC_ARM;
                    end
                end
                L_TX_SYNC_ARM: link_state <= L_TX_B_WAIT;
                L_TX_B_WAIT: begin
                    if (!tx_busy && !tx_start) begin
                        tx_start <= 1'b1;
                        tx_data <= tx_rd_data;
                        tx_crc <= crc32_byte(tx_crc, tx_rd_data);
                        if ({6'd0, tx_rd_addr} + 16'd1 >= tx_body_len) begin
                            link_state <= L_TX_CRC_PREP;
                        end else begin
                            tx_rd_addr <= tx_rd_addr + 1'b1;
                            link_state <= L_TX_B_ARM;
                        end
                    end
                end
                L_TX_B_ARM: link_state <= L_TX_B_WAIT;
                L_TX_CRC_PREP: begin
                    crc_out <= ~tx_crc;
                    tx_rd_addr <= 8'd0;
                    link_state <= L_TX_CRC_WAIT;
                end
                L_TX_CRC_WAIT: begin
                    if (!tx_busy && !tx_start) begin
                        tx_start <= 1'b1;
                        case (tx_rd_addr[1:0])
                            2'd0: tx_data <= crc_out[7:0];
                            2'd1: tx_data <= crc_out[15:8];
                            2'd2: tx_data <= crc_out[23:16];
                            default: tx_data <= crc_out[31:24];
                        endcase
                        if (tx_rd_addr[1:0] == 2'd3) link_state <= L_RELEASE;
                        else tx_rd_addr <= tx_rd_addr + 1'b1;
                    end
                end
                L_RELEASE: begin
                    if (!tx_busy && !tx_start) link_state <= L_RX_SYNC;
                end
                default: link_state <= L_RX_SYNC;
            endcase
        end
    end
endmodule

`default_nettype wire

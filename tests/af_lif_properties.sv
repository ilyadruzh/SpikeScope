// SPDX-License-Identifier: LicenseRef-AccelFury-Source-Available-1.0
`default_nettype none
module af_lif_properties(
    input wire clk, rst, s_valid, m_ready,
    input wire signed [15:0] s_v, s_current,
    input wire [7:0] s_refrac,
    input wire [15:0] s_dst_id,
    input wire [31:0] s_timestamp
);
    wire s_ready, m_valid, m_spike;
    wire signed [15:0] m_v;
    wire [7:0] m_refrac;
    wire [15:0] m_dst_id;
    wire [31:0] m_timestamp;

    // Bind the two read-only outputs, reuse the lane packing logic byte-for-byte.
    wire signed [16:0] observed_sum;
    wire [1:0] observed_hold;
    wire signed [15:0] lif_m_v = m_v;
    wire lif_m_spike = m_spike;
    af_lif dut(.*);
    wire clip_low = observed_sum < -17'sd32768;
    wire [17:0] obs_pack = (|observed_hold) ? {2'd3,14'd0,observed_hold} :
                           lif_m_spike ? {2'd1,observed_sum[15:0]} :
                           clip_low ? {2'd2,observed_sum[15:0]} : {2'd0,lif_m_v};

    // Decode independently. Compression must preserve sign and the full peak.
    wire signed [31:0] unpacked_peak =
         (obs_pack[17:16]==1) ? {16'd0,obs_pack[15:0]} :
         (obs_pack[17:16]==2) ? {16'hffff,obs_pack[15:0]} :
         {{16{obs_pack[15]}}, obs_pack[15:0]};


    // Default profile. A wide signed product and division specify rounding
    // independently of the implementation's signed shifts.
    wire signed [31:0] voltage = {{16{s_v[15]}}, s_v};
    wire signed [31:0] drive = {{16{s_current[15]}}, s_current};
    wire signed [31:0] total = (voltage * 32'sd7) / 32'sd8 + drive;
    wire fire = s_refrac == 0 && total >= 1024;
    wire [15:0] next_v = (fire || s_refrac != 0) ? 16'd0 :
                         total < -32768 ? 16'h8000 : total[15:0];
    wire [7:0] next_count = s_refrac != 0 ? s_refrac - 1'b1 :
                            fire ? 8'd2 : 8'd0;
    wire [72:0] expected = {s_dst_id, s_timestamp, fire, next_count, next_v};
    wire [72:0] result = {m_dst_id, m_timestamp, m_spike, m_refrac, m_v};
    reg past_valid = 0;
    always @(posedge clk) begin
        past_valid <= 1;
        assume(s_refrac <= 2);
        if (past_valid && m_valid) begin
            assert((obs_pack[17:16] == 1) == m_spike);
            if (obs_pack[17:16] == 3) begin
                assert(obs_pack[15:0] == 1 || obs_pack[15:0] == 2);
                assert(m_v == 0 && m_refrac + 1 == obs_pack[15:0]);
            end else begin
                assert(m_v == (m_spike ? 16'd0 : obs_pack[17:16]==2 ? 16'h8000 : obs_pack[15:0]));
                assert(unpacked_peak == observed_sum);
                assert((obs_pack[17:16] == 2) == (unpacked_peak < -32768));
                assert(m_spike == (unpacked_peak >= 1024));
            end
        end
        if (!past_valid) assume(rst);
        assert(s_ready == (!rst && (!m_valid || m_ready)));
        if (past_valid) begin
            if ($past(rst)) begin
                assert(!m_valid);
                assert(result == 0);
            end else if ($past(m_valid && !m_ready)) begin
                assert(m_valid);
                assert(result == $past(result));
                assert(obs_pack == $past(obs_pack));
                assert(observed_sum == $past(observed_sum));
            end else begin
                assert(m_valid == $past(s_valid));
                if ($past(s_valid)) begin
                    assert(result == $past(expected));
                    assert(observed_hold == $past(s_refrac));
                    if ($past(s_refrac)==0) begin
                        assert(unpacked_peak == $past(total));
                        assert(obs_pack[17:16] != 3);
                    end else begin
                        assert(observed_sum == 0);
                        assert(obs_pack[17:16] == 3);
                    end
                end
            end
            cover(!rst && m_valid && m_spike && !m_ready);
            cover(!rst && m_valid && m_ready && s_valid && s_ready);
            cover(rst && m_valid && !m_ready);
            cover(!rst && m_valid && m_v == 16'h8000);
            cover(!rst && m_valid && obs_pack[17:16]==3);
            cover(!rst && m_valid && unpacked_peak > 32767);
            cover(!rst && m_valid && unpacked_peak == -61440);
            cover(!rst && m_valid && unpacked_peak == 1024);
        end
    end
endmodule
`default_nettype wire

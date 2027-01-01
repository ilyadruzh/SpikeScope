`timescale 1ns/1ps
// White-box boundary injection at the inputs of the existing LIF, not a UART test.
module tb_edges;
reg clk=0,rst=1;
reg [3:0] wr_step=0;
reg [10:0] rd=0;
wire [17:0] raw_cell;
    wire [15:0] low=raw_cell[15:0];
    wire [35:0] unpacked_cell = raw_cell[17:16]==3 ? {low[1:0],34'd0} :
                              raw_cell[17:16]==2 ? {3'd0,1'b1,low,16'h8000} :
                              raw_cell[17:16]==1 ? {3'd1,1'b0,low,16'd0} :
                                                    {3'd0,low[15],low,low};
wire [35:0] got = unpacked_cell;
reg [35:0] last;
reg [35:0] expected;
integer n=0;
always #5 clk=!clk;
snn_lane #(.CSR_MODE(1),.ADDR_W(14),.LOCAL_CAP(16384)) l(
 .clk(clk),.rst(rst),.clear_state(1'b0),.phase_start(1'b0),
 .load_we(1'b0),.in_we(1'b0),.ptr_we(1'b0),.wout_we(1'b0),.counts_we(1'b0),
 .wr_step(wr_step),.obs_read(rd),.obs_cell(raw_cell)
);
task vec;
 input signed [15:0] vin;
 input signed [23:0] raw;
 input [1:0] hold;
 input signed [16:0] peak;
 input fired;
 input signed [15:0] vout;
 begin
   @(negedge clk);
   wr_step={n[0],3'd7}; rd={!n[0],3'd7,7'd127};
   force l.state=6'd8; force l.h_index=127;
   force l.state_valid={128{1'b1}}; force l.v_q=vin; force l.r_q=hold; force l.cur_q=raw;
   @(negedge clk);
   force l.state=6'd9;
   if(l.lif_m_valid!==1) $fatal(1,"no valid");
   @(posedge clk);#1;
   if(n>0 && last!==got) $fatal(1,"concurrent other bank %d %h %h",n,last,got);
   @(negedge clk); force l.state=0; rd={n[0],3'd7,7'd127};
   @(posedge clk);#1;
   expected={hold,fired,peak,vout};
   if(got!==expected) $fatal(1,"case %d %h %h",n,expected,got);
   last=expected;n=n+1;
 end
endtask
initial begin
 repeat(3) @(posedge clk); @(negedge clk); rst=0;
 vec(0,1023,0,1023,0,1023);
 vec(0,1024,0,1024,1,0);
 vec(773,831,0,1507,1,0);
 vec(1023,90000,0,33662,1,0);
 vec(-32768,-90000,0,-61440,0,-32768);
 vec(0,-32768,0,-32768,0,-32768);
 vec(-9,1,0,-6,0,-6);
 vec(0,2000,2,0,0,0);
 vec(0,-15,1,0,0,0);
 vec(0,0,0,0,0,0);
 $display("PASS %d directed LIF tests, %d overlapping read/write cycles",n,n-1);
 $finish;
end
endmodule

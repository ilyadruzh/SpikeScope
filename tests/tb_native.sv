// Independent offline harness. The DUT pins are the only interface
// except for direct CSR fixture initialization before any samples run.
`timescale 1ns/1ps
`default_nettype none
module tb_native #(parameter integer EXPORT_FRAMES=0);
    localparam integer DIV = 8;
    reg clk = 0, rst_n = 0, uart_rx = 1;
    wire uart_tx;
    wire [5:0] led;
    always #5 clk = ~clk;
    snn_uart_top #(
`ifndef LEGACY
        .NATIVE(1),
`endif
        .BAUD_DIV(DIV), .CSR_MODE(1), .HIDDEN(256), .LANES(2),
        .TIME_STEPS(8), .ADDR_W(14), .MAX_SYNAPSES(32768), .LOCAL_CAP(16384)
    ) dut (.clk(clk), .rst_n(rst_n), .uart_rx(uart_rx), .uart_tx(uart_tx), .led(led));

    reg [7:0] req [0:820], rx [0:820];
    integer dump_fd=0, dumping=0;
    integer seq = 0, denied = 0, checked = 0;
    function automatic [31:0] crc8(input [31:0] c, input [7:0] b);
        integer i;
        begin
            c = c ^ b;
            for (i=0; i<8; i=i+1) c = (c>>1) ^ (c[0] ? 32'hedb88320 : 0);
            crc8 = c;
        end
    endfunction
    task automatic send8(input [7:0] b);
        integer i;
        begin
            uart_rx = 0; repeat (DIV) @(negedge clk);
            for (i=0;i<8;i=i+1) begin
                uart_rx=b[i]; repeat (DIV) @(negedge clk);
            end
            uart_rx = 1; repeat (DIV) @(negedge clk);
        end
    endtask
    task automatic recv8(output [7:0] b);
        integer i, n;
        begin
            n=0;
            while (uart_tx === 1 && n<85000) begin
                @(negedge clk); n=n+1;
            end
            if (n>=85000) $fatal(1,"Timeout receiving packet %0d",seq);
            repeat (DIV/2) @(negedge clk);
            if (uart_tx!==0) $fatal(1,"Bad start bit");
            for (i=0;i<8;i=i+1) begin
                repeat (DIV) @(negedge clk); b[i]=uart_tx;
            end
            repeat (DIV) @(negedge clk);
            if (uart_tx!==1 || ^b===1'bx) $fatal(1,"Bad stop bit or unknown byte %x",b);
        end
    endtask
    task automatic xfer(input [7:0] cmd, input integer len, input [7:0] exp, input integer outlen, input bit damage);
        reg [31:0] crc, got;
        reg [7:0] b, rc, lo, hi;
        integer i;
        begin
            seq=seq+1;
            repeat (DIV+10) @(negedge clk);
            send8('ha5); send8(cmd); send8(len); send8(len>>8);
            crc=crc8(crc8(crc8('1,cmd),len),len>>8);
            for (i=0; i<len; i=i+1) begin
                send8(req[i]); crc=crc8(crc,req[i]);
            end
            crc=(~crc)^damage;
            for (i=0;i<4;i=i+1) send8(crc[i*8 +: 8]);
            recv8(b); recv8(rc); recv8(lo); recv8(hi);
            if (b!==8'h5a || rc!==exp || {hi,lo}!==outlen)
                $fatal(1,"Frame %0d cmd=%02x sync=%02x reply=%02x len=%0d, expected %02x/%0d",seq,cmd,b,rc,{hi,lo},exp,outlen);
            crc=crc8(crc8(crc8('1,rc),lo),hi);
            for (i=0; i<outlen; i=i+1) begin
                recv8(b); rx[i]=b; crc=crc8(crc,b);
            end
            for (i=0; i<4; i=i+1) begin recv8(b); got[i*8 +: 8]=b; end
            if (got!==~crc) $fatal(1,"CRC failure seq %0d",seq);
            if (dump_fd!=0 && dumping) begin
                $fwrite(dump_fd,"%02x%02x%02x%02x",8'h5a,rc,lo,hi);
                for (i=0;i<outlen;i=i+1) $fwrite(dump_fd,"%02x",rx[i]);
                for (i=0;i<4;i=i+1) $fwrite(dump_fd,"%02x",got[i*8 +:8]);
                $fwrite(dump_fd,"\n");
                $fflush(dump_fd);
            end
            if (exp==255) begin
                if (rx[0]!==cmd || !rx[1]) $fatal(1,"Invalid error packet");
                if (cmd==11 && rx[1] !== (damage ? 1 : len!=19 ? 7 : req[18]>=8 ? 3 : 8))
                    $fatal(1,"Unexpected page rejection code %0d",rx[1]);
                denied=denied+1;
                $display("REJECT seq=%0d cmd=%02x code=%0d",seq,cmd,rx[1]);
            end
        end
    endtask
    function automatic integer level(input integer pattern, input integer x);
        if (x==0 || x==783) level=7;
        else if (pattern==0) level=((x*73)%127 < 83) ? 7 : 0;
        else if (pattern==1) level=(x*53 + (x/8)*11)%8;
        else level=0;
    endfunction
    // Both lanes use a different dense output matrix. h=0 sees an
    // exact -32768 then an overflow. h=1 crosses 1024 exactly.
    function automatic integer nin(input integer h);
        if (h==0) nin=256;
        else if (h==1 || h==255) nin=9;
        else nin=13;
    endfunction
    function automatic integer src(input integer h, input integer w);
        if (h<=1) src=0;
        else if (h==255) src=783;
        else src=(h*3+w*7)%784;
    endfunction
    function automatic integer weight(input integer h, input integer w);
        if (h==0) weight=-128;
        else if (h==1) weight=(w==8)?8:127;
        else if (h==255) weight=127;
        else weight=(h%3==0) ? 121 : ((h*29+w)%251)-125;
    endfunction
    function automatic integer readout(input integer h, input integer d);
        readout=((h*31 + d*59)%255)-127;
    endfunction
    integer total[0:1];
    task automatic init_weights;
        integer h,j,a,l;
        reg [17:0] entry;
        begin
            for (l=0;l<2;l=l+1) begin
                a=0;
                for (h=l*128;h<(l+1)*128;h=h+1) begin
                    if (l) dut.compute.g_lane[1].lane.g_csr_mem.ptr_mem[h%128]=a;
                    else dut.compute.g_lane[0].lane.g_csr_mem.ptr_mem[h%128]=a;
                    for (j=0;j<nin(h);j=j+1) begin
                        entry=(src(h,j)<<8) | (weight(h,j)&255);
                        if (l) dut.compute.g_lane[1].lane.g_csr_mem.in_mem[a]=entry;
                        else dut.compute.g_lane[0].lane.g_csr_mem.in_mem[a]=entry;
                        a=a+1;
                    end
                    for (j=0;j<10;j=j+1) begin
                        if (l) dut.compute.g_lane[1].lane.g_csr_mem.w_out_mem[h%128*10+j]=readout(h,j);
                        else dut.compute.g_lane[0].lane.g_csr_mem.w_out_mem[h%128*10+j]=readout(h,j);
                    end
                end
                if (l) dut.compute.g_lane[1].lane.g_csr_mem.ptr_mem[128]=a;
                else dut.compute.g_lane[0].lane.g_csr_mem.ptr_mem[128]=a;
                total[l]=a;
            end
        end
    endtask
    task automatic counts;
        begin
            {req[1],req[0]}=total[0]; {req[3],req[2]}=total[1];
            xfer(3,4,3,4,0);
        end
    endtask
    task automatic load_first;
        begin
            req[0]=0; req[1]=0; req[2]=0; req[3]=1;
            req[4]=128; req[5]=0; req[6]=0; req[7]=0;
            xfer(4,8,4,4,0);
        end
    endtask
    task automatic commit_weights;
        begin
            {req[1],req[0]}=total[0]+total[1]; xfer(5,2,5,4,0);
        end
    endtask
    function automatic integer clip(input integer v);
        clip=(v < -32768) ? -32768 : (v>32767 ? 32767 : v);
    endfunction
    reg [5551:0] history [0:23];
    integer fire[0:2], inputs_seen[0:2], best[0:2];
    integer kinds[0:3];
    task automatic oracle(input integer p);
        integer t,i,h,d,syn,v[0:255],r[0:255],sc[0:9],peak,w,tag;
        reg [5551:0] record;
        begin
            fire[p]=0; inputs_seen[p]=0;
            for (h=0;h<256;h=h+1) begin v[h]=0; r[h]=0; end
            for (d=0;d<10;d=d+1) sc[d]=0;
            for (t=0;t<8;t=t+1) begin
                record=0;
                for (i=0;i<784;i=i+1) begin
                    record[i]=level(p,i)>t; inputs_seen[p]=inputs_seen[p]+record[i];
                end
                for (h=0;h<256;h=h+1) begin
                    syn=0;
                    for (i=0;i<nin(h);i=i+1)
                        if (record[src(h,i)]) syn=syn+weight(h,i);
                    peak=(7*v[h])/8+clip(syn);
                    if (r[h]>0) begin
                        tag=3; w=r[h]; v[h]=0; r[h]=r[h]-1;
                    end else if (peak>=1024) begin
                        tag=1; w=peak; v[h]=0; r[h]=2; fire[p]=fire[p]+1;
                        for (d=0;d<10;d=d+1) sc[d]=sc[d]+readout(h,d);
                    end else begin
                        tag=(peak < -32768)?2:0; w=peak; v[h]=clip(peak);
                    end
                    record[784+h*18 +:18]={tag[1:0],w[15:0]};
                    kinds[tag]=kinds[tag]+1;
                end
                best[p]=0;
                for (d=0;d<10;d=d+1) begin
                    sc[d]=clip(sc[d]); record[5392+d*16 +:16]=sc[d];
                    if (sc[d]>sc[best[p]]) best[p]=d;
                end
                history[p*8+t]=record;
            end
        end
    endtask
    function automatic [63:0] nonce(input integer p);
        nonce = 64'hfe_dc_ba_98_76_54_32_10 ^ p;
    endfunction
    function automatic [15:0] sid(input integer p);
        sid=16'hfbce+p;
    endfunction
    integer run_cycles=-1;
    task automatic run_case(input integer p,input integer id,input bit native_run);
        integer i,start,num,elapsed;
        reg [63:0] n;
        reg [159:0] scores;
        begin
            n=nonce(p); {req[1],req[0]}=sid(p); req[2]=8'hff; req[3]=(p==1)?2:1;
            start=native_run?12:4; num=(p==1)?392:98;
            for (i=0;i<8;i=i+1) req[4+i]=n[i*8 +:8];
            for (i=0;i<num;i=i+1) req[start+i]=0;
            for (i=0;i<784;i=i+1) begin
                if (p==1) req[start+i/2][((1-i%2)*4) +: 4]=level(p,i);
                else req[start+i/8][i%8]=(level(p,i)>0);
            end
            if (native_run) xfer(10,start+num,10,50,0);
            else xfer(9,start+num,6,34,0);
            for (i=0;i<20;i=i+1) scores[i*8 +:8]=rx[i+4];
            elapsed={rx[31],rx[30],rx[29],rx[28]};
            $display("RUN native=%0d pattern=%0d id=%0d cycles=%0d inputs=%0d spikes=%0d class=%0d scores=%040x",
                native_run,p,id,elapsed,{rx[27],rx[26]},{rx[25],rx[24]},rx[1],scores);
            if (rx[0]!==0 || rx[1]!==best[p] || {rx[3],rx[2]}!==sid(p) ||
                scores!==history[p*8+7][5392 +:160] ||
                {rx[25],rx[24]}!==fire[p] || {rx[27],rx[26]}!==inputs_seen[p] ||
                rx[32]!==8'hff || rx[33]!==0)
                $fatal(1,"RUN mismatch. Expected class=%0d inputs=%0d spikes=%0d scores=%x",best[p],inputs_seen[p],fire[p],history[p*8+7][5392 +:160]);
            if (run_cycles<0) run_cycles=elapsed;
            // Matched with the same fixture on the uninstrumented RTL.
            if (run_cycles!==55691 || elapsed!==run_cycles) $fatal(1,"Unexpected compute cycles");
            if (native_run) begin
                for (i=0;i<8;i=i+1) if (rx[34+i]!==n[i*8 +:8]) $fatal(1,"Wrong nonce");
                if ({rx[45],rx[44],rx[43],rx[42]}!==id || {rx[49],rx[48],rx[47],rx[46]}!==1)
                    $fatal(1,"Run counter or weight revision mismatch");
            end
        end
    endtask
    task automatic token(input integer p, input integer id, input integer t);
        integer i;
        reg [63:0] n;
        begin
            n=nonce(p);
            for (i=0;i<8;i=i+1) req[i]=n[i*8 +:8];
            {req[11],req[10],req[9],req[8]}=id;
            {req[15],req[14],req[13],req[12]}=1;
            {req[17],req[16]}=sid(p); req[18]=t;
        end
    endtask
    task automatic fetch(input integer p,input integer id,input integer t);
        integer i;
        reg [5551:0] record;
        begin
            token(p,id,t); xfer(11,19,11,713,0);
            for (i=0;i<19;i=i+1) if (req[i]!==rx[i]) $fatal(1,"Bad stamp byte %0d",i);
            for (i=0;i<694;i=i+1) record[8*i +:8]=rx[19+i];
            for (i=0;i<784;i=i+1)
                if (record[i]!==history[p*8+t][i]) $fatal(1,"Input mismatch at step %0d index %0d",t,i);
            for (i=0;i<256;i=i+1)
                if (record[784+18*i +:18]!==history[p*8+t][784+18*i +:18])
                    $fatal(1,"LIF mismatch step=%0d neuron=%0d got=%05x expected=%05x",t,i,record[784+18*i +:18],history[p*8+t][784+18*i +:18]);
            for (i=0;i<10;i=i+1)
                if (record[5392+16*i +:16]!==history[p*8+t][5392+16*i +:16])
                    $fatal(1,"Score mismatch at step %0d digit %0d",t,i);
            checked=checked+1;
            $display("STEP pattern=%0d id=%0d t=%0d all 694 bytes checked",p,id,t);
        end
    endtask
    integer i;
    initial begin
        for (i=0;i<4;i=i+1) kinds[i]=0;
        for (i=0;i<3;i=i+1) oracle(i);
        $display("REFERENCE ordinary=%0d spikes=%0d clamp=%0d recovery=%0d",kinds[0],kinds[1],kinds[2],kinds[3]);
        for (i=0;i<4;i=i+1) if (!kinds[i]) $fatal(1,"Uncovered record tag %0d",i);
        repeat (12) @(negedge clk); rst_n=1; repeat (300) @(negedge clk);
        xfer(1,0,1,20,0);
`ifdef LEGACY
        if (rx[18]!==8'h7f) $fatal(1,"Unexpected legacy capability");
`else
        if (rx[18]!==8'hff) $fatal(1,"Missing Native capability");
        token(0,1,0); xfer(11,19,255,2,0);
        for (i=0;i<110;i=i+1) req[i]=0;
        req[3]=1; xfer(10,110,255,2,0);
`endif
        init_weights; counts; load_first;
`ifndef LEGACY
        // The first word would change the exact-threshold neuron. Reject
        // the second word and verify that subsequent runs remain identical.
        for (i=0;i<12;i=i+1) req[i]=0;
        req[2]=1; req[3]=2; req[10]=4;
        xfer(4,12,255,2,0);
        if (rx[1]!==3) $fatal(1,"Bad LOAD_BLOCK accepted");
`endif
        commit_weights;
        run_case(0,1,0);
`ifdef LEGACY
        run_case(1,2,0); run_case(2,3,0);
`else
        token(0,1,0); xfer(11,19,255,2,0);
        // Optional raw RX capture. One complete UART reply per line,
        // including the sync byte and CRC. One RUN then steps 0 through 7.
        if (EXPORT_FRAMES || $test$plusargs("DUMP")) begin
            dump_fd=$fopen("native.hex","w");
            if (!dump_fd) $fatal(1,"Unable to open native.hex");
            dumping=1;
        end
        run_case(0,2,1);
        for (i=0;i<8;i=i+1) fetch(0,2,i);
        if (dump_fd!=0) begin
            $fclose(dump_fd); dumping=0; dump_fd=0;
        end
        token(0,2,0); xfer(11,18,255,2,0); xfer(11,19,255,2,1);
        for (i=0;i<19;i=i+1) begin
            token(0,2,0); req[i]=req[i]^8'h80; xfer(11,19,255,2,0);
        end
        token(0,2,8); xfer(11,19,255,2,0);
        run_case(1,3,1);
        fetch(0,2,7);
        for (i=0;i<8;i=i+1) fetch(1,3,(i*5+7)%8);
        run_case(2,4,1);
        token(0,2,1); xfer(11,19,255,2,0);
        fetch(1,3,5); fetch(2,4,6);
        req[0]=0; xfer(8,1,8,4,0);
        token(1,3,5); xfer(11,19,255,2,0);
        token(2,4,6); xfer(11,19,255,2,0);
        run_case(0,5,1);
        counts; commit_weights; token(0,5,0); xfer(11,19,255,2,0);
        run_case(1,6,1);
        load_first; commit_weights; token(1,6,3); xfer(11,19,255,2,0);
`endif
        $display("PASS packets=%0d records=%0d rejected=%0d",seq,checked*256,denied);
        $finish;
    end
    initial begin
        repeat (4000000) @(posedge clk); $fatal(1,"Watchdog timeout");
    end
endmodule
`default_nettype wire

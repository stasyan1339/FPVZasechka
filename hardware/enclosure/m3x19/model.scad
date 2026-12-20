// FPV C5+C3 enclosure for FOUR M3 x 19 mm screws only. GPL-3.0-or-later.
// Measured device envelope: 39 x 18.5 x 9 mm, including USB ends and wires.
part="assembly"; // [assembly,exploded,base_sma,base_builtin,base_cable,lid,fit_gauge,thread_test,thread_test_lid,plate_sma,plate_builtin,plate_cable]
$fn=48;
device_l=39;device_w=18.5;device_h=9;
clearance=0.7;
case_l=52;case_w=32;
floor_h=2;foam_h=0.8;
body_h=20;lid_h=2;
wall=2;corner_r=3;
screw_l=19;shaft_d=3;clear_d=3.5;
pilot_d=2.6; // Test in PETG first. Adjust to printer fit; this is NOT a pre-modelled metal thread.
thread_top=9; // lower engagement section; the upper tunnel clears the screw shaft
post_r=3.3;
screw_x=22.5;screw_y=12.5;
lip_h=1.2;lip_gap=0.3;
port_x=-8;port_z=9;
sma_d=6.6;coax_d=3.2;
usb_w=16;usb_h=12;usb_z=floor_h+0.2+usb_h/2;
eps=0.02;
tip_z=body_h+lid_h-screw_l;
assert(tip_z>=floor_h+1,"Screw is too long: must stop at least 1 mm above the floor datum");
assert(thread_top-tip_z>=4.5,"Insufficient engagement in the lower pilot section");
assert(body_h-floor_h>device_h+foam_h+2.5);
assert(sqrt(pow(screw_x-device_l/2,2)+pow(screw_y-device_w/2,2))>post_r+clearance);

module rr(l,w,r) {hull() for(x=[-l/2+r,l/2-r])for(y=[-w/2+r,w/2-r])translate([x,y])circle(r=r);}
module box(l,w,h,r=2) {linear_extrude(h)rr(l,w,r);}
module corners() {for(x=[-screw_x,screw_x])for(y=[-screw_y,screw_y])translate([x,y,0])children();}
module ycyl(d,h) {rotate([90,0,0])cylinder(d=d,h=h,center=true);}
module screw_bore() {
    translate([0,0,floor_h])cylinder(d=pilot_d,h=thread_top-floor_h+eps);
    translate([0,0,thread_top])cylinder(d=clear_d,h=body_h-thread_top+eps);
}
module base(mode="sma") {
    difference() {
        union() {
            difference() {
                box(case_l,case_w,body_h,corner_r);
                translate([0,0,floor_h])box(case_l-2*wall,case_w-2*wall,body_h+eps,1.5);
            }
            corners()cylinder(r=post_r,h=body_h);
            for(x=[-11,11])for(s=[-1,1])translate([x-3,s*(device_w/2+clearance+0.6)-0.6,floor_h-eps])cube([6,1.2,1.4]);
        }
        corners()screw_bore();
        for(s=[-1,1])translate([s*case_l/2,0,usb_z])cube([16,usb_w,usb_h],center=true);
        if(mode!="builtin")translate([port_x,case_w/2,port_z])ycyl(mode=="sma"?sma_d:coax_d,wall+4);
        // Retaining tie for the electronics; it is independent of the lid screws.
        for(s=[-1,1])translate([-7,s*(device_w/2+1.8),floor_h/2])cube([3.4,1.8,floor_h+2*eps],center=true);
        translate([-7,0,0.4])cube([3.6,device_w+6,0.8+eps],center=true);
        if(mode!="builtin") {
            for(s=[-1,1])translate([port_x+s*3.5,case_w/2-5,floor_h/2])cube([1.5,3.6,floor_h+2*eps],center=true);
            translate([port_x,case_w/2-5,0.4])cube([9,3.8,0.8+eps],center=true);
        }
    }
}
module lid() {
    difference() {
        union() {
            box(case_l,case_w,lid_h,corner_r);
            // Short lips avoid the enlarged M3 posts.
            for(s=[-1,1]) {
                translate([0,s*(case_w/2-wall-lip_gap-0.6),-lip_h/2+eps/2])cube([case_l-17,1.2,lip_h+eps],center=true);
                translate([s*(case_l/2-wall-lip_gap-0.6),0,-lip_h/2+eps/2])cube([1.2,case_w-17,lip_h+eps],center=true);
            }
        }
        corners()translate([0,0,-lip_h-eps])cylinder(d=clear_d,h=lid_h+lip_h+2*eps);
        // Flat head seats: no counterbore, so a 19 mm shank stops at z=3, above the floor.
        translate([0,0,lid_h-0.4])linear_extrude(0.6)rotate(180)text("FPV",size=6,font="Arial:style=Bold",halign="center",valign="center");
    }
}
module lid_print() {translate([0,0,lid_h])rotate([180,0,0])lid();}
module envelope() {translate([-device_l/2,-device_w/2,floor_h+foam_h])cube([device_l,device_w,device_h]);}
module bolts(heads=false) {
    corners() {
        translate([0,0,tip_z])cylinder(d=shaft_d,h=screw_l);
        if(heads)translate([0,0,body_h+lid_h])cylinder(d=6,h=3);
    }
}
module upper_bolts() {corners()translate([0,0,thread_top+eps])cylinder(d=shaft_d,h=body_h+lid_h-thread_top);}
module gauge() {difference(){box(device_l+2*clearance+3.2,device_w+2*clearance+3.2,3);translate([0,0,-eps])box(device_l+2*clearance,device_w+2*clearance,3+2*eps,0.5);}}
module test_post() {difference(){box(12,12,body_h);screw_bore();}}
module test_lid() {difference(){box(12,12,lid_h);translate([0,0,-eps])cylinder(d=clear_d,h=lid_h+2*eps);}}
module asm(explode=false,mode="sma") {
    color([0.15,0.22,0.3])base(mode);
    color([0.1,0.45,0.35,0.4])envelope();
    color([0.78,0.8,0.84,explode?0.7:1])translate([0,0,body_h+(explode?15:0)])lid();
    if(!explode)color([0.35,0.35,0.37])bolts(true);
    if(mode=="sma")color([0.72,0.52,0.16])translate([port_x,case_w/2+1,port_z])difference(){ycyl(6.35,8);ycyl(1.5,10);}
}
module plate(mode="sma") {
    translate([-31,0,0])base(mode);
    translate([31,0,0])lid_print();
    translate([0,-38,0])gauge();
    translate([-9,32,0])test_post();
    translate([9,32,0])test_lid();
}

if(part=="base_sma")base("sma");
else if(part=="base_builtin")base("builtin");
else if(part=="base_cable")base("cable");
else if(part=="lid")lid_print();
else if(part=="fit_gauge")gauge();
else if(part=="thread_test")test_post();
else if(part=="thread_test_lid")test_lid();
else if(part=="plate_sma")plate("sma");
else if(part=="plate_builtin")plate("builtin");
else if(part=="plate_cable")plate("cable");
else if(part=="envelope")envelope();
else if(part=="lid_assembled")translate([0,0,body_h])lid();
else if(part=="bolts")bolts();
else if(part=="upper_bolts")upper_bolts();
else if(part=="assembly_builtin")asm(false,"builtin");
else asm(part=="exploded");

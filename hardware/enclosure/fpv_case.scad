// FPV Zasechka: measured stacked C5+C3 enclosure and optional Maple RF hood.
// Units: mm. GPL-3.0-or-later. This is mechanical CAD, not an RF simulation.
// CLI example: openscad -D 'part="base"' -o base.stl fpv_case.scad

/* [Export] */
part = "assembly"; // [assembly,exploded,print_layout,base,base_mount,lid,lid_access,sma_panel,cable_panel,fit_gauge,rf_hood,patch_frame,patch_clamp,rf_assembly,rf_print_layout,device_envelope,lid_assembled,panel_assembled,patch_reference]
$fn = 48;

/* [Measured electronics envelope, INCLUDING both USB ends and existing wires] */
device_l = 39;
device_w = 18.5;
device_h = 9;
clearance_xy = 0.7;       // per side, not a global slicer scale factor
foam_h = 0.8;
ufl_extra_h = 2.5;        // reserve above the measured unconnected assembly

/* [Main enclosure] */
wall = 2;
floor_h = 2;
lid_h = 2;
case_l = device_l + 13;   // 52
case_w = device_w + 13.5; // 32
body_h = floor_h + foam_h + device_h + ufl_extra_h + 1.7; // 16
corner_r = 3;
screw_x = case_l/2 - 3.5;
screw_y = case_w/2 - 3.5;
post_r = 2.8;
m2_pilot = 1.6;
m2_clear = 2.3;
lid_fit = 0.3;
lip_h = 1.2;

/* [USB access: deliberately large tunnels accept the cable overmould] */
usb_open_w = 16;
usb_open_h = 12;
usb_open_z = floor_h + 0.2 + usb_open_h/2;

/* [Replaceable RF connector panel] */
port_x = -8;
port_z = 9;
panel_w = 24;
panel_h = 14;
panel_t = 2;
panel_screw_spacing = 18;
port_cut_w = 14;
port_cut_h = 10;
sma_hole_d = 6.6;       // measure your actual bulkhead; intended for a 6.35 mm threaded barrel
coax_hole_d = 3.2;
panel_style = "sma";    // [sma,cable]

/* [Optional service opening; button positions were not measured] */
service_x = -9;
service_w = 18;
service_h = 12;

/* [Optional separate hood around the EXTERNAL Maple, not around C3] */
patch_l = 82;
patch_w = 42;
patch_h = 24;           // catalog envelope; the model does not reproduce the actual antenna elements
patch_pcb_h = 1.6;      // assumed for the mechanical preview only
patch_fit = 0.8;
rf_gap = 15;            // experimental side spacing, NOT a guaranteed RF design rule for this antenna
rf_wall = 2.4;
rf_floor = 2.4;
rf_h = 86;
rf_inner_l = patch_l + 2*rf_gap; // 112
rf_inner_w = patch_w + 2*rf_gap; // 72
rf_l = rf_inner_l + 2*rf_wall;
rf_w = rf_inner_w + 2*rf_wall;
frame_l = 96;
frame_w = 60;
frame_h = 3;
frame_z = rf_floor + 20; // clear the rear SMA connector and keep the antenna off the metal-lined rear
frame_hole_x = 44;
frame_hole_y = 26;
m3_pilot = 2.5;
m3_clear = 3.4;
clamp_x = 10;
clamp_y = patch_w/2 + 3.6;
clamp_h = 1.6;

eps = 0.02;
assert(device_l>0 && device_w>0 && device_h>0);
assert(case_l > device_l + 2*clearance_xy + 2*wall);
assert(case_w > device_w + 2*clearance_xy + 2*wall);
assert(body_h-floor_h > device_h+foam_h+ufl_extra_h);
assert(port_cut_w/2 < panel_screw_spacing/2-m2_clear/2);
assert(sqrt(pow(screw_x-device_l/2,2)+pow(screw_y-device_w/2,2)) > post_r+clearance_xy);
assert(rf_inner_l > frame_l && rf_inner_w > frame_w);
assert(frame_z+frame_h+patch_h < rf_h);

module rounded_rect(l,w,r) {
    hull() for(x=[-l/2+r,l/2-r]) for(y=[-w/2+r,w/2-r]) translate([x,y]) circle(r=r);
}
module rounded_box(l,w,h,r) { linear_extrude(h) rounded_rect(l,w,r); }
module stadium(l,w) { hull() for(x=[-(l-w)/2,(l-w)/2]) translate([x,0]) circle(d=w); }
module screws_xy() { for(x=[-screw_x,screw_x]) for(y=[-screw_y,screw_y]) translate([x,y,0]) children(); }
module y_cylinder(d,h) { rotate([90,0,0]) cylinder(d=d,h=h,center=true); }
module panel_axes() { for(x=[-panel_screw_spacing/2,panel_screw_spacing/2]) translate([port_x+x,case_w/2-3,port_z]) children(); }

module main_base(ears=false) {
    difference() {
        union() {
            difference() {
                rounded_box(case_l,case_w,body_h,corner_r);
                translate([0,0,floor_h]) rounded_box(case_l-2*wall,case_w-2*wall,body_h+eps,1.5);
            }
            screws_xy() cylinder(r=post_r,h=body_h);
            // Locator fences are outside the measured assembly; soft tape supports its irregular underside.
            for(x=[-11,11]) for(sign=[-1,1])
                translate([x-3,sign*(device_w/2+clearance_xy+0.6)-0.6,floor_h-eps]) cube([6,1.2,1.4]);
            panel_axes() y_cylinder(d=5.2,h=6);
            if(ears) for(x=[-13,13]) translate([x,-case_w/2-3,0]) rounded_box(12,10,3,2);
        }
        // End windows include room to push the USB cable body inside the recess.
        for(sign=[-1,1]) translate([sign*case_l/2,0,usb_open_z]) cube([16,usb_open_w,usb_open_h],center=true);
        screws_xy() translate([0,0,body_h-9]) cylinder(d=m2_pilot,h=10);
        translate([port_x,case_w/2,port_z]) cube([port_cut_w,2*wall+8,port_cut_h],center=true);
        panel_axes() y_cylinder(d=m2_pilot,h=9);
        // Retention tie around the board at x=-7; the underside channel keeps it below the base.
        for(sign=[-1,1]) translate([-7,sign*(device_w/2+1.8),floor_h/2]) cube([3.4,1.8,floor_h+2*eps],center=true);
        translate([-7,0,0.4]) cube([3.6,device_w+6,0.8+eps],center=true);
        // A separate short tie takes coax strain before it reaches u.FL (especially with cable_panel).
        for(sign=[-1,1]) translate([port_x+sign*3.5,case_w/2-5,floor_h/2]) cube([1.5,3.6,floor_h+2*eps],center=true);
        translate([port_x,case_w/2-5,0.4]) cube([9,3.8,0.8+eps],center=true);
        if(ears) for(x=[-13,13]) translate([x,-case_w/2-4,-eps]) cylinder(d=3.5,h=3+2*eps);
    }
}

module main_lid(access=false) {
    difference() {
        union() {
            rounded_box(case_l,case_w,lid_h,corner_r);
            // An interrupted lip avoids the screw posts and gives a 0.3 mm clearance per wall.
            for(sign=[-1,1]) {
                translate([0,sign*(case_w/2-wall-lid_fit-0.6),-lip_h/2]) cube([case_l-16,1.2,lip_h+eps],center=true);
                translate([sign*(case_l/2-wall-lid_fit-0.6),0,-lip_h/2]) cube([1.2,case_w-16,lip_h+eps],center=true);
            }
        }
        screws_xy() translate([0,0,-lip_h-eps]) cylinder(d=m2_clear,h=lid_h+lip_h+2*eps);
        // Shallow head counterbores; ordinary M2 pan-head screws are fine too.
        screws_xy() translate([0,0,lid_h-0.8]) cylinder(d=4.2,h=1);
        translate([0,0,lid_h-0.4]) linear_extrude(0.6) text("FPV",size=6,font="Arial:style=Bold",halign="center",valign="center");
        if(access) translate([service_x,0,0]) rounded_box(service_w,service_h,lid_h+1,2);
    }
}
module lid_for_print(access=false) { translate([0,0,lid_h]) rotate([180,0,0]) main_lid(access); }

module connector_panel(style="sma") {
    difference() {
        rounded_box(panel_w,panel_h,panel_t,2);
        for(x=[-panel_screw_spacing/2,panel_screw_spacing/2]) translate([x,0,-eps]) cylinder(d=m2_clear,h=panel_t+2*eps);
        translate([0,0,-eps]) cylinder(d=style=="sma"?sma_hole_d:coax_hole_d,h=panel_t+2*eps);
        // Cable version is split so the panel can be installed around an already-connected thin coax.
        if(style=="cable") translate([-coax_hole_d/2,0,-eps]) cube([coax_hole_d,panel_h,panel_t+2*eps]);
    }
}
module panel_assembled(style=panel_style) { translate([port_x,case_w/2+panel_t,port_z]) rotate([90,0,0]) connector_panel(style); }
module fit_gauge() {
    difference() {
        rounded_box(device_l+2*clearance_xy+3.2,device_w+2*clearance_xy+3.2,3,2);
        translate([0,0,-eps]) rounded_box(device_l+2*clearance_xy,device_w+2*clearance_xy,3+2*eps,0.5);
    }
}

module rf_posts() { for(x=[-frame_hole_x,frame_hole_x]) for(y=[-frame_hole_y,frame_hole_y]) translate([x,y,0]) children(); }
module rf_hood() {
    difference() {
        union() {
            difference() {
                rounded_box(rf_l,rf_w,rf_h,3);
                translate([0,0,rf_floor]) rounded_box(rf_inner_l,rf_inner_w,rf_h+eps,1);
            }
            rf_posts() cylinder(d=7,h=frame_z);
            for(sign=[-1,1]) translate([sign*(rf_l/2+3),0,0]) rounded_box(12,22,4,2);
        }
        rf_posts() translate([0,0,frame_z-12]) cylinder(d=m3_pilot,h=13);
        // SMA/coax service opening; the shield is not a sealed RF chamber.
        translate([0,0,-eps]) cylinder(d=18,h=rf_floor+2*eps);
        translate([rf_inner_l/2-6,-rf_inner_w/2+8,-eps]) cylinder(d=3.5,h=rf_floor+2*eps);
        for(sign=[-1,1]) translate([sign*(rf_l/2+3),0,2]) cube([3.8,14,4+2*eps],center=true);
    }
}
module clamp_positions() { for(x=[-clamp_x,clamp_x]) for(y=[-clamp_y,clamp_y]) translate([x,y,0]) children(); }
module patch_frame() {
    difference() {
        union() {
            rounded_box(frame_l,frame_w,frame_h,3);
            translate([0,0,frame_h-eps]) linear_extrude(3) difference() {
                stadium(patch_l+2*patch_fit+3,patch_w+2*patch_fit+3);
                stadium(patch_l+2*patch_fit,patch_w+2*patch_fit);
            }
            clamp_positions() cylinder(d=5,h=6);
        }
        // A narrow edge ledge supports the PCB, leaving its rear connector unobstructed.
        translate([0,0,-eps]) linear_extrude(10) stadium(patch_l-1.4,patch_w-1.4);
        rf_posts() translate([0,0,-eps]) cylinder(d=m3_clear,h=frame_h+2*eps);
        clamp_positions() translate([0,0,1]) cylinder(d=m2_pilot,h=6);
    }
}
module patch_clamp() {
    difference() {
        rounded_box(10,7,clamp_h,1);
        translate([0,1.5,-eps]) cylinder(d=m2_clear,h=clamp_h+2*eps);
    }
}
module clamps_assembled() {
    for(x=[-clamp_x,clamp_x]) for(sign=[-1,1])
        translate([x,sign*clamp_y,frame_z+6]) rotate([0,0,sign<0?180:0]) translate([0,-1.5,0]) patch_clamp();
}
module patch_reference() {
    // Schematic bounding model only. No copy of Maple's proprietary antenna geometry.
    color([0.12,0.14,0.14]) linear_extrude(patch_pcb_h) stadium(patch_l,patch_w);
    color([0.55,0.39,0.1]) translate([0,0,-10]) cylinder(d=8,h=10);
    for(x=[-20,20]) color([0.1,0.1,0.1]) translate([x,0,patch_pcb_h]) cylinder(d=27,h=patch_h-patch_pcb_h);
}
module electronics_reference() {
    color([0.1,0.35,0.3,0.35]) translate([0,0,floor_h+foam_h]) rounded_box(device_l,device_w,device_h,1);
    color([0.7,0.72,0.75]) for(x=[-device_l/2+3,device_l/2-3]) translate([x,0,7]) cube([6,9,3],center=true);
    color([0.7,0.55,0.15]) translate([8,7,12]) cylinder(d=3,h=1.5);
}
module sma_reference() {
    color([0.72,0.52,0.16]) translate([port_x,case_w/2+2,port_z]) difference() {
        y_cylinder(d=6.35,h=14);
        y_cylinder(d=1.5,h=16);
    }
    color([0.72,0.52,0.16]) translate([port_x,case_w/2+2.8,port_z]) rotate([90,0,0]) cylinder(d=9,h=1.6,center=true,$fn=6);
}
module coax_reference() {
    points=[[8,7,13],[8,5,14],[-3,3,14],[port_x,9,12],[port_x,11,port_z]];
    color([0.07,0.07,0.07]) for(i=[0:len(points)-2]) hull() {
        translate(points[i]) sphere(r=0.6,$fn=16);
        translate(points[i+1]) sphere(r=0.6,$fn=16);
    }
}
module main_assembly(exploded=false,style=panel_style) {
    color([0.15,0.22,0.3]) main_base();
    electronics_reference();
    if(style=="sma") sma_reference();
    coax_reference();
    color([0.75,0.79,0.85,exploded?0.7:1]) translate([0,0,body_h+(exploded?18:0)]) main_lid();
    color([0.9,0.5,0.13]) panel_assembled(style);
}
module rf_assembly() {
    color([0.16,0.23,0.3,0.3]) rf_hood();
    // Display-only copper lining. STL/3MF exports of rf_hood contain plastic only.
    color([0.72,0.37,0.16,0.35]) {
        for(sign=[-1,1]) {
            translate([sign*(rf_inner_l/2-0.08),0,(rf_h+rf_floor)/2]) cube([0.15,rf_inner_w,rf_h-rf_floor],center=true);
            translate([0,sign*(rf_inner_w/2-0.08),(rf_h+rf_floor)/2]) cube([rf_inner_l,0.15,rf_h-rf_floor],center=true);
        }
    }
    color([0.78,0.8,0.83]) translate([0,0,frame_z]) patch_frame();
    translate([0,0,frame_z+frame_h+0.3]) patch_reference();
    color([0.95,0.5,0.12]) clamps_assembled();
    // Electronics remain OUTSIDE the metal-lined antenna hood; display it alongside, not inside.
    translate([rf_l/2+case_l/2+25,0,0]) main_assembly(false,"cable");
}
module print_layout() {
    translate([-33,0,0]) main_base();
    translate([33,0,0]) lid_for_print();
    translate([-16,32,0]) connector_panel("sma");
    translate([16,32,0]) connector_panel("cable");
    translate([0,-38,0]) fit_gauge();
}
module rf_print_layout() {
    rf_hood();
    translate([0,100,0]) patch_frame();
    for(x=[-24,-8,8,24]) translate([x,53,0]) patch_clamp();
}

if(part=="base") main_base();
else if(part=="base_mount") main_base(true);
else if(part=="lid") lid_for_print();
else if(part=="lid_access") lid_for_print(true);
else if(part=="sma_panel") connector_panel("sma");
else if(part=="cable_panel") connector_panel("cable");
else if(part=="fit_gauge") fit_gauge();
else if(part=="rf_hood") rf_hood();
else if(part=="patch_frame") patch_frame();
else if(part=="patch_clamp") patch_clamp();
else if(part=="rf_assembly") rf_assembly();
else if(part=="rf_print_layout") rf_print_layout();
else if(part=="device_envelope") translate([-device_l/2,-device_w/2,floor_h+foam_h]) cube([device_l,device_w,device_h]);
else if(part=="lid_assembled") translate([0,0,body_h]) main_lid();
else if(part=="panel_assembled") panel_assembled();
else if(part=="patch_reference") translate([0,0,frame_z+frame_h+0.3]) patch_reference();
else if(part=="rf_frame_assembled") translate([0,0,frame_z]) patch_frame();
else if(part=="rf_clamps_assembled") clamps_assembled();
else if(part=="sma_reference") sma_reference();
else if(part=="print_layout") print_layout();
else main_assembly(part=="exploded");

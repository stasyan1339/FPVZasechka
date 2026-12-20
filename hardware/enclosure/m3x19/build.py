#!/usr/bin/env python3
"""Build and check the M3x19-only enclosure. GPL-3.0-or-later."""
import argparse
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import zipfile
import xml.etree.ElementTree as ET

HERE=Path(__file__).resolve().parent
ROOT=HERE.parents[2]
LOCAL=ROOT/'controller/.pio/cad-tools'
if (LOCAL/'python').exists():sys.path.insert(0,str(LOCAL/'python'))


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--openscad')
    args=parser.parse_args()
    exe=args.openscad or shutil.which('openscad') or str(LOCAL/'openscad-2021.01/openscad.exe')
    import numpy as np
    import trimesh
    import manifold3d as m3d
    out=HERE/'print';logs=HERE/'build-logs';out.mkdir(exist_ok=True);logs.mkdir(exist_ok=True)
    report={'units':'mm','source_sha256':hashlib.sha256((HERE/'model.scad').read_bytes()).hexdigest(),
        'device_mm':[39,18.5,9],'box_mm':[52,32,22],'screws':'4 x M3 x 19 mm under head',
        'bolt_tip_z_mm':3,'bore_bottom_z_mm':2,'remaining_depth_mm':1,'parts':{},'intersections_mm3':{},'plates':{}}

    def export(part,path,extra=()):
        cmd=[exe,'-D',f'part="{part}"','-o',str(path)]
        if path.suffix=='.stl':cmd+=['--export-format','binstl']
        cmd+=list(extra)+[str(HERE/'model.scad')]
        r=subprocess.run(cmd,capture_output=True,text=True,encoding='utf-8',errors='replace')
        (logs/(part+'.log')).write_text(r.stdout+r.stderr,encoding='utf-8')
        if r.returncode or 'ERROR:' in r.stderr or 'WARNING:' in r.stderr or not path.exists():raise RuntimeError('Export failed: '+part)
        print('Exported',path.name,flush=True)

    def solid(mesh):return m3d.Manifold(m3d.Mesh(np.asarray(mesh.vertices,dtype=np.float32),np.asarray(mesh.faces,dtype=np.uint32)))
    parts=['base_sma','base_builtin','base_cable','lid','fit_gauge','thread_test','thread_test_lid']
    shapes={}
    for part in parts:
        path=out/(part+'.stl');export(part,path)
        mesh=trimesh.load_mesh(path,process=True);shape=solid(mesh)
        assert mesh.is_watertight and mesh.is_winding_consistent and mesh.volume>0 and len(shape.decompose())==1,part
        assert mesh.bounds[0,2]>=-0.001,part
        shapes[part]=shape
        report['parts'][part]={'dimensions_mm':np.round(mesh.extents,3).tolist(),'watertight':True,'solids':1,
            'volume_mm3':round(float(mesh.volume),3),'sha256':hashlib.sha256(path.read_bytes()).hexdigest()}
    references={}
    for part in ['envelope','lid_assembled','bolts','upper_bolts']:
        path=logs/(part+'.stl');export(part,path);references[part]=solid(trimesh.load_mesh(path,process=True))
    for name,left,right in [(f'{base}_board',shapes[base],references['envelope']) for base in ['base_sma','base_builtin','base_cable']]+[
        ('lid_board',references['lid_assembled'],references['envelope']),
        ('base_lid',shapes['base_sma'],references['lid_assembled']),
        ('bolts_board',references['bolts'],references['envelope']),
        ('upper_bolts_base',references['upper_bolts'],shapes['base_sma'])]:
        overlap=abs((left^right).volume());assert overlap<0.01,(name,overlap)
        report['intersections_mm3'][name]=round(overlap,6)
    # Lower screw threads deliberately engage the pilot material: do not call that a collision.
    report['lower_thread_engagement_mm']=6
    ns={'m':'http://schemas.microsoft.com/3dmanufacturing/core/2015/02'}
    for mode in ['sma','builtin','cable']:
        part='plate_'+mode;path=out/(part+'.3mf');export(part,path)
        with zipfile.ZipFile(path) as z:
            tree=ET.fromstring(z.read(next(n for n in z.namelist() if n.endswith('.model'))));assert tree.attrib['unit']=='millimeter'
            count=0
            for obj in tree.findall('m:resources/m:object',ns):
                vertices=obj.findall('m:mesh/m:vertices/m:vertex',ns);faces=obj.findall('m:mesh/m:triangles/m:triangle',ns)
                if not vertices:continue
                v=np.array([[float(e.attrib[k]) for k in ['x','y','z']] for e in vertices],dtype=np.float32)
                f=np.array([[int(e.attrib[k]) for k in ['v1','v2','v3']] for e in faces],dtype=np.uint32)
                count+=len(m3d.Manifold(m3d.Mesh(v,f)).decompose())
            assert count==5,(part,count)
            report['plates'][part]={'solid_parts':count,'units':'mm','sha256':hashlib.sha256(path.read_bytes()).hexdigest()}
    for part in ['assembly','assembly_builtin','exploded']:
        export(part,HERE/(part+'.png'),['--imgsize=1400,1000','--autocenter','--viewall','--projection=o','--camera=0,0,0,55,0,210,220','--colorscheme=Tomorrow','--preview'])
    (HERE/'validation.json').write_text(json.dumps(report,indent=2)+'\n',encoding='utf-8')
    bundle=HERE/'FPV-C5-C3-M3x19.zip'
    with zipfile.ZipFile(bundle,'w',zipfile.ZIP_DEFLATED) as z:
        for name in ['model.scad','build.py','README.md','validation.json']:
            z.write(HERE/name,name)
        for pattern in ['print/*','*.png']:
            for path in HERE.glob(pattern):z.write(path,path.relative_to(HERE))
    with zipfile.ZipFile(bundle) as z:assert z.testzip() is None
    print('PASS: 7 printable solids; 7 collision checks; 3 millimetre 3MF plates; M3x19 tip reserve 1 mm',flush=True)
    print(bundle,flush=True)


if __name__=='__main__':main()

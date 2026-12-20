#!/usr/bin/env python3
"""Export measured enclosure parts with OpenSCAD; validate the actual meshes. GPL-3.0-or-later."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import zipfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
LOCAL = ROOT / "controller/.pio/cad-tools"
if (LOCAL / "python").is_dir():
    sys.path.insert(0, str(LOCAL / "python"))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--openscad", help="Path to openscad.exe (else PATH or this workspace's portable copy)")
    parser.add_argument("--define", action="append", default=[], help="OpenSCAD setting, e.g. device_w=19; repeat for more")
    parser.add_argument("--no-previews", action="store_true")
    args = parser.parse_args()
    if not args.define:
        subprocess.run([sys.executable,str(HERE / "drawings.py")],check=True)
    exe = args.openscad or shutil.which("openscad") or str(LOCAL / "openscad-2021.01/openscad.exe")
    if not Path(exe).is_file():
        raise SystemExit("Install OpenSCAD or pass --openscad PATH")
    import numpy as np
    import trimesh
    import manifold3d as m3d
    output = HERE / "print"
    output.mkdir(exist_ok=True)
    logs = HERE / "build-logs"
    logs.mkdir(exist_ok=True)

    def export(part, destination, extra=()):
        cmd = [exe, "-o", str(destination), "-D", f'part="{part}"']
        for setting in args.define:
            cmd += ["-D", setting]
        if destination.suffix == ".stl":
            cmd += ["--export-format", "binstl"]
        cmd += list(extra) + [str(HERE / "fpv_case.scad")]
        result = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
        (logs / (destination.stem + ".log")).write_text(result.stdout + result.stderr, encoding="utf-8")
        if result.returncode or "WARNING:" in result.stderr or "ERROR:" in result.stderr:
            raise RuntimeError(f"OpenSCAD export failed for {part}; see build-logs/{destination.stem}.log")
        if not destination.exists() or not destination.stat().st_size:
            raise RuntimeError(f"OpenSCAD produced no output for {part}")
        print("Exported", destination.name, flush=True)

    parts = ["base", "base_mount", "lid", "lid_access", "sma_panel", "cable_panel", "fit_gauge", "rf_hood", "patch_frame", "patch_clamp"]
    report = {"units": "mm", "definitions": args.define, "parts": {}, "intersections_mm3": {}}
    meshes = {}

    def solid(mesh):
        return m3d.Manifold(m3d.Mesh(np.asarray(mesh.vertices, dtype=np.float32), np.asarray(mesh.faces, dtype=np.uint32)))

    for part in parts:
        path = output / (part + ".stl")
        export(part, path)
        mesh = trimesh.load_mesh(path, process=True)
        shape = solid(mesh)
        bodies = len(shape.decompose())
        if not mesh.is_watertight or not mesh.is_winding_consistent or mesh.volume <= 0 or bodies != 1:
            raise RuntimeError(f"Invalid solid {part}: watertight={mesh.is_watertight}, bodies={bodies}, volume={mesh.volume}")
        if mesh.bounds[0, 2] < -0.001:
            raise RuntimeError(f"{part} lies below the print bed")
        meshes[part] = shape
        report["parts"][part] = {"dimensions_mm": np.round(mesh.extents, 3).tolist(), "volume_mm3": round(float(mesh.volume), 3),
            "triangles": len(mesh.faces), "watertight": True, "connected_solids": bodies,
            "sha256": hashlib.sha256(path.read_bytes()).hexdigest()}

    # Import independently exported assembly-coordinate meshes and measure actual interference.
    checks = {}
    for part in ["device_envelope", "lid_assembled", "panel_assembled", "sma_reference", "rf_frame_assembled", "rf_clamps_assembled", "patch_reference"]:
        destination = logs / (part + ".stl")
        export(part, destination)
        checks[part] = solid(trimesh.load_mesh(destination, process=True))
    for name, left, right in [
        ("board_base", checks["device_envelope"], meshes["base"]),
        ("board_lid", checks["device_envelope"], checks["lid_assembled"]),
        ("board_sma_panel", checks["device_envelope"], checks["panel_assembled"]),
        ("base_lid", meshes["base"], checks["lid_assembled"]),
        ("base_sma_panel", meshes["base"], checks["panel_assembled"]),
        ("board_sma_barrel", checks["device_envelope"], checks["sma_reference"]),
        ("hood_frame", meshes["rf_hood"], checks["rf_frame_assembled"]),
        ("hood_patch", meshes["rf_hood"], checks["patch_reference"]),
        ("frame_patch", checks["rf_frame_assembled"], checks["patch_reference"]),
        ("clamps_patch", checks["rf_clamps_assembled"], checks["patch_reference"]),
    ]:
        volume = abs((left ^ right).volume())
        report["intersections_mm3"][name] = round(volume, 6)
        if volume > 0.01:
            raise RuntimeError(f"Parts collide: {name}, {volume:.3f} mm3")

    export("print_layout", output / "case_print_plate.3mf")
    export("rf_print_layout", output / "antenna_print_plate.3mf")
    # The 3MF unit must agree with the millimetre STL convention.
    for path in output.glob("*.3mf"):
        with zipfile.ZipFile(path) as package:
            model = next(name for name in package.namelist() if name.lower().endswith(".model"))
            text = package.read(model).decode("utf-8")
            if 'unit="millimeter"' not in text:
                raise RuntimeError(f"Unexpected 3MF unit in {path.name}")

    if not args.no_previews:
        for part in ["assembly", "exploded", "rf_assembly", "print_layout"]:
            camera = "0,0,0,30,0,210,400" if part == "rf_assembly" else "0,0,0,55,0,210,220"
            export(part, HERE / (part + ".png"), ["--imgsize=1400,1000", "--autocenter", "--viewall", "--projection=o",
                "--camera=" + camera, "--colorscheme=Tomorrow", "--preview"])

    (HERE / "validation.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    bundle = HERE / "FPV-C5-C3-enclosure.zip"
    with zipfile.ZipFile(bundle, "w", zipfile.ZIP_DEFLATED) as package:
        for path in [HERE / "fpv_case.scad", HERE / "build.py", HERE / "drawings.py", HERE / "README.md", HERE / "validation.json"]:
            if path.exists():
                package.write(path, path.relative_to(HERE))
        for pattern in ["print/*", "*.svg", "*.png"]:
            for path in HERE.glob(pattern):
                if path.is_file():
                    package.write(path, path.relative_to(HERE))
    print("PASS: 10 connected, watertight parts; zero measured assembly collisions; millimetre 3MF files", flush=True)
    print(bundle, flush=True)


if __name__ == "__main__":
    main()

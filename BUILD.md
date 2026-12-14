# PITWALL RACE
Run from the extracted root on Node.js 22.18+ and Python 3.13.

    npm ci --prefix upstream
    node products/librecorsa-lab/build.mjs upstream librecorsa-lab-rebuilt --workspace-output
    python products/librecorsa-lab/package-release.py upstream work/librecorsa-releases/librecorsa-lab-rebuilt

Extract PITWALL-Race-local-preview.zip into a new folder and run node preview.mjs 4282.
Use http://127.0.0.1:4282/ to start. See upstream/LICENSE, upstream/CREDITS.md,
products/librecorsa-lab/stock-assets/CAR-MODEL-CREDITS.md and circuit NOTICE files.

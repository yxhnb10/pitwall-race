# Rebuilding Sepang
Copy build-sepang.py to a scratch folder. In that folder, create source/ using the input files included in sepang_practice/source/. The expected inputs are Sepang.csv, Sepang-raceline.csv, and my-1999.geojson.

Use the LibreCorsa script revision linked from sepang_practice/NOTICE.txt with its Python requirements. Install Pillow as well, then point PITWALL_LIBRECORSA_CONVERTER_DIR at that checkout and PITWALL_SEPANG_DEM at the N02E101 GeoTIFF from the same notice. Copy the notices and source inputs into the scratch output sepang_practice/ before running build-sepang.py to include them in the generated manifest.
Run build-sepang-scenery.py after recreating the base GLB and manifest. The appended grandstands, pit building and walls are generated independently. The script verifies that the base model buffers and hidden colliders remain intact.

For trackside facilities use build-trackside.py with --base pointing to the v19 circuit files, --out to a scratch directory, --scenery-module to build-sepang-scenery.py and --facilities to sepang-osm-facilities.json. Pass --spa to rebuild the Spa additions. The facility coordinates are derived from OpenStreetMap under ODbL 1.0.

For the Sepang driving surface and pit merge, pass the Sepang-only output of build-trackside.py as --base to build-sepang-verges.py. Use the v19 Sepang track_data.json as --reference, the same --scenery-module and --facilities, and a fresh --out directory. This step uses NumPy, SciPy and Shapely 2.1 or newer. After installing the rebuilt GLB and track data, run extract-practice-panels.py to update the light transforms and refresh the Sepang hashes in manifest.json.

Run build-venue-structures.py once against the v28 compiled web/tracks directory. It adds mounted five-column lights and the spectator facilities, completes the Sepang pit divider and perimeter, and draws the two Overtake lines at the same normalized stations consumed by the simulation. sepang-overtake-lines.json records the FIA document's provisional loop distances. Four local Straight Mode spans are projected from the circuit diagram by landmark and direction, with the FIA low-grip start offsets. The LC26 league's 250 kW cap covers their complement for every session, including when Boost or Overtake is engaged.

### Sepang visual detail and official client export

Use Python 3.13, NumPy and Pillow. Keep the pre-detail GLB (SHA-256 a7060a3d8d0d6ee71ac30aec6bc252c8c443e7ca976cbb11a17d38b2f8a0c9b2) beside its track_data.json in a scratch directory. Both tools use build-sepang-scenery.py from this directory. Run the visual pass once, after the venue and material passes.

    py -3.13 detail-sepang.py scratch/before.glb scratch/after.glb
    py -3.13 export-sepang-official.py scratch/after.glb scratch/sepang_practice.glb

For the local product use after.glb and update only the Sepang GLB hash in manifest.json. For the official-client candidate use the second output. The adapter groups the two sets of rails and references the existing road mesh as the hidden surface. Run the upstream compress-track-glb.mjs on that file, then verify-tracks.ts sepang_practice and mod-tool.ts test on the staged packages. Keep the official distribution notice and third-party files with each package.

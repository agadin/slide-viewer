"""Download one small test file per format the app claims, checking each against the sha256 pinned here.
   tools/fetch-format-samples.py <dir>                   # everything (~7 GB)
   tools/fetch-format-samples.py <dir> --max-mb 120      # only samples whose largest file is at most 120 MB (CI)
   tools/fetch-format-samples.py <dir> --allow-missing   # a file whose server is down is a warning, not a failure
Files already in <dir> with the right checksum are kept, so nothing is asked of a server when all are there.
Exits 1 if a download fails its checksum, or (without --allow-missing) can't be had. In GitHub Actions the step
output "complete" says whether every wanted file is there."""
import hashlib, http.client, json, os, shutil, sys, urllib.error, urllib.parse, urllib.request, zipfile
OUT = sys.argv[1]
MAX = float(sys.argv[sys.argv.index("--max-mb") + 1]) * 1e6 if "--max-mb" in sys.argv else float("inf")
ALLOW_MISSING = "--allow-missing" in sys.argv
TIMEOUT = 30  # seconds without an answer or any data
bad, missing = [], []
down = set()  # servers that didn't answer: not asked again


def too_big(name, size):
    if size <= MAX:
        return False
    print(f"skip {name} ({size/1e6:.0f} MB, over --max-mb)", flush=True)
    return True


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def open_url(url):
    host = urllib.parse.urlsplit(url).hostname
    if host in down:
        raise OSError(f"{host} didn't answer before")
    try:
        return urllib.request.urlopen(url, timeout=TIMEOUT)
    except urllib.error.HTTPError:
        raise  # the server is there, this file isn't
    except OSError:
        down.add(host)
        raise


def fetch(name, url, dest, sha, size):
    """Have `dest` with this checksum, downloading it when needed. False when it can't be had."""
    if os.path.exists(dest) and os.path.getsize(dest) == size and sha256(dest) == sha:
        print(f"ok {name}", flush=True)
        return True
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    print(f"downloading {name} ({size/1e6:.0f} MB)", flush=True)
    part = dest + ".part"
    try:
        with open_url(url) as r, open(part, "wb") as f:
            shutil.copyfileobj(r, f, 1 << 20)
        if os.path.getsize(part) < size:
            raise OSError("the download was cut short")
    except (OSError, http.client.HTTPException) as e:
        if os.path.exists(part):
            os.remove(part)
        missing.append(name)
        print(f"NOT AVAILABLE {name}: {e}", flush=True)
        return False
    if sha256(part) != sha:
        os.remove(part)
        bad.append(name)
        print(f"CHECKSUM MISMATCH {name}", flush=True)
        return False
    os.replace(part, dest)
    print(f"ok {name}", flush=True)
    return True


# OpenSlide's test slides: (path, sha256, size), from the index.json the site publishes. Pinned, so that the files
# already here can be checked while the site is down. None: not known here, looked up there before a download.
BASE = "https://openslide.cs.cmu.edu/download/openslide-testdata/"
WANT = [
    ("Aperio/CMU-1-Small-Region.svs", "ed92d5a9f2e86df67640d6f92ce3e231419ce127131697fbbce42ad5e002c8a7", 1938955),  # .svs (JPEG)
    ("Aperio/JP2K-33003-1.svs", "6205ccf75a8fa6c32df7c5c04b7377398971a490fb6b320d50d91f7ba6a0e6fd", 63847265),  # .svs (JPEG 2000)
    ("Generic-TIFF/CMU-1.tiff", "73a7e89bc15576587c3d68e55d9bf92f09690280166240b48ff4b48230b13bcd", 204117846),  # tiled TIFF
    ("Huron/Huron-1.tif", "295506f9872becce44033baa830dfd7a7644d104a832e6a7f73565be990c465d", 35568452),  # .tif
    ("Leica/Leica-Fluorescence-1.scn", "a9037f7d683dc0a95e2e5f33bceee71f0449042e70e6d1421ca580bcd97a023a", 21740518),  # .scn (fluorescence)
    ("Leica/Leica-1.scn", "63a3c00fef5215497a9725cf19092a93f7f5ff855ce8561af74b087631831a97", 291812870),  # .scn brightfield, one ROI (292 MB)
    ("Leica/Leica-2.scn", "f10523f88afac728f6d7d18ba39926be56766b739e68f00cace6ceea5c6c2cea", 2252519322),  # .scn brightfield, several ROIs in one bounding box (2.3 GB)
    ("Mirax/CMU-1-Saved-1_16.zip", "5bf66d612475e30bdc46e0f16e8e88558e02fb1fd3cb83bfd804366462b842bc", 3754715),  # .mrxs (zip: .mrxs + data folder)
    ("Philips-TIFF/Philips-4.tiff", "6a743d3bbf721a63f1fc2920f41ddcca43571346665114c6827e63efe034a0b0", 290991342),  # Philips .tiff
    ("Ventana/Ventana-1.bif", "2eb05cd8f628c36408c3fde09beeeebaaae90181c4f840d5475ec7594bdcbbb6", 227377284),  # .bif (DP 200)
    ("Ventana/OS-2.bif", "8c0bcfe258574e1ec5640d280f9c5b664b76840f52b9cdcd321ec690c113dbd2", 2717833684),  # .bif from an older iScan, joint direction RIGHT (2.7 GB)
    ("DICOM/JP2K-33003-1.zip", None, None),  # .dcm (zip of DICOM files)
    ("Hamamatsu-vms/CMU-1.zip", "bc63f85e3de63711fd649e70ab605ef1bf81bc2e2ca2ae82e295dfaa19fddfcd", 646851266),  # .vms (zip)
    ("Zeiss/Zeiss-5-SlidePreview-JXR.czi", "f15d2ac93d97516feb44d072710e1ede49a8fe13e5ff4b81e661f14757906062", 1767968),  # .czi
    ("Zeiss/Zeiss-5-Flat.czi", "99fb7fba0b289933d765c7051b07998783029b155a9795c0eae81a5250ee3c1e", 52281408),  # .czi mosaic
    ("Argos/Argos-1.avs", "3b68b5be6270344ad1823bb6c74c242d60493be90926002f6cdf6e96ca8ff28d", 93458691),  # .avs (PreciPoint Argos), read by OpenSlide (93 MB)
    ("Olympus/OS-1.zip", "a273c82158b97554f1286146a841998ff1e05fd0dcb987a9feb81a18c9f3e1be", 518405833),  # .vsi, H&E (JPEG 2000 tiles in the _OS-1_ folder)
    ("Olympus/OS-2.zip", "0fe056a4e89d5b8a6d7f15b1de3b9cac68f840da07cf3dd738fd31e58851b07f", 309552104),  # .vsi, Ki-67
    ("Olympus/OS-3.zip", "0ac826dd83270612cba37924bf158296486bdf9eb6b53bb6f76c17c6367d22f8", 357744605),  # .vsi, PTEN
    ("Zeiss/Zeiss-1-Merged.zvi", "507a59a0a22e7a51ee8f19f82bdfe9291e10f49dd73d2f552a6d9b5b516fc72a", 10185728),  # .zvi, 3 fluorescence channels
    ("Zeiss/Zeiss-2-Merged.zvi", "d813f32ed8a3f0e17734ccf05f973c45e94a74c4e09b6d8843f6ec1b5b37e494", 10310656),  # .zvi
    ("Zeiss/Zeiss-1-Stacked.zvi", "fd4f59626252618c9ac50d130d9b4576a82ace850b7f9410d7fdaa5d1036a267", 112914432),  # .zvi z-stack, 13 planes (113 MB)
    ("Zeiss/Zeiss-4-Mosaic.zvi", "ceaff2a78886718ec04c97f44beb764414c7dd897e374275e00eaeef9f0c2022", 1093885952),  # .zvi mosaic, 126 tiles (1.1 GB)
]
for key, sha, size in WANT:
    dest = os.path.join(OUT, key.replace("/", "__"))
    folder = dest[:-4] if dest.endswith(".zip") else None
    if size is not None and too_big(key, size):
        continue
    if folder and os.path.isdir(folder):
        print(f"ok {key} (already unpacked)", flush=True)
        continue
    if sha is None:
        try:
            with open_url(BASE + "index.json") as r:
                meta = json.load(r)[key]
        except (OSError, KeyError) as e:
            missing.append(key)
            print(f"NOT AVAILABLE {key}: {e}", flush=True)
            continue
        sha, size = meta["sha256"], meta["size"]
        if too_big(key, size):
            continue
    if fetch(key, BASE + key, dest, sha, size) and folder:
        # unpacked under another name first: a folder that is there is a whole one
        shutil.rmtree(folder + ".part", ignore_errors=True)
        zipfile.ZipFile(dest).extractall(folder + ".part")
        os.replace(folder + ".part", folder)
        os.remove(dest)

# cellSens 4 fluorescence .vsi (2-D: 4 channels; 3-D: 5 focal planes × 4 channels) from the OME sample
# image server, which publishes no checksums: these pin the exact files the reader was tested with.
# The folder states no licence, so they're test material for this machine only (gitignored).
OME = "https://downloads.openmicroscopy.org/images/CellSens/evident/"
OME_FILES = [
    ("Image_V4.1_FL_2D.vsi", "92582ee8a636bd0e55c75820cf5ce13065b098012071bb5c5f2613d0857d0bf9", 981224),
    ("Image_V4.1_FL_3D.vsi", "e001363b18d455aeb00bb16fb524bc5d888b73538af25338b97409e8f65dc69e", 794360),
    ("_Image_V4.1_FL_2D_/stack1/frame_t.ets", "17963eb065bc820eaf1d369a71fea85ff1e03608b6e9582f2f6b3993351d8274", 32583122),
    ("_Image_V4.1_FL_2D_/stack10000/blob_21_f.meta", "81d1c52e87419bf675940c3f5594c1db631cfbffffb7e6e1ca7c0287313a9930", 11250),
    ("_Image_V4.1_FL_2D_/stack10000/blob_21_f_Frame#0.ets", "9b3b05d16b514f68a80262c6340d43f2606dffa38a94ccfb8595e3acd4a407fa", 2557600),
    ("_Image_V4.1_FL_2D_/stack10000/frame_t.ets", "70da374b968689a2c7bdacf2ec92757b4c91d23fa310a38d7d6779d1bd890149", 29477786),
    ("_Image_V4.1_FL_2D_/stack10002/frame_t_0.ets", "a8404d8b9c8408ec291eb5b32895dae2fa420b16b6240e483dad1250aa2937ed", 87799619),
    ("_Image_V4.1_FL_2D_/stack10005/frame_t_0.ets", "f35d9b7e09688ecd046795a9a673eb1e39cddad9422635463068fc8b12788262", 86776904),
    ("_Image_V4.1_FL_3D_/stack1/frame_t.ets", "c3a8481966b4b895d7dd5d38d714adc79472a8ebdfd37b7c9a0fec7b29917918", 31165718),
    ("_Image_V4.1_FL_3D_/stack10000/blob_21_f.meta", "3b362e43970d9ce64262eb968107e2fafb571dd38b6d905a0ae31952bd946ff4", 11250),
    ("_Image_V4.1_FL_3D_/stack10000/blob_21_f_Frame#0.ets", "ccbefefb4cdd853ef60e7e365cca43417f85b529964f9bd7318a9e956960af39", 2623172),
    ("_Image_V4.1_FL_3D_/stack10000/frame_t.ets", "0a5d19994265c1ac23fadb9ed522fc1a8102f08f8be4624114831654436ba6b0", 29483993),
    ("_Image_V4.1_FL_3D_/stack10002/frame_t_0.ets", "3908202e1eb15198db4a3e54487d66c51a3f01eff6bedeb275e00a78dfcdfadb", 355503856),
]
# a cellSens image is its .vsi plus its folder: download all of it or none
OME_BIG = {r.split("/")[0].strip("_").removesuffix(".vsi") for r, _, n in OME_FILES if n > MAX}
for rel, sha, size in OME_FILES:
    name = f"CellSens/evident/{rel}"
    if rel.split("/")[0].strip("_").removesuffix(".vsi") in OME_BIG:
        print(f"skip {name} (its image has a file over --max-mb)", flush=True)
        continue
    fetch(name, OME + urllib.parse.quote(rel), os.path.join(OUT, "CellSens-evident", rel), sha, size)

# Leica .lif from the OME sample image server (no published checksums: these pin the tested files).
# Each folder's COPYING is CC BY 4.0: Project007 (c) Peter Zentis (zenodo 6606445; 4-channel z-stacks
# and a 2 x 2 TileScan), the FRET test (c) Nicolas Chiaruttini (image.sc 30856; 8 two-channel series),
# PR2729 (c) Michael Goelzer (a small 2 x 2 TileScan z-stack time series).
LIF = "https://downloads.openmicroscopy.org/images/Leica-LIF/"
LIF_FILES = [
    ("zenodo-6606445/Project007.lif", "a4bc49b2fb9f1adf3a66872d01e1450db1d898fc7f4d2386aefa28836c2ec419", 111643445),
    ("imagesc-30856/20191025 Test FRET 585. 423, 426.lif", "8d4ee62868b9616b832c2eb28e7d62ec050fb032e0bc11ea0a392f5c84390c71", 49313199),
    ("michael/PR2729_frameOrderCombinedScanTypes.lif", "17994bb1bdf93dd1a34a19ed53e5a3d7f672470a8057e2998e25d2474437a052", 227429),
]
for rel, sha, size in LIF_FILES:
    if not too_big(rel, size):
        fetch(f"Leica-LIF/{rel}", LIF + urllib.parse.quote(rel), os.path.join(OUT, "Leica-LIF", os.path.basename(rel)), sha, size)

# Olympus/Evident FluoView .oir confocal stacks from the OME sample image server (no published
# checksums: these pin the files the reader was tested with). Licence: CC BY 4.0 (COPYING in each
# folder). gh-4205/zenodo-*: (c) Nicolas Chiaruttini (and Lucie Dixsaut), zenodo.org/records/12773657
# and /13680725; imagesc-105684: (c) Chin Hung, zenodo.org/records/14417737.
OIR = "https://downloads.openmicroscopy.org/images/Olympus-OIR/"
OIR_FILES = [
    # 2 channels (LUT colours cyan/red), 53 focal planes, brain section (63 MB)
    ("gh-4205/zenodo-13680725/tiling-sample-brain-section_A01_G001_0001.oir", "eb3ff7d8fa35daeb2b9d28c5ab84acdf2bc56f759ac6a57e90227321c9e1c63b", 62697450),
    # 2 channels, 8 focal planes, 5 time points (52 MB)
    ("imagesc-105684/1202-interval_30sec_sequence_frame_z stack.oir", "1f7e18de60233adf8e81128181cc2f4737713e052eb1b5b0573bf30c170a2d62", 51778648),
    # spectral (lambda) scan: 5 wavelength bands × 4 focal planes (15 MB)
    ("gh-4205/zenodo-12773657/DAPI_mCherry_4Z_5Lambda-420-630-w10nm-s50nm.oir", "73c4160baf79043f301fe470cfa3832aaf17d789f99ab35b9b736d4af2ace67d", 14595535),
]
for rel, sha, size in OIR_FILES:
    if not too_big(rel, size):
        fetch(f"Olympus-OIR/{rel}", OIR + urllib.parse.quote(rel), os.path.join(OUT, "Olympus-OIR", os.path.basename(rel)), sha, size)

# Nikon .nd2 from the OME sample image server (no published checksums: these pin the files the
# reader was tested with). Every folder used here has a COPYING file: CC BY 4.0, by the people named.
ND2 = "https://downloads.openmicroscopy.org/images/ND2/"
ND2_FILES = [
    # (path on the server, sha256, size)
    ("maxime/BF007.nd2", "e3f449796ac2ce82d5734a607d8899a3ec5a9a575161a3eded2e22eedc1dce92", 270336),  # Maxime Woringer: brightfield cell, 16-bit, LV metadata
    ("zenodo-12734440/HE_002.nd2", "d5d9b0b742cf8802ec26f32d405074020341c2384ae43807347fc707d3d542db", 17850368),  # George Campbell: H&E, RGB camera
    ("zenodo-17186598/Experiment_0001.nd2", "cdba1aa1625a9a93cd0ee00628400ef049a7034f90cd6a33161e502846e099aa", 49790976),  # Bob Golstein (as the readme spells it): DIC z-stack, 17 planes, padded rows
    ("jonas/header_test1.nd2", "ab054970ac2872e2616f6cde753512e66fa7057501eb881405ec5727c44a7f31", 30666752),  # Jonas Dorn: GFP + DIC, 3 planes x 7 times, XML metadata
    ("aryeh/b16_14_12.nd2", "0ec63250700580fa2777d342aa85c0175259e127580ecc760c39e2fd78f0634b", 24671709),  # Aryeh Weiss: legacy JPEG 2000 ND2, phase contrast, 50 time points
    ("zenodo-15046688/N1_file_bugged_reconstructed-version.nd2", "794f8716988e77c41dc3f16a490c7af77e942c263e3531986e459a99985d7768", 84156416),  # Louis Romette: 2D-SIM neurons, 5 named stage positions
]
for rel, sha, size in ND2_FILES:
    if not too_big(rel, size):
        fetch(f"ND2/{rel}", ND2 + urllib.parse.quote(rel), os.path.join(OUT, "ND2", os.path.basename(rel)), sha, size)

if missing and os.environ.get("GITHUB_ACTIONS"):
    print(f"::warning title=Sample slides missing::{len(missing)} could not be downloaded, so their formats were not checked: {', '.join(missing)}")
if os.environ.get("GITHUB_OUTPUT"):
    with open(os.environ["GITHUB_OUTPUT"], "a") as f:
        f.write(f"complete={'false' if bad or missing else 'true'}\n")
print(f"{len(bad)} FAILED, {len(missing)} not available" if bad or missing else "DONE", flush=True)
sys.exit(1 if bad or (missing and not ALLOW_MISSING) else 0)

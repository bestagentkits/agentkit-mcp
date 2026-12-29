"""One offline document on stdin. No URLs, environment credentials or caller paths."""
import json
import os
from pathlib import Path
import re
import resource
import signal
import subprocess
import sys
import tempfile

MAX_SOURCE = 10 * 1024 * 1024
MAX_TEXT = 256 * 1024
MAX_PIXELS = 12_000_000
MAX_PAGES = 20


def require(condition):
    if not condition:
        raise ValueError()


def parse(kind, work):
    data = sys.stdin.buffer.read(MAX_SOURCE + 1)
    require(0 < len(data) <= MAX_SOURCE)
    source = work / "source"
    source.write_bytes(data)
    os.environ.clear()
    os.environ.update(PATH="/usr/bin:/bin", HOME=str(work), OMP_THREAD_LIMIT="1", LC_ALL="C")

    def read(*args):
        with (work / "result").open("wb") as output:
            subprocess.run(args, stdout=output, stderr=subprocess.DEVNULL,
                           stdin=subprocess.DEVNULL, cwd=work, timeout=8, check=True)
        return (work / "result").read_text(encoding="utf-8")

    result = {"version": "text-v1", "mediaType": kind}
    if kind == "application/pdf":
        require(data.startswith(b"%PDF-") and data.rstrip().endswith(b"%%EOF"))
        info = read("/usr/bin/pdfinfo", str(source))
        # Check the final structural fields, ignoring arbitrary metadata supplied by the file.
        counts = re.findall(r"^Pages:\s+(\d+)$", info, re.M)
        encrypted = re.findall(r"^Encrypted:\s+(\w+)", info, re.M)
        require(len(counts) == 1 and encrypted == ["no"])
        count = int(counts[0])
        require(1 <= count <= MAX_PAGES)
        text = read("/usr/bin/pdftotext", "-enc", "UTF-8", str(source), "-")
        pages = text.split("\f")
        require(len(pages) == count + 1 and not pages[-1])
        result["pages"] = [page.strip() for page in pages[:-1]]
    else:
        from PIL import Image
        expected = {"image/png": "PNG", "image/jpeg": "JPEG"}[kind]
        Image.MAX_IMAGE_PIXELS = MAX_PIXELS
        with Image.open(source, formats=[expected]) as image:
            pixels = image.width * image.height
            require(0 < pixels <= MAX_PIXELS and getattr(image, "n_frames", 1) == 1)
            image.verify()
        # The OCR child receives only a normalized RGB image, never the original container.
        with Image.open(source, formats=[expected]) as image:
            image.convert("RGB").save(work / "rgb.ppm")
        result["pixels"] = pixels
        result["pages"] = [read("/usr/bin/tesseract", "rgb.ppm", "stdout", "-l", "eng", "--psm", "6").strip()]
    require(any(result["pages"]))
    encoded = json.dumps(result, ensure_ascii=False).encode("utf-8")
    require(len(encoded) <= MAX_TEXT)
    sys.stdout.buffer.write(encoded)


if __name__ == "__main__":
    try:
        signal.alarm(12)
        # Parent and children inherit these caps. The disposable container is an additional boundary.
        for name, limit in [(resource.RLIMIT_CPU, 6), (resource.RLIMIT_AS, 384 * 1024**2),
                            (resource.RLIMIT_FSIZE, 40 * 1024**2), (resource.RLIMIT_NOFILE, 64),
                            (resource.RLIMIT_CORE, 0)]:
            resource.setrlimit(name, (limit, limit))
        with tempfile.TemporaryDirectory() as root:
            parse(sys.argv[1], Path(root))
    except Exception:
        # Never return parser diagnostics, paths, file content or credentials.
        sys.exit(1)

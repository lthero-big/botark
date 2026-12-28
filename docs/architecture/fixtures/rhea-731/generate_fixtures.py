#!/usr/bin/env python3
"""
Deterministic procedural generator for RHEA-731 synthetic QA fixtures.

Privacy redline:
- 100% procedurally generated geometry and synthetic marker text.
- Zero real user images, zero chat logs, zero credentials.
- Stdlib-only Python 3; produces byte-for-byte identical outputs across runs.
"""

from __future__ import annotations

import hashlib
import json
import os
import struct
import zlib
from pathlib import Path

FIXTURE_DIR = Path(__file__).resolve().parent


def _png_chunk(chunk_type: bytes, data: bytes) -> bytes:
    crc = zlib.crc32(chunk_type + data) & 0xFFFFFFFF
    return struct.pack(">I", len(data)) + chunk_type + data + struct.pack(">I", crc)


def make_rgb_png(width: int, height: int, pixel_fn) -> bytes:
    raw_rows = bytearray()
    for y in range(height):
        raw_rows.append(0)  # Filter type 0 (None)
        for x in range(width):
            r, g, b = pixel_fn(x, y)
            raw_rows.extend((r & 0xFF, g & 0xFF, b & 0xFF))

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    compressed = zlib.compress(bytes(raw_rows), level=9)
    return (
        b"\x89PNG\r\n\x1a\n"
        + _png_chunk(b"IHDR", ihdr)
        + _png_chunk(b"IDAT", compressed)
        + _png_chunk(b"IEND", b"")
    )


def build_bicolor_red_blue_png() -> bytes:
    """64x32 PNG: left half solid red (#FF0000), right half solid blue (#0000FF)."""
    width, height = 64, 32

    def pixel(x: int, _y: int) -> tuple[int, int, int]:
        return (255, 0, 0) if x < width // 2 else (0, 0, 255)

    return make_rgb_png(width, height, pixel)


def build_geometric_shapes_png() -> bytes:
    """
    96x64 PNG on white (#FFFFFF) background with 3 distinct geometric shapes:
    - Top horizontal red rectangle (#E53935): x in [8, 88), y in [6, 20)
    - Bottom-left green square (#2E7D32): x in [12, 38), y in [28, 54)
    - Bottom-right blue circle (#1565C0): center=(70, 41), radius=13
    """
    width, height = 96, 64

    def pixel(x: int, y: int) -> tuple[int, int, int]:
        if 8 <= x < 88 and 6 <= y < 20:
            return (0xE5, 0x39, 0x35)
        if 12 <= x < 38 and 28 <= y < 54:
            return (0x2E, 0x7D, 0x32)
        dx = x - 70
        dy = y - 41
        if dx * dx + dy * dy <= 13 * 13:
            return (0x15, 0x65, 0xC0)
        return (255, 255, 255)

    return make_rgb_png(width, height, pixel)


def build_synthetic_pdf() -> bytes:
    """
    Minimal valid PDF 1.4 containing deterministic ASCII marker lines
    for multimodal PDF reading verification.
    """
    stream_lines = [
        "BT",
        "/F1 14 Tf",
        "48 720 Td",
        "(BOTARK-RHEA-731-PDF-SYNTHETIC) Tj",
        "0 -24 Td",
        "/F1 11 Tf",
        "(SYNTHETIC-FIXTURE-TOKEN: RHEA-731-ALPHA-42) Tj",
        "0 -18 Td",
        "(NO-REAL-USER-DATA: STAGE1-QA-ONLY) Tj",
        "ET",
    ]
    stream_bytes = ("\n".join(stream_lines) + "\n").encode("ascii")

    objects: list[bytes] = [
        b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
        b"2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
        (
            b"3 0 obj\n"
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
            b"/Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\n"
            b"endobj\n"
        ),
        (
            b"4 0 obj\n"
            b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\n"
            b"endobj\n"
        ),
        (
            f"5 0 obj\n<< /Length {len(stream_bytes)} >>\nstream\n".encode("ascii")
            + stream_bytes
            + b"endstream\nendobj\n"
        ),
    ]

    buf = bytearray(b"%PDF-1.4\n%\xE2\xE3\xCF\xD3\n")
    offsets: list[int] = [0]
    for obj in objects:
        offsets.append(len(buf))
        buf.extend(obj)

    xref_offset = len(buf)
    buf.extend(f"xref\n0 {len(objects) + 1}\n".encode("ascii"))
    buf.extend(b"0000000000 65535 f \n")
    for off in offsets[1:]:
        buf.extend(f"{off:010d} 00000 n \n".encode("ascii"))

    buf.extend(
        (
            f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\n"
            f"startxref\n{xref_offset}\n%%EOF\n"
        ).encode("ascii")
    )
    return bytes(buf)


def build_synthetic_text_note() -> bytes:
    content = (
        "BOTARK-RHEA-731-TEXT-SYNTHETIC\n"
        "fixtureId=rhea-731-note-v1\n"
        "verificationToken=RHEA-731-TXT-BRAVO-77\n"
        "privacy=synthetic-only-no-user-data\n"
    )
    return content.encode("utf-8")


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def main() -> None:
    fixtures_spec = [
        {
            "id": "fixture_bicolor_png",
            "filename": "bicolor-red-blue-64x32.png",
            "mimeType": "image/png",
            "width": 64,
            "height": 32,
            "magicHex": "89504e470d0a1a0a",
            "purpose": "Single-image vision verification (left solid red #FF0000, right solid blue #0000FF)",
            "expectedFacts": [
                "Two equal vertical halves: left half is red (#FF0000), right half is blue (#0000FF)",
                "Dimensions 64x32 RGB PNG"
            ],
            "bytes": build_bicolor_red_blue_png(),
        },
        {
            "id": "fixture_geometric_png",
            "filename": "geometric-shapes-96x64.png",
            "mimeType": "image/png",
            "width": 96,
            "height": 64,
            "magicHex": "89504e470d0a1a0a",
            "purpose": "Multi-image & geometric vision verification (red top bar, green bottom-left square, blue bottom-right circle on white)",
            "expectedFacts": [
                "Top horizontal red rectangle (#E53935)",
                "Bottom-left green square (#2E7D32)",
                "Bottom-right blue circle (#1565C0)",
                "White background (#FFFFFF), dimensions 96x64 RGB PNG"
            ],
            "bytes": build_geometric_shapes_png(),
        },
        {
            "id": "fixture_synthetic_pdf",
            "filename": "synthetic-doc-rhea-731.pdf",
            "mimeType": "application/pdf",
            "width": None,
            "height": None,
            "magicHex": "255044462d312e34",
            "purpose": "Minimal valid PDF 1.4 for Gemini PDF inlineData verification & image-only provider fail-closed rejection",
            "expectedFacts": [
                "Contains marker text BOTARK-RHEA-731-PDF-SYNTHETIC",
                "Contains verification token RHEA-731-ALPHA-42"
            ],
            "bytes": build_synthetic_pdf(),
        },
        {
            "id": "fixture_synthetic_txt",
            "filename": "synthetic-note-rhea-731.txt",
            "mimeType": "text/plain",
            "width": None,
            "height": None,
            "magicHex": "424f5441524b2d52",
            "purpose": "Minimal UTF-8 text fixture for OpenAI-compatible (Qwen/Doubao/Hermes) & Gemini text attachment verification",
            "expectedFacts": [
                "Contains marker text BOTARK-RHEA-731-TEXT-SYNTHETIC",
                "Contains verification token RHEA-731-TXT-BRAVO-77"
            ],
            "bytes": build_synthetic_text_note(),
        },
    ]

    manifest_entries = []
    for item in fixtures_spec:
        data: bytes = item["bytes"]
        out_path = FIXTURE_DIR / item["filename"]
        out_path.write_bytes(data)
        entry = {
            "id": item["id"],
            "filename": item["filename"],
            "relativePath": f"docs/architecture/fixtures/rhea-731/{item['filename']}",
            "mimeType": item["mimeType"],
            "sizeBytes": len(data),
            "sha256": sha256_hex(data),
            "magicHex": item["magicHex"],
            "purpose": item["purpose"],
            "expectedFacts": item["expectedFacts"],
            "syntheticOnly": True,
        }
        if item["width"] is not None:
            entry["width"] = item["width"]
            entry["height"] = item["height"]
        manifest_entries.append(entry)

    manifest = {
        "schemaVersion": "rhea-731-fixtures-manifest/v1",
        "contractId": "rhea-731-multimodal-collab-contract/v1",
        "privacyGuarantee": "100% procedurally generated synthetic fixtures; zero real user images, chats, or credentials",
        "generator": "docs/architecture/fixtures/rhea-731/generate_fixtures.py",
        "verifier": "docs/architecture/fixtures/rhea-731/verify_fixtures.py",
        "fixtures": manifest_entries,
    }
    manifest_path = FIXTURE_DIR / "manifest.json"
    manifest_path.write_text(
        json.dumps(manifest, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
    print(json.dumps(manifest, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()

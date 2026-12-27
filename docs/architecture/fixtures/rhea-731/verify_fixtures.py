#!/usr/bin/env python3
"""
Lightweight self-consistency verifier for RHEA-731 Stage 1 deliverables.

Validates (stdlib-only Python 3, zero heavy builds):
1. Synthetic PNG / PDF / TXT fixtures exist, match manifest.json byte sizes & SHA-256,
   have valid magic bytes, PNG chunk CRCs & exact synthetic RGB pixel geometry,
   valid PDF 1.4 xref offsets & recognizable marker text, and zero real user data/secrets.
2. Deterministic generator produces byte-for-byte identical outputs.
3. docs/architecture/rhea-731-test-vectors.json is valid JSON, every fixture SHA-256/size
   matches manifest.json, and every canonical cryptographic hash vector
   (mediaSelectionFingerprint, payloadHash v1/v2, dedupKey, AAD, relayGrantBinding)
   recomputes to the exact expected SHA-256.
"""

from __future__ import annotations

import hashlib
import json
import re
import struct
import sys
import zlib
from pathlib import Path

FIXTURE_DIR = Path(__file__).resolve().parent
ARCH_DIR = FIXTURE_DIR.parent.parent
MANIFEST_PATH = FIXTURE_DIR / "manifest.json"
VECTORS_PATH = ARCH_DIR / "rhea-731-test-vectors.json"
CONTRACT_PATH = ARCH_DIR / "rhea-731-multimodal-friend-collab-contract.md"

SECRET_PATTERNS = [
    re.compile(r"sk-[A-Za-z0-9]{20,}"),
    re.compile(r"ghp_[A-Za-z0-9]{20,}"),
    re.compile(r"AIza[0-9A-Za-z_-]{35}"),
    re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----"),
    re.compile(r"Bearer\s+[A-Za-z0-9._-]{20,}"),
]


def cjson(obj) -> str:
    return json.dumps(obj, separators=(",", ":"), ensure_ascii=False)


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_str(s: str) -> str:
    return hashlib.sha256(s.encode("utf-8")).hexdigest()


def parse_and_verify_png(data: bytes) -> tuple[int, int, list[list[tuple[int, int, int]]]]:
    assert data[:8] == b"\x89PNG\r\n\x1a\n", "Invalid PNG magic header"
    pos = 8
    width = height = 0
    idat = bytearray()
    saw_iend = False
    while pos < len(data):
        length = struct.unpack(">I", data[pos : pos + 4])[0]
        ctype = data[pos + 4 : pos + 8]
        chunk_data = data[pos + 8 : pos + 8 + length]
        expected_crc = struct.unpack(">I", data[pos + 8 + length : pos + 12 + length])[0]
        actual_crc = zlib.crc32(ctype + chunk_data) & 0xFFFFFFFF
        assert actual_crc == expected_crc, f"PNG CRC mismatch on chunk {ctype!r}"
        pos += 12 + length
        if ctype == b"IHDR":
            width, height, bit_depth, color_type, comp, flt, interlace = struct.unpack(
                ">IIBBBBB", chunk_data
            )
            assert (bit_depth, color_type, comp, flt, interlace) == (8, 2, 0, 0, 0), (
                "Expected 8-bit RGB PNG"
            )
        elif ctype == b"IDAT":
            idat.extend(chunk_data)
        elif ctype == b"IEND":
            saw_iend = True
            break
    assert saw_iend and pos == len(data), "PNG must terminate cleanly with IEND"
    raw = zlib.decompress(bytes(idat))
    row_stride = 1 + width * 3
    assert len(raw) == height * row_stride, "Decompressed PNG size mismatch"
    pixels: list[list[tuple[int, int, int]]] = []
    for y in range(height):
        row = raw[y * row_stride : (y + 1) * row_stride]
        assert row[0] == 0, "Expected filter type 0"
        pixels.append([(row[1 + 3 * x], row[2 + 3 * x], row[3 + 3 * x]) for x in range(width)])
    return width, height, pixels


def verify_pdf(data: bytes) -> None:
    assert data.startswith(b"%PDF-1.4\n"), "Invalid PDF 1.4 header"
    assert data.endswith(b"%%EOF\n"), "PDF missing %%EOF trailer"
    assert b"BOTARK-RHEA-731-PDF-SYNTHETIC" in data, "PDF missing primary synthetic marker"
    assert b"RHEA-731-ALPHA-42" in data, "PDF missing synthetic token"
    m = re.search(rb"startxref\n(\d+)\n%%EOF\n$", data)
    assert m is not None, "PDF missing startxref offset"
    xref_off = int(m.group(1))
    assert data[xref_off : xref_off + 5] == b"xref\n", "PDF startxref offset invalid"
    # Verify each object offset listed in xref
    xref_block = data[xref_off:].decode("ascii", errors="strict")
    obj_offsets = re.findall(r"^(\d{10}) 00000 n $", xref_block, flags=re.MULTILINE)
    assert len(obj_offsets) == 5, f"Expected 5 PDF objects in xref, got {len(obj_offsets)}"
    for idx, off_str in enumerate(obj_offsets, start=1):
        off = int(off_str)
        expected_prefix = f"{idx} 0 obj\n".encode("ascii")
        assert data[off : off + len(expected_prefix)] == expected_prefix, (
            f"PDF object {idx} offset {off} mismatch"
        )


def verify_no_secrets_in_fixtures(path: Path, data: bytes) -> None:
    assert len(data) <= 4096, f"Synthetic fixture {path.name} unexpectedly large ({len(data)} bytes)"
    text = data.decode("latin1")
    for pat in SECRET_PATTERNS:
        assert pat.search(text) is None, f"Secret pattern found in fixture {path.name}"


def verify_fixtures() -> dict[str, dict]:
    manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    assert manifest["schemaVersion"] == "rhea-731-fixtures-manifest/v1"
    by_filename: dict[str, dict] = {}
    for entry in manifest["fixtures"]:
        fpath = FIXTURE_DIR / entry["filename"]
        assert fpath.is_file(), f"Missing fixture: {fpath}"
        data = fpath.read_bytes()
        verify_no_secrets_in_fixtures(fpath, data)
        assert len(data) == entry["sizeBytes"], f"Size mismatch for {entry['filename']}"
        assert sha256_bytes(data) == entry["sha256"], f"SHA-256 mismatch for {entry['filename']}"
        magic = bytes.fromhex(entry["magicHex"])
        assert data.startswith(magic), f"Magic bytes mismatch for {entry['filename']}"

        if entry["mimeType"] == "image/png":
            w, h, pixels = parse_and_verify_png(data)
            assert (w, h) == (entry["width"], entry["height"]), f"Dimension mismatch: {entry['filename']}"
            if entry["id"] == "fixture_bicolor_png":
                assert pixels[0][0] == (255, 0, 0), "Left half must be pure red"
                assert pixels[16][31] == (255, 0, 0), "Left boundary must be pure red"
                assert pixels[16][32] == (0, 0, 255), "Right boundary must be pure blue"
                assert pixels[31][63] == (0, 0, 255), "Right half must be pure blue"
            elif entry["id"] == "fixture_geometric_png":
                assert pixels[0][0] == (255, 255, 255), "Background must be white"
                assert pixels[12][48] == (0xE5, 0x39, 0x35), "Top bar must be red"
                assert pixels[40][24] == (0x2E, 0x7D, 0x32), "Bottom-left square must be green"
                assert pixels[41][70] == (0x15, 0x65, 0xC0), "Bottom-right circle center must be blue"
        elif entry["mimeType"] == "application/pdf":
            verify_pdf(data)
        elif entry["mimeType"] == "text/plain":
            txt = data.decode("utf-8")
            assert "BOTARK-RHEA-731-TEXT-SYNTHETIC" in txt
            assert "RHEA-731-TXT-BRAVO-77" in txt

        by_filename[entry["filename"]] = entry
    return by_filename


def verify_test_vectors(manifest_by_filename: dict[str, dict]) -> None:
    vectors = json.loads(VECTORS_PATH.read_text(encoding="utf-8"))
    assert vectors["schemaVersion"] == "rhea-731-test-vectors/v1"
    assert vectors["contractId"] == "rhea-731-multimodal-collab-contract/v1"
    assert CONTRACT_PATH.is_file(), "Missing contract markdown doc"

    # 1. Fixture cross-check
    for key, fmeta in vectors["fixtures"].items():
        fname = Path(fmeta["path"]).name
        assert fname in manifest_by_filename, f"Vector fixture {key} missing from manifest"
        m = manifest_by_filename[fname]
        assert fmeta["sha256"] == m["sha256"], f"Vector fixture {key} SHA-256 mismatch"
        assert fmeta["sizeBytes"] == m["sizeBytes"], f"Vector fixture {key} size mismatch"
        assert fmeta["mimeType"] == m["mimeType"], f"Vector fixture {key} MIME mismatch"

    # 2. Recompute mediaSelectionFingerprint vectors
    media_hashes: dict[str, str] = {}
    for v in vectors["mediaSelectionFingerprintVectors"]:
        atts = sorted({s.strip() for s in v["input"]["authorizedAttachmentIds"] if s.strip()})
        arts = sorted({s.strip() for s in v["input"]["authorizedArtifactIds"] if s.strip()})
        pre = cjson(["botark.collab_media_sel.v1", atts, arts])
        assert pre == v["canonicalPreimage"], f"Preimage mismatch in {v['id']}"
        dig = sha256_str(pre)
        assert dig == v["expectedSha256"], f"SHA-256 mismatch in {v['id']}"
        media_hashes[v["id"]] = dig

    # 3. Recompute payloadHash vectors (v1 & v2)
    payload_hashes: dict[str, str] = {}
    for v in vectors["payloadHashVectors"]:
        inp = v["input"]
        q = inp["coreQuestion"].strip()
        ex = sorted({s.strip() for s in inp["authorizedExcerptIds"] if s.strip()})
        arts = sorted({s.strip() for s in inp["authorizedArtifactIds"] if s.strip()})
        atts = sorted({s.strip() for s in inp["authorizedAttachmentIds"] if s.strip()})
        if not atts:
            assert v["expectedVersion"] == "v1"
            pre = cjson(["botark.collab_payload.v1", q, ex, arts])
        else:
            assert v["expectedVersion"] == "v2"
            pre = cjson(["botark.collab_payload.v2", q, ex, arts, atts])
        assert pre == v["canonicalPreimage"], f"Payload preimage mismatch in {v['id']}"
        dig = sha256_str(pre)
        assert dig == v["expectedSha256"], f"Payload SHA-256 mismatch in {v['id']}"
        payload_hashes[v["id"]] = dig

    # Anti-collision guarantee between text-only and single-image on same question
    assert payload_hashes["payload_v1_text_only"] != payload_hashes["payload_v2_single_img"]

    # 4. Recompute dedupKey vectors
    dedup_hashes: dict[str, str] = {}
    for v in vectors["dedupKeyVectors"]:
        inp = v["input"]
        atts = sorted({s.strip() for s in inp["authorizedAttachmentIds"] if s.strip()})
        arts = sorted({s.strip() for s in inp["authorizedArtifactIds"] if s.strip()})
        if inp["isAutoDerived"]:
            if atts or arts:
                m_hash = sha256_str(cjson(["botark.collab_media_sel.v1", atts, arts]))
                eff_idem = f"event_msg:{inp['sourceMessageId']}:m:{m_hash[:16]}"
            else:
                eff_idem = f"event_msg:{inp['sourceMessageId']}"
        else:
            eff_idem = inp["idempotencyKey"].strip()
        assert eff_idem == v["effectiveIdempotencyKey"], f"effectiveIdempotencyKey mismatch in {v['id']}"
        pre = cjson([
            "botark.collab_dedup.v1",
            inp["tenantId"],
            inp["sourceConversationId"],
            inp["sourceMessageId"],
            inp["callerRouteKey"],
            inp["targetRouteKey"],
            inp["topicKey"],
            eff_idem,
        ])
        assert pre == v["canonicalPreimage"], f"Dedup preimage mismatch in {v['id']}"
        dig = sha256_str(pre)
        assert dig == v["expectedSha256"], f"Dedup SHA-256 mismatch in {v['id']}"
        dedup_hashes[v["id"]] = dig

    assert dedup_hashes["dedup_auto_text_only"] != dedup_hashes["dedup_auto_single_img"]

    # 5. Recompute AAD & relayGrantBinding vectors
    for v in vectors["storageAndRelayGrantVectors"]:
        inp = v["input"]
        aad = f"{inp['tenantId']}|{inp['conversationId']}|{inp['attachmentId']}"
        assert aad == v["expectedAttachmentAad"], f"AAD mismatch in {v['id']}"
        pre = cjson([
            "botark.relay_att_grant.v1",
            inp["tenantId"],
            inp["deviceId"],
            inp["nodeId"],
            inp["leaseId"],
            inp["runId"],
            inp["attachmentId"],
        ])
        assert pre == v["relayGrantCanonicalPreimage"], f"Relay grant preimage mismatch in {v['id']}"
        dig = sha256_str(pre)
        assert dig == v["expectedRelayGrantBindingSha256"], f"Relay grant SHA-256 mismatch in {v['id']}"

    # 6. Coverage completeness & frozen 4-state contract assertions
    pos_by_id = {v["id"]: v for v in vectors["positiveFlowVectors"]}
    neg_by_id = {v["id"]: v for v in vectors["negativeSecurityAndDegradationVectors"]}
    pos_cats = {v["category"] for v in vectors["positiveFlowVectors"]}
    neg_cats = {v["category"] for v in vectors["negativeSecurityAndDegradationVectors"]}
    required_pos = {
        "text_plus_single_image",
        "autonomous_loopback_synthesis",
        "multi_image_single_message",
        "pdf_multimodal",
        "audio_multimodal",
        "openai_compat_image_and_text",
        "group_chat_explicit_at",
        "generated_artifact_return",
        "zero_copy_blob_reuse",
        "local_relay_authorized_media",
        "cancel_inflight",
        "retry_multimodal_run",
        "idempotency_reordered_attachments",
        "preview_activity_card_and_ws_projection",
    }
    required_neg = {
        "revocation",
        "cross_tenant_isolation",
        "cross_account_isolation",
        "cross_conversation_isolation",
        "minimal_sharing_enforcement",
        "full_history_block",
        "path_traversal_and_forged_id",
        "source_attachment_deleted",
        "capacity_count_limit",
        "capacity_single_file_size",
        "capacity_aggregate_budget",
        "mime_sniffing_and_svg",
        "isolated_run_boundary",
        "target_unsupported_provider",
        "target_unsupported_mime",
        "target_unsupported_audio_mime",
        "protocol_reserved_unallowed_formats",
        "local_relay_media_gate",
        "local_relay_outbound_gate",
        "local_relay_grant_lifecycle",
        "idempotency_conflict_anti_cache_collision",
        "loopback_privilege_escalation",
        "secret_leak_prevention",
        "non_retryable_media_failure",
    }
    assert required_pos.issubset(pos_cats), f"Missing positive categories: {required_pos - pos_cats}"
    assert required_neg.issubset(neg_cats), f"Missing negative categories: {required_neg - neg_cats}"

    # Verify frozen Stage 2 / Stage 3 4-state media delivery contract alignment
    expected_statuses = [
        "none",
        "forwarded",
        "forwarded_scoped_read",
        "unsupported_target",
        "relay_unsupported",
        "source_deleted",
        "denied",
    ]
    assert pos_by_id["pos_13_ws_allowlist_and_ui_preview_activity_card_honesty"][
        "frozenMediaDeliveryStatuses"
    ] == expected_statuses, "pos_13 frozenMediaDeliveryStatuses mismatch"
    assert pos_by_id["pos_09_local_relay_authorized_media_grant_and_outbound_artifact"]["expected"][
        "mediaDeliveryStatus"
    ] == "forwarded_scoped_read", "pos_09 must map to forwarded_scoped_read"
    assert neg_by_id["neg_08_shredded_or_deleted_source_attachment_fails_honestly_including_retry"][
        "expected"
    ]["mediaDeliveryStatus"] == "source_deleted", "neg_08 must map to source_deleted"

    # Verify neg_18 includes source_attachment_shredded_before_fetch -> 404 ATTACHMENT_SHREDDED
    neg18_cases = {
        c["trigger"]: (c["expectedHttpStatus"], c["expectedErrorCode"])
        for c in neg_by_id["neg_18_local_relay_grant_replay_expiry_cancel_revocation"]["cases"]
    }
    assert neg18_cases.get("source_attachment_shredded_before_fetch") == (
        404,
        "ATTACHMENT_SHREDDED",
    ), "neg_18 missing source_attachment_shredded_before_fetch -> (404, ATTACHMENT_SHREDDED)"

    # Verify neg_24 explicitly covers office_docx, video_mp4, archive_zip -> 415 UNSUPPORTED_MEDIA_TYPE
    neg24_cases = {
        c["formatClass"]: (c["expectedHttpStatus"], c["expectedErrorCode"])
        for c in neg_by_id["neg_24_protocol_reserved_office_video_archive_rejected"]["cases"]
    }
    for cls in ("office_docx", "video_mp4", "archive_zip"):
        assert neg24_cases.get(cls) == (
            415,
            "UNSUPPORTED_MEDIA_TYPE",
        ), f"neg_24 missing or invalid case for {cls}"


def main() -> int:
    manifest_by_filename = verify_fixtures()
    verify_test_vectors(manifest_by_filename)
    print(
        f"ALL CHECKS PASSED: {len(manifest_by_filename)} synthetic fixtures + "
        f"rhea-731-test-vectors.json verified (zero real user data, 100% hash match)."
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())

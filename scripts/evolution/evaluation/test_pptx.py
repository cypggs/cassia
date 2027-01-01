#!/usr/bin/env python3
"""Synthetic adversarial tests for pptx.py (stdlib only, no real user files).

Builds minimal PPTX packages in memory / temporary directories and runs the
verifier directly and through its CLI. Uses synthetic canary strings to prove
no slide text is leaked into JSON reports.
"""
from __future__ import annotations

import importlib.util
import io
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
import zipfile
from xml.sax.saxutils import escape

HERE = Path(__file__).resolve().parent
PPTX_PY = HERE / "pptx.py"

_spec = importlib.util.spec_from_file_location("_pptx_evidence_verifier_test", PPTX_PY)
pptx_mod = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(pptx_mod)

P_NS = "http://schemas.openxmlformats.org/presentationml/2006/main"
A_NS = "http://schemas.openxmlformats.org/drawingml/2006/main"
R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships"

RT_SLIDE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide"
RT_IMAGE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/image"
RT_HLINK = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink"
RT_CHART = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart"
RT_OFFICE_DOC = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument"

CANARY = "绝密原文CANARY不应出现在验证器输出中7f3a91"


def xml_escape(text: str) -> str:
    return escape(text)


def make_slide_xml(title=None, texts=(), show=None, pics=(), extra_xml="", empty_placeholders=False) -> str:
    attrs = f' show="{show}"' if show is not None else ""
    parts = [f'<p:sld xmlns:a="{A_NS}" xmlns:r="{R_NS}" xmlns:p="{P_NS}"{attrs}>',
             '<p:cSld><p:spTree>',
             '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>',
             '<p:grpSpPr/>']
    shape_id = 2
    if title is not None:
        parts.append(
            f'<p:sp><p:nvSpPr><p:cNvPr id="{shape_id}" name="Title {shape_id}"/>'
            '<p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>'
            f'<p:txBody><a:bodyPr/><a:p><a:r><a:t>{xml_escape(title)}</a:t></a:r></a:p></p:txBody></p:sp>'
        )
        shape_id += 1
    if empty_placeholders:
        parts.append(
            f'<p:sp><p:nvSpPr><p:cNvPr id="{shape_id}" name="Body {shape_id}"/>'
            '<p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>'
            '<p:txBody><a:bodyPr/><a:p/></p:txBody></p:sp>'
        )
        shape_id += 1
    for t in texts:
        # plain textbox (no placeholder) to also cover non-placeholder title decks
        parts.append(
            f'<p:sp><p:nvSpPr><p:cNvPr id="{shape_id}" name="TextBox {shape_id}"/>'
            '<p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>'
            f'<p:txBody><a:bodyPr/><a:p><a:r><a:t>{xml_escape(t)}</a:t></a:r></a:p></p:txBody></p:sp>'
        )
        shape_id += 1
    for rid in pics:
        parts.append(
            f'<p:pic><p:nvPicPr><p:cNvPr id="{shape_id}" name="Pic"/>'
            '<p:cNvPicPr/><p:nvPr/></p:nvPicPr>'
            f'<p:blipFill><a:blip r:embed="{rid}"/><a:stretch/></p:blipFill></p:pic>'
        )
        shape_id += 1
    parts.append(extra_xml)
    parts.append('</p:spTree></p:cSld></p:sld>')
    return "".join(parts)


def rels_xml(rels) -> str:
    # rels: iterable of (Id, Type, Target, TargetMode_or_None)
    out = [f'<Relationships xmlns="{REL_NS}">']
    for rid, rtype, target, mode in rels:
        m = f' TargetMode="{xml_escape(mode)}"' if mode else ""
        out.append(f'<Relationship Id="{xml_escape(rid)}" Type="{xml_escape(rtype)}" Target="{xml_escape(target)}"{m}/>')
    out.append("</Relationships>")
    return "".join(out)


def build_pptx_bytes(slide_specs, *, extra_files=None, sld_overrides=None,
                     pres_rel_overrides=None, raw_pres_xml=None,
                     presentation_path="ppt/presentation.xml", root_office_target=None,
                     omit_pres_rels=False, include_vba=False) -> bytes:
    """Build a synthetic PPTX zip.

    slide_specs: list of dicts:
      {"xml": str, "rels": [(rid, rtype, target, mode), ...], "zip_name": optional}
    Default zip names are ppt/slides/slide1.xml ... in list order unless specified.
    sld_overrides: optional list of (rid, id_attr) placed in sldIdLst.
    pres_rel_overrides: optional full list of presentation rels tuples.
    extra_files: dict of zip_name -> bytes (or str). Used for orphan slides/media.
    """
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        pres_dir = posixpath_dirname(presentation_path)
        slide_part_names = []
        pres_rels = []
        sld_elems = []

        for i, spec in enumerate(slide_specs):
            part = spec.get("zip_name") or f"ppt/slides/slide{i + 1}.xml"
            slide_part_names.append(part)
            rid = spec.get("rid") or f"rId{i + 1}"
            # compute relative target from presentation dir to slide part
            rel_target = relative_target(pres_dir, part)
            pres_rels.append((rid, RT_SLIDE, rel_target, spec.get("rel_mode")))
            id_attr = spec.get("sld_id_attr") or str(256 + i)
            r_id_attr = spec.get("sld_rid") or rid
            sld_elems.append(f'<p:sldId id="{id_attr}" r:id="{r_id_attr}"/>')

        if sld_overrides is not None:
            sld_elems = [f'<p:sldId id="{sid}" r:id="{rid}"/>' for rid, sid in sld_overrides]

        if pres_rel_overrides is not None:
            pres_rels = pres_rel_overrides

        if raw_pres_xml is not None:
            pres_xml = raw_pres_xml
        else:
            pres_xml = (
                f'<p:presentation xmlns:a="{A_NS}" xmlns:r="{R_NS}" xmlns:p="{P_NS}">'
                f'<p:sldIdLst>{"".join(sld_elems)}</p:sldIdLst>'
                '<p:sldSz cx="12192000" cy="6858000"/></p:presentation>'
            )

        # root rels
        office_target = root_office_target or ("/" + presentation_path)
        zf.writestr("_rels/.rels", rels_xml([("rId1", RT_OFFICE_DOC, office_target, None)]))
        zf.writestr(presentation_path, pres_xml)
        if not omit_pres_rels:
            rel_part = rels_name_for(presentation_path)
            zf.writestr(rel_part, rels_xml(pres_rels))

        for spec, part in zip(slide_specs, slide_part_names):
            xml = spec.get("xml") or make_slide_xml(title="示例", texts=["内容"])
            zf.writestr(part, xml)
            rels = spec.get("rels")
            if rels is None:
                rels = []
            if rels:
                zf.writestr(rels_name_for(part), rels_xml(rels))

        for name, data in (extra_files or {}).items():
            if isinstance(data, str):
                data = data.encode("utf-8")
            zf.writestr(name, data)

        zf.writestr("[Content_Types].xml", '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>')
        if include_vba:
            zf.writestr("ppt/vbaProject.bin", b"MZ synthetic vba binary - never executed")
    return buf.getvalue()


def posixpath_dirname(path: str) -> str:
    import posixpath
    return posixpath.dirname(path)


def rels_name_for(part: str) -> str:
    import posixpath
    folder, base = posixpath.split(part)
    return f"{folder}/_rels/{base}.rels"


def relative_target(from_dir: str, to_part: str) -> str:
    import posixpath
    return posixpath.relpath(to_part, from_dir or ".")


class PptxVerifierTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="pptx_verify_test_")
        self.tmpdir = Path(self._tmp.name)
        self.addCleanup(self._tmp.cleanup)

    def write_pptx(self, data: bytes, name="deck.pptx") -> Path:
        p = self.tmpdir / name
        p.write_bytes(data)
        return p

    # 1. happy path + determinism
    def test_valid_deck_and_determinism(self):
        specs = [
            {"xml": make_slide_xml(title="噪声控制", texts=["声源与传播途径", CANARY])},
            {"xml": make_slide_xml(title="第二页", texts=["接收者防护"])},
            {"xml": make_slide_xml(title="总结", texts=["谢谢大家"])},
        ]
        data = build_pptx_bytes(specs)
        r1 = pptx_mod.verify_pptx(data)
        r2 = pptx_mod.verify_pptx(io.BytesIO(data))
        self.assertEqual(r1, r2)
        self.assertTrue(r1["ok"], r1)
        self.assertEqual(r1["slides"], 3)
        self.assertEqual(r1["reachable"], 3)
        self.assertEqual(r1["visible"], 3)
        self.assertEqual(r1["blank"], 0)
        self.assertEqual(r1["issues"], [])
        self.assertFalse(r1["macros"])
        self.assertNotIn(CANARY, json.dumps(r1, ensure_ascii=False))

    # 2. presentation.xml reachability, not zip slide count
    def test_orphan_zip_slides_ignored_and_custom_order(self):
        specs = [
            {"zip_name": "ppt/slides/slide5.xml", "xml": make_slide_xml(title="第五文件", texts=["A"])},
            {"zip_name": "ppt/slides/slide2.xml", "xml": make_slide_xml(title="第二文件", texts=["B"])},
        ]
        extra = {
            f"ppt/slides/slide{n}.xml": make_slide_xml(title=f"孤儿{n}", texts=[CANARY])
            for n in (1, 3, 99)
        }
        data = build_pptx_bytes(specs, extra_files=extra)
        r = pptx_mod.verify_pptx(data, expected_pages=2, title_keywords=["第五文件"])
        self.assertTrue(r["ok"], r)
        self.assertEqual(r["slides"], 2)
        self.assertEqual(r["reachable"], 2)
        self.assertEqual(r["visible"], 2)
        self.assertTrue(r["pageMatch"])
        # zip contains 5 slide parts, expected_pages=5 must FAIL (orphans don't count)
        r5 = pptx_mod.verify_pptx(data, expected_pages=5)
        self.assertFalse(r5["ok"])
        self.assertFalse(r5["pageMatch"])
        self.assertIn("page-count-mismatch", r5["issues"])

    def test_slide_list_uses_relationship_ids_not_filenames(self):
        # sldIdLst references rIdB first, rIdA second
        specs = [
            {"rid": "rIdB", "xml": make_slide_xml(title="先到B", texts=["B"])},
            {"rid": "rIdA", "xml": make_slide_xml(title="后到A", texts=["A"])},
        ]
        pres_rels = [
            ("rIdB", RT_SLIDE, "slides/slide1.xml", None),
            ("rIdA", RT_SLIDE, "slides/slide2.xml", None),
        ]
        data = build_pptx_bytes(specs, pres_rel_overrides=pres_rels)
        r = pptx_mod.verify_pptx(data, title_keywords=["先到B", "后到A"])
        self.assertTrue(r["ok"], r)
        self.assertEqual(r["slides"], 2)

    # 3. broken slide relationships / missing slide parts
    def test_missing_slide_rid_in_presentation_rels(self):
        specs = [
            {"xml": make_slide_xml(title="正常", texts=["有内容"])},
            {"rid": "rId2", "sld_rid": "rIdGhost", "xml": make_slide_xml(title="幽灵", texts=["不存在"])},
        ]
        data = build_pptx_bytes(specs)
        r = pptx_mod.verify_pptx(data, expected_pages=2)
        self.assertFalse(r["ok"])
        self.assertIn("missing-slide-rel", r["issues"])
        self.assertEqual(r["slides"], 2)
        self.assertEqual(r["reachable"], 1)
        self.assertEqual(r["blank"], 0)
        self.assertFalse(r["pageMatch"])

    def test_missing_slide_part_in_zip(self):
        specs = [
            {"xml": make_slide_xml(title="正常", texts=["有内容"])},
            {"xml": make_slide_xml(title="丢失", texts=["无文件"])},
        ]
        pres_rels = [
            ("rId1", RT_SLIDE, "slides/slide1.xml", None),
            ("rId2", RT_SLIDE, "slides/does_not_exist.xml", None),
        ]
        data = build_pptx_bytes(specs, pres_rel_overrides=pres_rels)
        r = pptx_mod.verify_pptx(data)
        self.assertFalse(r["ok"])
        self.assertIn("missing-slide-part", r["issues"])
        self.assertEqual(r["reachable"], 1)
        self.assertEqual(r["blank"], 0)  # missing slide is never classified as blank

    def test_broken_presentation_rels_xml(self):
        specs = [{"xml": make_slide_xml(title="正常", texts=["内容"])}]
        extra = {"ppt/_rels/presentation.xml.rels": "<Relationships><unclosed>"}
        # build without pres rels then inject invalid rels XML
        data = build_pptx_bytes(specs, omit_pres_rels=True, extra_files=extra)
        r = pptx_mod.verify_pptx(data)
        self.assertFalse(r["ok"])
        self.assertIn("invalid-rels", r["issues"])
        self.assertIn("missing-slide-rel", r["issues"])

    # 4. external links are never executed / fetched / flagged broken
    def test_external_hyperlink_and_image_not_fetched(self):
        extra_xml = (
            f'<p:sp><p:nvSpPr><p:cNvPr id="50" name="L"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>'
            f'<p:txBody><a:bodyPr/><a:p><a:r><a:rPr><a:hlinkClick r:id="rLink"/></a:rPr>'
            f'<a:t>链接</a:t></a:r></a:p></p:txBody></p:sp>'
        )
        rels = [
            ("rLink", RT_HLINK, "https://example.invalid/should-never-be-fetched", "External"),
            ("rImg", RT_IMAGE, "https://example.invalid/pic.png", "External"),
            ("rFile", RT_IMAGE, "file:///etc/passwd", "External"),
        ]
        specs = [{"xml": make_slide_xml(title="外链页", texts=["文字"], extra_xml=extra_xml), "rels": rels}]
        data = build_pptx_bytes(specs)
        with mock.patch.object(socket, "socket", side_effect=AssertionError("network forbidden")):
            with mock.patch("urllib.request.urlopen", side_effect=AssertionError("urlopen forbidden")):
                r = pptx_mod.verify_pptx(data)
        self.assertTrue(r["ok"], r)
        self.assertNotIn("https://example.invalid", json.dumps(r))

    def test_external_slide_rel_not_followed(self):
        pres_rels = [("rId1", RT_SLIDE, "https://example.invalid/evil.pptx", "External")]
        data = build_pptx_bytes([{}], pres_rel_overrides=pres_rels)
        with mock.patch.object(socket, "socket", side_effect=AssertionError("network forbidden")):
            r = pptx_mod.verify_pptx(data)
        self.assertFalse(r["ok"])
        self.assertIn("external-slide-rel", r["issues"])
        self.assertEqual(r["reachable"], 0)

    # 5. visible / hidden / blank / image-only / graphicFrame conservative handling
    def test_hidden_and_blank_slides(self):
        specs = [
            {"xml": make_slide_xml(title="可见正常", texts=["正文"])},
            {"xml": make_slide_xml(title="隐藏页", texts=["隐藏正文"], show="0")},
            {"xml": make_slide_xml(title="隐藏false", texts=["隐藏正文"], show="false")},
            {"xml": make_slide_xml(empty_placeholders=True)},  # visible blank placeholders only
        ]
        data = build_pptx_bytes(specs)
        r = pptx_mod.verify_pptx(data)
        self.assertEqual(r["slides"], 4)
        self.assertEqual(r["reachable"], 4)
        self.assertEqual(r["hidden"], 2)
        self.assertEqual(r["visible"], 2)
        self.assertEqual(r["blank"], 1)
        self.assertIn("blank-slide", r["issues"])
        self.assertFalse(r["ok"])

    def test_image_only_and_graphic_frame_slides_not_blank(self):
        # Slide 1: picture-only with valid media part
        pic_rels = [("rPic", RT_IMAGE, "../media/image1.png", None)]
        # Slide 2: chart graphicFrame only, valid chart part
        chart_frame = (
            '<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="7" name="Chart"/>'
            '<p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>'
            '<xdr:nvGraphicFramePr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"/>'
            f'<a:graphic xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart">'
            '<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart">'
            '<c:chart r:id="rChart"/></a:graphicData></a:graphic></p:graphicFrame>'
        )
        chart_rels = [("rChart", RT_CHART, "../charts/chart1.xml", None)]
        # Slide 3: non-placeholder vector rectangle only (decorative shape, not text)
        rect_xml = (
            '<p:sp><p:nvSpPr><p:cNvPr id="8" name="Rect"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>'
            '<p:spPr><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:sp>'
        )
        specs = [
            {"xml": make_slide_xml(pics=["rPic"]), "rels": pic_rels},
            {"xml": make_slide_xml(extra_xml=chart_frame), "rels": chart_rels},
            {"xml": make_slide_xml(extra_xml=rect_xml)},
        ]
        extra = {
            "ppt/media/image1.png": b"\x89PNG\r\n\x1a\n fake png bytes",
            "ppt/charts/chart1.xml": '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"/>',
        }
        data = build_pptx_bytes(specs, extra_files=extra)
        r = pptx_mod.verify_pptx(data, expected_pages=3)
        self.assertTrue(r["ok"], r)
        self.assertEqual(r["blank"], 0)
        self.assertEqual(r["imageOnly"], 3)

    # 6. broken embedded resources (r:embed / r:id missing in rels or target missing)
    def test_broken_image_missing_rid_and_missing_target(self):
        specs = [
            {"xml": make_slide_xml(title="断图1", pics=["rMissingRel"])},
            {"xml": make_slide_xml(title="断图2", pics=["rBadTarget"]),
             "rels": [("rBadTarget", RT_IMAGE, "../media/not_in_zip.png", None)]},
        ]
        data = build_pptx_bytes(specs)
        r = pptx_mod.verify_pptx(data)
        self.assertFalse(r["ok"])
        self.assertIn("missing-rel", r["issues"])
        self.assertIn("broken-resource", r["issues"])
        self.assertEqual(r["reachable"], 2)

    def test_orphan_media_in_zip_does_not_matter(self):
        specs = [{"xml": make_slide_xml(title="正常", texts=["内容"])}]
        extra = {"ppt/media/unreferenced_corrupt.png": b"\x00\x01"}
        data = build_pptx_bytes(specs, extra_files=extra)
        r = pptx_mod.verify_pptx(data)
        self.assertTrue(r["ok"], r)

    def test_relationship_target_escaping_package_never_reads_disk(self):
        rels = [("rPic", RT_IMAGE, "../../../../../../etc/passwd", None)]
        specs = [{"xml": make_slide_xml(title="越界", texts=["内容"], pics=["rPic"]), "rels": rels}]
        data = build_pptx_bytes(specs)
        r = pptx_mod.verify_pptx(data)
        self.assertFalse(r["ok"])
        self.assertIn("broken-resource", r["issues"])
        self.assertNotIn("root:", json.dumps(r))

    # 7. page count checks (min/max/exact)
    def test_page_count_bounds(self):
        specs = [{"xml": make_slide_xml(title=f"P{i}", texts=["正文"])} for i in range(4)]
        data = build_pptx_bytes(specs)
        self.assertTrue(pptx_mod.verify_pptx(data, expected_pages=4)["ok"])
        self.assertTrue(pptx_mod.verify_pptx(data, min_pages=3, max_pages=5)["ok"])
        r_low = pptx_mod.verify_pptx(data, min_pages=5)
        self.assertFalse(r_low["ok"])
        self.assertFalse(r_low["pageMatch"])
        r_high = pptx_mod.verify_pptx(data, max_pages=2)
        self.assertFalse(r_high["ok"])

    # 8. optional title keywords + no original text in JSON / CLI stdout
    def test_title_keywords_and_text_privacy(self):
        specs = [
            {"xml": make_slide_xml(title="车间噪声控制培训", texts=["传播途径", CANARY])},
            {"xml": make_slide_xml(texts=["接收者防护与耳塞佩戴", CANARY])},  # textbox title only
        ]
        data = build_pptx_bytes(specs)
        r_ok = pptx_mod.verify_pptx(data, title_keywords=["噪声", "防护"])
        self.assertTrue(r_ok["ok"], r_ok)
        self.assertTrue(r_ok["titleKeywordsOk"])
        self.assertEqual(r_ok["titleKeywordsMissing"], 0)

        r_miss = pptx_mod.verify_pptx(data, title_keywords=["噪声", "完全不存在的词QWERTY"])
        self.assertFalse(r_miss["ok"])
        self.assertFalse(r_miss["titleKeywordsOk"])
        self.assertEqual(r_miss["titleKeywordsMissing"], 1)
        self.assertIn("title-keyword-missing", r_miss["issues"])
        serialized = json.dumps(r_miss, ensure_ascii=False)
        self.assertNotIn(CANARY, serialized)
        self.assertNotIn("车间噪声控制培训", serialized)
        self.assertNotIn("接收者防护", serialized)

    # 9. zip bombs and resource limits
    def test_zip_limits(self):
        # Exercise cap logic with tiny fixtures, avoiding large allocations in CI.
        data = build_pptx_bytes(
            [{"xml": make_slide_xml(texts=["x" * 2048])}],
            extra_files={"ppt/media/huge.bin": b"A" * 4096},
        )
        for limits in (dict(MAX_DECLARED_PART_BYTES=3000), dict(MAX_XML_PART_BYTES=1024),
                       dict(MAX_ARCHIVE_ENTRIES=3), dict(MAX_XML_READ_BUDGET=1600),
                       dict(MAX_COMPRESSION_RATIO=100, MIN_RATIO_CHECK_BYTES=2000)):
            with self.subTest(limits=limits), mock.patch.multiple(pptx_mod, **limits):
                r = pptx_mod.verify_pptx(data)
                self.assertIn("unsafe-archive", r["issues"])

    def test_editable_first_slide_and_aspect(self):
        # Text split across formatting runs counts. The wrong number or page does not.
        split = make_slide_xml(texts=["120 人", "96 人", "+25%"]).replace(
            "+25%", "+2</a:t></a:r><a:r><a:t>5%")
        data = build_pptx_bytes([{"xml": split}, {"xml": make_slide_xml(texts=[CANARY])}])
        result = pptx_mod.verify_pptx(data, first_text=["120 人", "96 人", "+25%"],
                                      editable=True, aspect="16:9")
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["editablePages"], 2)
        rounded = build_pptx_bytes([{}], raw_pres_xml=(
            f'<p:presentation xmlns:r="{R_NS}" xmlns:p="{P_NS}">'
            '<p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst>'
            '<p:sldSz cx="12188952" cy="6858000"/></p:presentation>'))
        self.assertTrue(pptx_mod.verify_pptx(rounded, aspect="16:9")["ok"])
        wrong = pptx_mod.verify_pptx(data, first_text=["20 人", "6 人", "-25%", CANARY],
                                     aspect="4:3")
        self.assertEqual(wrong["firstTextMissing"], 4)
        self.assertEqual(wrong["issues"], ["aspect-mismatch", "first-text-missing"])
        self.assertNotIn(CANARY, json.dumps(wrong, ensure_ascii=False))

    def test_editable_excludes_hidden_locked_and_metadata(self):
        content = make_slide_xml(texts=[CANARY])
        for xml in (content.replace("<p:sld ", '<p:sld show="false" '),
                    content.replace("<p:cNvPr ", '<p:cNvPr hidden="1" '),
                    content.replace('<p:cNvSpPr txBox="1"/>',
                                    '<p:cNvSpPr><a:spLocks noTextEdit="1"/></p:cNvSpPr>'),
                    make_slide_xml(extra_xml=f"<p:pic/><p:extLst><a:t>{CANARY}</a:t></p:extLst>")):
            result = pptx_mod.verify_pptx(build_pptx_bytes([{"xml": xml}]),
                                           editable=True, first_text=[CANARY])
            self.assertEqual(result["editablePages"], 0)
            self.assertIn("editable-text-missing", result["issues"])
            self.assertIn("first-text-missing", result["issues"])

    def test_one_slide_linked_twice_cannot_meet_two_page_requirement(self):
        data = build_pptx_bytes([{}], sld_overrides=[("rId1", "256"), ("rId1", "257")])
        result = pptx_mod.verify_pptx(data, expected_pages=2)
        self.assertEqual(result["reachable"], 1)
        self.assertIn("duplicate-slide", result["issues"])
        self.assertFalse(result["pageMatch"])
        duplicate_id = build_pptx_bytes([{}, {"sld_id_attr": "256"}])
        self.assertIn("duplicate-slide", pptx_mod.verify_pptx(duplicate_id)["issues"])

    # 10. DTD / XXE / entity expansion attacks rejected without leaking data
    def test_xxe_entity_declarations_rejected(self):
        secret = CANARY
        with tempfile.NamedTemporaryFile("w", dir=self.tmpdir, delete=False, encoding="utf-8") as f:
            f.write(f"SYNTHETIC_SECRET={secret}")
            secret_path = f.name
        try:
            xxe_xml = (
                f'<?xml version="1.0"?><!DOCTYPE p:sld [<!ENTITY xxe SYSTEM "file://{secret_path}">]>'
                f'<p:sld xmlns:a="{A_NS}" xmlns:p="{P_NS}"><p:cSld><p:spTree>'
                f'<p:sp><p:txBody><a:p><a:r><a:t>&xxe;</a:t></a:r></a:p></p:txBody></p:sp>'
                '</p:spTree></p:cSld></p:sld>'
            )
            data = build_pptx_bytes([{"xml": xxe_xml}])
            r = pptx_mod.verify_pptx(data)
            self.assertFalse(r["ok"])
            self.assertIn("unsafe-xml", r["issues"])
            self.assertNotIn(secret, json.dumps(r, ensure_ascii=False))

            laugh_xml = (
                '<?xml version="1.0"?><!DOCTYPE lolz [<!ENTITY a "1234567890"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;">]>'
                f'<p:sld xmlns:a="{A_NS}" xmlns:p="{P_NS}">&b;</p:sld>'
            )
            r2 = pptx_mod.verify_pptx(build_pptx_bytes([{"xml": laugh_xml}]))
            self.assertFalse(r2["ok"])
            self.assertIn("unsafe-xml", r2["issues"])
            utf16 = build_pptx_bytes([{"xml": laugh_xml.encode("utf-16")}])
            self.assertIn("unsafe-xml", pptx_mod.verify_pptx(utf16)["issues"])
        finally:
            os.unlink(secret_path)

    # 11. macros present -> reported, never executed
    def test_macro_never_executed(self):
        specs = [{"xml": make_slide_xml(title="带宏检测", texts=["内容"])}]
        data = build_pptx_bytes(specs, include_vba=True)
        with mock.patch("subprocess.Popen", side_effect=AssertionError("subprocess forbidden")), \
             mock.patch("os.system", side_effect=AssertionError("os.system forbidden")), \
             mock.patch("os.popen", side_effect=AssertionError("os.popen forbidden")):
            r = pptx_mod.verify_pptx(data)
        self.assertTrue(r["ok"], r)
        self.assertTrue(r["macros"])

    # 12. malformed archives / XML / missing presentation
    def test_non_zip_and_truncated_zip(self):
        for bad in (b"", b"not a zip at all", b"PK\x03\x04\x01\x02broken"):
            r = pptx_mod.verify_pptx(bad)
            self.assertFalse(r["ok"])
            self.assertEqual(r["issues"], ["invalid-zip"])

    def test_missing_presentation_part(self):
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as zf:
            zf.writestr("ppt/slides/slide1.xml", make_slide_xml(title="孤儿", texts=["孤立"]))
        r = pptx_mod.verify_pptx(buf.getvalue())
        self.assertFalse(r["ok"])
        self.assertIn("missing-presentation", r["issues"])
        self.assertEqual(r["slides"], 0)

    def test_custom_presentation_location_via_root_rels(self):
        # Build explicitly with custom dir targeting ppt/slides/slide1.xml:
        pres_xml = (
            f'<p:presentation xmlns:a="{A_NS}" xmlns:r="{R_NS}" xmlns:p="{P_NS}">'
            '<p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>'
        )
        pres_rels = rels_xml([("rId1", RT_SLIDE, "../ppt/slides/slide1.xml", None)])
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as zf:
            zf.writestr("_rels/.rels", rels_xml([("rId1", RT_OFFICE_DOC, "/custom/pres.xml", None)]))
            zf.writestr("custom/pres.xml", pres_xml)
            zf.writestr("custom/_rels/pres.xml.rels", pres_rels)
            zf.writestr("ppt/slides/slide1.xml", make_slide_xml(title="自定义位置", texts=["内容"]))
        r = pptx_mod.verify_pptx(buf.getvalue())
        self.assertTrue(r["ok"], r)
        self.assertEqual(r["slides"], 1)

    def test_empty_presentation_no_slides(self):
        raw = f'<p:presentation xmlns:p="{P_NS}"><p:sldIdLst/></p:presentation>'
        data = build_pptx_bytes([], raw_pres_xml=raw, pres_rel_overrides=[])
        r = pptx_mod.verify_pptx(data)
        self.assertFalse(r["ok"])
        self.assertIn("no-slides", r["issues"])
        self.assertEqual(r["slides"], 0)

    def test_invalid_xml_slide_part(self):
        data = build_pptx_bytes([{"xml": "<p:sld><broken>"}])
        r = pptx_mod.verify_pptx(data)
        self.assertFalse(r["ok"])
        self.assertIn("invalid-slide-xml", r["issues"])
        self.assertEqual(r["reachable"], 0)
        self.assertEqual(r["blank"], 0)

    # 13. CLI contract: compact single JSON, exit codes, no document text printed
    def test_cli_json_contract_and_exit_codes(self):
        specs = [
            {"xml": make_slide_xml(title="噪声控制", texts=["正文", CANARY])},
            {"xml": make_slide_xml(title="第二页", texts=["防护", CANARY])},
        ]
        path = self.write_pptx(build_pptx_bytes(specs))

        ok_run = subprocess.run(
            [sys.executable, str(PPTX_PY), str(path), "--expected-pages", "2", "--title-keyword", "噪声",
             "--aspect", "16:9", "--editable", "--first-text", "正文"],
            capture_output=True, text=True, timeout=20, check=False,
        )
        self.assertEqual(ok_run.returncode, 0, ok_run.stderr)
        self.assertEqual(ok_run.stderr, "")
        self.assertEqual(len(ok_run.stdout.strip().splitlines()), 1)
        payload = json.loads(ok_run.stdout)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["slides"], 2)
        self.assertTrue(payload["pageMatch"])
        self.assertTrue(payload["titleKeywordsOk"])
        self.assertNotIn(CANARY, ok_run.stdout)

        fail_run = subprocess.run(
            [sys.executable, str(PPTX_PY), str(path), "--expected-pages", "15"],
            capture_output=True, text=True, timeout=20, check=False,
        )
        self.assertEqual(fail_run.returncode, 1)
        payload_fail = json.loads(fail_run.stdout)
        self.assertFalse(payload_fail["ok"])
        self.assertIn("page-count-mismatch", payload_fail["issues"])
        self.assertNotIn(CANARY, fail_run.stdout)

        missing_run = subprocess.run(
            [sys.executable, str(PPTX_PY), str(self.tmpdir / "missing.pptx")],
            capture_output=True, text=True, timeout=20, check=False,
        )
        self.assertEqual(missing_run.returncode, 1)
        self.assertEqual(json.loads(missing_run.stdout)["issues"], ["file-not-found"])

        usage_run = subprocess.run(
            [sys.executable, str(PPTX_PY), str(path), "--expected-pages", "-3"],
            capture_output=True, text=True, timeout=20, check=False,
        )
        self.assertEqual(usage_run.returncode, 2)


if __name__ == "__main__":
    unittest.main()

#!/usr/bin/env python3
"""Read-only, deterministic PPTX package evidence verifier (stdlib only).

Checks slides actually reachable from presentation.xml via relationships rather
than counting ppt/slides/*.xml entries in the zip. Never executes macros, never
runs external programs, and never follows external links. Never prints slide
text or raw XML in its JSON output.
"""
from __future__ import annotations

import argparse
from collections import deque
import json
import io
import posixpath
import re
import sys
import xml.etree.ElementTree as ET
import zipfile
import zlib

P_NS = "http://schemas.openxmlformats.org/presentationml/2006/main"
A_NS = "http://schemas.openxmlformats.org/drawingml/2006/main"
R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships"

NS = {"p": P_NS, "a": A_NS, "r": R_NS}

R_ID = "{%s}id" % R_NS
R_ATTR_PREFIX = "{%s}" % R_NS

# Resource limits (zip-bomb and decompression-abuse defenses).
MAX_ARCHIVE_ENTRIES = 10000
MAX_DECLARED_TOTAL_BYTES = 512 * 1024 * 1024    # 512 MiB declared uncompressed sum
MAX_DECLARED_PART_BYTES = 64 * 1024 * 1024      # 64 MiB per zip entry
MAX_XML_PART_BYTES = 16 * 1024 * 1024           # 16 MiB streamed cap per XML/REL part
MAX_XML_READ_BUDGET = 96 * 1024 * 1024          # 96 MiB cumulative XML bytes read
MAX_COMPRESSION_RATIO = 500.0                   # applies only to parts >= 1 MiB
MIN_RATIO_CHECK_BYTES = 1024 * 1024
MAX_VISITED_PARTS = 5000

_URI_SCHEME_RE = re.compile(r"^[a-zA-Z][a-zA-Z0-9+.-]*:")
_WIN_DRIVE_RE = re.compile(r"^[a-zA-Z]:[\\/]")
_ASPECT = re.compile(r"[1-9]\d{0,4}:[1-9]\d{0,4}")
_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")


def _is_external_target(target: str, target_mode: str) -> bool:
    """True if relationship must be treated as external (never fetched)."""
    if (target_mode or "").strip().lower() == "external":
        return True
    t = (target or "").strip()
    if _URI_SCHEME_RE.match(t) and not _WIN_DRIVE_RE.match(t):
        return True
    return False


def _rels_part_name(source_part: str) -> str:
    if not source_part:
        return "_rels/.rels"
    folder, base = posixpath.split(source_part)
    return (folder + "/_rels/" + base + ".rels") if folder else ("_rels/" + base + ".rels")


def _resolve_target(source_part: str, target: str):
    """Resolve OPC target relative to source_part; return safe zip name or None."""
    if not target or "\\" in target or _CONTROL_RE.search(target):
        return None
    t = target.split("#", 1)[0]
    if not t or t.startswith("//"):
        return None
    if t.startswith("/"):
        norm = posixpath.normpath(t).lstrip("/")
    else:
        base = posixpath.dirname(source_part) if source_part else ""
        norm = posixpath.normpath(posixpath.join(base, t))
    if not norm or norm == "." or norm == ".." or norm.startswith("../") or norm.startswith("/"):
        return None
    return norm


class _NoDoctype(ET.TreeBuilder):
    """Reject DTDs at the parser boundary, including UTF-16 input."""

    def doctype(self, *args):
        raise PermissionError


def _referenced_rids(root: ET.Element) -> list[str]:
    rids = set()
    for el in root.iter():
        for key, value in el.attrib.items():
            if key.startswith(R_ATTR_PREFIX) and value:
                rids.add(value)
    return sorted(rids)


class _Archive:
    """Bounded cached reader over zip entries (XML parts and .rels only)."""

    def __init__(self, zf: zipfile.ZipFile, infos: dict):
        self.zf = zf
        self.infos = infos
        self.names = set(infos)
        self.xml_cache = {}
        self.rels_cache = {}
        self.budget_remaining = MAX_XML_READ_BUDGET

    def load_xml(self, name: str):
        if name in self.xml_cache:
            return self.xml_cache[name]
        info = self.infos.get(name)
        if info is None:
            result = (None, "missing-part")
        elif info.file_size > min(MAX_XML_PART_BYTES, self.budget_remaining):
            result = (None, "unsafe-archive")
        else:
            self.budget_remaining -= info.file_size
            try:
                with self.zf.open(info) as stream:
                    parser = ET.XMLParser(target=_NoDoctype())
                    result = (ET.parse(stream, parser).getroot(), None)
            except PermissionError:
                result = (None, "unsafe-xml")
            except (ET.ParseError, LookupError, ValueError, OverflowError):
                result = (None, "invalid-xml")
        self.xml_cache[name] = result
        return result

    def load_rels(self, source_part: str):
        """Return (rels_map, error_code). rels_map: rid -> (target, rtype, external)."""
        if source_part in self.rels_cache:
            return self.rels_cache[source_part]
        rel_name = _rels_part_name(source_part)
        if rel_name not in self.names:
            result = ({}, None)
        else:
            root, err = self.load_xml(rel_name)
            if err is not None:
                result = ({}, err)
            else:
                rels = {}
                for el in root.findall("{%s}Relationship" % REL_NS):
                    rid = el.get("Id")
                    if not rid or rid in rels:
                        return {}, "invalid-rels"
                    target = el.get("Target") or ""
                    rtype = el.get("Type") or ""
                    tmode = el.get("TargetMode") or "Internal"
                    rels[rid] = (target, rtype, _is_external_target(target, tmode))
                result = (rels, None)
        self.rels_cache[source_part] = result
        return result


def _normalize_ws(text: str) -> str:
    return " ".join(text.split()).casefold()


def _inspect_slide(root):
    """Collect editable runs in visible shapes/tables, excluding metadata and notes."""
    titles, text, editable = [], [], []
    visual = root.find("p:cSld/p:bg//a:blip", NS) is not None
    shapes = list(root.findall("p:cSld/p:spTree/*", NS))
    while shapes:
        shape = shapes.pop()
        props = shape.find("*/p:cNvPr", NS)
        if props is not None and props.get("hidden", "").casefold() in ("1", "true"):
            continue
        if shape.tag == f"{{{P_NS}}}grpSp":
            shapes.extend(shape)
            continue
        if shape.tag in (f"{{{P_NS}}}pic", f"{{{P_NS}}}cxnSp"):
            visual = True
            continue
        if shape.tag == f"{{{P_NS}}}graphicFrame":
            bodies = shape.findall("a:graphic/a:graphicData/a:tbl/a:tr/a:tc/a:txBody", NS)
        elif shape.tag == f"{{{P_NS}}}sp":
            bodies = shape.findall("p:txBody", NS)
        else:
            continue
        ph = shape.find("p:nvSpPr/p:nvPr/p:ph", NS)
        visual |= ph is None
        lock = shape.find("p:nvSpPr/p:cNvSpPr/a:spLocks", NS)
        for body in bodies:
            for para in body.findall("a:p", NS):
                # A number or word can span adjacent rich-text runs.
                line = _normalize_ws("".join(t.text or "" for t in para.findall("a:r/a:t", NS)))
                if not line:
                    continue
                text.append(line)
                if lock is None or lock.get("noTextEdit", "").casefold() not in ("1", "true"):
                    editable.append(line)
                if ph is not None and ph.get("type") in ("title", "ctrTitle"):
                    titles.append(line)
    return titles or text, editable, visual


def _contains(lines, fragment):
    # Do not count e.g. 196 人 as 96 人 or -25% as 25%.
    fragment = _normalize_ws(fragment)
    if not fragment:
        return False
    start = r"(?<![\d.+−-])" if fragment[0].isdigit() else ""
    end = r"(?![\d.])" if fragment[-1].isdigit() else ""
    pattern = re.compile(start + re.escape(fragment) + end)
    return any(pattern.search(line) for line in lines)


def _find_presentation_part(archive):
    rels, err = archive.load_rels("")
    if err is None:
        for target, rtype, is_ext in rels.values():
            if not is_ext and rtype == R_NS + "/officeDocument":
                part = _resolve_target("", target)
                if part and part in archive.names:
                    return part
    return None


def _preflight_zip(zf: zipfile.ZipFile):
    """Return (infos_dict_or_None, error_code_or_None)."""
    all_infos = zf.infolist()
    if len(all_infos) > MAX_ARCHIVE_ENTRIES:
        return None, "unsafe-archive"
    infos = {}
    total_declared = 0
    for info in all_infos:
        if info.is_dir():
            continue
        if info.filename in infos:
            return None, "unsafe-archive"
        if info.flag_bits & 0x1:  # encrypted entry: never attempt decryption
            return None, "unsafe-archive"
        if info.file_size < 0 or info.file_size > MAX_DECLARED_PART_BYTES:
            return None, "unsafe-archive"
        total_declared += info.file_size
        if total_declared > MAX_DECLARED_TOTAL_BYTES:
            return None, "unsafe-archive"
        if info.file_size >= MIN_RATIO_CHECK_BYTES:
            ratio = info.file_size / max(info.compress_size, 1)
            if ratio > MAX_COMPRESSION_RATIO:
                return None, "unsafe-archive"
        infos[info.filename] = info
    return infos, None


def _base_result() -> dict:
    return {
        "ok": True,
        "slides": 0,
        "reachable": 0,
        "visible": 0,
        "hidden": 0,
        "blank": 0,
        "imageOnly": 0,
        "macros": False,
        "issues": [],
    }


def _verify_resources(archive, pres_part, reachable_set, issues):
    # Bounded BFS over internal relationships reachable from the deck:
    # verifies every internal target exists in the zip and every r:embed /
    # r:id / r:link attribute resolves in that part's .rels. External
    # relationships are never followed.
    queue = deque([pres_part])
    seen = {pres_part}
    while queue:
        src = queue.popleft()

        rels, rerr = archive.load_rels(src)
        if rerr:
            issues.update(("invalid-rels", rerr))

        if src.lower().endswith(".xml"):
            xml_root, xerr = archive.load_xml(src)
            if xml_root is not None:
                for ref_rid in _referenced_rids(xml_root):
                    if ref_rid not in rels:
                        issues.add("missing-rel")
            else:
                issues.add(xerr)

        for target, rtype, is_ext in rels.values():
            if is_ext:
                continue
            tpart = _resolve_target(src, target)
            if tpart is None or tpart not in archive.names:
                issues.add("broken-resource")
                continue
            # Ignore orphan slide rels from pres_rels that are not in sldIdLst.
            if src == pres_part and rtype.endswith("/slide") and tpart not in reachable_set:
                continue
            if tpart not in seen:
                if len(seen) >= MAX_VISITED_PARTS:
                    issues.add("unsafe-archive")
                    return
                seen.add(tpart)
                queue.append(tpart)


def _inspect_deck(archive, result, issues, keyword_corpus, aspect, editable, first_text):
    result["macros"] = any(n.lower().endswith("vbaproject.bin") for n in archive.names)
    pres_part = _find_presentation_part(archive)
    if pres_part is None:
        issues.add("missing-presentation")
        return
    pres_root, error = archive.load_xml(pres_part)
    if error or pres_root.tag != f"{{{P_NS}}}presentation":
        issues.add("invalid-presentation-xml")
        if error:
            issues.add(error)
        return
    if aspect:
        w, h = map(int, aspect.split(":"))
        size = pres_root.find("p:sldSz", NS)
        cx, cy = (size.get(k, "") if size is not None else "" for k in ("cx", "cy"))
        # Tolerate generators that round 13⅓ inches to 13.33 (within 0.1%).
        result["aspectMatch"] = (all(re.fullmatch(r"[1-9]\d{0,9}", n) for n in (cx, cy))
                                 and abs(int(cx) * h - int(cy) * w) * 1000 <= int(cy) * w)
        if not result["aspectMatch"]:
            issues.add("aspect-mismatch")

    pres_rels, _ = archive.load_rels(pres_part)
    sld_elems = pres_root.findall("p:sldIdLst/p:sldId", NS)
    result["slides"] = len(sld_elems)
    if not sld_elems:
        issues.add("no-slides")

    reachable_set, slide_ids = set(), set()
    first = []
    editable_pages = 0
    for index, sld_el in enumerate(sld_elems):
        rid = sld_el.get(R_ID)
        if not rid or rid not in pres_rels:
            issues.add("missing-slide-rel")
            continue
        target, rtype, is_ext = pres_rels[rid]
        if rtype != R_NS + "/slide":
            issues.add("invalid-slide-rel")
            continue
        if is_ext:
            issues.add("external-slide-rel")
            continue
        part = _resolve_target(pres_part, target)
        if part is None:
            issues.add("broken-resource")
            issues.add("invalid-target")
            continue
        if part not in archive.names:
            issues.add("missing-slide-part")
            continue

        slide_id = sld_el.get("id")
        if part in reachable_set or slide_id in slide_ids:
            issues.add("duplicate-slide")
            continue
        root, serr = archive.load_xml(part)
        if serr is not None:
            issues.update(("invalid-slide-xml", serr))
            continue

        if root.tag != f"{{{P_NS}}}sld":
            issues.add("invalid-slide-xml")
            continue
        reachable_set.add(part)
        slide_ids.add(slide_id)
        if any(e.get("show", "").lower() in ("0", "false", "off", "no") for e in (sld_el, root)):
            result["hidden"] += 1
            continue
        result["visible"] += 1
        titles, lines, visual = _inspect_slide(root)
        keyword_corpus.extend(titles)
        if index == 0:
            first = lines
        if lines:
            editable_pages += 1
        if not titles:
            if visual:
                result["imageOnly"] += 1
            else:
                result["blank"] += 1
                issues.add("blank-slide")

    result["reachable"] = len(reachable_set)
    if editable:
        result["editablePages"] = editable_pages
        if editable_pages != result["slides"]:
            issues.add("editable-text-missing")
    if first_text:
        result["firstTextMissing"] = sum(not _contains(first, t) for t in first_text)
        if result["firstTextMissing"]:
            issues.add("first-text-missing")

    _verify_resources(archive, pres_part, reachable_set, issues)


def verify_pptx(source, expected_pages=None, title_keywords=None, min_pages=None, max_pages=None,
                *, editable=False, first_text=(), aspect=None) -> dict:
    """Verify a PPTX file path, bytes, or binary file-like object. Returns a dict.

    - ``slides``: number of entries in presentation.xml p:sldIdLst (reachable list).
    - ``reachable``: how many of those resolved and parsed from inside the zip.
    - ``visible``: reachable slides not marked hidden (``show="0"`` / ``"false"``).
    - ``hidden``: reachable slides marked hidden.
    - ``blank``: visible reachable slides with neither text nor visual shapes/pics.
    - ``imageOnly``: visible reachable slides with no text but visual content.
    - ``pageMatch`` / ``expectedPages``: present when page constraints are passed;
      page count compares ``reachable`` (slides resolved via presentation.xml rels).
    - ``editablePages``: visible pages with native, unlocked text runs. This checks
      XML evidence only, not on-screen layout, contrast, or semantic correctness.
    - ``titleKeywordsOk`` / ``titleKeywordsMissing``: present when keywords given.
      Output never contains slide text or caller keywords.
    """
    if isinstance(first_text, str):
        first_text = [first_text]
    if aspect is not None and not _ASPECT.fullmatch(aspect):
        raise ValueError("expected width:height")
    if isinstance(title_keywords, str):
        title_keywords = [title_keywords]
    keywords = list(title_keywords) if title_keywords else []

    # Validate numeric options defensively for Python callers.
    for opt in (expected_pages, min_pages, max_pages):
        if opt is not None and (not isinstance(opt, int) or isinstance(opt, bool) or opt < 0):
            raise ValueError("page count options must be non-negative integers or None")

    result = _base_result()
    issues: set[str] = set()
    keyword_corpus: list[str] = []

    if isinstance(source, (bytes, bytearray)):
        source = io.BytesIO(source)
    try:
        with zipfile.ZipFile(source) as zf:
            infos, error = _preflight_zip(zf)
            if error:
                issues.add(error)
            else:
                _inspect_deck(_Archive(zf, infos), result, issues, keyword_corpus,
                              aspect, editable, first_text)
    except FileNotFoundError:
        issues.add("file-not-found")
    except zipfile.BadZipFile:
        issues.add("invalid-zip")
    except (RuntimeError, OSError, ValueError, EOFError, OverflowError,
            TypeError, zlib.error, MemoryError):
        issues.add("unreadable-part")

    count = result["reachable"]
    if any(n is not None for n in (expected_pages, min_pages, max_pages)):
        if expected_pages is not None:
            result["expectedPages"] = expected_pages
        result["pageMatch"] = ((expected_pages is None or count == expected_pages)
                               and (min_pages is None or count >= min_pages)
                               and (max_pages is None or count <= max_pages))
        if not result["pageMatch"]:
            issues.add("page-count-mismatch")

    if keywords:
        normalized = {_normalize_ws(str(kw)) for kw in keywords}
        missing = sum(not any(kw in title for title in keyword_corpus) for kw in normalized if kw)
        result.update(titleKeywordsOk=not missing, titleKeywordsMissing=missing)
        if missing:
            issues.add("title-keyword-missing")

    result.update(issues=sorted(issues), ok=not issues)
    return result


def _nonneg_int(text: str) -> int:
    try:
        value = int(text, 10)
    except ValueError as exc:
        raise argparse.ArgumentTypeError("expected a non-negative integer") from exc
    if value < 0:
        raise argparse.ArgumentTypeError("expected a non-negative integer")
    return value


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Read-only deterministic PPTX verifier (stdlib only). "
                    "Prints minimal JSON without slide text; never executes macros "
                    "or follows external links."
    )
    parser.add_argument("pptx", help="Path to the .pptx file to inspect")
    parser.add_argument("--expected-pages", "--pages", dest="expected_pages",
                        type=_nonneg_int, default=None,
                        help="Expected reachable slide count (presentation.xml rels)")
    parser.add_argument("--min-pages", type=_nonneg_int, default=None,
                        help="Minimum acceptable slide count")
    parser.add_argument("--max-pages", type=_nonneg_int, default=None,
                        help="Maximum acceptable slide count")
    parser.add_argument("--title-keyword", "--keyword", dest="title_keywords",
                        action="append", default=None,
                        help="Keyword expected in slide titles (repeatable)")
    parser.add_argument("--title-keywords", dest="title_keywords_csv",
                        action="append", default=None,
                        help="Comma-separated title keywords (repeatable)")
    parser.add_argument("--editable", action="store_true",
                        help="Require every page visible and containing editable text")
    parser.add_argument("--first-text", action="append", default=[],
                        help="Required editable text on the first slide (repeatable)")
    parser.add_argument("--aspect", help="Slide width:height, e.g. 16:9")
    return parser


def main(argv=None) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)
    if args.aspect is not None and not _ASPECT.fullmatch(args.aspect):
        parser.error("expected width:height")
    keywords = list(args.title_keywords or [])
    for chunk in args.title_keywords_csv or []:
        keywords.extend(part for part in chunk.split(",") if part.strip())

    result = verify_pptx(
        args.pptx,
        expected_pages=args.expected_pages,
        title_keywords=keywords or None,
        min_pages=args.min_pages,
        max_pages=args.max_pages,
        aspect=args.aspect, editable=args.editable, first_text=args.first_text,
    )
    sys.stdout.write(json.dumps(result, sort_keys=True, separators=(",", ":"), ensure_ascii=True) + "\n")
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())

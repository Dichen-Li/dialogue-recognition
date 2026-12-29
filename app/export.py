"""Build a shared, edited transcript for the local reader and all exports."""

import base64
import hashlib
import io
import json
from pathlib import Path
import re

FORMAT = "transcriber-listen"
READER = Path(__file__).resolve().parent / "static" / "reader.html"


# Results saved by version 1 keep their Chinese notes on disk.
OLD_NOTES = {
    "补录失败，请回听核对。":
        "Could not recover this passage. Listen to check it.",
    "未识别出文字，可能是笑声或杂音，请回听核对。":
        "No words recognized here, possibly laughter or noise. Listen to check it.",
    "原文件有部分损坏，已跳过损坏处继续转写，请核对总时长。":
        "Part of the original file is damaged and was skipped. Check the total length.",
}
OLD_MISSING, MISSING = "[此处未能识别]", "[inaudible]"


def clock(seconds):
    minutes, seconds = divmod(max(0, int(seconds)), 60)
    hours, minutes = divmod(minutes, 60)
    return f"{hours:02}:{minutes:02}:{seconds:02}"


def separator(left, right):
    """Keep Chinese continuous, and separate words across segment boundaries."""
    if not left or not right:
        return ""
    a, b = left[-1], right[0]
    if b.isalnum() and (a in ",.!?;:" or (
            a.isalnum() and (a.isascii() or b.isascii()))):
        return " "
    return ""


def prepare(result, edits):
    """Keep original IDs editable even when several IDs share one display name."""
    speakers = {}
    for item in result["speakers"]:
        sid = item["id"]
        name = edits.get("names", {}).get(sid) or f"Speaker {sid[1:]}"
        speakers[sid] = dict(item, name=name)
    segments, paragraphs = [], []
    previous = None
    for original in result["segments"]:
        s = {**original, **edits.get("segments", {}).get(str(original["id"]), {})}
        sid = s["speaker"]
        if sid != original["speaker"]:
            length = max(0, s["end"] - s["start"])
            speakers[original["speaker"]]["seconds"] -= length
            speakers[sid]["seconds"] += length
        s["text"] = s["text"].strip()
        if s["text"] == OLD_MISSING:
            s["text"] = MISSING
        name = speakers[sid]["name"]
        if (not previous or name != paragraphs[-1]["name"]
                or s["start"] - previous["end"] > 2
                or s["end"] - paragraphs[-1]["start"] > 60):
            paragraphs.append({"name": name, "start": s["start"], "ids": []})
            previous = None
        s["prefix"] = separator(previous["text"], s["text"]) if previous else ""
        paragraphs[-1]["ids"].append(s["id"])
        segments.append(s)
        previous = s
    for speaker in speakers.values():
        speaker["seconds"] = max(0, speaker["seconds"])
    warnings = [dict(w, message=OLD_NOTES.get(w["message"], w["message"])) for w in result.get("warnings", [])]
    return dict(result, speakers=list(speakers.values()), segments=segments,
                paragraphs=paragraphs, warnings=warnings)


def spans(result):
    """Who speaks when: [start, end, number of the person], both times as parts of the whole."""
    order, whole = {}, result["duration"] or 1
    for speaker in result["speakers"]:
        order.setdefault(speaker["name"], len(order))
    names, out = {s["id"]: order[s["name"]] for s in result["speakers"]}, []
    for s in result["segments"]:
        who, start, end = names[s["speaker"]], round(s["start"] / whole, 4), round(s["end"] / whole, 4)
        if out and out[-1][2] == who and start - out[-1][1] < .002:
            out[-1][1] = max(out[-1][1], end)
        else:
            out.append([start, end, who])
    return out


def body(result):
    for p in result["paragraphs"]:
        parts = (result["segments"][i] for i in p["ids"])
        text = "".join(s["prefix"] + s["text"] for s in parts)
        yield p["name"], f'[{clock(p["start"])}]', text


def markdown(text):
    text = text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
    text = re.sub(r"([\\`*_\[\]~|])", r"\\\1", text)
    return re.sub(r"(?m)^(\s*)(#{1,6}|[-+]|\d+[.)])(?=\s|$)",
                  lambda m: m[1] + m[2][:-1] + "\\" + m[2][-1], text)


def word(meta, result):
    from docx import Document
    from docx.oxml.ns import qn
    from docx.shared import Pt, RGBColor

    doc = Document()
    for style in ("Normal", "Title"):
        font = doc.styles[style]
        font.font.name = "Calibri"
        fonts = font.element.rPr.rFonts
        fonts.attrib.pop(qn("w:eastAsiaTheme"), None)
        fonts.set(qn("w:eastAsia"), "PingFang SC")
    doc.styles["Normal"].font.size = Pt(11)
    doc.add_heading(meta["title"], level=0)
    people = dict.fromkeys(s["name"] for s in result["speakers"])
    info = doc.add_paragraph(f'{meta["created"][:10]}    {clock(result["duration"])}')
    info.add_run("\n" + ", ".join(people))
    for name, stamp, text in body(result):
        p = doc.add_paragraph()
        p.paragraph_format.keep_with_next = True
        p.paragraph_format.space_after = Pt(3)
        p.add_run(name).bold = True
        time = p.add_run("  " + stamp)
        time.font.color.rgb = RGBColor.from_string("72777E")
        time.font.size = Pt(10)
        doc.add_paragraph(text)
    output = io.BytesIO()
    doc.save(output)
    return output.getvalue()


def split_cues(text):
    text = " ".join(text.split())
    limit = 30 if re.search(r"[\u3400-\u9fff]", text) else 42
    while len(text) > limit:
        cut = next((i for i in range(limit, limit // 3, -1)
                    if text[i-1] in "。！？；，、,.!?;：:"), 0)
        if not cut:
            cut = text.rfind(" ", limit // 3, limit + 1)
        if cut <= 0:  # Never cut through an English word.
            cut = next((i for i in range(limit, limit // 3, -1)
                        if not re.match(r"[A-Za-z0-9'’-]{2}", text[i-1:i+1])), limit)
        yield text[:cut].strip()
        text = text[cut:].lstrip()
    if text:
        yield text


def srt_time(ms):
    return f"{clock(ms // 1000)},{ms % 1000:03}"


def subtitles(result):
    names = {s["id"]: s["name"] for s in result["speakers"]}
    count = 0
    for s in result["segments"]:
        parts = list(split_cues(s["text"]))
        size = sum(map(len, parts))
        start = last = round(s["start"] * 1000)
        duration = round(s["end"] * 1000) - start
        offset = 0
        for part in parts:
            offset += len(part)
            end = max(last + 1, start + round(duration * offset / size))
            count += 1
            yield f'{count}\n{srt_time(last)} --> {srt_time(end)}\n{names[s["speaker"]]}：{part}\n\n'
            last = end


def snapshot(meta, result):
    """Everything needed to reopen the transcript exactly."""
    data = dict(format=FORMAT, version=1, title=meta["title"], audio=meta["filename"],
                created=meta["created"], duration=result["duration"],
                speakers=[{k: s[k] for k in ("id", "name")} for s in result["speakers"]],
                segments=[{k: s[k] for k in ("start", "end", "speaker", "text", "uncertain")}
                          for s in result["segments"]],
                warnings=result["warnings"], paragraphs=[p["ids"] for p in result["paragraphs"]],
                joins=[s["id"] for s in result["segments"] if s["prefix"]])
    return json.dumps(data, ensure_ascii=False, allow_nan=False, separators=(",", ":"))


def listen(meta, result):
    """One self-contained page: keep it beside the recording to search and listen anywhere."""
    payload = snapshot(meta, result)
    for char in "<>&\u2028\u2029":
        payload = payload.replace(char, f"\\u{ord(char):04x}")
    page = READER.read_text(encoding="utf-8")
    script = re.search(r"<script>(.*?)</script>", page, re.S)[1]
    digest = base64.b64encode(hashlib.sha256(script.encode()).digest()).decode()
    title = meta["title"].replace("&", "&amp;").replace("<", "&lt;")
    for mark, value in (("SCRIPT_HASH", digest), ("PAGE_TITLE", title), ("DATA_GOES_HERE", payload)):
        page = page.replace(mark, value, 1)
    return page


MIME = {
    "mp4": "video/mp4",
    "html": "text/html; charset=utf-8",
    "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "md": "text/markdown; charset=utf-8",
    "txt": "text/plain; charset=utf-8",
    "srt": "application/x-subrip; charset=utf-8",
}


def render(meta, result, fmt):
    if fmt == "docx":
        return word(meta, result)
    if fmt == "html":
        return listen(meta, result).encode()
    if fmt == "srt":
        return "".join(subtitles(result)).encode()
    if fmt == "md":
        lines = ["# " + markdown(meta["title"])]
        for name, stamp, text in body(result):
            lines.extend([f"**{markdown(name)}** {stamp}", markdown(text)])
    else:
        lines = [f"{name} {stamp}\n{text}" for name, stamp, text in body(result)]
    return ("\n\n".join(lines) + "\n").encode()

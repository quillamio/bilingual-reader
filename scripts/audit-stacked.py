"""Audit the isolated real-PDF fixture locally. Never log source/translation text."""
import json
import re
import sys
import unicodedata
from pathlib import Path

import fitz

folder = Path(sys.argv[1])
def load(name):
    return json.loads((folder / name).read_text(encoding="utf-8"))

def normalize(text):
    return re.sub(r"[^a-z0-9]", "", unicodedata.normalize("NFKC", text).lower())

trace = load("trace.json")[-1] if (folder / "trace.json").exists() else None
fixture = load("input.json")
doc = fitz.open(folder / "real.pdf")
blocks = load("blocks.json")
if trace:
    assert trace["pages"] >= 21 and trace["result"] == "success"
    assert "deleted" in trace["files"]["pdf"] and "deleted" in trace["files"]["html"]
else:
    assert any(row[0] == "pass" and "searchable attachment" in row[1] for row in load("results.json"))
text = "".join(page.get_text() for page in doc)
markers = re.findall(r"BRZH[0-9]{5}", text)
assert sorted(markers) == [f"BRZH{i:05d}" for i in range(len(blocks))]
body = normalize(re.sub(r"BRZH[0-9]{5}", "", text))
missing = [i for i, block in enumerate(blocks) if normalize(block["text"]) not in body]
assert not missing, missing
visible = 0
images = set()
for page in doc:
    for rect in page.search_for("中文译文测试"):
        assert page.rect.contains(rect)
        pixels = page.get_pixmap(matrix=fitz.Matrix(2,2), clip=rect, colorspace=fitz.csGRAY)
        assert sum(v < 150 for v in pixels.samples) > 80
        visible += 1
    for image in page.get_image_info(hashes=True):
        box = fitz.Rect(image["bbox"])
        area = box & page.rect
        if area.is_empty:
            continue
        pixels = page.get_pixmap(clip=area, colorspace=fitz.csGRAY)
        if sum(v < 200 for v in pixels.samples) > 50:
            images.add(image["digest"])
assert visible == len(blocks)
supplemented = text.count("图表所在原文第")
if trace:
    assets = trace["assets"]
    assert len(images) >= assets["imageElements"] + assets["absentFigureCaptions"]
    assert not assets["failed"] and not assets["unresolved"]
    assert supplemented == assets["absentFigureCaptions"]
assert len(images) >= fixture["figures"] + supplemented
print(json.dumps(dict(pages_in=trace["pages"] if trace else None,pages_out=len(doc),normalized_blocks=len(blocks),
                      markers=len(markers),visible_chinese=visible,distinct_visible_images=len(images),
                      supplemented=supplemented,attachment="success"),indent=2))

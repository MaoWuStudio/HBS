# SPDX-License-Identifier: MPL-2.0
import argparse
import json
from pathlib import Path
import site
import sys

# The Host's isolated embedded entry excludes cwd/PYTHONPATH, but retains installed user packages.
sys.path.append(site.getusersitepackages())

from pypdf import PdfReader
from pptx import Presentation


def normalize_text(value: str) -> str:
    return "\n".join(line.rstrip() for line in value.replace("\r\n", "\n").replace("\r", "\n").split("\n")).strip()


def build_excerpt(text: str, max_length: int = 240) -> str:
    normalized = " ".join(text.split()).strip()
    if len(normalized) <= max_length:
        return normalized
    return normalized[: max(max_length - 3, 1)] + "..."


def convert_pdf(input_path: Path) -> dict:
    reader = PdfReader(str(input_path))
    pages = []
    markdown_lines = [f"# {input_path.stem}", ""]
    combined = []

    for index, page in enumerate(reader.pages, start=1):
        page_text = normalize_text(page.extract_text() or "")
        pages.append({
            "pageNumber": index,
            "text": page_text,
            "charCount": len(page_text),
        })
        markdown_lines.append(f"## Page {index}")
        markdown_lines.append("")
        markdown_lines.append(page_text or "_No extractable text_")
        markdown_lines.append("")
        if page_text:
            combined.append(page_text)

    combined_text = "\n\n".join(combined).strip()
    return {
        "producer": "pypdf",
        "kind": "pdf",
        "title": (reader.metadata.title if reader.metadata and reader.metadata.title else input_path.stem),
        "pageCount": len(reader.pages),
        "sectionCount": len([page for page in pages if page["text"]]),
        "pages": pages,
        "excerpt": build_excerpt(combined_text),
        "markdown": "\n".join(markdown_lines).strip() + "\n",
    }


def read_shape_text(shape) -> str:
    if hasattr(shape, "shapes"):
        return "\n\n".join(text for child in shape.shapes if (text := read_shape_text(child)))
    if shape.has_table:
        return "\n".join("\t".join(cell.text.replace("\v", "\n") for cell in row.cells) for row in shape.table.rows)
    return normalize_text((getattr(shape, "text", "") or "").replace("\v", "\n"))


def convert_pptx(input_path: Path) -> dict:
    presentation = Presentation(str(input_path))
    slides = []
    markdown_lines = [f"# {input_path.stem}", ""]
    combined = []

    for slide_index, slide in enumerate(presentation.slides, start=1):
        text_blocks = []
        for shape in slide.shapes:
            text = read_shape_text(shape)
            if text:
                text_blocks.append(text)

        notes_text = ""
        try:
            notes_text = normalize_text(slide.notes_slide.notes_text_frame.text or "")
        except Exception:
            notes_text = ""

        slide_title = text_blocks[0].splitlines()[0] if text_blocks else f"Slide {slide_index}"
        # Only promote the first line; the rest of that shape remains document content.
        body_blocks = [text_blocks[0].partition("\n")[2], *text_blocks[1:]] if text_blocks else []
        body_blocks = [block for block in body_blocks if block]
        body_text = "\n\n".join(body_blocks).strip()
        slides.append({
            "slideNumber": slide_index,
            "title": slide_title,
            "textBlocks": text_blocks,
            "bodyText": body_text,
            "notesText": notes_text,
        })

        markdown_lines.append(f"## Slide {slide_index}: {slide_title}")
        markdown_lines.append("")
        markdown_lines.append(body_text or "_No slide body text_")
        if notes_text:
            markdown_lines.append("")
            markdown_lines.append("### Notes")
            markdown_lines.append("")
            markdown_lines.append(notes_text)
        markdown_lines.append("")

        if slide_title:
            combined.append(slide_title)
        if body_text:
            combined.append(body_text)
        if notes_text:
            combined.append(notes_text)

    combined_text = "\n\n".join(combined).strip()
    return {
        "producer": "python-pptx",
        "kind": "pptx",
        "title": input_path.stem,
        "slideCount": len(presentation.slides),
        "sectionCount": len([slide for slide in slides if slide["title"] or slide["bodyText"]]),
        "slides": slides,
        "excerpt": build_excerpt(combined_text),
        "markdown": "\n".join(markdown_lines).strip() + "\n",
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True)
    parser.add_argument("--json-output", required=True)
    parser.add_argument("--md-output", required=True)
    args = parser.parse_args()

    input_path = Path(args.input).resolve()
    json_output = Path(args.json_output).resolve()
    md_output = Path(args.md_output).resolve()

    suffix = input_path.suffix.lower()
    if suffix == ".pdf":
        result = convert_pdf(input_path)
    elif suffix == ".pptx":
        result = convert_pptx(input_path)
    else:
        raise RuntimeError(f"unsupported document format: {suffix or 'unknown'}")

    json_output.parent.mkdir(parents=True, exist_ok=True)
    md_output.parent.mkdir(parents=True, exist_ok=True)

    markdown = result.pop("markdown")
    json_output.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    md_output.write_text(markdown, encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

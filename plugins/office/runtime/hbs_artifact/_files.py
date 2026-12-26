# SPDX-License-Identifier: MPL-2.0
"""Explicit output transactions. Only the named destination can be replaced."""
from contextlib import contextmanager
import os
from pathlib import Path
from zipfile import ZipFile

from document_files import create_output_directory, write_parts
from office import package_inventory, sha256
from workbook_ooxml import excel_property_parts


def _version(path):
    return sha256(path) if path.exists() else None


@contextmanager
def staged_output(output, source=None):
    """Build under the destination's parent. Check both revisions at publish time."""
    target = Path(output).resolve()
    if source is not None:
        if target.suffix.lower() != source.path.suffix.lower():
            raise ValueError('An edit must keep the source file extension.')
        source._check()
    previous = _version(target)
    target.parent.mkdir(parents=True, exist_ok=True)
    work = create_output_directory(target.parent, 'hbs-artifact-')
    candidate = work / target.name
    try:
        yield candidate
        if source is not None:
            source._check()
        if _version(target) != previous:
            raise RuntimeError(f'Output changed during editing. No replacement was made: {target}')
        os.replace(candidate, target)
    finally:
        # Leave diagnostic subdirectories from a failed calculation intact.
        candidate.unlink(missing_ok=True)
        if not any(work.iterdir()):
            work.rmdir()


def check_package(candidate):
    package = package_inventory(candidate)
    if package.get('validation', {}).get('status') == 'invalid':
        raise ValueError(f"Invalid document after editing: {package['validation']['issues']}")


@contextmanager
def create(path):
    """Yield a native builder, then validate and publish it only on a clean exit."""
    suffix = Path(path).suffix.lower()
    if suffix == '.docx':
        from docx import Document
        builder = Document()
    elif suffix == '.xlsx':
        from openpyxl import Workbook
        builder = Workbook()
    elif suffix == '.pptx':
        from pptx import Presentation
        builder = Presentation()
    else:
        raise ValueError('Create a DOCX, XLSX or PPTX file. For macro-enabled templates edit the original package.')
    with staged_output(path) as candidate:
        yield builder
        builder.save(candidate)
        if suffix == '.xlsx':
            with ZipFile(candidate) as archive:
                changes = excel_property_parts(archive)
                if changes:
                    normalized = candidate.with_suffix('.normalized.xlsx')
                    write_parts(archive, normalized, changes)
            if changes:
                normalized.replace(candidate)
        check_package(candidate)

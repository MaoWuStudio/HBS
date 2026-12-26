# SPDX-License-Identifier: MPL-2.0
"""File-oriented Office operations. Add the skill's helpersDirectory to sys.path before importing."""
from pathlib import Path

from ._artifact import Document as _Document, Presentation as _Presentation
from ._files import create
from ._workbook import CalculationError, Workbook as _Workbook

__all__ = ['open', 'create', 'resume', 'CalculationError']


def resume(path, token):
    """Restore a checkpoint in the same workspace, explicitly naming the original file."""
    from ._checkpoint import restore
    return restore(open(path), token)


def open(path):
    """Bind a read/edit session to a specific file revision. No implicit writes or running server."""
    suffix = Path(path).suffix.lower()
    if suffix in ('.xlsx', '.xlsm'):
        return _Workbook(path)
    if suffix in ('.docx', '.docm'):
        return _Document(path)
    if suffix in ('.pptx', '.pptm'):
        return _Presentation(path)
    raise ValueError('Expected DOCX, XLSX, PPTX, or a macro-enabled equivalent.')

# SPDX-License-Identifier: MPL-2.0
"""Output directories share the caller-authorized parent, like ordinary saved files."""
from copy import copy
import os
from pathlib import Path
import shutil
import uuid
from zipfile import ZipFile, ZIP_DEFLATED


def create_output_directory(parent, prefix):
    directory = Path(parent) / (prefix + uuid.uuid4().hex)
    # Python 3.13+ treats Windows mkdir(0700), including mkdtemp(), as a private
    # DACL. Under the sandbox account that excludes the Host image reader/user.
    # Inherit the existing output directory ACL instead; no ACL or grant is changed.
    directory.mkdir(mode=0o777 if os.name == 'nt' else 0o700)
    return directory


def write_parts(original, candidate, changed):
    """Patch only selected package parts. Stream original media and unknown entries."""
    with ZipFile(candidate, 'w') as target:
        target.comment = original.comment
        additions = changed.keys() - set(original.namelist())
        for item in original.infolist():
            if item.filename in changed:
                target.writestr(copy(item), changed[item.filename])
            else:
                with original.open(item) as data, target.open(copy(item), 'w') as out:
                    shutil.copyfileobj(data, out)
        for name in changed:
            if name in additions:
                target.writestr(name, changed[name], compress_type=ZIP_DEFLATED)


def page_indices(selection, count, unit='page'):
    """Translate one-based page, paragraph or slide selections without sorting or clipping."""
    if selection is None or selection == '':
        return range(count)
    if isinstance(selection, str):
        parts = selection.split(',')
    else:
        parts = list(selection)
        if not parts or not all(type(page) is int for page in parts):
            raise ValueError(f'Select one or more integer {unit} numbers.')
    indices = []
    for part in parts:
        bounds = str(part).strip().split('-')
        if len(bounds) > 2 or not all(value.isdecimal() for value in bounds):
            raise ValueError(f'{unit.capitalize()}s must be one-based numbers or ascending ranges, for example 1,3-5.')
        first, last = int(bounds[0]), int(bounds[-1])
        if first < 1 or last < first or last > count:
            if unit == 'page':
                raise ValueError(f'Page range {part!r} is outside this {count}-page PDF.')
            raise ValueError(f'{unit.capitalize()} range {part!r} is outside 1–{count}.')
        indices.extend(range(first - 1, last))
    return list(dict.fromkeys(indices))

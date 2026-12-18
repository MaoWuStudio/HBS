# SPDX-License-Identifier: MPL-2.0
"""Output directories share the caller-authorized parent, like ordinary saved files."""
import os
from pathlib import Path
import uuid


def create_output_directory(parent, prefix):
    directory = Path(parent) / (prefix + uuid.uuid4().hex)
    # Python 3.13+ treats Windows mkdir(0700), including mkdtemp(), as a private
    # DACL. Under the sandbox account that excludes the Host image reader/user.
    # Inherit the existing output directory ACL instead; no ACL or grant is changed.
    directory.mkdir(mode=0o777 if os.name == 'nt' else 0o700)
    return directory

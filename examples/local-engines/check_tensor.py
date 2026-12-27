# SPDX-License-Identifier: MPL-2.0
"""Check the base architecture without executing a checkpoint or allocating GPU memory."""
import hashlib
import json
import sys
from safetensors import safe_open

with safe_open(sys.argv[1], framework="np") as tensor:
    shapes = sorted((key, tensor.get_slice(key).get_shape()) for key in tensor.keys())
    signature = json.dumps(shapes, separators=(",", ":"), ensure_ascii=False)
    if hashlib.sha256(signature.encode()).hexdigest() not in sys.argv[2].split(","):
        raise ValueError("Incompatible tensor architecture")

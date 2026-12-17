"""Offline NDJSON embeddings. Loads only the two operator-installed local files."""
import json
import sys
from pathlib import Path
import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

assets = Path(sys.argv[1])
tokenizer = Tokenizer.from_file(str(assets / "tokenizer.json"))
tokenizer.enable_truncation(max_length=320)
tokenizer.enable_padding()
opts = ort.SessionOptions()
opts.intra_op_num_threads = 2
opts.inter_op_num_threads = 1
model = ort.InferenceSession(str(assets / "model.onnx"), opts, providers=["CPUExecutionProvider"])

for line in sys.stdin:
    try:
        items = json.loads(line)
        if not isinstance(items, list) or not 1 <= len(items) <= 24 or any(
            not isinstance(t, str) or not 0 < len(t) <= 2400 for t in items
        ):
            raise ValueError()
        tokens = tokenizer.encode_batch(items)
        fields = {
            "input_ids": [t.ids for t in tokens],
            "attention_mask": [t.attention_mask for t in tokens],
            "token_type_ids": [t.type_ids for t in tokens],
        }
        features = {i.name: np.asarray(fields[i.name], dtype=np.int64) for i in model.get_inputs()}
        reps = model.run(None, features)[0][:, 0, :]
        reps /= np.maximum(np.linalg.norm(reps, axis=1, keepdims=True), 1e-12)
        if reps.shape != (len(items), 512) or not np.isfinite(reps).all():
            raise ValueError()
        print(json.dumps(reps.tolist(), separators=(",", ":")), flush=True)
    except Exception:
        print("null", flush=True)

"""Offline NDJSON embeddings. Loads only the two operator-installed local files."""
import json
import sys
from pathlib import Path
import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

assets = Path(sys.argv[1])
profile = sys.argv[2] if len(sys.argv) > 2 else "bge"
if profile not in ("bge", "e5"):
    raise ValueError("unsupported local embedding profile")
dimensions = 384 if profile == "e5" else 512
tokenizer = Tokenizer.from_file(str(assets / "tokenizer.json"))
if profile == "bge":
    tokenizer.enable_truncation(max_length=320)
else:
    tokenizer.no_truncation()
tokenizer.enable_padding()
opts = ort.SessionOptions()
opts.intra_op_num_threads = 2
opts.inter_op_num_threads = 1
model = ort.InferenceSession(str(assets / "model.onnx"), opts, providers=["CPUExecutionProvider"])

for line in sys.stdin:
    try:
        request = json.loads(line)
        role = request.get("role") if isinstance(request, dict) else None
        items = request.get("texts") if isinstance(request, dict) else request
        if profile == "e5" and role not in ("query", "document"):
            raise ValueError("embedding role required")
        if not isinstance(items, list) or not 1 <= len(items) <= 24 or any(
            not isinstance(t, str) or not 0 < len(t) <= 2400 for t in items
        ):
            raise ValueError()
        if profile == "e5":
            prefix = "query: " if role == "query" else "passage: "
            items = [prefix + t for t in items]
        tokens = tokenizer.encode_batch(items)
        if profile == "e5" and len(tokens[0].ids) > 512:
            print('{"error":"token-limit"}', flush=True)
            continue
        fields = {
            "input_ids": [t.ids for t in tokens],
            "attention_mask": [t.attention_mask for t in tokens],
            "token_type_ids": [t.type_ids for t in tokens],
        }
        features = {i.name: np.asarray(fields[i.name], dtype=np.int64) for i in model.get_inputs()}
        output = model.run(None, features)[0]
        if profile == "e5":
            mask = features["attention_mask"][..., None]
            reps = (output * mask).sum(axis=1) / np.maximum(mask.sum(axis=1), 1)
        else:
            reps = output[:, 0, :]
        reps /= np.maximum(np.linalg.norm(reps, axis=1, keepdims=True), 1e-12)
        if reps.shape != (len(items), dimensions) or not np.isfinite(reps).all():
            raise ValueError()
        print(json.dumps(reps.tolist(), separators=(",", ":")), flush=True)
    except Exception:
        print("null", flush=True)

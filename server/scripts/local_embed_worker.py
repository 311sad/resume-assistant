#!/usr/bin/env python3
"""
OfferSpec 本机向量模型常驻推理 Worker（基于 sentence-transformers）
通信协议：stdin / stdout 逐行 JSON Lines，stderr 仅用于诊断日志，绝不污染 stdout。
支持：
  {"id": "1", "op": "test",  "model": "D:/models/bge-m3"}
  {"id": "2", "op": "embed", "model": "D:/models/bge-m3", "inputs": ["text1", "text2"]}
"""

import json
import os
import sys
import traceback

try:
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
except Exception:
    pass

_MODEL_CACHE = {}


def _detect_device() -> str:
    try:
        import torch

        if torch.cuda.is_available():
            return "cuda"
        if hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
            return "mps"
    except Exception:
        pass
    return "cpu"


def _looks_like_local_path(model_ref: str) -> bool:
    if os.path.isabs(model_ref):
        return True
    if model_ref.startswith(".") or "\\" in model_ref:
        return True
    if len(model_ref) >= 2 and model_ref[1] == ":":
        return True
    return False


def _load_model(model_ref: str):
    key = model_ref.strip()
    if not key:
        raise ValueError("模型路径或模型 ID 不能为空")
    if key in _MODEL_CACHE:
        return _MODEL_CACHE[key]

    if _looks_like_local_path(key) and not os.path.exists(key):
        raise FileNotFoundError(f"本机模型目录不存在：{key}")

    from sentence_transformers import SentenceTransformer

    device = _detect_device()
    model = SentenceTransformer(key, device=device)
    _MODEL_CACHE[key] = (model, device)
    return model, device


def _parse_dim(raw) -> int:
    if isinstance(raw, bool):
        return 0
    if isinstance(raw, int):
        return raw if raw > 0 else 0
    if isinstance(raw, str) and raw.strip().isdigit():
        val = int(raw.strip())
        return val if val > 0 else 0
    return 0


def _encode_texts(model, texts: list, dim: int, normalize: bool, batch_size: int = 32):
    import numpy as np

    vecs = model.encode(
        texts,
        normalize_embeddings=False,
        batch_size=batch_size,
        show_progress_bar=False,
    )
    arr = np.asarray(vecs, dtype=np.float32)
    if arr.ndim == 1:
        arr = arr.reshape(1, -1)
    if dim > 0 and dim < arr.shape[1]:
        arr = arr[:, :dim]
    if normalize:
        norms = np.linalg.norm(arr, axis=1, keepdims=True)
        norms = np.where(norms == 0, 1.0, norms)
        arr = arr / norms
    vectors = arr.tolist()
    actual_dim = len(vectors[0]) if vectors and isinstance(vectors[0], list) else 0
    return vectors, actual_dim


def _handle(req: dict) -> dict:
    req_id = req.get("id", "")
    op = req.get("op", "")
    model_ref = str(req.get("model", "")).strip()
    target_dim = _parse_dim(req.get("dim"))
    normalize = req.get("normalize") is not False

    try:
        model, device = _load_model(model_ref)
        if op == "test":
            _, dim = _encode_texts(model, ["OfferSpec 向量模型连通性检测"], target_dim, normalize, batch_size=1)
            return {
                "id": req_id,
                "ok": True,
                "dim": dim,
                "device": device,
                "model": model_ref,
            }

        if op == "embed":
            inputs = req.get("inputs")
            if not isinstance(inputs, list) or len(inputs) == 0:
                return {"id": req_id, "ok": False, "error": "inputs 必须为非空字符串数组"}
            texts = [str(item) for item in inputs]
            vectors, dim = _encode_texts(model, texts, target_dim, normalize, batch_size=32)
            return {
                "id": req_id,
                "ok": True,
                "vectors": vectors,
                "dim": dim,
                "device": device,
            }

        return {"id": req_id, "ok": False, "error": f"不支持的操作：{op}"}
    except Exception as exc:
        tb = traceback.format_exc(limit=3)
        sys.stderr.write(f"[local_embed_worker] error: {exc}\n{tb}\n")
        sys.stderr.flush()
        return {"id": req_id, "ok": False, "error": str(exc)}


def main():
    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception as exc:
            out = {"id": "", "ok": False, "error": f"非法 JSON 请求：{exc}"}
            sys.stdout.write(json.dumps(out, ensure_ascii=False) + "\n")
            sys.stdout.flush()
            continue

        resp = _handle(req)
        sys.stdout.write(json.dumps(resp, ensure_ascii=False) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()

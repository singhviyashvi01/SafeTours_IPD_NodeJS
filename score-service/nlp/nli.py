"""
Zero-shot understanding of short texts with a multilingual natural-language-inference model
(mDeBERTa, ONNX, MIT licence). For a text and a statement it answers: does the text support
the statement? Nothing is sent anywhere: the model runs on this computer.
"""

import os
import threading

import numpy as np

MODEL_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "nlp_model")
MODEL_FILE = os.path.join(MODEL_DIR, "onnx", "model.onnx")
TOKENIZER_FILE = os.path.join(MODEL_DIR, "tokenizer.json")
MAX_TOKENS = 128  # reports and headlines are short; longer text is cut
BATCH = 16
ENTAILMENT = 0  # column of the model's output


class Nli:
    def __init__(self):
        import onnxruntime
        from tokenizers import Tokenizer

        options = onnxruntime.SessionOptions()
        options.intra_op_num_threads = max(1, min(4, (os.cpu_count() or 2) - 1))  # leave a core for requests
        self._session = onnxruntime.InferenceSession(MODEL_FILE, options, providers=["CPUExecutionProvider"])
        self._inputs = {i.name for i in self._session.get_inputs()}
        self._tokenizer = Tokenizer.from_file(TOKENIZER_FILE)
        self._tokenizer.enable_truncation(MAX_TOKENS)
        self._lock = threading.Lock()

    def entailment(self, text: str, statements: list) -> np.ndarray:
        """For each statement: probability that the text entails it, 0-1."""
        with self._lock:
            out = []
            for start in range(0, len(statements), BATCH):
                encoded = [self._tokenizer.encode(text, s) for s in statements[start:start + BATCH]]
                width = max(len(e.ids) for e in encoded)
                ids = np.zeros((len(encoded), width), dtype=np.int64)
                mask = np.zeros_like(ids)
                for row, e in enumerate(encoded):
                    ids[row, :len(e.ids)] = e.ids
                    mask[row, :len(e.ids)] = 1
                logits = self._session.run(None, {"input_ids": ids, "attention_mask": mask})[0]
                p = np.exp(logits - logits.max(axis=1, keepdims=True))
                out.append(p[:, ENTAILMENT] / p.sum(axis=1))
            return np.concatenate(out)


def available() -> bool:
    return os.path.exists(MODEL_FILE) and os.path.exists(TOKENIZER_FILE)

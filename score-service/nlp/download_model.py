"""
Fetches the language model (about 1.1 GB, MIT licence) into nlp_model/. It is too large for GitHub,
so each computer that runs the service downloads it once:

    .venv\\Scripts\\python -m nlp.download_model

Without it the service still runs, using the word rules only.
"""

import hashlib
import os
import urllib.request

from nlp.nli import MODEL_DIR

SOURCE = "https://huggingface.co/MoritzLaurer/mDeBERTa-v3-base-xnli-multilingual-nli-2mil7/resolve/main/"
FILES = {  # path in the repository -> SHA-256 of the file this was built and tested with
    "onnx/model.onnx": "e9238a33e07411eae1d1cef1d5f22e5f556717ce586c827581bb59598a45fe37",
    "tokenizer.json": "e23095eb61ba944c7be3a5d3e8ec19e37ce7ced0daa03550bde03e83c21b3f8a",
}


def digest(path: str) -> str:
    found = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            found.update(block)
    return found.hexdigest()


def main():
    for name, expected in FILES.items():
        target = os.path.join(MODEL_DIR, *name.split("/"))
        if os.path.exists(target) and digest(target) == expected:
            print(f"{name}: already there")
            continue
        os.makedirs(os.path.dirname(target), exist_ok=True)
        print(f"{name}: downloading ...", flush=True)
        urllib.request.urlretrieve(SOURCE + name, target + ".part")
        if digest(target + ".part") != expected:
            os.remove(target + ".part")
            raise SystemExit(f"{name}: the downloaded file differs from the expected one, not using it")
        os.replace(target + ".part", target)
        print(f"{name}: done")


if __name__ == "__main__":
    main()

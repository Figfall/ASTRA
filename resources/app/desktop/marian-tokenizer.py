import json
from functools import lru_cache
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent / 'vendor' / 'sentencepiece'))
import sentencepiece as spm


def main(mode, model_dir):
    @lru_cache(maxsize=1)
    def alias_lookup():
        directory = model_dir.resolve(strict=True)
        parts = directory.name.split('-')
        if (len(parts) != 4 or parts[:2] != ['opus', 'mt']
                or any(len(code) != 2 or not code.isascii() or not code.islower() or not code.isalpha()
                       for code in parts[2:])):
            return {}, None
        source, target = parts[2:]
        if source == target:
            return {}, None
        catalog = directory.parent / 'neural-model-manifest.json'
        try:
            manifest = json.loads(catalog.read_text(encoding='utf-8'))
        except FileNotFoundError:
            return {}, None
        assets = manifest.get('models', {}).get(source + '-' + target, {}).get('tokenizerAliases', {})
        return assets, directory.parent / ('opus-mt-' + target + '-' + source)

    def tokenizer_bytes(name):
        try:
            return (model_dir / name).read_bytes()
        except FileNotFoundError:
            assets, mirror = alias_lookup()
            signature = assets.get(name)
            if signature is None:
                raise

        import hashlib
        import os
        import re

        counterpart = {'vocab.json': 'vocab.json', 'source.spm': 'target.spm', 'target.spm': 'source.spm'}[name]
        canonical = mirror / counterpart
        size = signature.get('size')
        sha256 = signature.get('sha256')
        if (type(size) is not int or size <= 0 or not isinstance(sha256, str)
                or re.fullmatch(r'[0-9a-f]{64}', sha256) is None
                or canonical.resolve(strict=True) != canonical):
            raise ValueError('Local Marian tokenizer alias verification failed')
        with canonical.open('rb') as file:
            info = os.fstat(file.fileno())
            if info.st_nlink != 1 or info.st_size != size:
                raise ValueError('Local Marian tokenizer alias verification failed')
            payload = file.read()
        if len(payload) != size or hashlib.sha256(payload).hexdigest() != sha256:
            raise ValueError('Local Marian tokenizer alias verification failed')
        return payload

    vocab = json.loads(tokenizer_bytes('vocab.json').decode('utf-8'))

    @lru_cache(maxsize=2)
    def processor(name):
        # Reading through pathlib supports Unicode Windows paths.
        return spm.SentencePieceProcessor(model_proto=tokenizer_bytes(name))

    def tokenize(operation, request):
        if operation == 'encode':
            source = processor('source.spm')
            ids = source.encode(request['text'], out_type=int)
            ids.append(source.eos_id())
            return ids
        if operation == 'decode':
            target = processor('target.spm')
            special = {target.unk_id(), target.bos_id(), target.eos_id(), vocab['<pad>']}
            ids = [int(token_id) for token_id in request['ids']
                   if not request.get('skip_special_tokens', True) or int(token_id) not in special]
            return target.decode_ids(ids)
        raise ValueError('Unsupported tokenizer operation')

    if mode == 'stream':
        for line in sys.stdin:
            request = json.loads(line)
            result = tokenize(request['mode'], request)
            print(json.dumps(result), flush=True)
    else:
        result = tokenize(mode, json.load(sys.stdin))
        if mode == 'encode':
            json.dump(result, sys.stdout)
        else:
            sys.stdout.write(result)


if __name__ == '__main__':
    sys.stdin.reconfigure(encoding='utf-8')
    sys.stdout.reconfigure(encoding='utf-8')
    sys.stderr.reconfigure(encoding='utf-8')
    main(sys.argv[1], Path(sys.argv[2]))

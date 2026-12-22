"""Resolve provider model families from an explicit available-model catalog.

Claude aliases track its native catalog. For other hosts a catalog is required
for a floating family; exact IDs remain usable without catalog discovery.
"""
import json
import re
from pathlib import Path


def resolve_model(cli, model, catalog=None):
    if model not in ('sonnet', 'opus', 'sol') or cli == 'claude':
        return model
    if catalog is None and cli == 'codex':
        cache = Path.home() / '.codex/models_cache.json'
        if cache.is_file():
            try:
                entries = json.loads(cache.read_text(encoding='utf-8')).get('models', [])
            except (ValueError, AttributeError):
                entries = []
            catalog = [m['slug'] for m in entries if isinstance(m, dict) and isinstance(m.get('slug'), str)]
    # Version components are 1-2 digits; an 8-digit date snapshot suffix only breaks ties,
    # so claude-sonnet-4-5 outranks claude-sonnet-4-20250514.
    pattern = (r'gpt-(\d{1,2}(?:\.\d{1,2})*)-sol' if model == 'sol'
               else rf'claude-{model}-(\d{{1,2}}(?:[.\-]\d{{1,2}})*)(?:-(\d{{8}}))?')
    matches = []
    for name in catalog or []:
        match = re.fullmatch(pattern, name)
        if match:
            version = tuple(map(int, re.split(r'[.\-]', match[1])))
            date = int(match[2]) if match.lastindex and match.lastindex >= 2 and match[2] else 0
            matches.append((version, date, name))
    if not matches:
        raise ValueError(f'{cli}: cannot resolve latest {model}; supply --model-catalog or an exact model override')
    return max(matches)[2]

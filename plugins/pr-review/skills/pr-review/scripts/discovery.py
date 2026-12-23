"""Repository context discovery. No context maps or third-party dependencies."""
from __future__ import annotations

import json
import os
import re
import subprocess
from pathlib import Path, PurePosixPath
from urllib.parse import unquote

TEXT = {'.md', '.mdx', '.rst', '.adoc', '.txt'}
ENTRY = {'agents.md', 'claude.md', 'readme.md', 'readme.rst', 'contributing.md',
         'review.md', 'architecture.md', 'reviewing.md'}
# Repository review checklists always govern the review. Discovery reads them from the target
# branch (base/), so a pull request cannot change the rules it is reviewed against.
REVIEW_CHECKLISTS = ('.agents/instructions/global/61-review.md',
                     '.agents/instructions/global/62-review-artifacts.md',
                     '.agents/instructions/local/61-review.md')
LINK = re.compile(r'\[[^\]]*\]\(<?([^\s)>]+)>?(?:\s+[^)]*)?\)')
SPEC = re.compile(r'(?:[\w.-]+/)*openspec/changes/(?!archive/)([\w.-]+)')
ARTIFACTS = ('documentation', 'proposal', 'specification', 'infrastructure',
             'implementation', 'tests', 'governance')


def git(root: Path, *args: str) -> str:
    return subprocess.check_output(['git', *args], cwd=root, text=True).strip()


def openspec_configs(root: Path, files: list[str]) -> list[dict]:
    """Store routing per openspec/ directory, following OpenSpec's own root resolution.

    OpenSpec (src/core/project-config.ts, classifyOpenSpecDir) uses a project's own root when
    openspec/specs/ or openspec/changes/ is a directory, even an empty or archive-only one, and
    then ignores the `store:` pointer. In a git snapshot a directory exists exactly when it
    holds a tracked file. A directory that is itself a store checkout does not count.
    `references:` lists stores consulted as read-only upstream context; they never change the root.
    config.yml is read only when config.yaml is absent.
    """
    known = set(files)
    result = []
    configs = [f for f in files if PurePosixPath(f).parent.name == 'openspec'
               and PurePosixPath(f).name in ('config.yaml', 'config.yml')]
    links = linked_documents(root, configs) if configs else {}
    for f in configs:
        p = PurePosixPath(f)
        if p.name == 'config.yml' and str(p.with_name('config.yaml')) in known:
            continue
        prefix = str(p.parent) + '/'
        planning = any(x.startswith(prefix + d + '/') and prefix + d + '/.openspec-store/store.yaml' not in known
                       for x in files for d in ('specs', 'changes'))
        target = links.get(f, f)
        text = text_file(root, target) if target in known else ''
        store = re.search(r"^store:[ \t]*['\"]?([\w.-]+)", text, re.M)
        result.append({'config': f, 'store': store[1] if store else None, 'planning_dirs': planning,
                       'store_applies': bool(store) and not planning, 'references': openspec_references(text)})
    return result


def openspec_references(text: str) -> list[str]:
    """Store ids from a `references:` list: `- id`, `- id: name`, or a flow list `[a, b]`."""
    ids, block = [], False
    for line in text.splitlines():
        top = re.match(r'references:[ \t]*(.*)$', line)
        if top:
            rest = top[1].split('#', 1)[0].strip()
            if rest.startswith('['):
                return [s.strip(' \'"') for s in rest.strip('[]').split(',') if s.strip(' \'"')]
            block = True
            continue
        if block:
            if line.strip() and not line[0].isspace():
                break
            item = re.match(r'\s*-\s*[\'"]?([\w.-]+)[\'"]?\s*(?:#.*)?$', line) or re.match(r'\s*(?:-\s*)?id:\s*[\'"]?([\w.-]+)', line)
            if item:
                ids.append(item[1])
    return list(dict.fromkeys(ids))


def historical(path: str) -> bool:
    parts = PurePosixPath(path.lower()).parts
    if 'openspec' in parts:
        pos = parts.index('openspec')
        # A capability named archive is still current; only the change archive is historical.
        return parts[pos + 1:pos + 3] == ('changes', 'archive')
    return any(part in {'archive', 'archives', 'archived', 'historical'} and
               (i == 0 or parts[i - 1] in {'docs', 'doc', 'documentation', 'adr', 'decisions', 'notes'})
               for i, part in enumerate(parts))


def text_file(root: Path, path: str) -> str:
    file = root / path
    # Documents are data. Never follow symlinks outside the review snapshot.
    if not file.is_file() or not file.resolve().is_relative_to(root.resolve()):
        return ''
    if file.stat().st_size > 1_000_000:
        return ''
    return file.read_text(encoding='utf-8', errors='replace')


def document(path: str) -> bool:
    p = PurePosixPath(path.lower())
    return p.suffix in TEXT or (p.suffix in {'.yaml', '.yml'} and
                               bool(set(p.parts) & {'openspec', 'instructions'}))


def classify(path: str) -> list[str]:
    p = PurePosixPath(path.lower())
    parts = set(p.parts)
    kinds = set()
    if p.suffix in TEXT:
        kinds.add('documentation')
    if 'openspec' in parts:
        if 'specs' in parts:
            kinds.add('specification')
        if 'changes' in parts:
            kinds.add('proposal')
    if p.suffix in {'.tf', '.tfvars', '.hcl'} or parts & {
        'helm', 'charts', 'k8s', 'kubernetes', 'terraform', 'terragrunt', 'deploy', 'deployments', 'workflows'
    } or p.name.startswith(('dockerfile', 'docker-compose', 'compose.')) or p.name == 'deployments.yaml':
        kinds.add('infrastructure')
    if p.suffix not in TEXT and (any(re.search(r'(^|[-_])(tests?|specs?)([-_]|$)', part) for part in parts - {'openspec', 'specs'}) or re.search(
        r'(test|tests|spec)\.[^.]+$', p.name
    ) or p.suffix == '.feature'):
        kinds.add('tests')
    if p.name in {'agents.md', 'claude.md', 'review.md'} or parts & {'instructions', 'skills'} or p.name == 'codeowners':
        kinds.add('governance')
    if not kinds or p.suffix in {'.java', '.kt', '.kts', '.py', '.go', '.rs', '.ts', '.tsx', '.js', '.jsx', '.sql', '.proto'}:
        kinds.add('implementation')
    return sorted(kinds)


# Search terms are identifiers, not prose: a changed file's name, and from the description,
# commits and diff lines only `quoted` words, snake_case, dotted.keys, camelCase, PascalCase and
# names written as calls or definitions (`widget(`). Plain words such as "with" or "from" would
# select nearly every document.
IDENTIFIER = re.compile(r'`([^`\s]{4,})`'
                        r'|\b([A-Za-z][A-Za-z0-9]*(?:[_.][A-Za-z0-9]+)+'
                        r'|[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*'
                        r'|[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*)\b'
                        r'|\b([A-Za-z_][A-Za-z0-9_]{4,})\(')
COMMON_CALLS = {'print', 'append', 'format', 'range', 'assert', 'equals', 'value', 'values', 'items', 'build',
                'close', 'apply', 'write', 'split', 'strip', 'lower', 'upper', 'super', 'string', 'length', 'isinstance',
                'sorted', 'filter', 'update', 'remove', 'insert', 'start', 'should', 'expect', 'describe', 'equal'}
GENERIC_TERMS = {'readme', 'index', 'main', 'test', 'tests', 'spec', 'specs', 'tasks', 'proposal', 'design',
                 'build', 'config', 'changes', 'openspec', 'github', 'agents', 'claude', 'package', 'init',
                 'settings', 'values', 'chart', 'application', 'java', 'src'}
MAX_TERMS = 300
MAX_TERM_MATCHES = 40


def search_terms(changed: list[str], claims: str) -> list[str]:
    terms = {PurePosixPath(path).stem for path in changed}
    terms |= {quoted or name for quoted, name, call in IDENTIFIER.findall(claims) if quoted or name}
    terms |= {call for _, _, call in IDENTIFIER.findall(claims) if call and call.lower() not in COMMON_CALLS}
    terms = {t.strip('.').lower() for t in terms}
    terms = {t for t in terms if len(t) >= 4 and t.rsplit('.', 1)[0] not in GENERIC_TERMS}
    # Longer identifiers are more specific; keep a bounded set.
    return sorted(terms, key=lambda t: (-len(t), t))[:MAX_TERMS]


def write(path: Path, text: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8", newline="\n") as fh:  # the same bytes on every system
        fh.write(text)
    return path


def inventory(root: Path, ref: str = 'HEAD') -> list[str]:
    return subprocess.check_output(['git', 'ls-tree', '-rz', '--name-only', ref], cwd=root).decode().split('\0')[:-1]


def linked_documents(root: Path, docs: list[str]) -> dict[str, str]:
    """Documents that are symbolic links, with the path in the repository that each names ('' if outside it).

    Snapshots hold a link as a text file with the target's path, so only git knows that it is a link.
    """
    entries = subprocess.check_output(['git', 'ls-tree', '-rz', 'HEAD'], cwd=root).decode().split('\0')[:-1]
    links = {entry.split('\t', 1)[1] for entry in entries if entry.startswith('120000 ')}
    result = {}
    for f in docs:
        if f in links:
            target = os.readlink(root / f) if (root / f).is_symlink() else text_file(root, f)
            path = os.path.normpath(PurePosixPath(f).parent / target).replace(os.sep, '/')
            result[f] = '' if path.startswith(('/', '../')) or path == '..' or ':' in path else path
    return result


def discover(root: Path, files: list[str], changed: list[str], claims: str = '') -> dict:
    """Inventory everything; rank a bounded reading list without discarding the rest."""
    docs = [f for f in files if document(f) and not historical(f)]
    known = set(files)
    links = linked_documents(root, docs)
    contents = {f: '' if f in links else text_file(root, f) for f in docs}
    reasons: dict[str, set[str]] = {}
    missing, external = [], []

    def select(path: str, why: str) -> None:
        if path in contents:
            reasons.setdefault(path, set()).add(why)

    for f in REVIEW_CHECKLISTS:
        select(f, 'repository review checklist entry point; apply every check')
    for f in docs:
        p = PurePosixPath(f)
        if p.name.lower() in ENTRY and (len(p.parts) == 1 or any(
                c.startswith(str(p.parent) + '/') for c in changed)):
            select(f, 'repository or affected-module entry point')
        if f in changed:
            select(f, 'changed document; compare its base and proposed versions')

    # Discover links from trusted entry points, then from the documents they name.
    visited = set()
    while set(reasons) - visited:
        for f in sorted(set(reasons) - visited):
            visited.add(f)
            if f in links:  # what governs is the document it names
                for why in list(reasons[f]):
                    select(links[f], f'{why} (through the link {f})')
            for target in LINK.findall(contents[f]):
                target = unquote(target.split('#', 1)[0])
                if not target:
                    continue
                scheme = re.match(r'([a-z][a-z0-9+.-]*):', target, re.I)  # urlparse fails on a malformed address
                if scheme:
                    if scheme[1].lower() in {'http', 'https'}:
                        external.append({'from': f, 'url': target})
                    continue
                rel = (root / target.lstrip('/')) if target.startswith('/') else (root / f).parent / target
                rel = Path(os.path.normpath(rel))
                if not rel.is_relative_to(root):
                    missing.append({'from': f, 'target': target, 'reason': 'outside snapshot'})
                    continue
                path = rel.relative_to(root).as_posix()
                if historical(path):
                    continue
                if rel.is_dir():
                    for name in ('README.md', 'README.rst', 'AGENTS.md'):
                        select(str(PurePosixPath(path) / name), 'linked catalog from ' + f)
                elif path in known:
                    select(path, 'linked from ' + f)
                else:
                    missing.append({'from': f, 'target': target, 'reason': 'not in target revision'})

    # Rank unlinked material by changed names and identifiers, including stale docs. Each document
    # is lowercased once; the documents matching the most terms are listed, up to a cap.
    terms = search_terms(changed, claims)
    hits = {}
    for f, body in contents.items():
        text = (f + '\n' + body).lower()
        count = sum(term in text for term in terms)
        if count:
            hits[f] = count
    ranked = sorted(hits, key=lambda f: (-hits[f], f))
    for f in ranked[:MAX_TERM_MATCHES]:
        select(f, 'matches affected path, identifier, or stated change')
    unlisted = len(ranked) - MAX_TERM_MATCHES
    specs = [f for f in docs if 'openspec/specs/' in f]
    active = [f for f in docs if 'openspec/changes/' in f]
    linked_changes = sorted(set(SPEC.findall(claims + '\n' + '\n'.join(changed))))
    for f in active:
        if any('/changes/' + sid + '/' in '/' + f for sid in linked_changes):
            select(f, 'linked active OpenSpec change')
    priority = sorted(reasons, key=lambda f: (
        not any('entry point' in r for r in reasons[f]),
        not any('linked active' in r for r in reasons[f]),
        not ('openspec/specs/' in f), f))
    unread = [f for f in docs if f in links and links[f] not in contents or (root / f).is_file() and (root / f).stat().st_size > 1_000_000]
    return {'documents': docs, 'priority': [{'path': f, 'reasons': sorted(reasons[f])} for f in priority],
            'canonical_specs': specs, 'active_change_documents': active,
            'missing_links': missing, 'external_links': external,
            'excluded_history': [f for f in files if document(f) and historical(f)],
            'unread_documents': unread,
            'limitations': ([] if specs else ['No canonical OpenSpec specs found; use available intent without inventing requirements.']) +
                           ([f'{unlisted} more document(s) match changed identifiers but were left off the reading list; '
                             'search the inventory if needed.'] if unlisted > 0 else []) +
                          [f'Not read automatically (symlink or oversized): {f}' for f in unread]}


def prepare_context(base: Path, head: Path, changed: list[str], claims: str, meta: Path) -> dict:
    base_files, head_files = inventory(base), inventory(head)
    # Deleted and renamed source paths must also participate in discovery.
    info = discover(base, base_files, changed, claims)
    manifest = [{'path': f, 'kinds': classify(f), 'historical': historical(f),
                 'exists_in_head': (head / f).exists()} for f in changed]
    info['artifacts'] = manifest
    info['head_documents'] = [f for f in head_files if document(f) and not historical(f) and f in changed]
    info['checks'] = sorted({k for a in manifest if not a['historical'] for k in a['kinds']})
    write(meta / 'discovery.json', json.dumps(info, indent=2) + '\n')
    write(meta / 'artifacts.json', json.dumps(manifest, indent=2) + '\n')
    write(meta / 'files-index.txt', '\n'.join(base_files) + '\n')
    write(meta / 'docs-index.txt', '\n'.join(info['documents']) + '\n')
    write(meta / 'context-start.md',
        '# Context discovery\n\nRead the entry points, then select relevant documents progressively. '
        'This is a reading order, not an obligation to load every document, except that every '
        'repository review checklist listed below must be read and applied. '
        'Search docs-index.txt and files-index.txt for more context.\n\n' +
        '\n'.join('- `' + item['path'] + '`: ' + '; '.join(item['reasons']) for item in info['priority']) +
        '\n\n## Limitations\n\n' + '\n'.join('- ' + s for s in info['limitations']) +
        '\n\nMissing and external links are listed in discovery.json. '
        'Determine which govern this change. Referenced repositories found locally or cloned are in sources/ '
        '(see meta/sources.json); record governing sources that remain unavailable in missing_context.\n')
    return info

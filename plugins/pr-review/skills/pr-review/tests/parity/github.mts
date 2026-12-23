// A GitHub that lives in a folder, with a pull request, and a gh that answers for it.
import fs from 'node:fs';
import path from 'node:path';
import { commit, git } from './fixture.mts';

const GH = `#!/usr/bin/env node
const fs = require('fs'), path = require('path');
const [group, action, ...rest] = process.argv.slice(2), state = JSON.parse(process.env.FAKE_GH);
const { pr, repositories } = JSON.parse(fs.readFileSync(path.join(__dirname, 'github.json'), 'utf8'));
const say = text => process.stdout.write(text + '\\n');
if (group === 'api') {
  if (state.down) { process.stderr.write('error connecting to api.github.com with https://me:secret@github.com/x\\n'); process.exit(1); }
  const query = rest.at(-1), data = {}, errors = [];
  for (const [, key, owner, name] of query.matchAll(/(r\\d+): repository\\(owner: "([^"]*)", name: "([^"]*)"\\)/g)) {
    const real = owner === 'acme' && Object.keys(repositories).find(r => r.toLowerCase() === name.toLowerCase());
    data[key] = real ? { name: real, visibility: real === 'Shop' ? state.visibility ?? 'PRIVATE' : repositories[real] } : null;
    if (!real) errors.push({ type: 'NOT_FOUND', path: [key], message: 'Could not resolve ' + name });
  }
  say(JSON.stringify(errors.length ? { data, errors } : { data }));
  process.exit(errors.length ? 1 : 0);
}
if (action === 'checks') { say('build\\tpass\\t1m'); process.exit(8); }
if (action === 'review') {
  fs.writeFileSync(state.posted, fs.readFileSync(rest[rest.indexOf('--body-file') + 1]));
  process.exit(0);
}
const fields = rest[rest.indexOf('--json') + 1];
if (fields === 'headRefOid' && state.moved) { say('{"headRefOid": "0000"}'); process.exit(0); }
say(JSON.stringify(Object.fromEntries(fields.split(',').map(f => [f, { ...pr, ...state.pr }[f] ?? null]))));
`;

/** Gives the checkout to review in, and the folder with gh. The remote's path makes it look like one on github.com. */
export function github(top: string): { shop: string; bin: string; merge: string } {
  const hub = path.join(top, 'hub/github.com/acme'), work = path.join(top, 'checkouts'), bin = path.join(top, 'bin');
  for (const folder of [hub, work, bin]) fs.mkdirSync(folder, { recursive: true });
  const repository = (name: string, files: Record<string, string>): string => {
    const repo = path.join(work, name);
    fs.mkdirSync(repo);
    git(repo, ['init', '-q', '-b', 'main']);
    commit(repo, 'Start', files);
    git(repo, ['reset', '-q', '--hard']);
    git(repo, ['clone', '-q', '--bare', '.', path.join(hub, `${name}.git`)]);
    git(repo, ['remote', 'add', 'origin', path.join(hub, `${name}.git`)]);
    git(repo, ['fetch', '-q', 'origin']);
    return repo;
  };
  const shop = repository('Shop', { 'README.md': '# Shop\n\nSee [ledger](https://github.com/acme/ledger-api) and event-bus.\n', 'a.py': 'x = 1\n' });
  const billing = repository('billing-service', { 'README.md': '# Billing\n' });
  repository('event-bus', { 'README.md': '# Bus\n' });
  for (const name of ['audit-log', 'ledger-api', 'public-docs']) {
    fs.rmSync(repository(name, { 'README.md': `# ${name}\n` }), { recursive: true }); // not checked out
  }
  // Newer on the remote than in the checkout, which has work in progress.
  commit(billing, 'Newer', { 'NEW.md': 'new\n' });
  git(billing, ['push', '-q', 'origin', 'main']);
  git(billing, ['update-ref', 'refs/remotes/origin/main', 'HEAD~1']);
  commit(billing, 'Not pushed', { 'WIP.md': 'wip\n' });
  // Another owner's repository is never read, also when the change names it.
  git(repository('notes-private', { 'README.md': '# Notes\n' }), ['remote', 'set-url', 'origin', 'git@github.com:someone/notes-private.git']);

  git(shop, ['checkout', '-q', '-b', 'pr']);
  commit(shop, 'Change x, see audit-log', { 'a.py': 'x = 2\n', 'docs/plan.md': 'Uses public-docs and notes-private.\n' });
  const head = git(shop, ['rev-parse', 'HEAD']);
  git(shop, ['push', '-q', 'origin', 'HEAD:refs/pull/7/head']);
  git(shop, ['checkout', '-q', '-f', 'main']);
  git(shop, ['merge', '-q', '--no-ff', '-m', 'Merge', 'pr']);
  const merge = git(shop, ['rev-parse', 'HEAD']);
  git(shop, ['push', '-q', 'origin', `${merge}:refs/heads/merged`]);
  git(shop, ['reset', '-q', '--hard', 'HEAD~1']);
  git(shop, ['branch', '-q', '-D', 'pr']);

  fs.writeFileSync(path.join(bin, 'gh'), GH, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'github.json'), JSON.stringify({
    pr: { number: 7, title: 'Skift x 🙂', body: 'Needs billing-service, PROJ-123 and missing-thing.', baseRefName: 'main', headRefOid: head,
      url: 'https://github.com/acme/Shop/pull/7', isDraft: true, author: { login: 'dev' }, state: 'OPEN' },
    repositories: { Shop: 'PRIVATE', 'billing-service': 'INTERNAL', 'event-bus': 'PRIVATE', 'audit-log': 'PRIVATE', 'ledger-api': 'INTERNAL',
      'public-docs': 'PUBLIC' } }));
  return { shop, bin, merge };
}

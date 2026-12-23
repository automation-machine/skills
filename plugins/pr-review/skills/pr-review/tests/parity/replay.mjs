// An agent that repeats recorded answers: node replay.mjs <prompt file> <recording>
import fs from 'node:fs';
import path from 'node:path';

const [prompt, recording] = process.argv.slice(2);
const answer = path.join(recording, path.basename(prompt, '.md') + '.txt');
if (!fs.existsSync(answer)) {
  console.error(`no recorded answer for ${path.basename(prompt)}`);
  process.exit(1);
}
const work = path.dirname(path.dirname(prompt)).replaceAll('\\', '/');
process.stdout.write(fs.readFileSync(answer, 'utf8').replaceAll('{{WORKDIR}}', work));

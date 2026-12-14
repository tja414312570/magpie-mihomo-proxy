import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const pageDir = path.join(dir, 'page');
const html = fs.readFileSync(path.join(pageDir, 'template.html'), 'utf8');

fs.writeFileSync(path.join(pageDir, 'index.html'), html, 'utf8');
console.log('built page/index.html', Buffer.byteLength(html), 'bytes');

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const pageDir = path.join(dir, 'page');
const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
const read = (f) => fs.readFileSync(path.join(pageDir, f), 'utf8');

const boot = [
  '(function(){if(window.magpie)return;',
  "var b=document.createElement('script');",
  `b.src='data:text/javascript;base64,${b64(read('bridge.js'))}';`,
  "var a=document.createElement('script');",
  `a.src='data:text/javascript;base64,${b64(read('app.js'))}';`,
  'b.onload=function(){document.body.appendChild(a);};',
  'b.onerror=function(){var s=document.getElementById("status");if(s){s.textContent="脚本被页面安全策略拦截";s.className="mp-status bad";}};',
  'document.head.appendChild(b);',
  '})();',
].join('\n');

const html = read('template.html').replace(
  '__FALLBACK__',
  `data:text/javascript;base64,${b64(boot)}`,
);

fs.writeFileSync(path.join(pageDir, 'index.html'), html, 'utf8');
console.log('built page/index.html', Buffer.byteLength(html), 'bytes');

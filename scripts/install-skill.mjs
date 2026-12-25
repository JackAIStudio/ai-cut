import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = path.join(root, 'SKILL.md');
const args = process.argv.slice(2);
const dir = args.indexOf('--dir');
if (dir !== -1 && !args[dir + 1]) throw new Error('--dir 后需提供技能父目录。');
const parent = dir < 0 ? path.join(os.homedir(), '.agents', 'skills') : path.resolve(args[dir + 1]);
const target = path.join(parent, 'ai-cut');
const output = path.join(target, 'SKILL.md');
// A host can clone the entire project straight into its skills directory.
// Leave the portable copy intact, including when the directory is a symlink.
if (fs.existsSync(target) && fs.realpathSync(target) === fs.realpathSync(root)) {
  for (const file of ['SKILL.md', 'cli.mjs', 'references/doubao-asr.md']) {
    fs.accessSync(path.join(root, file), fs.constants.R_OK);
  }
  console.log('工作台已在技能目录中，直接使用', output);
  process.exit(0);
}
const binding = '`' + path.resolve(root) + '`';
const text = fs.readFileSync(source, 'utf8').replace('本文件所在的工作台根目录', () => binding);
// Check the binding before touching any files in an existing installation.
const old = fs.existsSync(output) ? fs.readFileSync(output, 'utf8') : null;
if (old !== null && old !== text) {
  const sameRoot = old.includes('工作台根目录为' + binding + '。');
  if (!sameRoot && !args.includes('--update')) {
    throw new Error('同名技能已绑定其他目录。确认要切换后运行 node scripts/install-skill.mjs --update，旧版会备份。');
  }
  if (!/^name:\s*ai-cut\s*$/m.test(old)) throw new Error('该路径下的技能名称不一致，未改动。');
}

function installFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file)) {
    if (fs.readFileSync(file, 'utf8') === content) return false;
    const backup = file + '.' + Date.now() + '.bak';
    fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
    console.log('旧版备份', backup);
  }
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, content, {encoding:'utf8', flag:'wx'});
  try { fs.renameSync(tmp, file); }
  finally { fs.rmSync(tmp, {force:true}); }
  return true;
}

// A missing or changed reference must be repaired even when SKILL.md is up to date.
const guide = path.join('references','doubao-asr.md');
const guideChanged = installFile(path.join(target,guide), fs.readFileSync(path.join(root,guide),'utf8'));
const skillChanged = installFile(output, text);
if (guideChanged || skillChanged) {
  console.log('已安装', output);
  console.log('当前绑定工作台', path.resolve(root));
} else {
  console.log('已安装，路径和内容一致。');
}

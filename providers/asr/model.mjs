import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

export const modelName = 'sherpa-onnx-paraformer-zh-2023-09-14';
export const modelDir = fileURLToPath(new URL('../../bin/' + modelName, import.meta.url));
export const files = [
  {
    name: 'tokens.txt',
    bytes: 75756,
    digest: '59aba8873a2ed1e122c25fee421e25f283b63290efbde85c1f01a853d83cb6e6',
  },
  {
    name: 'model.int8.onnx',
    bytes: 243371218,
    digest: 'f36a0433bcf096bd6d6f11b80a3ac8bed110bdca632fe0d731df8d1a84475945',
  },
];

export async function fileHash(file) {
  const digest = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) digest.update(chunk);
  return digest.digest('hex');
}

export async function verifyModel(directory = modelDir) {
  for (const file of files) {
    const location = path.join(directory, file.name);
    if (
      fs.statSync(location, { throwIfNoEntry: false })?.size !== file.bytes ||
      (await fileHash(location)) !== file.digest
    )
      throw new Error('模型文件缺失或不完整，' + file.name + '。请运行 npm run setup。');
  }
}

// A status request must never load the model or start a download.
export function installed() {
  try {
    createRequire(import.meta.url).resolve('sherpa-onnx-node');
    return files.every(
      (f) => fs.statSync(path.join(modelDir, f.name), { throwIfNoEntry: false })?.size === f.bytes
    );
  } catch {
    return false;
  }
}

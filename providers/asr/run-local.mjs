// Keep native inference outside the web/MCP process for responsiveness and isolation.
import fs from 'node:fs';
import { loadRecognizer, recognize } from './paraformer.mjs';

try {
  const engine = await loadRecognizer();
  if (process.argv[2] !== '--check') {
    const doc = recognize(engine, process.argv[2]);
    fs.writeFileSync(process.argv[3], JSON.stringify(doc), 'utf8');
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

import { cp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const repo = join(import.meta.dirname, '../..');

// Node 24.9 的 Windows cpSync 在中文源路径下可能中止进程。异步复制保留仓库相对路径。
export async function copyModuleFixture(dir, entries) {
  for (const entry of entries) {
    await cp(join(repo, entry), join(dir, entry), { recursive: true });
  }
  await writeFile(join(dir, 'package.json'), JSON.stringify({ type: 'module' }));
}

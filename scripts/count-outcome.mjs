import { DatabaseSync } from 'node:sqlite';
import { mindDbPath } from './mind-paths.mjs';

const db = new DatabaseSync(mindDbPath(), { readOnly: true });

console.log('outcome 分布：');
for (const r of db.prepare("SELECT COALESCE(outcome,'NULL') AS o, COUNT(*) AS n FROM b_items GROUP BY o ORDER BY n DESC").all()) {
  console.log(`  ${r.o.padEnd(12)} ${r.n}`);
}

console.log('\n有 derived_from（即被当作别人的证据）的条目：');
const withDerived = db.prepare("SELECT COUNT(*) AS n FROM b_items WHERE derived_from != '[]'").get().n;
console.log(`  ${withDerived} 条`);

console.log('\ntool_verify_at 非空：');
console.log(`  ${db.prepare('SELECT COUNT(*) AS n FROM b_items WHERE tool_verify_at IS NOT NULL').get().n} 条`);

console.log('\nkind 分布：');
for (const r of db.prepare('SELECT kind, COUNT(*) AS n FROM b_items GROUP BY kind').all()) {
  console.log(`  ${r.kind.padEnd(12)} ${r.n}`);
}

db.close();

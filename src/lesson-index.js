/** 同一连接内按岗位复用词项，不缓存可见性、状态、原文或查询结果。 */
import { analyzeText } from './db.js';

// 空词只标记待索引的新行。临时触发器和索引参与原事务的回滚，不改主库结构。
// 原文通常只追加。若修订、删除或由另一连接写入，下一次读取该岗位时重建。
const schema = `
  CREATE TEMP TABLE IF NOT EXISTS mind_lesson_epochs(post TEXT PRIMARY KEY, version INTEGER) WITHOUT ROWID;
  CREATE TEMP TABLE IF NOT EXISTS mind_lesson_terms(
    post TEXT, term TEXT, batch TEXT, hits TEXT, PRIMARY KEY(post, term, batch)
  ) WITHOUT ROWID;
  CREATE TEMP TRIGGER IF NOT EXISTS mind_lesson_added AFTER INSERT ON main.b_lessons
    WHEN EXISTS(SELECT 1 FROM mind_lesson_epochs WHERE post=new.post_id)
    BEGIN INSERT OR IGNORE INTO mind_lesson_terms VALUES(new.post_id,'',new.id,0); END;
  CREATE TEMP TRIGGER IF NOT EXISTS mind_lesson_changed AFTER UPDATE OF id,post_id,title,situation,method ON main.b_lessons
    BEGIN DELETE FROM mind_lesson_epochs WHERE post IN (old.post_id,new.post_id); END;
  CREATE TEMP TRIGGER IF NOT EXISTS mind_lesson_deleted AFTER DELETE ON main.b_lessons
    BEGIN DELETE FROM mind_lesson_epochs WHERE post=old.post_id; END;
`;

// 同批中的同一个词只写一次，避免给每条经验的每个词都写一条索引记录。
// 位 2 表示标题或场景，位 1 表示做法。一个词在各组内只计一次。
function indexBatch(db, post, pending) {
  const terms = new Map();
  function record(text, id, weight) {
    for (const word of analyzeText(text)) {
      if (!terms.has(word)) terms.set(word, Object.create(null));
      const hits = terms.get(word);
      hits[id] = (hits[id] ?? 0) | weight;
    }
  }
  for (const row of pending) {
    record(row.title + ' ' + row.situation, row.id, 2);
    record(row.method, row.id, 1);
  }
  const insert = db.prepare('INSERT INTO temp.mind_lesson_terms VALUES(?,?,?,?)');
  for (const [term, hits] of terms) insert.run(post, term, pending[0].id, JSON.stringify(hits));
}

export function prepareLessonIndex(db, post) {
  // SAVEPOINT 可嵌套在派单事务内，单独查阅时不对主库执行 BEGIN IMMEDIATE。
  db.exec('SAVEPOINT mind_lesson_lookup');
  try {
    db.exec(schema);
    const version = db.prepare('PRAGMA main.data_version').get().data_version;
    const epoch = db.prepare('SELECT version FROM temp.mind_lesson_epochs WHERE post=?').get(post);
    if (epoch?.version !== version) {
      db.prepare('DELETE FROM temp.mind_lesson_terms WHERE post=?').run(post);
      db.prepare(`INSERT INTO temp.mind_lesson_terms SELECT post_id,'',id,0 FROM b_lessons WHERE post_id=?`).run(post);
      db.prepare('INSERT OR REPLACE INTO temp.mind_lesson_epochs VALUES(?,?)').run(post, version);
    }
    const read = db.prepare(`SELECT l.id,l.title,l.situation,l.method FROM temp.mind_lesson_terms t
      CROSS JOIN b_lessons l ON l.id=t.batch WHERE t.post=? AND t.term='' AND t.batch>?
      ORDER BY t.batch LIMIT 512`);
    let cursor = '';
    for (;;) {
      const pending = read.all(post, cursor);
      if (!pending.length) break;
      indexBatch(db, post, pending);
      cursor = pending.at(-1).id;
    }
    if (cursor) db.prepare("DELETE FROM temp.mind_lesson_terms WHERE post=? AND term=''").run(post);
    db.exec('RELEASE mind_lesson_lookup');
  } catch (error) {
    db.exec('ROLLBACK TO mind_lesson_lookup; RELEASE mind_lesson_lookup');
    throw error;
  }
}

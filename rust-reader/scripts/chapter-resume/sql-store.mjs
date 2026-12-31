// Executes the candidate's actual SQLite schema, state writes and GET projection.
// Rust control flow is modeled, not compiled. A real-backend mode in the sequence
// is the deferred acceptance path; this store is only lightweight SQL evidence.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function sources(root) {
  const dir = resolve(root, 'rust-reader/crates/yejian-server/src');
  const read = name => readFileSync(resolve(dir, name), 'utf8');
  const extra = read('extra_db.rs'), online = read('online_shelf.rs');
  const positions = read('chapter_positions.rs'), anchors = read('page_anchors.rs');
  const capture = (text, pattern) => {
    const value = text.match(pattern)?.[1]; assert(value, 'candidate SQL contract changed: realign fixture'); return value;
  };
  assert.match(extra, /crate::chapter_positions::init\(&conn\)\?/);
  assert.match(online, /crate::chapter_positions::write\(&conn, &ch_state, page_fraction\)\?/);
  assert.match(online, /last_page_fraction: page_fraction/);
  assert.match(anchors, /state\["page_fraction"\] = json!\(fraction\)/);
  const result = {
    chapterSchema: capture(extra, /(CREATE TABLE IF NOT EXISTS chapter_read_states \([\s\S]*?\);)/),
    onlineSchema: capture(online, /ONLINE_WORKS_SCHEMA: &str = "([\s\S]*?)";/),
    positionSchema: capture(positions, /SCHEMA: &str = "([\s\S]*?)";/),
    stateWrite: capture(online, /conn.execute\(\s*"(INSERT INTO chapter_read_states\([\s\S]*?)",\s*params!\[/),
    positionWrite: capture(positions, /conn.execute\(\s*"(INSERT INTO chapter_positions[\s\S]*?)",\s*params!\[/),
    anchorWrite: capture(anchors, /conn.execute\(\s*"(INSERT INTO chapter_anchors[\s\S]*?)",\s*params!\[/),
    projection: capture(anchors, /conn.prepare\(\s*"(SELECT s.chapter_key[\s\S]*?)"\)\?/),
    firstPages: capture(read('routes/sources/migrate_apply.rs'), /conn.prepare\(\s*"(SELECT s.chapter_key[\s\S]*?)",/),
    // Existing production anchor schema is used verbatim, including the FK.
    anchorSchema: capture(read('editions.rs'), /(CREATE TABLE IF NOT EXISTS chapter_anchors\s*\([\s\S]*?\);)/),
  };
  const extraStateWrite = capture(extra, /conn.execute\(\s*"(INSERT INTO chapter_read_states\([\s\S]*?)",\s*params!\[/);
  assert.equal(extraStateWrite.replace(/\s+/g,' '), result.stateWrite.replace(/\s+/g,' '), 'state writer SQL differs: review the local adapter');
  assert.match(positions, /Self::write_chapter_state\(&tx, &state\)\?/);
  assert.match(positions, /crate::page_anchors::write\(&tx, &state, None\)\?/);
  assert.match(positions, /write\(&tx, &state, fraction\)\?/);
  return result;
}

export class SqlStore {
  constructor(root, path = ':memory:') {
    this.root = root; this.path = path; this.sql = sources(root);
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA foreign_keys=ON;');
    this.db.exec(this.sql.chapterSchema + this.sql.onlineSchema + this.sql.anchorSchema + this.sql.positionSchema);
  }
  close() { this.db.close(); }
  state(source = 'S', manga = 'M') {
    const key = source.trim() + '::' + manga.trim();
    const work = this.db.prepare('SELECT * FROM online_works WHERE work_key=?').get(key) || null;
    const chapters = Object.create(null);
    for (const row of this.db.prepare(this.sql.projection).all(key)) {
      const { visual_anchor, page_fraction, ...st } = row;
      const state = {...st,work_key:key,completed:!!st.completed,explicitly_unread:!!st.explicitly_unread};
      if (visual_anchor != null) state.visual_anchor = visual_anchor;
      if (page_fraction != null) state.page_fraction = page_fraction;
      chapters[row.chapter_key] = state;
    }
    return { work_key:key, work, chapters };
  }
  save(input) {
    const source = input.source_id.trim(), manga = input.manga_key.trim(), chapter = input.chapter_key.trim();
    assert(source && manga && chapter);
    const fraction = input.page_fraction ?? 0; assert(Number.isFinite(fraction));
    const work = source+'::'+manga;
    const existing = this.db.prepare('SELECT source_id,manga_key FROM online_works WHERE work_key=?').get(work);
    assert(!existing || (existing.source_id === source && existing.manga_key === manga), 'mismatched progress identity');
    const previous = this.db.prepare('SELECT * FROM chapter_read_states WHERE work_key=? AND chapter_key=?').get(work,chapter);
    const count = input.page_count || previous?.page_count || 0;
    const unread = !!input.explicitly_unread;
    const page = unread ? 0 : count > 0 ? Math.min(input.page, count-1) : input.page;
    const f = unread || page !== input.page ? 0 : Math.max(0,Math.min(1,fraction));
    const complete = !unread && Boolean((input.completed ?? (count > 0 && page+1 >= count)) ||
      (previous?.completed && !previous.explicitly_unread));
    const time = Date.now();
    this.db.exec('BEGIN');
    try {
      this.db.prepare(this.sql.stateWrite).run(work,chapter,page,count,+complete,+unread,time);
      this.db.prepare(`INSERT INTO online_works(work_key,source_id,manga_key,title,last_chapter_key,last_page,
        last_page_count,last_page_fraction,last_read_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(work_key) DO UPDATE SET last_chapter_key=excluded.last_chapter_key,last_page=excluded.last_page,
        last_page_count=excluded.last_page_count,last_page_fraction=excluded.last_page_fraction,
        last_read_at=excluded.last_read_at,updated_at=excluded.updated_at`).run(work,source,manga,input.title || manga,chapter,page,count,f,time,time);
      const anchor = page === input.page && !unread ? input.visual_anchor : null;
      assert(!anchor || (anchor.length <= 4096 && !anchor.includes('://') && !anchor.includes('data:')));
      if (anchor) this.db.prepare(this.sql.anchorWrite).run(work,chapter,page,count,anchor);
      else this.db.prepare('DELETE FROM chapter_anchors WHERE work_key=? AND chapter_key=?').run(work,chapter);
      this.db.prepare(this.sql.positionWrite).run(work,chapter,page,count,time,f);
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    return this.state(source,manga);
  }
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { WesalStore } from './worker.js';

// Local adapter for exercising the Worker router with SQLite.
function localSql(db) {
  return { exec(sql, ...args) {
    const values = args.map(v => v instanceof ArrayBuffer ? new Uint8Array(v) : v);
    if (sql.includes(';')) {
      db.exec(sql);
      return { rowsWritten: 0, toArray: () => [] };
    }
    const rows = db.prepare(sql).all(...values);
    const changes = db.prepare('SELECT changes() AS n').get().n;
    return { rowsWritten: changes, toArray: () => rows };
  } };
}

test('Worker messaging, event stream and chunked media', async () => {
  const db = new DatabaseSync(':memory:');
  const store = new WesalStore({ storage: { sql: localSql(db) } });
  const request = async (path, method='GET', data) => {
    const res = await store.fetch(new Request('https://local.test' + path, {
      method, ...(data === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) })
    }));
    const result = await res.json();
    assert.ok(res.ok, JSON.stringify(result));
    return result;
  };
  try {
    const a = await request('/api/profiles','POST',{ name:'أحمد' });
    const b = await request('/api/profiles','POST',{ name:'نورة' });
    const { id } = await request('/api/contact','POST',{ owner:a.number, peer:b.number });
    const events = await store.fetch(new Request('https://local.test/events'));
    const reader = events.body.getReader();
    await reader.read();
    const m = await request('/api/messages','POST',{ conversation:id, sender:a.number, kind:'text', body:'مرحباً' });
    const change = new TextDecoder().decode((await reader.read()).value);
    assert.match(change, /event: change/);
    assert.match(change, /"action":"new"/);
    await reader.cancel();
    const list = await request('/api/messages?owner=' + b.number + '&conversation=' + id);
    assert.equal(list.messages[0].body, 'مرحباً');
    await request('/api/message-action','POST',{ action:'edit', message:m.id, body:'أهلاً' });
    assert.equal((await request('/api/messages?owner=' + b.number + '&conversation=' + id)).messages[0].body, 'أهلاً');
    const bytes = new Uint8Array(1100000).fill(37);
    const upload = await store.fetch(new Request('https://local.test/api/media?name=video.mp4', {
      method:'POST', headers:{'Content-Type':'video/mp4'}, body:bytes
    }));
    const media = await upload.json();
    assert.equal((await request('/api/media-info?id=' + media.id)).size, bytes.length);
    const download = await store.fetch(new Request('https://local.test/media/' + media.id));
    assert.deepEqual(new Uint8Array(await download.arrayBuffer()), bytes);
    assert.ok((await request('/api/stickers?owner=' + a.number)).stickers.length >= 6);
  } finally { db.close(); }
});

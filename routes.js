const defaults = { notifications: true, previews: true, sounds: false, stickerSounds: false };
const stickerCatalog = [
  ['wave', 'مرحباً', 'ترحيب'], ['heart', 'محبة', 'مشاعر'],
  ['laugh', 'ضحك', 'مشاعر'], ['spark', 'رائع', 'تفاعل'],
  ['thumb', 'أحسنت', 'تفاعل'], ['coffee', 'قهوة', 'يوميات']
];


export const schema = "CREATE TABLE IF NOT EXISTS users (\n      number TEXT PRIMARY KEY, name TEXT NOT NULL, bio TEXT NOT NULL DEFAULT '',\n      avatar TEXT, settings TEXT NOT NULL, created INTEGER NOT NULL\n    );\n    CREATE TABLE IF NOT EXISTS counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL);\n    INSERT OR IGNORE INTO counters(name,value) VALUES('user',35999999);\n    CREATE TABLE IF NOT EXISTS conversations (\n      id INTEGER PRIMARY KEY AUTOINCREMENT, first TEXT NOT NULL, second TEXT NOT NULL,\n      UNIQUE(first, second)\n    );\n    CREATE TABLE IF NOT EXISTS contacts (\n      owner TEXT NOT NULL, peer TEXT NOT NULL, conversation INTEGER NOT NULL,\n      alias TEXT NOT NULL DEFAULT '', pinned INTEGER NOT NULL DEFAULT 0,\n      archived INTEGER NOT NULL DEFAULT 0, muted INTEGER NOT NULL DEFAULT 0,\n      last_read INTEGER NOT NULL DEFAULT 0, last_delivered INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(owner, peer)\n    );\n    CREATE TABLE IF NOT EXISTS messages (\n      id INTEGER PRIMARY KEY AUTOINCREMENT, conversation INTEGER NOT NULL,\n      sender TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',\n      media TEXT, sticker TEXT, reply INTEGER, forwarded INTEGER NOT NULL DEFAULT 0,\n      created INTEGER NOT NULL, edited INTEGER, deleted INTEGER NOT NULL DEFAULT 0\n    );\n    CREATE INDEX IF NOT EXISTS messages_conversation ON messages(conversation, id);\n    CREATE TABLE IF NOT EXISTS hidden_messages (\n      owner TEXT NOT NULL, message INTEGER NOT NULL, PRIMARY KEY(owner, message)\n    );\n    CREATE TABLE IF NOT EXISTS reactions (\n      owner TEXT NOT NULL, message INTEGER NOT NULL, emoji TEXT NOT NULL,\n      PRIMARY KEY(owner, message)\n    );\n    CREATE TABLE IF NOT EXISTS media (\n      id TEXT PRIMARY KEY, name TEXT NOT NULL, mime TEXT NOT NULL, bytes BLOB NOT NULL\n    );\n    CREATE TABLE IF NOT EXISTS stickers (\n      id TEXT PRIMARY KEY, name TEXT NOT NULL, category TEXT NOT NULL, media TEXT\n    );\n    CREATE TABLE IF NOT EXISTS favorites (\n      owner TEXT NOT NULL, sticker TEXT NOT NULL, PRIMARY KEY(owner, sticker)\n    );\nCREATE TABLE IF NOT EXISTS media_chunks (media_id TEXT NOT NULL, part INTEGER NOT NULL, chunk BLOB NOT NULL, PRIMARY KEY(media_id,part));";

function combine(chunks, length = chunks.reduce((n,c) => n+c.length,0)) {
  const out = new Uint8Array(length); let offset=0;
  for (const chunk of chunks) { out.set(chunk,offset); offset+=chunk.length; }
  return out;
}
const randomUUID = () => crypto.randomUUID();
export function createRouter(sql, streams) {
  const normalize = row => row && Object.fromEntries(Object.entries(row).map(([k,v]) => [k,v instanceof ArrayBuffer ? new Uint8Array(v) : v]));
  const bind = a => a.map(v => v instanceof Uint8Array ? v.buffer.slice(v.byteOffset,v.byteOffset+v.byteLength) : v);
  const all = (q,...a) => sql.exec(q,...bind(a)).toArray().map(normalize);
  const one = (q,...a) => all(q,...a)[0];
  const run = (q,...a) => { const c=sql.exec(q,...bind(a)); c.toArray(); return { changes:c.rowsWritten, lastInsertRowid:one('SELECT last_insert_rowid() AS id').id }; };
  for (const [id,name,category] of stickerCatalog)
    run('INSERT OR IGNORE INTO stickers(id,name,category) VALUES(?,?,?)',id,name,category);
  const announce = (details = {}) => { for (const stream of streams) stream.write(`event: change\ndata: ${JSON.stringify(details)}\n\n`); };
  const user = number => one('SELECT * FROM users WHERE number=?', number);
  const fail = (message, status = 400) => Object.assign(new Error(message), { status });
  const json = (res, value, status = 200) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(value));
  };
  const read = async req => {
    const chunks = []; let length = 0;
    for await (const chunk of req) {
      length += chunk.length;
      if (length > 50 * 1024 * 1024) throw fail('الملف أكبر من 50 ميغابايت', 413);
      chunks.push(chunk);
    }
    return combine(chunks, length);
  };
  const body = async req => JSON.parse(new TextDecoder().decode(await read(req)) || '{}');
  const presentMessage = m => {
    if (!m) return null;
    const reactions = all('SELECT emoji, COUNT(*) AS count FROM reactions WHERE message=? GROUP BY emoji', m.id);
    const reply = m.reply ? one('SELECT id,sender,kind,body,deleted FROM messages WHERE id=?', m.reply) : null;
    return { ...m, body: m.deleted ? '' : m.body, media: m.deleted ? null : m.media,
      sticker: m.deleted ? null : m.sticker, reactions, reply };
  };
  function ensureConversation(owner, peer) {
    if (!user(owner) || !user(peer) || owner === peer) throw fail('لم يتم العثور على الشخص');
    const [first, second] = [owner, peer].sort();
    run('INSERT OR IGNORE INTO conversations(first,second) VALUES(?,?)', first, second);
    const id = one('SELECT id FROM conversations WHERE first=? AND second=?', first, second).id;
    run('INSERT OR IGNORE INTO contacts(owner,peer,conversation) VALUES(?,?,?)', owner, peer, id);
    run('INSERT OR IGNORE INTO contacts(owner,peer,conversation) VALUES(?,?,?)', peer, owner, id);
    return id;
  }

  return async (req,res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const path = url.pathname, method = req.method, q = url.searchParams;
      if (path === '/api/typing' && method === 'POST') {
        const d = await body(req);
        for (const stream of streams) stream.write(`event: typing\ndata: ${JSON.stringify({ conversation: d.conversation, sender: d.sender })}\n\n`);
        return json(res, { ok: true });
      }
      if (path.startsWith('/media/') && method === 'GET') {
        const media = one('SELECT * FROM media WHERE id=?', path.slice(7));
        if (!media) throw fail('الملف غير موجود', 404);
        res.writeHead(200, { 'Content-Type': media.mime, 'Content-Length': one('SELECT COALESCE(SUM(length(chunk)),0) AS size FROM media_chunks WHERE media_id=?', media.id).size,
          'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(media.name)}` });
        return res.end(combine(all('SELECT chunk FROM media_chunks WHERE media_id=? ORDER BY part', media.id).map(x => x.chunk)));
      }
      if (path === '/api/profiles' && method === 'GET')
        return json(res, all('SELECT number,name,avatar FROM users ORDER BY created DESC'));
      if (path === '/api/profiles' && method === 'POST') {
        const data = await body(req), name = String(data.name || '').trim().slice(0, 60);
        if (!name) throw fail('أدخل اسماً');
        const number = String(one("UPDATE counters SET value=value+1 WHERE name='user' RETURNING value").value);
        if (number.length > 8) throw fail('نفدت أرقام وِصال المتاحة');
        run('INSERT INTO users(number,name,settings,created) VALUES(?,?,?,?)', number, name, JSON.stringify(defaults), Date.now());
        announce(); return json(res, user(number), 201);
      }
      if (path === '/api/profile' && method === 'GET') {
        const u = user(q.get('number'));
        if (!u) throw fail('الحساب المحلي غير موجود', 404);
        return json(res, u);
      }
      if (path === '/api/profile' && method === 'PATCH') {
        const d = await body(req), u = user(d.number);
        if (!u) throw fail('الحساب المحلي غير موجود', 404);
        const name = String(d.name ?? u.name).trim().slice(0, 60);
        if (!name) throw fail('أدخل اسماً');
        const settings = { ...JSON.parse(u.settings), ...(d.settings || {}) };
        run('UPDATE users SET name=?,bio=?,avatar=?,settings=? WHERE number=?',
          name, String(d.bio ?? u.bio).slice(0, 240), d.avatar === undefined ? u.avatar : d.avatar,
          JSON.stringify(settings), d.number);
        announce(); return json(res, user(d.number));
      }
      if (path === '/api/profile' && method === 'DELETE') {
        const d = await body(req);
        const ids = all('SELECT id FROM conversations WHERE first=? OR second=?', d.number, d.number).map(x => x.id);
        for (const id of ids) {
          run('DELETE FROM reactions WHERE message IN (SELECT id FROM messages WHERE conversation=?)', id);
          run('DELETE FROM hidden_messages WHERE message IN (SELECT id FROM messages WHERE conversation=?)', id);
          run('DELETE FROM messages WHERE conversation=?', id);
          run('DELETE FROM contacts WHERE conversation=?', id);
          run('DELETE FROM conversations WHERE id=?', id);
        }
        run('DELETE FROM favorites WHERE owner=?', d.number);
        run('DELETE FROM users WHERE number=?', d.number);
        announce(); return json(res, { ok: true });
      }
      if (path === '/api/contact' && method === 'GET') {
        const u = user(q.get('peer'));
        if (!u) throw fail('لم نعثر على هذا الرقم', 404);
        return json(res, { number: u.number, name: u.name, avatar: u.avatar, bio: u.bio });
      }
      if (path === '/api/contact' && method === 'POST') {
        const d = await body(req);
        const id = ensureConversation(d.owner, d.peer);
        announce(); return json(res, { id });
      }
      if (path === '/api/contact' && method === 'PATCH') {
        const d = await body(req);
        const c = one('SELECT * FROM contacts WHERE owner=? AND peer=?', d.owner, d.peer);
        if (!c) throw fail('المحادثة غير موجودة', 404);
        run('UPDATE contacts SET alias=?,pinned=?,archived=?,muted=? WHERE owner=? AND peer=?',
          String(d.alias ?? c.alias).slice(0, 60), Number(d.pinned ?? c.pinned),
          Number(d.archived ?? c.archived), Number(d.muted ?? c.muted), d.owner, d.peer);
        announce(); return json(res, { ok: true });
      }
      if (path === '/api/conversations' && method === 'GET') {
        const owner = q.get('owner');
        const rows = all(`SELECT c.*, u.name, u.avatar, u.bio FROM contacts c
          JOIN users u ON u.number=c.peer WHERE c.owner=?`, owner);
        return json(res, rows.map(c => {
          const last = one(`SELECT m.* FROM messages m WHERE conversation=? AND NOT EXISTS
            (SELECT 1 FROM hidden_messages h WHERE h.owner=? AND h.message=m.id) ORDER BY id DESC LIMIT 1`, c.conversation, owner);
          const unread = one(`SELECT COUNT(*) AS n FROM messages m WHERE conversation=? AND sender<>? AND id>?
            AND deleted=0 AND NOT EXISTS (SELECT 1 FROM hidden_messages h WHERE h.owner=? AND h.message=m.id)`,
            c.conversation, owner, c.last_read, owner).n;
          const peerState = one('SELECT last_read,last_delivered FROM contacts WHERE owner=? AND peer=?', c.peer, owner);
          return { ...c, last: presentMessage(last), unread, peerRead: peerState?.last_read || 0, peerDelivered: peerState?.last_delivered || 0 };
        }));
      }
      if (path === '/api/delivered' && method === 'POST') {
        const d = await body(req);
        const result = run(`UPDATE contacts SET last_delivered=(SELECT COALESCE(MAX(id),0) FROM messages
          WHERE conversation=contacts.conversation AND sender<>contacts.owner)
          WHERE owner=? AND last_delivered<(SELECT COALESCE(MAX(id),0) FROM messages
          WHERE conversation=contacts.conversation AND sender<>contacts.owner)`, d.owner);
        if (result.changes) announce();
        return json(res, { ok: true });
      }
      if (path === '/api/messages' && method === 'GET') {
        const owner = q.get('owner'), id = Number(q.get('conversation'));
        const before = Number(q.get('before') || Number.MAX_SAFE_INTEGER);
        const after = Number(q.get('after') || 0), single = Number(q.get('id') || 0);
        const search = q.get('search') || '';
        const rows = all(`SELECT m.* FROM messages m WHERE conversation=? AND id<? AND
          id>? AND (?=0 OR id=?) AND
          NOT EXISTS (SELECT 1 FROM hidden_messages h WHERE h.owner=? AND h.message=m.id)
          AND (?='' OR (deleted=0 AND body LIKE '%' || ? || '%'))
          ORDER BY id ${after ? 'ASC' : 'DESC'} LIMIT 51`, id, before, after, single, single, owner, search, search);
        const page = rows.slice(0, 50);
        if (!after) page.reverse();
        return json(res, { messages: page.map(presentMessage), more: rows.length > 50 });
      }
      if (path === '/api/messages' && method === 'POST') {
        const d = await body(req);
        if (!one('SELECT id FROM conversations WHERE id=?', d.conversation)) throw fail('المحادثة غير موجودة');
        const kind = ['text','media','sticker'].includes(d.kind) ? d.kind : 'text';
        const content = String(d.body || '').trim().slice(0, 12000);
        if (kind === 'text' && !content) throw fail('الرسالة فارغة');
        const result = run(`INSERT INTO messages(conversation,sender,kind,body,media,sticker,reply,forwarded,created)
          VALUES(?,?,?,?,?,?,?,?,?)`, d.conversation, d.sender, kind, content,
          d.media || null, d.sticker || null, d.reply || null, Number(!!d.forwarded), Date.now());
        const m = one('SELECT * FROM messages WHERE id=?', result.lastInsertRowid);
        announce({ conversation: d.conversation, message: m.id, action: 'new' }); return json(res, presentMessage(m), 201);
      }
      if (path === '/api/message-action' && method === 'POST') {
        const d = await body(req);
        if (d.action === 'read') {
          const c = one('SELECT last_read FROM contacts WHERE owner=? AND conversation=?', d.owner, d.conversation);
          if (c && d.message > c.last_read) {
            run('UPDATE contacts SET last_read=? WHERE owner=? AND conversation=?', d.message, d.owner, d.conversation);
            announce();
          }
        } else if (d.action === 'hide') {
          run('INSERT OR IGNORE INTO hidden_messages(owner,message) VALUES(?,?)', d.owner, d.message); announce({ message: d.message, action: 'hide', owner: d.owner });
        } else if (d.action === 'delete') {
          run("UPDATE messages SET deleted=1,body='',media=NULL,sticker=NULL WHERE id=?", d.message); announce({ message: d.message, action: 'update' });
        } else if (d.action === 'edit') {
          run('UPDATE messages SET body=?,edited=? WHERE id=?', String(d.body || '').trim().slice(0, 12000), Date.now(), d.message); announce({ message: d.message, action: 'update' });
        } else if (d.action === 'react') {
          const previous = one('SELECT emoji FROM reactions WHERE owner=? AND message=?', d.owner, d.message);
          if (previous?.emoji === d.emoji) run('DELETE FROM reactions WHERE owner=? AND message=?', d.owner, d.message);
          else run('INSERT OR REPLACE INTO reactions(owner,message,emoji) VALUES(?,?,?)', d.owner, d.message, d.emoji);
          announce({ message: d.message, action: 'update' });
        }
        return json(res, { ok: true });
      }
      if (path === '/api/media' && method === 'POST') {
        const bytes = await read(req), id = randomUUID(), name = (q.get('name') || 'file').slice(0, 200);
        const mime = req.headers['content-type'] || 'application/octet-stream';
        run('INSERT INTO media(id,name,mime,bytes) VALUES(?,?,?,?)', id, name, mime, new Uint8Array(0));
        for (let offset=0, part=0; offset<bytes.length; offset+=524288, part++)
          run('INSERT INTO media_chunks(media_id,part,chunk) VALUES(?,?,?)', id, part, bytes.slice(offset,offset+524288));
        return json(res, { id, name, mime, size: bytes.length }, 201);
      }
      if (path === '/api/media-info' && method === 'GET') {
        const m = one('SELECT id,name,mime,(SELECT COALESCE(SUM(length(chunk)),0) FROM media_chunks WHERE media_id=media.id) AS size FROM media WHERE id=?', q.get('id'));
        if (!m) throw fail('الملف غير موجود', 404);
        return json(res, m);
      }
      if (path === '/api/stickers' && method === 'GET') {
        return json(res, { stickers: all('SELECT * FROM stickers'), favorites: all('SELECT sticker FROM favorites WHERE owner=?', q.get('owner')).map(x => x.sticker) });
      }
      if (path === '/api/stickers' && method === 'POST') {
        const d = await body(req), id = randomUUID();
        run('INSERT INTO stickers(id,name,category,media) VALUES(?,?,?,?)', id, String(d.name || 'ملصق').slice(0, 40), String(d.category || 'حزمتي').slice(0, 40), d.media || null);
        announce(); return json(res, { id }, 201);
      }
      if (path === '/api/favorite' && method === 'POST') {
        const d = await body(req);
        if (one('SELECT 1 FROM favorites WHERE owner=? AND sticker=?', d.owner, d.sticker))
          run('DELETE FROM favorites WHERE owner=? AND sticker=?', d.owner, d.sticker);
        else run('INSERT INTO favorites(owner,sticker) VALUES(?,?)', d.owner, d.sticker);
        announce(); return json(res, { ok: true });
      }
      json(res, { error: 'غير موجود' }, 404);
    } catch (e) {
      if (!res.headersSent) json(res, { error: e.status ? e.message : 'تعذر إكمال الطلب' }, e.status || 500);
      else res.end();
    }

  };
}


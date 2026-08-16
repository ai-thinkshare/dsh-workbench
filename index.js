// index.js — Host half of dsh-workbench
//
// A persistent DSH profile plugin. The browser half (lib/client.js) talks to
// this half through one same-origin HTTP route:
//
//   POST /workbench/rpc   body: { method: string, args: object }
//     -> JSON value of the handler (errors ride as { error } with status 200,
//        keeping the client branch simple)
//
// Methods:
//   wb/list-workspaces  -> { workspaces: [{ id, path, title }] }
//   wb/list-sessions    -> { sessions: [{ id, cwd, title, updatedAt }] }
//   wb/list-dir         -> { entries: [{ name, path, dir }] }        (.git skipped)
//   wb/read-file        -> { content, truncated }                    (512KB text cap)
//   wb/file-url         -> { url | null }
//   wb/read-asset       -> { b64, size }                             (<=8MB, for image inlining)
//
// There is deliberately no wb/changed-files method: the sidebar's 变更文件
// (changed-files) pane mirrors the NATIVE deliverables projection client-side
// (see lib/client.js — useSession -> chat.timeline -> per-turn `deliverables`
// Location data, the same source the chat view renders as its "产物" chips).
// A host-side fold over raw session logs cannot replicate the native
// render-intent rules (diff/edit card + successful tool/result), so it would
// both diverge from the native UI and depend on a fragile event shape.

export const name = 'dsh-workbench';
export const inject = ['fs', 'webServer'];

/** Binary-safe base64 (btoa re-encodes through UTF-8 and corrupts bytes >= 0x80). */
function bytesToB64(bytes) {
  const T = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let out = '';
  const n = bytes.length;
  for (let i = 0; i < n; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < n ? bytes[i + 1] : 0;
    const b2 = i + 2 < n ? bytes[i + 2] : 0;
    out += T[b0 >> 2];
    out += T[((b0 & 3) << 4) | (b1 >> 4)];
    out += i + 1 < n ? T[((b1 & 15) << 2) | (b2 >> 6)] : '=';
    out += i + 2 < n ? T[b2 & 63] : '=';
  }
  return out;
}

export function apply(ctx) {
  const handlers = {
    'wb/list-workspaces': async () => {
      const registry = ctx.get('workspaceRegistry');
      const list = (registry && registry.list && registry.list()) || [];
      const out = [];
      for (const w of list) {
        out.push({ id: String(w.id), path: String(w.path || ''), title: String(w.title || w.name || '') });
      }
      return { workspaces: out };
    },

    'wb/list-sessions': async () => {
      const persistence = ctx.get('sessionPersistence');
      if (persistence === undefined) return { error: 'sessionPersistence 服务不可用' };
      const cache = ctx.get('sessionProjectionCache');
      const headers = (await persistence.list()) || [];
      const out = [];
      for (const hd of headers) {
        const id = String((hd && (hd.id != null ? hd.id : hd.sessionId)) || '');
        if (!id) continue;
        let ts = 0;
        if (hd) {
          const cand = hd.updatedAt != null ? hd.updatedAt : (hd.lastActiveAt != null ? hd.lastActiveAt : (hd.modifiedAt != null ? hd.modifiedAt : hd.createdAt));
          ts = Number(cand) || 0;
        }
        let title = '';
        try {
          const block = cache ? cache.cachedSnapshot(hd) : undefined;
          title = String((block && block.values && block.values.title) || '');
        } catch (e) { /* title stays empty */ }
        const headerTitle = (hd && typeof hd.title === 'string' && hd.title) ? hd.title : '';
        out.push({
          id: id,
          cwd: typeof (hd && hd.cwd) === 'string' ? hd.cwd : '',
          title: headerTitle || title,
          updatedAt: ts,
        });
      }
      out.sort((a, b) => b.updatedAt - a.updatedAt);
      return { sessions: out };
    },

    'wb/list-dir': async (args) => {
      const path = String((args && args.path) || '');
      if (!path) return { error: 'missing path' };
      const target = await ctx.fs.resolve(path);
      const entries = (await ctx.fs.listDir(target)) || [];
      const out = [];
      for (const e of entries) {
        const name = String((e && e.name) || '');
        if (!name || name === '.git') continue;
        const dir = Boolean(e && (e.isDirectory || e.dir || e.kind === 'directory' || e.type === 'directory'));
        const childPath = (e && typeof e.path === 'string') ? e.path : (path.replace(/\/*$/, '') + '/' + name);
        out.push({ name: name, path: childPath, dir: dir });
      }
      out.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : (a.dir ? -1 : 1)));
      return { entries: out };
    },

    'wb/read-file': async (args) => {
      const path = String((args && args.path) || '');
      if (!path) return { error: 'missing path' };
      const target = await ctx.fs.resolve(path);
      let content;
      try { content = await ctx.fs.readText(target); } catch (e) { return { error: '读取失败：' + String((e && e.message) || e) }; }
      if (typeof content !== 'string') return { error: '不是文本文件' };
      if (content.indexOf('\u0000') >= 0) return { error: '二进制文件，暂不支持此格式预览' };
      const CAP = 512 * 1024;
      const truncated = content.length > CAP;
      return { content: truncated ? content.slice(0, CAP) : content, truncated: truncated };
    },

    'wb/file-url': async (args) => {
      const path = String((args && args.path) || '');
      try {
        const target = await ctx.fs.resolve(path);
        const url = ctx.fs.fileUrl(target);
        return (typeof url === 'string' && url) ? { url: url } : { url: null };
      } catch (e) { return { url: null }; }
    },

    'wb/read-asset': async (args) => {
      const path = String((args && args.path) || '');
      if (!path) return { error: 'missing path' };
      try {
        const target = await ctx.fs.resolve(path);
        const bytes = await ctx.fs.readBytes(target, undefined, 8 * 1024 * 1024);
        return { b64: bytesToB64(bytes), size: bytes.length };
      } catch (e) {
        return { error: String((e && e.message) || e) };
      }
    },
  };

  const disposeRoute = ctx.webServer.register({
    kind: 'exact',
    path: '/workbench/rpc',
    handler: async (req, res) => {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      const fail = (message) => {
        res.statusCode = 200;
        res.end(JSON.stringify({ error: message }));
      };
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}');
        const handler = handlers[String(body && body.method)];
        if (handler === undefined) return fail('unknown method: ' + String(body && body.method));
        const value = await handler((body && body.args) || {});
        res.statusCode = 200;
        res.end(JSON.stringify(value));
      } catch (err) {
        fail(err && err.message ? err.message : String(err));
      }
    },
  });

  return () => {
    disposeRoute();
  };
}

export default { name, inject, apply };

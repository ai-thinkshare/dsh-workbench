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

// ---------------------------------------------------------------------------
// Path whitelist (security hardening)
//
// The browser half is same-origin with the DSH web app, so any JavaScript that
// manages to run in that origin could POST to /workbench/rpc and read
// arbitrary files through the path-taking methods. The guard restricts
// wb/list-dir / wb/read-file / wb/file-url / wb/read-asset to:
//   1. registered workspace roots (workspaceRegistry.list())
//   2. any session's working directory (session header cwd)
// Roots are re-fetched with a short TTL so workspace add/remove takes effect
// almost immediately. Paths are lexically normalized (folding . and ..)
// before the prefix comparison, which blocks trivial traversal. A symlink
// inside an allowed root can still point outside — creating one already
// requires local write access (same trust level); see README. Setting
// DSH_WORKBENCH_UNRESTRICTED=1 in the dsh environment restores unrestricted
// reads (e.g. to preview deliverables that live outside every root).
// ---------------------------------------------------------------------------

/** Lexically normalize a path: fold `.` and `..`, collapse slashes, drop trailing slash. */
export function normPathLexical(p) {
  const raw = String(p == null ? '' : p);
  const absolute = raw.charCodeAt(0) === 47; // '/'
  const out = [];
  for (const seg of raw.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (out.length && out[out.length - 1] !== '..') { out.pop(); continue; }
      if (absolute) continue; // /.. stays /
      out.push('..');
      continue;
    }
    out.push(seg);
  }
  let joined = out.join('/');
  if (absolute) joined = '/' + joined;
  return joined === '' ? (absolute ? '/' : '.') : joined;
}

/** True when `path` (after normalization) equals or lies under one of `roots`. */
export function pathUnderRoots(path, roots) {
  const p = normPathLexical(path);
  for (const root of roots) {
    const r = normPathLexical(root);
    if (r === '/') return true;
    if (p === r || p.slice(0, r.length + 1) === r + '/') return true;
  }
  return false;
}

export function apply(ctx) {
  // Path whitelist state: allowed roots = workspace paths + session cwds,
  // refreshed lazily with a short TTL (see the block comment above).
  const unrestricted = Boolean(process && process.env && process.env.DSH_WORKBENCH_UNRESTRICTED === '1');
  let rootsCache = { at: 0, roots: [] };
  const ROOTS_TTL = 3000;
  async function allowedRoots() {
    const now = Date.now();
    if (now - rootsCache.at < ROOTS_TTL) return rootsCache.roots;
    const roots = new Set();
    try {
      const registry = ctx.get('workspaceRegistry');
      for (const w of (registry && registry.list && registry.list()) || []) {
        if (w && w.path) roots.add(normPathLexical(String(w.path)));
      }
    } catch (e) { /* registry is optional */ }
    try {
      const persistence = ctx.get('sessionPersistence');
      const headers = (persistence && persistence.list && await persistence.list()) || [];
      for (const hd of headers) {
        if (hd && typeof hd.cwd === 'string' && hd.cwd) roots.add(normPathLexical(hd.cwd));
      }
    } catch (e) { /* persistence is optional */ }
    rootsCache = { at: now, roots: Array.from(roots) };
    return rootsCache.roots;
  }
  async function guardPath(path) {
    if (unrestricted) return null;
    const roots = await allowedRoots();
    if (!roots.length) return '\u8def\u5f84\u8bbf\u95ee\u88ab\u62d2\u7edd\uff1a\u5c1a\u672a\u6ce8\u518c\u4efb\u4f55\u5de5\u4f5c\u533a\u6216\u4f1a\u8bdd\u76ee\u5f55';
    if (!pathUnderRoots(path, roots)) {
      return '\u8def\u5f84\u4e0d\u5728\u4efb\u4f55\u5df2\u6ce8\u518c\u5de5\u4f5c\u533a\u6216\u4f1a\u8bdd\u76ee\u5f55\u5185\uff0c\u5df2\u62d2\u7edd\uff1a' + String(path)
        + '\uff08\u5982\u786e\u9700\u8bfb\u53d6\u767d\u540d\u5355\u5916\u8def\u5f84\uff0c\u53ef\u5728 dsh \u73af\u5883\u8bbe\u7f6e DSH_WORKBENCH_UNRESTRICTED=1\uff09';
    }
    return null;
  }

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
      const denied = await guardPath(path);
      if (denied) return { error: denied };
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
      const denied = await guardPath(path);
      if (denied) return { error: denied };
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
      const denied = await guardPath(path);
      if (denied) return { url: null };
      try {
        const target = await ctx.fs.resolve(path);
        const url = ctx.fs.fileUrl(target);
        return (typeof url === 'string' && url) ? { url: url } : { url: null };
      } catch (e) { return { url: null }; }
    },

    'wb/read-asset': async (args) => {
      const path = String((args && args.path) || '');
      if (!path) return { error: 'missing path' };
      const denied = await guardPath(path);
      if (denied) return { error: denied };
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

// Unit tests for the RPC path whitelist helpers (index.js).
// Run: npm test  (or: node test/path-guard.test.mjs)
import assert from 'node:assert/strict';
import { normPathLexical, pathUnderRoots } from '../index.js';

// --- normPathLexical: traversal folding -------------------------------------
assert.equal(normPathLexical('/a/b/../c'), '/a/c');
assert.equal(normPathLexical('/a/./b/'), '/a/b');
assert.equal(normPathLexical('/a//b///c'), '/a/b/c');
assert.equal(normPathLexical('/../../etc/passwd'), '/etc/passwd'); // leading .. clamps at /
assert.equal(normPathLexical('a/../../x'), '../x');               // relative keeps escape
assert.equal(normPathLexical('/'), '/');
assert.equal(normPathLexical(''), '.');
assert.equal(normPathLexical('/ws/'), '/ws');                     // trailing slash dropped

// --- pathUnderRoots: containment --------------------------------------------
assert.equal(pathUnderRoots('/ws', ['/ws']), true);               // root itself
assert.equal(pathUnderRoots('/ws/file.txt', ['/ws']), true);
assert.equal(pathUnderRoots('/ws/sub/deep/f.txt', ['/ws']), true);
assert.equal(pathUnderRoots('/wsx/file', ['/ws']), false);        // sibling prefix, NOT under
assert.equal(pathUnderRoots('/etc/passwd', ['/ws']), false);
assert.equal(pathUnderRoots('/ws/../etc/passwd', ['/ws']), false); // traversal escapes
assert.equal(pathUnderRoots('/anything/at/all', ['/']), true);     // root '/' allows all
assert.equal(pathUnderRoots('/ws2/f', ['/ws', '/ws2']), true);     // multi-root
assert.equal(pathUnderRoots('/ws/../ws2/f', ['/ws', '/ws2']), true); // normalizes INTO a root
assert.equal(pathUnderRoots('/etc/passwd', []), false);            // empty whitelist denies

console.log('path-guard: all assertions passed');

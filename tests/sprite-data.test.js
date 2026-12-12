const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

// A database of its own, never the real one
const testDbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hisui-sprite-data-test-'));
process.env.AUTH_DB_PATH = path.join(testDbDir, 'auth.db');

const express = require('express');
const cookieParser = require('cookie-parser');
const { db, createGuestAccount, createSession } = require('../server/database');
const authRoutes = require('../server/auth-routes');
const { validateSpriteData, isGameId } = require('../server/sprite-data-validator');

const frameSet = (overrides = {}) => ({
	id: 'set1',
	name: 'Sit',
	sheet: '【fc】主人公_a004',
	frames: [{ col: 0, row: 0 }, { col: 1, row: 0 }, { col: 11, row: 7 }],
	...overrides
});

const override = (overrides = {}) => ({
	id: 'rule1',
	enabled: true,
	fromSheet: '主人公_001',
	fromIndex: -1,
	toSheet: '【fc】主人公_a004',
	toIndex: -1,
	...overrides
});

test('validator: good frame sets and overrides are kept as they are', () => {
	const sets = validateSpriteData('frame-sets', [frameSet(), frameSet({ id: 'set2', name: '' })]);
	assert.equal(sets.ok, true);
	assert.deepEqual(sets.items[0], frameSet());
	assert.equal(sets.items[1].name, '');

	const rules = validateSpriteData('sprite-overrides', [override(), override({ id: 'rule2', enabled: false, fromIndex: 3, toIndex: 0 })]);
	assert.equal(rules.ok, true);
	assert.equal(rules.items[1].enabled, false);
	assert.equal(validateSpriteData('frame-sets', []).ok, true);
	assert.equal(validateSpriteData('sprite-overrides', []).ok, true);
});

test('validator: unknown fields are dropped', () => {
	const result = validateSpriteData('sprite-overrides', [{ ...override(), evil: '<script>', nested: { a: 1 } }]);
	assert.equal(result.ok, true);
	assert.deepEqual(Object.keys(result.items[0]).sort(), ['enabled', 'fromIndex', 'fromSheet', 'id', 'toIndex', 'toSheet']);
});

test('validator: anything unusable is refused as a whole', () => {
	const bad = (kind, items) => assert.equal(validateSpriteData(kind, items).ok, false, JSON.stringify(items).slice(0, 80));

	bad('nope', []);
	bad('frame-sets', 'not a list');
	bad('frame-sets', { 0: frameSet() });
	bad('frame-sets', [null]);
	bad('frame-sets', [frameSet({ id: '' })]);
	bad('frame-sets', [frameSet({ id: 'x'.repeat(41) })]);
	bad('frame-sets', [frameSet({ sheet: '' })]);
	bad('frame-sets', [frameSet({ sheet: 'x'.repeat(64) })]);
	bad('frame-sets', [frameSet({ sheet: 'a\nb' })]);
	bad('frame-sets', [frameSet({ name: 'x'.repeat(41) })]);
	bad('frame-sets', [frameSet({ name: 5 })]);
	bad('frame-sets', [frameSet({ frames: [] })]);
	bad('frame-sets', [frameSet({ frames: new Array(17).fill({ col: 0, row: 0 }) })]);
	bad('frame-sets', [frameSet({ frames: [{ col: 12, row: 0 }] })]);
	bad('frame-sets', [frameSet({ frames: [{ col: 0, row: 8 }] })]);
	bad('frame-sets', [frameSet({ frames: [{ col: -1, row: 0 }] })]);
	bad('frame-sets', [frameSet({ frames: [{ col: 0.5, row: 0 }] })]);
	bad('frame-sets', [frameSet(), frameSet()]); // one id twice
	bad('frame-sets', Array.from({ length: 65 }, (_, i) => frameSet({ id: `s${i}` })));

	bad('sprite-overrides', [override({ fromSheet: '' })]);
	bad('sprite-overrides', [override({ toSheet: 'x'.repeat(64) })]);
	bad('sprite-overrides', [override({ fromIndex: 8 })]);
	bad('sprite-overrides', [override({ toIndex: -2 })]);
	bad('sprite-overrides', [override({ fromIndex: '1' })]);
	bad('sprite-overrides', [override(), override()]);
	bad('sprite-overrides', Array.from({ length: 101 }, (_, i) => override({ id: `r${i}` })));
});

test('validator: game ids', () => {
	for (const good of ['yumenikki', '2kki', 'my_game-1.0']) assert.equal(isGameId(good), true, good);
	for (const bad of ['', 'a b', '../etc', 'x'.repeat(65), 5, null, undefined]) assert.equal(isGameId(bad), false, String(bad));
});

async function withServer(run) {
	const app = express();
	app.use(cookieParser());
	app.use(express.json());
	app.use('/api', authRoutes);
	const server = http.createServer(app);
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	const base = `http://127.0.0.1:${server.address().port}/api`;
	try {
		await run(base);
	} finally {
		await new Promise((resolve) => server.close(resolve));
	}
}

function newPlayer() {
	const { accountId } = createGuestAccount();
	const { token } = createSession(accountId);
	return { accountId, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } };
}

test('routes: saved sprite tools come back, per account, game and kind', async () => {
	const alice = newPlayer();
	const bob = newPlayer();
	await withServer(async (base) => {
		const put = (player, body) => fetch(`${base}/sprite-data`, { method: 'PUT', headers: player.headers, body: JSON.stringify(body) });
		const get = async (player, gameId) => (await fetch(`${base}/sprite-data?gameId=${gameId}`, { headers: player.headers })).json();

		// nothing saved yet
		assert.deepEqual(await get(alice, 'yumenikki'), {});

		const first = await put(alice, { gameId: 'yumenikki', kind: 'frame-sets', items: [frameSet()] });
		assert.equal(first.status, 200);
		const { updatedAt: firstVersion } = await first.json();
		assert.equal(typeof firstVersion, 'number');
		await put(alice, { gameId: 'yumenikki', kind: 'sprite-overrides', items: [override()] });

		const saved = await get(alice, 'yumenikki');
		assert.deepEqual(saved['frame-sets'].items, [frameSet()]);
		assert.equal(saved['frame-sets'].updatedAt, firstVersion);
		assert.deepEqual(saved['sprite-overrides'].items, [override()]);

		// another game and another account see nothing of it
		assert.deepEqual(await get(alice, '2kki'), {});
		assert.deepEqual(await get(bob, 'yumenikki'), {});

		// saving again replaces the list and gives a newer version
		const second = await put(alice, { gameId: 'yumenikki', kind: 'frame-sets', items: [] });
		const { updatedAt: secondVersion } = await second.json();
		assert.ok(secondVersion > firstVersion);
		assert.deepEqual((await get(alice, 'yumenikki'))['frame-sets'].items, []);
	});
});

test('routes: a device that worked from an old list cannot write over a newer one', async () => {
	const alice = newPlayer();
	await withServer(async (base) => {
		const put = (body) => fetch(`${base}/sprite-data`, { method: 'PUT', headers: alice.headers, body: JSON.stringify(body) });
		const stored = async () => (await (await fetch(`${base}/sprite-data?gameId=yumenikki`, { headers: alice.headers })).json())['frame-sets'];
		const setA = frameSet({ id: 'a', name: 'A' });
		const setB = frameSet({ id: 'b', name: 'B', sheet: 'other' });

		// 0: nothing was saved when this device last looked
		const first = await put({ gameId: 'yumenikki', kind: 'frame-sets', items: [setA], baseVersion: 0 });
		assert.equal(first.status, 200);
		const { updatedAt: v1 } = await first.json();

		// the same device saves again from the version it got
		const second = await put({ gameId: 'yumenikki', kind: 'frame-sets', items: [setA, setB], baseVersion: v1 });
		assert.equal(second.status, 200);
		const { updatedAt: v2 } = await second.json();
		assert.ok(v2 > v1);

		// a device that still works from v1 is told what is stored, and writes nothing
		const stale = await put({ gameId: 'yumenikki', kind: 'frame-sets', items: [frameSet({ id: 'c', name: 'C', sheet: 'third' })], baseVersion: v1 });
		assert.equal(stale.status, 409);
		const conflict = await stale.json();
		assert.equal(conflict.updatedAt, v2);
		assert.deepEqual(conflict.items, [setA, setB]);
		assert.deepEqual((await stored()).items, [setA, setB]);
		assert.equal((await stored()).updatedAt, v2);

		// it thought there was a list but there is none (another kind, never saved)
		const none = await put({ gameId: 'yumenikki', kind: 'sprite-overrides', items: [override()], baseVersion: 12345 });
		assert.equal(none.status, 409);
		assert.deepEqual(await none.json(), { error: 'Changed on another device', items: [], updatedAt: 0 });

		// without a base version the list is simply replaced (older pages)
		const plain = await put({ gameId: 'yumenikki', kind: 'frame-sets', items: [setB] });
		assert.equal(plain.status, 200);
		assert.deepEqual((await stored()).items, [setB]);

		// the base version has to be a whole number
		for (const bad of ['1', -1, 1.5, null, {}]) {
			assert.equal((await put({ gameId: 'yumenikki', kind: 'frame-sets', items: [], baseVersion: bad })).status, 400, JSON.stringify(bad));
		}
	});
});

test('routes: needs a signed in player and checks what it is given', async () => {
	const alice = newPlayer();
	await withServer(async (base) => {
		const noAuth = await fetch(`${base}/sprite-data?gameId=yumenikki`);
		assert.equal(noAuth.status, 401);
		const noAuthPut = await fetch(`${base}/sprite-data`, {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ gameId: 'yumenikki', kind: 'frame-sets', items: [] })
		});
		assert.equal(noAuthPut.status, 401);

		const put = (body) => fetch(`${base}/sprite-data`, { method: 'PUT', headers: alice.headers, body: JSON.stringify(body) });
		assert.equal((await fetch(`${base}/sprite-data`, { headers: alice.headers })).status, 400);
		assert.equal((await fetch(`${base}/sprite-data?gameId=../x`, { headers: alice.headers })).status, 400);
		assert.equal((await put({ kind: 'frame-sets', items: [] })).status, 400);
		assert.equal((await put({ gameId: 'yumenikki', kind: 'passwords', items: [] })).status, 400);
		assert.equal((await put({ gameId: 'yumenikki', kind: 'frame-sets', items: [{ id: 'x' }] })).status, 400);
		assert.equal((await put({ gameId: 'yumenikki', kind: 'frame-sets' })).status, 400);
		assert.equal((await fetch(`${base}/sprite-data`, { method: 'PUT', headers: alice.headers, body: 'not json' })).status, 400);

		// the failed attempts saved nothing
		const rows = db.prepare('SELECT COUNT(*) AS n FROM sprite_tool_data WHERE account_id = ?').get(alice.accountId.toString());
		assert.equal(rows.n, 0);
	});
});

test('database: saved sprite tools go away with the account', () => {
	const carol = newPlayer();
	const id = carol.accountId.toString();
	db.prepare('INSERT INTO sprite_tool_data (account_id, game_id, kind, items, updated_at) VALUES (?, ?, ?, ?, ?)')
		.run(id, 'yumenikki', 'frame-sets', '[]', 1);
	assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sprite_tool_data WHERE account_id = ?').get(id).n, 1);

	db.prepare('DELETE FROM sessions WHERE account_id = ?').run(id);
	db.prepare('DELETE FROM accounts WHERE id = ?').run(id);
	assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sprite_tool_data WHERE account_id = ?').get(id).n, 0);
});

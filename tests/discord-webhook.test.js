'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { DiscordWebhook, decodeChatPayload, formatGlobalChatMessage } = require('../server/discord-webhook');

function chatPayload(nametag, message) {
	const buffer = Buffer.alloc(32 + 512);
	buffer.fill(0);
	buffer.write(nametag, 0, 32, 'utf8');
	buffer.write(message, 32, 512, 'utf8');
	return buffer;
}

// Captures the webhook posts and lets the test decide the responses
function mockFetch(responses) {
	const posts = [];
	globalThis.fetch = async (url, options) => {
		posts.push({ url, body: JSON.parse(options.body) });
		const response = responses.shift() || { status: 204 };
		return {
			ok: response.status >= 200 && response.status < 300,
			status: response.status,
			headers: { get: () => response.retryAfterHeader ?? null },
			json: async () => {
				if (response.body === undefined) throw new Error('no body');
				return response.body;
			}
		};
	};
	return posts;
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test('decodeChatPayload splits nametag and message at the NUL bytes', () => {
	const decoded = decodeChatPayload(chatPayload('Alice', 'hello world'));
	assert.strictEqual(decoded.nametag, 'Alice');
	assert.strictEqual(decoded.message, 'hello world');
});

test('decodeChatPayload handles unterminated and oversized payloads', () => {
	const filled = Buffer.alloc(32 + 512, 0x41);
	const decoded = decodeChatPayload(filled);
	assert.strictEqual(decoded.nametag, 'A'.repeat(32));
	assert.strictEqual(decoded.message, 'A'.repeat(512));

	assert.deepStrictEqual(decodeChatPayload(null), { nametag: '', message: '' });
});

test('formatGlobalChatMessage prefixes game and author, capped at 2000 characters', () => {
	assert.strictEqual(formatGlobalChatMessage('Yume', 'Alice', 'hi'), '**Yume** Alice: hi');
	const long = formatGlobalChatMessage('Yume', 'Alice', 'x'.repeat(3000));
	assert.strictEqual(long.length, 2000);
});

test('posts a regular text message for a global chat message', async () => {
	const posts = mockFetch([]);
	const webhook = new DiscordWebhook('https://discord.example/webhook/123');
	webhook.sendGlobalChatMessage('Yume', 'fallback', chatPayload('Alice', 'hello'));
	await flush();

	assert.strictEqual(posts.length, 1);
	assert.strictEqual(posts[0].url, 'https://discord.example/webhook/123');
	assert.deepStrictEqual(posts[0].body, { content: '**Yume** Alice: hello' });
});

test('an empty or unset URL disables the webhook', async () => {
	const posts = mockFetch([]);
	new DiscordWebhook('').sendGlobalChatMessage('Yume', 'fallback', chatPayload('Alice', 'hello'));
	new DiscordWebhook(undefined).sendGlobalChatMessage('Yume', 'fallback', chatPayload('Alice', 'hello'));
	await flush();
	assert.strictEqual(posts.length, 0);
});

test('empty messages and empty payloads are not posted', async () => {
	const posts = mockFetch([]);
	const webhook = new DiscordWebhook('https://discord.example/webhook/123');
	webhook.sendGlobalChatMessage('Yume', 'fallback', chatPayload('Alice', ''));
	webhook.sendGlobalChatMessage('Yume', '', chatPayload('', '   '));
	await flush();
	assert.strictEqual(posts.length, 0);
});

test('falls back to the account username when the payload has no nametag', async () => {
	const posts = mockFetch([]);
	const webhook = new DiscordWebhook('https://discord.example/webhook/123');
	webhook.sendGlobalChatMessage('Yume', 'Guest42', chatPayload('', 'hello'));
	await flush();
	assert.deepStrictEqual(posts[0].body, { content: '**Yume** Guest42: hello' });
});

test('messages are delivered one at a time in order', async () => {
	const posts = mockFetch([]);
	const webhook = new DiscordWebhook('https://discord.example/webhook/123');
	webhook.sendGlobalChatMessage('Yume', 'f', chatPayload('Alice', 'one'));
	webhook.sendGlobalChatMessage('Yume', 'f', chatPayload('Bob', 'two'));
	webhook.sendGlobalChatMessage('Cold', 'f', chatPayload('Cara', 'three'));
	await flush();

	assert.deepStrictEqual(
		posts.map((post) => post.body.content),
		['**Yume** Alice: one', '**Yume** Bob: two', '**Cold** Cara: three']
	);
});

test('a 429 with retry_after is retried after the reported delay', async () => {
	const posts = mockFetch([
		{ status: 429, body: { retry_after: 0.01 } },
		{ status: 204 }
	]);
	const webhook = new DiscordWebhook('https://discord.example/webhook/123');
	webhook.sendGlobalChatMessage('Yume', 'f', chatPayload('Alice', 'hello'));
	await new Promise((resolve) => setTimeout(resolve, 60));
	assert.strictEqual(posts.length, 2);
	assert.deepStrictEqual(posts[1].body, { content: '**Yume** Alice: hello' });
});

test('network errors and permanent failures do not throw or block the queue', async () => {
	const posts = [];
	globalThis.fetch = async (url, options) => {
		posts.push({ url, body: JSON.parse(options.body) });
		if (posts.length === 1) throw new Error('offline');
		return { ok: true, status: 204, headers: { get: () => null }, json: async () => ({}) };
	};

	const webhook = new DiscordWebhook('https://discord.example/webhook/123');
	webhook.sendGlobalChatMessage('Yume', 'f', chatPayload('Alice', 'dropped'));
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.strictEqual(posts.length, 1); // only the failed message was attempted

	// The queue keeps working afterwards
	webhook.sendGlobalChatMessage('Yume', 'f', chatPayload('Bob', 'kept'));
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.strictEqual(posts.length, 2);
	assert.strictEqual(posts[1].body.content, '**Yume** Bob: kept');
});
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parsePersonalChatMessage } = require('../server/chat-message');

function chatPayload(author, message) {
	const payload = Buffer.alloc(32 + 512);
	payload.write(author, 0, 32, 'utf8');
	payload.write(message, 32, 512, 'utf8');
	return payload;
}

test('parses an account-targeted personal message and strips its routing marker', () => {
	const parsed = parsePersonalChatMessage(chatPayload('Alice', '[pm123456]hello'));

	assert.equal(parsed.recipientId, '123456');
	assert.equal(parsed.message, 'hello');
	assert.equal(parsed.payload.subarray(0, 32).toString('utf8').replace(/\0.*$/, ''), 'Alice');
	assert.equal(parsed.payload.subarray(32).toString('utf8').replace(/\0.*$/, ''), 'hello');
});

test('supports in-game anonymous connection identifiers', () => {
	const parsed = parsePersonalChatMessage(chatPayload('Alice', '[pmconn-42]hello'));
	assert.equal(parsed.recipientId, 'conn-42');
	assert.equal(parsed.message, 'hello');
});

test('preserves UTF-8 message text while removing the marker', () => {
	const parsed = parsePersonalChatMessage(chatPayload('Alice', '[pm123]こんにちは'));
	assert.equal(parsed.message, 'こんにちは');
	assert.equal(parsed.payload.subarray(32).toString('utf8').replace(/\0.*$/, ''), 'こんにちは');
});

test('does not parse malformed markers or zero identifiers as personal messages', () => {
	assert.equal(parsePersonalChatMessage(chatPayload('Alice', '[pm]hello')), null);
	assert.equal(parsePersonalChatMessage(chatPayload('Alice', '[pm0]hello')), null);
	assert.equal(parsePersonalChatMessage(chatPayload('Alice', '[pmconn-0]hello')), null);
	assert.equal(parsePersonalChatMessage(chatPayload('Alice', 'hello [pm42]')), null);
});

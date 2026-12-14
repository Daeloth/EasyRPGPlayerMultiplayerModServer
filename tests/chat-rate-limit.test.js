'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { ChatRateLimiter } = require('../server/chat-rate-limit');

const messageLimiter = () => new ChatRateLimiter({ capacity: 8, refillSeconds: 10 });

test('allows a burst up to the capacity, then refuses', () => {
	const limiter = messageLimiter();
	for (let i = 0; i < 8; i++) assert.ok(limiter.tryConsume('a', 1, 0).allowed, `message ${i + 1}`);
	const refused = limiter.tryConsume('a', 1, 0);
	assert.strictEqual(refused.allowed, false);
	assert.strictEqual(refused.retryAfterMs, 10000);
});

test('gets one message token every refill period', () => {
	const limiter = messageLimiter();
	for (let i = 0; i < 8; i++) limiter.tryConsume('a', 1, 0);
	assert.strictEqual(limiter.tryConsume('a', 1, 9000).allowed, false);
	assert.ok(limiter.tryConsume('a', 1, 10000).allowed);
	assert.strictEqual(limiter.tryConsume('a', 1, 10001).allowed, false);
});

test('refused messages do not delay the next token', () => {
	const limiter = new ChatRateLimiter({ capacity: 2, refillSeconds: 10 });
	limiter.tryConsume('a', 1, 0); limiter.tryConsume('a', 1, 0);
	for (let t = 1000; t < 10000; t += 1000) assert.strictEqual(limiter.tryConsume('a', 1, t).allowed, false);
	assert.ok(limiter.tryConsume('a', 1, 10000).allowed);
});

test('tokens never go above the capacity', () => {
	const limiter = new ChatRateLimiter({ capacity: 3, refillSeconds: 10 });
	limiter.tryConsume('a', 1, 0);
	for (let i = 0; i < 3; i++) assert.ok(limiter.tryConsume('a', 1, 1000000).allowed);
	assert.strictEqual(limiter.tryConsume('a', 1, 1000000).allowed, false);
});

test('senders have their own buckets', () => {
	const limiter = new ChatRateLimiter({ capacity: 1, refillSeconds: 10 });
	assert.ok(limiter.tryConsume('a', 1, 0).allowed);
	assert.strictEqual(limiter.tryConsume('a', 1, 0).allowed, false);
	assert.ok(limiter.tryConsume('b', 1, 0).allowed);
});

test('unusable settings fall back to the defaults', () => {
	const limiter = new ChatRateLimiter({ capacity: 'x', refillSeconds: -1, characterCapacity: 0, characterRefillPerSecond: NaN });
	for (let i = 0; i < 8; i++) assert.ok(limiter.tryConsume('a', 1, 0).allowed);
	assert.strictEqual(limiter.tryConsume('a', 1, 0).allowed, false);
	assert.ok(limiter.tryConsume('b', 1500, 0).allowed);
	assert.strictEqual(limiter.tryConsume('b', 1, 0).allowed, false);
});

const characterLimiter = () => new ChatRateLimiter({ capacity: 1000, refillSeconds: 1, characterCapacity: 1500, characterRefillPerSecond: 24 });

test('characters: a full bucket holds 1500 characters', () => {
	const limiter = characterLimiter();
	assert.ok(limiter.tryConsume('a', 500, 0).allowed);
	assert.ok(limiter.tryConsume('a', 500, 0).allowed);
	assert.ok(limiter.tryConsume('a', 500, 0).allowed);
	assert.strictEqual(limiter.tryConsume('a', 1, 0).allowed, false);
});

test('characters: 24 tokens come back every second', () => {
	const limiter = characterLimiter();
	assert.ok(limiter.tryConsume('a', 1500, 0).allowed);
	assert.strictEqual(limiter.tryConsume('a', 48, 1999).allowed, false);
	assert.ok(limiter.tryConsume('a', 48, 2000).allowed);
	assert.strictEqual(limiter.tryConsume('a', 1, 2000).allowed, false);
});

test('characters: says how long until the message fits', () => {
	const limiter = characterLimiter();
	limiter.tryConsume('a', 1500, 0);
	assert.strictEqual(limiter.tryConsume('a', 240, 0).retryAfterMs, 10000);
});

test('characters never go above 1500 however long the wait', () => {
	const limiter = characterLimiter();
	limiter.tryConsume('a', 1500, 0);
	assert.ok(limiter.tryConsume('a', 1500, 10_000_000).allowed);
	assert.strictEqual(limiter.tryConsume('a', 1, 10_000_000).allowed, false);
});

test('a message refused for its characters keeps its message token', () => {
	const limiter = new ChatRateLimiter({ capacity: 2, refillSeconds: 1000, characterCapacity: 100, characterRefillPerSecond: 1 });
	assert.strictEqual(limiter.tryConsume('a', 101, 0).allowed, true); // clamped to a full bucket
	assert.strictEqual(limiter.tryConsume('a', 50, 0).allowed, false);
	// 50 s later the characters are back; the second message token was never spent
	assert.ok(limiter.tryConsume('a', 50, 50000).allowed);
});

test('a refused message for its message token keeps its characters', () => {
	const limiter = new ChatRateLimiter({ capacity: 1, refillSeconds: 10, characterCapacity: 100, characterRefillPerSecond: 1 });
	assert.ok(limiter.tryConsume('a', 10, 0).allowed);
	assert.strictEqual(limiter.tryConsume('a', 10, 0).allowed, false);
	assert.ok(limiter.tryConsume('a', 10, 10000).allowed);
});

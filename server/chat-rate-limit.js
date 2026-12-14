'use strict';

// Token buckets for chat, per account (per IP for anonymous connections).
//
// Two limits apply to every sender, and a message has to pass both:
//  - messages:   a bucket of `capacity` tokens (8) that gains one token every
//                `refillSeconds` (10). Every message uses one token.
//  - characters: a bucket of `characterCapacity` tokens (1500) that gains
//                `characterRefillPerSecond` tokens every second (24). Every
//                character of a message uses one token.
//
// A bucket never goes above its capacity, and a message is refused while a bucket
// doesn't have enough tokens for it. Nothing runs in the background: the tokens are
// worked out from the timestamps whenever a message arrives:
//
//   tokens = min(capacity, tokensAtLastMessage + secondsSinceLastMessage * refillPerSecond)
//
// This lets a conversation come in bursts without allowing sustained spam. A refused
// message uses nothing from either bucket.

const DEFAULTS = {
	capacity: 8,
	refillSeconds: 10,
	characterCapacity: 1500,
	characterRefillPerSecond: 24,
};
const MAX_TRACKED_KEYS = 10000;

const positive = (value, fallback) => (Number.isFinite(value) && value > 0 ? value : fallback);

class ChatRateLimiter {
	#capacity;
	#messageRefillPerMs;
	#characterCapacity;
	#characterRefillPerMs;
	#senders = new Map();

	constructor(options = {}) {
		this.#capacity = Math.max(1, Math.floor(positive(options.capacity, DEFAULTS.capacity)));
		this.#messageRefillPerMs = 1 / (positive(options.refillSeconds, DEFAULTS.refillSeconds) * 1000);
		this.#characterCapacity = Math.max(1, Math.floor(positive(options.characterCapacity, DEFAULTS.characterCapacity)));
		this.#characterRefillPerMs = positive(options.characterRefillPerSecond, DEFAULTS.characterRefillPerSecond) / 1000;
	}

	#tokensNow(sender, now) {
		const elapsed = Math.max(0, now - sender.at);
		return {
			messages: Math.min(this.#capacity, sender.messages + elapsed * this.#messageRefillPerMs),
			characters: Math.min(this.#characterCapacity, sender.characters + elapsed * this.#characterRefillPerMs),
		};
	}

	/**
	 * Uses one message token and `characters` character tokens of `key` if there are enough.
	 * @returns {{ allowed: boolean, retryAfterMs: number }}
	 */
	tryConsume(key, characters = 0, now = Date.now()) {
		// A message longer than the whole bucket could never be sent, so it costs a full bucket
		const cost = Math.min(Math.max(0, Math.floor(characters)), this.#characterCapacity);
		let sender = this.#senders.get(key);
		if (!sender) {
			this.#prune(now);
			sender = { messages: this.#capacity, characters: this.#characterCapacity, at: now };
		}
		const tokens = this.#tokensNow(sender, now);
		if (tokens.messages >= 1 && tokens.characters >= cost) {
			this.#senders.set(key, { messages: tokens.messages - 1, characters: tokens.characters - cost, at: now });
			return { allowed: true, retryAfterMs: 0 };
		}
		// A refused message uses nothing, the buckets just keep filling
		this.#senders.set(key, sender);
		const messageWait = Math.max(0, (1 - tokens.messages) / this.#messageRefillPerMs);
		const characterWait = Math.max(0, (cost - tokens.characters) / this.#characterRefillPerMs);
		return { allowed: false, retryAfterMs: Math.ceil(Math.max(messageWait, characterWait)) };
	}

	// A sender whose buckets have refilled completely is the same as a sender never seen
	#prune(now) {
		if (this.#senders.size < MAX_TRACKED_KEYS) return;
		for (const [key, sender] of this.#senders) {
			const tokens = this.#tokensNow(sender, now);
			if (tokens.messages >= this.#capacity && tokens.characters >= this.#characterCapacity) this.#senders.delete(key);
		}
		if (this.#senders.size >= MAX_TRACKED_KEYS) this.#senders.clear();
	}
}

module.exports = { ChatRateLimiter, DEFAULTS };

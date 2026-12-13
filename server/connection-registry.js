'use strict';

// Live WebSocket connections, grouped by account and by IP address.
//
// A new connection that would push its account (or its IP) over the configured
// number of concurrent connections evicts the oldest connection in that group:
// it is removed from the registry here and dropped (its socket closed) by the
// onEvict callback, which the main server supplies. Defaults: 1 connection per
// account, 12 per IP. A configured value of 0, null or "unlimited" lifts that
// particular cap; a missing/unusable value falls back to the default.
//
// Anonymous connections have no account id, so only the per-IP cap applies to them.

/** Normalises a concurrent-connection cap; Infinity means "no cap". */
function normalizeConnectionLimit(value, fallback) {
	if (value === undefined) return fallback;
	if (value === 0 || value === null || value === 'unlimited' || value === Infinity) return Infinity;
	if (Number.isFinite(value) && value > 0) return Math.floor(value);
	return fallback;
}

class ConnectionRegistry {
	#clients = new Set();
	#byAccount = new Map();
	#byIp = new Map();

	constructor({ maxPerAccount = 1, maxPerIp = 12, onEvict = null } = {}) {
		this.maxPerAccount = normalizeConnectionLimit(maxPerAccount, 1);
		this.maxPerIp = normalizeConnectionLimit(maxPerIp, 12);
		this.onEvict = onEvict;
	}

	get size() {
		return this.#clients.size;
	}

	has(client) {
		return this.#clients.has(client);
	}

	clientsForAccount(accountId) {
		if (accountId === null || accountId === undefined) return [];
		return [...(this.#byAccount.get(String(accountId)) || [])];
	}

	clientsForIp(ip) {
		return [...(this.#byIp.get(String(ip)) || [])];
	}

	#get(map, key) {
		let set = map.get(key);
		if (!set) {
			set = new Set();
			map.set(key, set);
		}
		return set;
	}

	#removeFrom(map, key, client) {
		const set = map.get(key);
		if (!set) return;
		set.delete(client);
		if (set.size === 0) map.delete(key);
	}

	#remove(client) {
		if (!this.#clients.delete(client)) return false;
		if (client.accountId !== null && client.accountId !== undefined) {
			this.#removeFrom(this.#byAccount, String(client.accountId), client);
		}
		this.#removeFrom(this.#byIp, String(client.ip ?? 'unknown'), client);
		return true;
	}

	#evictOldest(set, reason, evicted) {
		const oldest = set.values().next().value;
		if (oldest === undefined) return;
		this.#remove(oldest);
		evicted.push(oldest);
		this.onEvict?.(oldest, reason);
	}

	/**
	 * Registers a freshly connected client and evicts the oldest connections
	 * beyond the account/IP caps. Returns the evicted clients (already removed
	 * from the registry; dropping their sockets is onEvict's job).
	 */
	register(client) {
		if (this.#clients.has(client)) return [];
		this.#clients.add(client);
		const evicted = [];

		if (client.accountId !== null && client.accountId !== undefined) {
			const set = this.#get(this.#byAccount, String(client.accountId));
			set.add(client);
			while (this.maxPerAccount !== Infinity && set.size > this.maxPerAccount) this.#evictOldest(set, 'account', evicted);
		}

		{
			const set = this.#get(this.#byIp, String(client.ip ?? 'unknown'));
			set.add(client);
			while (this.maxPerIp !== Infinity && set.size > this.maxPerIp) this.#evictOldest(set, 'ip', evicted);
		}

		return evicted;
	}

	/** Forgets a client (its socket closed). False when it was not registered. */
	unregister(client) {
		return this.#remove(client);
	}
}

module.exports = { ConnectionRegistry, normalizeConnectionLimit };

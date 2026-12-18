const express = require('express');
const {
    getMutedPlayers,
    mutePlayer,
    unmutePlayer
} = require('./database');
const { requireAuth } = require('./auth-routes');

/**
 * Build the player mute list router.
 */
function createMuteRouter() {
    const router = express.Router();

    router.get('/mutes', requireAuth, (req, res) => {
        const mutes = getMutedPlayers(req.auth.accountId);
        res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.set('Pragma', 'no-cache');
        res.set('Expires', '0');
        res.json({ mutes });
    });

    router.post('/mutes/add', requireAuth, (req, res) => {
        const { accountId } = req.body || {};
        if (!accountId) {
            return res.status(400).json({ error: 'accountId required' });
        }
        try {
            mutePlayer(req.auth.accountId, accountId);
            res.json({ success: true });
        } catch (error) {
            const status = error.message === 'Account not found' ? 404 : 400;
            res.status(status).json({ error: error.message });
        }
    });

    router.post('/mutes/remove', requireAuth, (req, res) => {
        const { accountId } = req.body || {};
        if (!accountId) {
            return res.status(400).json({ error: 'accountId required' });
        }
        try {
            const removed = unmutePlayer(req.auth.accountId, accountId);
            res.json({ success: true, removed });
        } catch (error) {
            res.status(400).json({ error: error.message });
        }
    });

    return router;
}

module.exports = createMuteRouter;

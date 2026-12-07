const test = require('node:test')
const assert = require('node:assert/strict')
const express = require('express')

test('settings and pairing data require admin; destinations must be approved groups', async () => {
    const dbModule = require('../src/db/index')
    const originalGetDb = dbModule.getDb
    const routesPath = require.resolve('../src/routes')
    const writes = []
    dbModule.getDb = async () => ({
        get: async (sql, value) => value === '12345@g.us' ? { ok: 1 } : undefined,
        run: async (...args) => writes.push(args),
    })
    delete require.cache[routesPath]
    const app = express()
    app.use(express.json())
    app.use((req, res, next) => { req.session = { isAdmin: req.get('x-admin') === 'yes' }; next() })
    app.use(require(routesPath))
    const server = app.listen(0, '127.0.0.1')
    try {
        await new Promise(resolve => server.once('listening', resolve))
        const base = `http://127.0.0.1:${server.address().port}`
        const post = (body, admin = false) => fetch(base + '/api/settings', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-admin': admin ? 'yes' : 'no' },
            body: JSON.stringify(body),
        })
        assert.equal((await post({ key: 'group_jid', value: '12345@g.us' })).status, 403)
        assert.equal((await post({ key: 'pairing_code_id', value: '<img src=x onerror=alert(1)>' }, true)).status, 400)
        assert.equal((await post({ key: 'group_jid', value: '99999@g.us' }, true)).status, 400)
        assert.equal((await post({ key: 'group_jid', value: '12345@g.us' }, true)).status, 200)
        const send = await fetch(base + '/api/send', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ type: 'monday-summary', groupJid: '99999@g.us' }),
        })
        assert.equal(send.status, 400)
        assert.equal(writes.length, 1)
        assert.equal((await fetch(base + '/api/accounts/health')).status, 403)
    } finally {
        await new Promise(resolve => server.close(resolve))
        dbModule.getDb = originalGetDb
        delete require.cache[routesPath]
    }
})

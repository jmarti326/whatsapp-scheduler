const test = require('node:test')
const assert = require('node:assert/strict')

test('queue retries only confirmed unsent messages and expires them at the end of the local day', async () => {
    const dbModule = require('../src/db/index')
    const bot = require('../src/bot')
    const messages = require('../src/messages')
    const schedulerPath = require.resolve('../src/scheduler')
    const originals = { getDb: dbModule.getDb, getStatus: bot.getStatus, send: bot.sendTextMessage, build: messages.buildMondaySummary }
    let status = 'disconnected'
    let items = []
    let sent = 0
    let fail = false
    const updates = []
    dbModule.getDb = async () => ({
        all: async () => items,
        get: async sql => sql.includes('wa_account_groups') ? { ok: 1 } : undefined,
        run: async (sql, ...args) => { updates.push({ sql, args }); return { changes: 1 } },
    })
    bot.getStatus = () => status
    bot.sendTextMessage = async () => {
        sent++
        if (fail) throw new Error('Timed Out')
        return { key: { id: '1' } }
    }
    messages.buildMondaySummary = async () => ({ text: 'reminder', mentions: [] })
    delete require.cache[schedulerPath]
    const { processPendingSends } = require(schedulerPath)
    const item = { id: 1, type: 'monday-summary', date: '2026-12-07', group_jid: '123@g.us', created_at: new Date().toISOString() }
    try {
        items = [item]
        await processPendingSends()
        assert.equal(updates.at(-1).args[0], 'pending')
        assert.equal(sent, 0)

        updates.length = 0
        status = 'degraded'
        fail = true
        await processPendingSends()
        assert.equal(updates.at(-1).args[0], 'failed')
        assert.equal(sent, 1)

        updates.length = 0
        items = [{ ...item, created_at: new Date(Date.now() - 48 * 3600000).toISOString() }]
        await processPendingSends()
        assert.equal(updates.at(-1).args[0], 'expired')
        assert.equal(sent, 1)

        updates.length = 0
        items = [item]
        fail = false
        await processPendingSends()
        assert.equal(updates.at(-1).args[0], 'done')
        assert.equal(sent, 2)
    } finally {
        dbModule.getDb = originals.getDb
        bot.getStatus = originals.getStatus
        bot.sendTextMessage = originals.send
        messages.buildMondaySummary = originals.build
        delete require.cache[schedulerPath]
    }
})

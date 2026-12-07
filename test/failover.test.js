const test = require('node:test')
const assert = require('node:assert/strict')

test('failover does not retry ambiguous send errors', async () => {
    const dbModule = require('../src/db/index')
    const originalGetDb = dbModule.getDb
    const managerPath = require.resolve('../src/connection-manager')
    dbModule.getDb = async () => ({ run: async () => ({ changes: 1 }) })
    delete require.cache[managerPath]
    const manager = require(managerPath)
    const connections = manager.getAllConnections()
    const first = {}
    const backup = {}
    connections.set('first', { socket: first, accountId: 'first', label: 'first', status: 'connected', priority: 1 })
    connections.set('backup', { socket: backup, accountId: 'backup', label: 'backup', status: 'connected', priority: 2 })
    const attempted = []
    try {
        await assert.rejects(manager.sendWithFailover('123@s.whatsapp.net', 'text', async socket => {
            attempted.push(socket)
            throw new Error('Timed Out')
        }), /Timed Out/)
        assert.deepEqual(attempted, [first])

        attempted.length = 0
        await manager.sendWithFailover('123@s.whatsapp.net', 'text', async socket => {
            attempted.push(socket)
            if (socket === first) throw Object.assign(new Error('not sent'), { safeToRetry: true })
            return { key: { id: 'sent' } }
        })
        assert.deepEqual(attempted, [first, backup])
    } finally {
        connections.clear()
        dbModule.getDb = originalGetDb
        delete require.cache[managerPath]
    }
})

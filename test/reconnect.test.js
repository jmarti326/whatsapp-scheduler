const test = require('node:test')
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')

if (!process.env.RECONNECT_TEST_CHILD) {
    test('connection lifecycle prevents overlapping attempts and stale socket events', () => {
        const child = spawnSync(process.execPath, ['--experimental-test-module-mocks', __filename], {
            env: { ...process.env, RECONNECT_TEST_CHILD: '1' },
            encoding: 'utf8',
            timeout: 30000,
        })
        assert.equal(child.status, 0, child.stdout + child.stderr)
    })
} else {
    const { mock } = require('node:test')
    const { EventEmitter } = require('node:events')
    const fs = require('node:fs')
    const path = require('node:path')
    const crypto = require('node:crypto')

    test('replaced sockets cannot reconnect or modify the current connection', async () => {
        const sockets = []
        mock.module('baileys', {
            defaultExport: () => {
                const socket = { ev: new EventEmitter(), end() {} }
                sockets.push(socket)
                return socket
            },
            namedExports: {
                useMultiFileAuthState: async () => ({
                    state: { creds: { registered: true }, keys: {} },
                    saveCreds: async () => {},
                }),
                makeCacheableSignalKeyStore: keys => keys,
                DisconnectReason: { loggedOut: 401 },
            },
        })
        const dbModule = require('../src/db/index')
        dbModule.getDb = async () => ({ run: async () => ({ changes: 1 }) })
        const manager = require('../src/connection-manager')
        const account = { id: crypto.randomUUID(), label: 'test', priority: 1 }
        const authPath = path.join(__dirname, '..', 'data', 'auth_info', account.id)
        try {
            const [first, duplicate] = await Promise.all([manager.connectOne(account), manager.connectOne(account)])
            assert.equal(first, duplicate)
            assert.equal(sockets.length, 1)
            first.ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 428 } } } })
            await manager.disconnectOne(account.id)
            const second = await manager.connectOne(account)
            first.ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 401 } } } })
            assert.equal(manager.getAllConnections().get(account.id).socket, second)
            assert.equal(manager.getAllConnections().get(account.id).status, 'connecting')
            assert.equal(sockets.length, 2)
        } finally {
            await manager.disconnectOne(account.id)
            fs.rmSync(authPath, { recursive: true, force: true })
            for (const dir of [path.dirname(authPath), path.dirname(path.dirname(authPath))]) {
                try { fs.rmdirSync(dir) } catch {}
            }
            mock.reset()
        }
    })
}

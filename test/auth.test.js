const test = require('node:test')
const assert = require('node:assert/strict')
const bcrypt = require('bcrypt')

test('deleted users and changed passwords invalidate sessions and privileges are refreshed', async () => {
    const dbModule = require('../src/db/index')
    const originalGetDb = dbModule.getDb
    const authPath = require.resolve('../src/auth')
    let user = { id: 1, username: 'admin', is_admin: 1, password_hash: await bcrypt.hash('password', 4) }
    dbModule.getDb = async () => ({ get: async () => user })
    delete require.cache[authPath]
    const auth = require(authPath)
    try {
        const login = await auth.authenticate('admin', 'password')
        const session = { userId: 1, isAdmin: 1, sessionVersion: login.sessionVersion, destroy: cb => cb() }
        async function check() {
            const req = { session, path: '/api/me' }
            const res = { status(code) { this.code = code; return this }, json(body) { this.body = body; return this } }
            let called = false
            await auth.requireAuth(req, res, () => { called = true })
            return { called, res }
        }
        user.is_admin = 0
        assert.equal((await check()).called, true)
        assert.equal(session.isAdmin, 0)
        user.password_hash = await bcrypt.hash('new-password', 4)
        assert.equal((await check()).res.code, 401)
        user = undefined
        assert.equal((await check()).res.code, 401)
    } finally {
        dbModule.getDb = originalGetDb
        delete require.cache[authPath]
    }
})

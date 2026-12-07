const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const net = require('node:net')
const { spawn } = require('node:child_process')

test('public setup is disabled and a password change revokes an existing session', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scheduler-test-'))
    const listener = net.createServer()
    await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve))
    const port = listener.address().port
    await new Promise(resolve => listener.close(resolve))
    const child = spawn(process.execPath, ['src/index.js'], {
        cwd: path.join(__dirname, '..'),
        env: {
            ...process.env,
            DATABASE_URL: '',
            SQLITE_PATH: path.join(dir, 'test.db'),
            APP_ROLE: 'api',
            NODE_ENV: 'test',
            TRUST_PROXY: '0',
            PORT: String(port),
            SESSION_SECRET: 'test-secret',
            ADMIN_USER: 'test-admin',
            ADMIN_PASS: 'initial-password',
        },
        stdio: 'ignore',
    })
    const base = `http://127.0.0.1:${port}`
    try {
        let ready = false
        for (let i = 0; i < 100; i++) {
            try {
                if ((await fetch(base + '/health')).ok) { ready = true; break }
            } catch {}
            await new Promise(resolve => setTimeout(resolve, 50))
        }
        assert.equal(ready, true, 'server did not start')
        const post = (url, body, cookie) => fetch(base + url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
            body: JSON.stringify(body),
        })
        assert.equal((await post('/api/setup', { username: 'attacker', password: 'password' })).status, 403)
        const login = await post('/api/login', { username: 'test-admin', password: 'initial-password' })
        assert.equal(login.status, 200)
        const cookie = login.headers.get('set-cookie').split(';')[0]
        assert.equal((await fetch(base + '/api/me', { headers: { cookie } })).status, 200)
        assert.equal((await post('/api/users/change-password', { currentPassword: 'initial-password', newPassword: 'new-password' }, cookie)).status, 200)
        assert.equal((await fetch(base + '/api/me', { headers: { cookie } })).status, 401)
    } finally {
        if (child.exitCode === null) {
            child.kill('SIGTERM')
            await new Promise(resolve => child.once('exit', resolve))
        }
        fs.rmSync(dir, { recursive: true, force: true })
    }
})

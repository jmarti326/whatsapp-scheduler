const cron = require('node-cron')
const { getDb } = require('./db/index')
const { sendTextMessage, sendPoll, getStatus, getSocket } = require('./bot')
const { buildMondaySummary, buildWednesdayReminder, buildThursdayPoll, buildSaturdayReminder, buildSaturdayPoll, buildPersonalNotifications, getWeekDates } = require('./messages')
const { initPollTracking, trackPoll, remindNonResponders } = require('./poll-handler')

// Non-responder poll reminders are OFF unless explicitly enabled. Baileys 7
// rc13 doesn't emit poll-vote updates, so no votes are recorded and the
// reminder would message people who already voted. Flip to 'true' only once
// consumer-side poll-vote decryption lands.
const POLL_REMINDERS_ENABLED = process.env.POLL_REMINDERS_ENABLED === 'true'


async function getGroupJid() {
    const db = await getDb()
    const row = await db.get("SELECT value FROM app_settings WHERE key = 'group_jid'")
    return row?.value
}

function getToday() {
    return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Puerto_Rico' })
}

function localDay(value) {
    const date = value instanceof Date ? value : new Date(String(value).replace(' ', 'T') + (String(value).includes('T') ? '' : 'Z'))
    return Number.isNaN(date.getTime()) ? null : date.toLocaleDateString('en-CA', { timeZone: 'America/Puerto_Rico' })
}

function isConnected() {
    return ['connected', 'degraded'].includes(getStatus())
}

function messageKey(type, date) {
    return `${date}:${type}`
}

async function alreadySent(key) {
    const db = await getDb()
    const row = await db.get('SELECT 1 FROM message_logs WHERE message_key = ?', key)
    return !!row
}

async function logMessage(key, type, content) {
    const db = await getDb()
    await db.run(
        'INSERT OR IGNORE INTO message_logs (message_key, message_type, content) VALUES (?, ?, ?)',
        key, type, content
    )
}

async function sendScheduledMessage(type, buildFn, forceSend = false, dateOverride = null, groupJidOverride = null) {
    const today = dateOverride || getToday()
    const key = messageKey(type, today)
    const groupJid = groupJidOverride || await getGroupJid()

    if (!forceSend && await alreadySent(key)) {
        console.log(`[SCHEDULER] ⏭️ Already sent: ${key}`)
        return { skipped: true, key }
    }

    if (!isConnected()) {
        console.log(`[SCHEDULER] ❌ Bot not connected, skipping: ${type}`)
        return { error: 'Bot not connected', retryable: true }
    }

    try {
        const db = await getDb()
        if (typeof groupJid !== 'string' || !/^\d+(?:-\d+)?@g\.us$/.test(groupJid)) {
            return { error: 'Group is not in the approved group list' }
        }
        if (!await db.get('SELECT 1 FROM wa_account_groups WHERE group_jid = ?', groupJid)) {
            return { error: 'Group is not in the approved group list', retryable: true }
        }
        if (type === 'thursday-poll') {
            const today2 = dateOverride || getToday()
            const { pollName, values, mentions } = await buildThursdayPoll(today2)
            const sentMsg = await sendPoll(groupJid, pollName, values, 1, mentions)
            // Track poll for vote monitoring
            const { thursday } = getWeekDates(today2)
            if (sentMsg?.key) await trackPoll(sentMsg.key, groupJid, thursday, 'thursday')
            await logMessage(key, type, pollName)
            console.log(`[SCHEDULER] ✅ Sent: ${type}`)
            return { sent: true, key, content: pollName }
        } else if (type === 'saturday-poll') {
            const today2 = dateOverride || getToday()
            const { pollName, values, mentions } = await buildSaturdayPoll(today2)
            const sentMsg = await sendPoll(groupJid, pollName, values, 1, mentions)
            // Track poll for vote monitoring — service date is tomorrow (Sunday)
            const parts = today2.split('-')
            const date = new Date(parseInt(parts[0]), parseInt(parts[1]) - 1, parseInt(parts[2]))
            date.setDate(date.getDate() + 1)
            const sunday = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
            if (sentMsg?.key) await trackPoll(sentMsg.key, groupJid, sunday, 'sunday')
            await logMessage(key, type, pollName)
            console.log(`[SCHEDULER] ✅ Sent: ${type}`)
            return { sent: true, key, content: pollName }
        } else {
            const { text, mentions } = await buildFn(today)
            await sendTextMessage(groupJid, text, mentions)
            await logMessage(key, type, text)
            console.log(`[SCHEDULER] ✅ Sent: ${type}`)
            return { sent: true, key, content: text }
        }
    } catch (err) {
        console.error(`[SCHEDULER] ❌ Failed to send ${type}:`, err.message)
        return { error: err.message, ...(err.safeToRetry ? { retryable: true } : {}) }
    }
}

/**
 * Send personal DM notifications to all assigned members for a given day type.
 * Called automatically after the group reminder messages.
 */
async function sendPersonalDMs(today, dayType) {
    const dmKey = messageKey(`personal-dm-${dayType}`, today)
    if (await alreadySent(dmKey)) {
        console.log(`[SCHEDULER] ⏭️ Personal DMs already sent: ${dmKey}`)
        return { skipped: true }
    }

    if (!isConnected()) {
        console.log(`[SCHEDULER] ❌ Bot not connected, skipping personal DMs`)
        return { error: 'Bot not connected', retryable: true }
    }

    try {
        const notifications = await buildPersonalNotifications(today, dayType)
        let sentCount = 0

        for (const notif of notifications) {
            try {
                await sendTextMessage(notif.jid, notif.text)
                console.log(`[SCHEDULER] 📨 DM sent to ${notif.name} (${notif.role})`)
                sentCount++
                // Small delay between DMs to avoid rate limiting
                await new Promise(resolve => setTimeout(resolve, 2000))
            } catch (err) {
                console.error(`[SCHEDULER] ❌ Failed DM to ${notif.name}:`, err.message)
            }
        }

        await logMessage(dmKey, `personal-dm-${dayType}`, `Sent ${sentCount}/${notifications.length} personal DMs`)
        console.log(`[SCHEDULER] ✅ Personal DMs complete: ${sentCount}/${notifications.length}`)
        return { sent: true, count: sentCount, total: notifications.length }
    } catch (err) {
        console.error(`[SCHEDULER] ❌ Personal DMs failed:`, err.message)
        return { error: err.message }
    }
}

async function queueConfirmedUnsent(type, date, result) {
    if (!result?.retryable) return
    const db = await getDb()
    await db.run(
        'INSERT INTO pending_sends (type, date, force_send) VALUES (?, ?, ?)',
        type, date, 0
    )
    console.log(`[SCHEDULER] Queued ${type} for same-day retry`)
}

function startScheduler() {
    // Initialize poll tracking tables
    initPollTracking().catch(err => console.error('[SCHEDULER] Poll tracking init error:', err.message))

    // Monday 8:00 AM AST — Weekly summary + personal DMs for Thursday team
    cron.schedule('0 8 * * 1', async () => {
        console.log('[CRON] Monday summary triggered')
        const today = getToday()
        await queueConfirmedUnsent('monday-summary', today, await sendScheduledMessage('monday-summary', buildMondaySummary))
    }, { timezone: 'America/Puerto_Rico' })

    // Wednesday 8:00 AM AST — Thursday reminder + personal DMs to Thursday team
    cron.schedule('0 8 * * 3', async () => {
        console.log('[CRON] Wednesday reminder triggered')
        const today = getToday()
        await queueConfirmedUnsent('wednesday-reminder', today, await sendScheduledMessage('wednesday-reminder', buildWednesdayReminder))
        // Send individual DMs to Thursday team after group message
        setTimeout(() => sendPersonalDMs(today, 'thursday').then(result => queueConfirmedUnsent('personal-dm-thursday', today, result)).catch(console.error), 5000)
    }, { timezone: 'America/Puerto_Rico' })

    // Thursday 8:00 AM AST — Attendance poll
    cron.schedule('0 8 * * 4', async () => {
        console.log('[CRON] Thursday poll triggered')
        const today = getToday()
        await queueConfirmedUnsent('thursday-poll', today, await sendScheduledMessage('thursday-poll', null))
    }, { timezone: 'America/Puerto_Rico' })

    // Saturday 8:00 AM AST — Sunday reminder + poll + personal DMs to Sunday team
    cron.schedule('0 8 * * 6', async () => {
        console.log('[CRON] Saturday reminder + poll triggered')
        const today = getToday()
        await queueConfirmedUnsent('saturday-reminder', today, await sendScheduledMessage('saturday-reminder', buildSaturdayReminder))
        setTimeout(async () => {
            await queueConfirmedUnsent('saturday-poll', today, await sendScheduledMessage('saturday-poll', null))
            // Send individual DMs to Sunday team after group messages
            setTimeout(() => sendPersonalDMs(today, 'sunday').then(result => queueConfirmedUnsent('personal-dm-sunday', today, result)).catch(console.error), 5000)
        }, 3000)
    }, { timezone: 'America/Puerto_Rico' })

    // Queued sends come from a SEPARATE frontend (the Vercel portal), which has
    // no WhatsApp connection and so writes a row to pending_sends. This worker
    // drains that queue.
    //
    // Primary path is PUSH: the frontend calls POST /internal/drain right after
    // enqueuing, so a "send now" fires immediately (see src/trigger + routes.js).
    // The safety-net poll defaults to 15 minutes. Set it to 0 to disable it,
    // accepting that pending sends may remain stranded after a missed trigger.
    const pollMs = parseInt(process.env.PENDING_SENDS_POLL_MS ?? '900000', 10)
    processPendingSends().catch(err => console.error('[QUEUE] Startup drain failed:', err.message))
    if (pollMs > 0) {
        setInterval(processPendingSends, pollMs)
        console.log(`[SCHEDULER] 📥 Queue safety-net poll every ${pollMs / 1000}s`)
    } else {
        console.log('[SCHEDULER] 📥 Queue poll disabled — using push trigger (POST /internal/drain)')
    }
    // Thursday & Saturday 3:00 PM AST — Remind primaries who haven't responded.
    //
    // TEMPORARILY DISABLED (default off). On Baileys 7.0.0-rc13 the library no
    // longer emits poll-vote updates (its pollUpdateMessage decryption block is
    // commented out), so NO votes are captured — every primary looks like a
    // non-responder and this reminder wrongly messages people who DID vote.
    // Keep this off until consumer-side poll-vote decryption is implemented.
    // Re-enable by setting POLL_REMINDERS_ENABLED=true.
    if (POLL_REMINDERS_ENABLED) {
        cron.schedule('0 15 * * 4', async () => {
            console.log('[CRON] Thursday poll reminder triggered')
            await remindNonResponders('thursday', sendTextMessage, getSocket())
        }, { timezone: 'America/Puerto_Rico' })

        cron.schedule('0 15 * * 6', async () => {
            console.log('[CRON] Saturday poll reminder triggered')
            await remindNonResponders('sunday', sendTextMessage, getSocket())
        }, { timezone: 'America/Puerto_Rico' })
    } else {
        console.log('[SCHEDULER] ⏸️ Poll non-responder reminders DISABLED (POLL_REMINDERS_ENABLED != true) — vote capture is broken on Baileys 7 rc13; avoids false reminders')
    }

    console.log('[SCHEDULER] ✅ Cron jobs started (Mon/Wed/Thu/Sat at 8:00 AM AST)')
    console.log('[SCHEDULER] 📨 Personal DMs enabled for Wed (Thu team) and Sat (Sun team)')
}

let draining = false
async function processPendingSends() {
    // Prevent overlapping drains (a push trigger and the safety-net poll could
    // otherwise fire concurrently and double-send a queued item).
    if (draining) return
    draining = true
    try {
        const db = await getDb()
        const pending = await db.all(
            "SELECT * FROM pending_sends WHERE status = 'pending' ORDER BY created_at ASC LIMIT 5"
        )
        if (!pending.length) return

        const buildFns = {
            'monday-summary': buildMondaySummary,
            'wednesday-reminder': buildWednesdayReminder,
            'thursday-poll': null,
            'saturday-reminder': buildSaturdayReminder,
            'saturday-poll': null,
        }

        for (const item of pending) {
            const claim = await db.run(
                "UPDATE pending_sends SET status = 'processing' WHERE id = ? AND status = 'pending'",
                item.id
            )
            if (!claim.changes) continue
            const createdDay = localDay(item.created_at)
            let result
            let status
            if (!createdDay || createdDay !== getToday()) {
                result = { error: 'Expired: same-day retry window ended' }
                status = 'expired'
            } else {
                result = item.type.startsWith('personal-dm-')
                    ? await sendPersonalDMs(item.date, item.type.slice('personal-dm-'.length))
                    : await sendScheduledMessage(item.type, buildFns[item.type], item.force_send, item.date, item.group_jid)
                status = result.retryable ? 'pending' : result.error ? 'failed' : 'done'
            }
            await db.run(
                "UPDATE pending_sends SET status = ?, result = ?, processed_at = datetime('now') WHERE id = ?",
                status, JSON.stringify(result), item.id
            )
            console.log(`[QUEUE] Processed: ${item.type} → ${result.sent ? 'sent' : result.error || 'skipped'}`)
        }
    } catch (e) {
        console.error('[QUEUE] Drain failed:', e.message)
    } finally {
        draining = false
    }
}

module.exports = { startScheduler, sendScheduledMessage, sendPersonalDMs, getToday, getGroupJid, processPendingSends }

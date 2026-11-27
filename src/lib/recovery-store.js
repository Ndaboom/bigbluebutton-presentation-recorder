const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const BASE_TEMP_DIR = path.join(process.cwd(), 'temp_chunks');
const RECOVERY_DIR = path.join(BASE_TEMP_DIR, 'recovery');
const RECOVERY_VERSION = 1;

const ensureRecoveryDir = () => {
    fs.mkdirSync(RECOVERY_DIR, { recursive: true, mode: 0o700 });
};

const getRecoveryPath = (sessionId) =>
    path.join(RECOVERY_DIR, `recording_${sessionId}.json`);

const getMeetingKey = (meetingUrl) => {
    const parsedUrl = new URL(String(meetingUrl).trim());
    parsedUrl.hash = '';
    parsedUrl.searchParams.sort();

    return crypto.createHash('sha256').update(parsedUrl.toString()).digest('hex');
};

const writeRecoverySession = (session) => {
    ensureRecoveryDir();

    const recoveryPath = getRecoveryPath(session.sessionId);
    const temporaryPath = `${recoveryPath}.tmp`;
    session.updatedAt = new Date().toISOString();

    fs.writeFileSync(temporaryPath, JSON.stringify(session, null, 2), { mode: 0o600 });
    fs.renameSync(temporaryPath, recoveryPath);
};

const createRecoverySession = (meetingUrl, sessionId) => {
    const now = new Date().toISOString();
    const session = {
        version: RECOVERY_VERSION,
        sessionId,
        meetingKey: getMeetingKey(meetingUrl),
        status: 'recording',
        playbackTime: 0,
        duration: 0,
        segments: [],
        pid: process.pid,
        createdAt: now,
        updatedAt: now
    };

    writeRecoverySession(session);
    return session;
};

const isNonEmptySegment = (segmentName) => {
    if (typeof segmentName !== 'string' || path.basename(segmentName) !== segmentName) {
        return false;
    }

    if (!/^recording_[\w-]+_part\d+\.webm$/.test(segmentName)) {
        return false;
    }

    try {
        return fs.statSync(path.join(BASE_TEMP_DIR, segmentName)).size > 0;
    } catch {
        return false;
    }
};

const isProcessRunning = (pid) => {
    if (!Number.isInteger(pid) || pid <= 0) return false;

    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return error.code === 'EPERM';
    }
};

const isValidRecoverySession = (session) => Boolean(
    session &&
    session.version === RECOVERY_VERSION &&
    typeof session.sessionId === 'string' &&
    /^[\w-]+$/.test(session.sessionId) &&
    typeof session.meetingKey === 'string' &&
    Array.isArray(session.segments) &&
    ['recording', 'interrupted', 'finalizing', 'conversion_failed'].includes(session.status)
);

const findRecoverySession = (meetingUrl) => {
    ensureRecoveryDir();
    const meetingKey = getMeetingKey(meetingUrl);

    const candidatePaths = fs.readdirSync(RECOVERY_DIR)
        .filter((fileName) => /^recording_[\w-]+\.json$/.test(fileName))
        .map((fileName) => path.join(RECOVERY_DIR, fileName));

    const candidates = [];
    for (const recoveryPath of candidatePaths) {
        try {
            const session = JSON.parse(fs.readFileSync(recoveryPath, 'utf8'));
            if (path.basename(recoveryPath) !== `recording_${session.sessionId}.json`) continue;
            if (!isValidRecoverySession(session) || session.meetingKey !== meetingKey) continue;
            if (['recording', 'finalizing'].includes(session.status) && isProcessRunning(session.pid)) continue;

            const validSegments = session.segments.filter(isNonEmptySegment);
            if (!validSegments.length) continue;

            session.segments = validSegments;
            candidates.push({ session, recoveryPath });
        } catch {
            // Ignore incomplete or unreadable recovery metadata.
        }
    }

    candidates.sort((left, right) =>
        String(right.session.updatedAt || '').localeCompare(String(left.session.updatedAt || ''))
    );

    return candidates[0] || null;
};

const removeRecoverySession = (sessionId) => {
    try {
        fs.unlinkSync(getRecoveryPath(sessionId));
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }
};

module.exports = {
    BASE_TEMP_DIR,
    RECOVERY_DIR,
    createRecoverySession,
    findRecoverySession,
    getMeetingKey,
    removeRecoverySession,
    writeRecoverySession
};

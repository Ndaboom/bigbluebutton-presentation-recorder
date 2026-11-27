const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer');
const { execFileSync, spawn } = require('child_process');
const { resolveFFmpegPath } = require('./ffmpeg');
const SleepPrevention = require('./sleep-prevention');
const {
    createRecoverySession,
    findRecoverySession,
    getMeetingKey,
    removeRecoverySession,
    writeRecoverySession
} = require('./recovery-store');

const BASE_TEMP_DIR = path.join(process.cwd(), 'temp_chunks');
const EXPORT_DIR = path.join(process.cwd(), 'public', 'exports');

const ensureDir = (dirPath) => {
    if (!fs.existsSync(dirPath)) {
        fs.mkdirSync(dirPath, { recursive: true });
    }
};

const getTimestamp = () => new Date().toISOString().replace(/[:.]/g, '-');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const isAppleSiliconHostUsingIntelNode = ({
    platform = process.platform,
    architecture = process.arch,
    readSystemValue = execFileSync
} = {}) => {
    if (platform !== 'darwin' || architecture !== 'x64') return false;

    try {
        return readSystemValue(
            '/usr/sbin/sysctl',
            ['-n', 'hw.optional.arm64'],
            { encoding: 'utf8' }
        ).trim() === '1';
    } catch {
        return false;
    }
};

const assertSupportedRuntimeArchitecture = (options) => {
    if (!isAppleSiliconHostUsingIntelNode(options)) return;

    throw new Error(
        'This Apple Silicon Mac is running the Intel (x64) build of Node.js under Rosetta. ' +
        'Puppeteer cannot reliably launch Chrome in this configuration. ' +
        'Start a native terminal with `arch -arm64 zsh`, install/use an ARM64 Node.js build, ' +
        'then reinstall dependencies with `npm ci`. Verify the fix with ' +
        '`node -p "process.arch"` (it must print `arm64`).'
    );
};

const FFMPEG_PRESET = 'ultrafast';
const FFMPEG_CRF = '23';
const FFMPEG_AUDIO_BITRATE = '192k';
const FFMPEG_OUTPUT_FPS = '30';

const parseFfmpegTimestamp = (timestamp) => {
    const match = timestamp.match(/^(\d+):(\d+):(\d+(?:\.\d+)?)$/);
    if (!match) return null;

    const [, hours, minutes, seconds] = match;
    return (Number(hours) * 3600) + (Number(minutes) * 60) + Number(seconds);
};

const formatDuration = (seconds) => {
    if (!Number.isFinite(seconds) || seconds <= 0) return 'calculating';

    const rounded = Math.ceil(seconds);
    const minutes = Math.floor(rounded / 60);
    const remainingSeconds = rounded % 60;

    if (minutes > 0) {
        return `${minutes}m ${remainingSeconds}s`;
    }

    return `${remainingSeconds}s`;
};

class Recorder {
    constructor() {
        this.browser = null;
        this.page = null;
        this.totalSize = 0;
        this.outputWebM = null;
        this.outputMP4 = null;
        this.publicDownloadUrl = null;
        this.writeStream = null;
        this.progressCallback = null;
        this.errorCallback = null;
        this.BASE_TIMEOUT = 120000;
        this.currentStep = 0;
        this.totalSteps = 6;
        this.isInitialized = false;
        this.monitorInterval = null;
        this.isStopping = false;
        this.lastChunkPromise = Promise.resolve();
        this.sessionId = null;
        this.lastPlaybackTime = 0;
        this.lastPlaybackProgressAt = Date.now();
        this.maxPlaybackStallMs = 5 * 60 * 1000;
        this.captureStrategy = 'captureStream';
        this.sleepPrevention = new SleepPrevention();
        this.meetingUrl = null;
        this.meetingKey = null;
        this.recoverySession = null;
        this.recoveryAction = null;
        this.segmentIndex = 0;
        this.isRecovering = false;
        this.maxRecoveryAttempts = 5;
    }

    async initialize(meetingUrl) {
        if (this.isInitialized) return;

        try {
            this.currentStep = 0;
            this.updateProgress('Preparing recording environment...', 10);

            ensureDir(BASE_TEMP_DIR);
            ensureDir(EXPORT_DIR);

            const recovery = findRecoverySession(meetingUrl);
            this.meetingKey = getMeetingKey(meetingUrl);
            if (recovery) {
                this.recoverySession = recovery.session;
                this.sessionId = recovery.session.sessionId;
                this.segmentIndex = recovery.session.segments.length;
                this.lastPlaybackTime = Math.max(0, Number(recovery.session.playbackTime) || 0);
                this.captureStrategy = recovery.session.captureStrategy || this.captureStrategy;
                this.recoveryAction = ['finalizing', 'conversion_failed'].includes(recovery.session.status)
                    ? 'finalize'
                    : 'resume';
                this.updateProgress(
                    this.recoveryAction === 'finalize'
                        ? 'Found an interrupted export; continuing MP4 conversion...'
                        : `Found an interrupted meeting; resuming near ${formatDuration(this.lastPlaybackTime)}...`,
                    10
                );
            } else {
                this.sessionId = getTimestamp();
                this.recoverySession = createRecoverySession(meetingUrl, this.sessionId);
                this.segmentIndex = 0;
                this.lastPlaybackTime = 0;
                this.recoveryAction = null;
            }

            this.outputMP4 = path.join(EXPORT_DIR, `meeting_${this.sessionId}.mp4`);
            this.publicDownloadUrl = `/exports/meeting_${this.sessionId}.mp4`;

            this.isInitialized = true;
            this.updateProgress('Environment ready', 100);
            this.currentStep = 1;
        } catch (error) {
            this.isInitialized = false;
            if (this.errorCallback) {
                this.errorCallback(error.message);
            }
            throw error;
        }
    }

    prepareNextSegment() {
        this.segmentIndex += 1;
        const fileName = `recording_${this.sessionId}_part${this.segmentIndex}.webm`;
        this.outputWebM = path.join(BASE_TEMP_DIR, fileName);

        if (fs.existsSync(this.outputWebM)) {
            fs.unlinkSync(this.outputWebM);
        }

        if (this.recoverySession) {
            this.recoverySession.status = 'recording';
            this.recoverySession.pid = process.pid;
            writeRecoverySession(this.recoverySession);
        }
    }

    persistRecoveryCheckpoint(playbackTime = this.lastPlaybackTime, duration = 0) {
        if (!this.recoverySession) return;

        this.recoverySession.pid = process.pid;
        this.recoverySession.playbackTime = Math.max(0, Number(playbackTime) || 0);
        this.recoverySession.duration = Math.max(0, Number(duration) || 0);
        this.recoverySession.segments = [...new Set([
            ...this.recoverySession.segments,
            ...this.getRecoverableWebMPaths().map((filePath) => path.basename(filePath))
        ])];
        writeRecoverySession(this.recoverySession);
    }

    async keepComputerAwake() {
        try {
            await this.sleepPrevention.start();
            this.updateProgress('Keeping the computer awake during recording...', 0);
        } catch (error) {
            console.warn(`Could not prevent computer sleep: ${error.message}`);
            this.updateProgress(`Could not prevent computer sleep: ${error.message}`, 0);
        }
    }

    async releaseSleepPrevention() {
        try {
            await this.sleepPrevention.stop();
        } catch (error) {
            console.warn(`Could not release sleep prevention: ${error.message}`);
        }
    }

    updateProgress(message, stepProgress = 0, additionalData = {}) {
        if (!this.progressCallback) return;

        const effectiveTotalSteps = this.totalSteps || 1;
        const baseProgress = (this.currentStep / effectiveTotalSteps) * 100;
        const stepContribution = (1 / effectiveTotalSteps) * stepProgress;
        const totalProgress = Math.min(Math.round(baseProgress + stepContribution), 100);

        this.progressCallback('progress', {
            message,
            step: this.currentStep,
            totalSteps: effectiveTotalSteps,
            progress: totalProgress,
            ...additionalData
        });
    }

    setCallbacks(progressCallback, errorCallback) {
        this.progressCallback = progressCallback;
        this.errorCallback = errorCallback;
    }

    async startRecording(meetingUrl) {
        try {
            assertSupportedRuntimeArchitecture();
            this.meetingUrl = meetingUrl;
            this.meetingKey = getMeetingKey(meetingUrl);
            await this.initialize(meetingUrl);
            await this.keepComputerAwake();

            if (this.recoveryAction === 'finalize') {
                const outputPath = await this.finalizeRecording();
                if (this.progressCallback) {
                    this.progressCallback('complete', {
                        message: 'Recording completed successfully',
                        filePath: outputPath,
                        downloadUrl: this.publicDownloadUrl,
                        captureStrategy: this.captureStrategy
                    });
                }
                return;
            }

            this.prepareNextSegment();

            this.updateProgress('Launching browser...', 10);
            this.browser = await puppeteer.launch({
                timeout: this.BASE_TIMEOUT,
                protocolTimeout: this.BASE_TIMEOUT,
                headless: 'new',
                args: [
                    '--no-sandbox',
                    '--disable-setuid-sandbox',
                    '--disable-background-timer-throttling',
                    '--disable-backgrounding-occluded-windows',
                    '--disable-renderer-backgrounding',
                    '--autoplay-policy=no-user-gesture-required',
                    '--use-fake-ui-for-media-stream',
                    '--enable-usermedia-screen-capturing',
                    '--allow-http-screen-capture',
                    '--auto-accept-this-tab-capture',
                    '--allow-running-insecure-content',
                    '--disable-features=IsolateOrigins,site-per-process',
                    '--enable-audio-autoplay',
                    '--disable-audio-output',
                    '--window-size=1920,1080'
                ]
            });
            this.updateProgress('Browser ready', 100);

            this.currentStep = 2;
            this.updateProgress('Preparing page...', 0);
            this.page = await this.browser.newPage();
            await this.page.setViewport({ width: 1280, height: 720 });
            await this.page.setDefaultTimeout(this.BASE_TIMEOUT);
            this.setupPageHandlers();
            this.updateProgress('Page prepared', 100);

            this.currentStep = 3;
            this.updateProgress('Accessing meeting...', 0);
            await this.page.goto(meetingUrl, { waitUntil: 'networkidle2', timeout: this.BASE_TIMEOUT });
            await sleep(3000);
            await this.ensureVideoReady();
            await this.applyPlayerStyling();
            if (this.lastPlaybackTime > 0) {
                await this.restorePlaybackPosition(this.lastPlaybackTime);
            }
            this.updateProgress('Meeting ready', 100);

            this.currentStep = 4;
            this.updateProgress('Configuring recorder...', 0);
            await this.setupRecording();
            this.updateProgress('Recorder configured', 100, {
                captureStrategy: this.captureStrategy
            });

            this.currentStep = 5;
            this.updateProgress('Recording started', 10, {
                captureStrategy: this.captureStrategy
            });
            this.startRecordingMonitor();
        } catch (error) {
            if (this.recoveryAction === 'finalize') {
                if (!this.isRecovering && this.errorCallback) this.errorCallback(error.message);
                await this.releaseSleepPrevention();
                throw error;
            }
            await this.stopRecording({ error, recovering: this.isRecovering });
            if (!this.isRecovering) {
                await this.releaseSleepPrevention();
            }
            throw error;
        }
    }

    async restorePlaybackPosition(playbackTime) {
        if (!this.page || playbackTime <= 0) return;

        await this.page.evaluate(async (targetTime) => {
            const video = document.querySelector('video');
            if (!video || !Number.isFinite(video.duration) || video.duration <= targetTime) return;

            await new Promise((resolve) => {
                const timeout = setTimeout(resolve, 10000);
                video.addEventListener('seeked', () => {
                    clearTimeout(timeout);
                    resolve();
                }, { once: true });
                video.currentTime = Math.max(0, targetTime);
            });

            try {
                await video.play();
            } catch (error) {
                console.warn('Could not resume video playback automatically:', error);
            }
        }, playbackTime);
    }

    setupPageHandlers() {
        if (!this.page) return;

        this.page.on('console', (msg) => {
            const text = msg.text();
            if (text) {
                console.log('Browser console:', text);
            }
        });

        this.page.on('error', async (err) => {
            console.error('Page error:', err);
            await this.recoverInterruptedRecording(err);
        });

        this.page.on('pageerror', async (err) => {
            console.error('Browser page error:', err);
            await this.recoverInterruptedRecording(err);
        });
    }

    async ensureVideoReady() {
        if (!this.page) throw new Error('Browser page not available');

        await this.page.waitForSelector('video', { timeout: this.BASE_TIMEOUT });
        await this.page.waitForFunction(() => {
            const video = document.querySelector('video');
            return video && !Number.isNaN(video.duration) && video.readyState >= 2;
        }, { timeout: this.BASE_TIMEOUT });
    }

    async applyPlayerStyling() {
        if (!this.page) return;

        const styleContent = `
            body, html {
                background: #000 !important;
            }
            .top-bar, .bottom-bar, .control-bar {
                opacity: 0 !important;
                pointer-events: none !important;
            }
        `;

        try {
            await this.page.addStyleTag({ content: styleContent });
        } catch (error) {
            console.warn('Failed to apply custom player styling:', error.message);
        }

        await this.page.evaluate(() => {
            const selectors = ['.top-bar', '.bottom-bar', '.control-bar'];
            selectors.forEach((selector) => {
                document.querySelectorAll(selector).forEach((el) => {
                    el.style.display = 'none';
                });
            });
        });
    }

    async setupRecording() {
        if (!this.page) throw new Error('Browser page not available');

        this.totalSize = 0;
        this.lastChunkPromise = Promise.resolve();
        this.writeStream = fs.createWriteStream(this.outputWebM);
        const segmentName = path.basename(this.outputWebM);
        if (!this.recoverySession.segments.includes(segmentName)) {
            this.recoverySession.segments.push(segmentName);
        }
        this.recoverySession.status = 'recording';
        this.persistRecoveryCheckpoint(this.lastPlaybackTime, this.recoverySession.duration);
        this.writeStream.on('error', (err) => {
            console.error('Write stream error:', err);
            if (this.errorCallback) this.errorCallback('Failed to write recording data');
        });

        await this.page.exposeFunction('saveChunk', async (chunkArray) => {
            if (!Array.isArray(chunkArray) || !this.writeStream) return false;

            const buffer = Buffer.from(chunkArray);
            this.lastChunkPromise = this.lastChunkPromise.then(() => new Promise((resolve, reject) => {
                this.writeStream.write(buffer, (err) => {
                    if (err) {
                        reject(err);
                        return;
                    }
                    resolve();
                });
            }));

            try {
                await this.lastChunkPromise;
            } catch (err) {
                console.error('Failed to persist recording chunk:', err);
                if (this.errorCallback) this.errorCallback('Failed to persist recording chunk');
                return false;
            }

            this.totalSize += buffer.length;

            if (this.progressCallback) {
                const recordedMB = (this.totalSize / (1024 * 1024)).toFixed(1);
                this.progressCallback('progress', {
                    message: `Captured ${recordedMB}MB of data`,
                    recordedBytes: this.totalSize,
                    step: this.currentStep,
                    totalSteps: this.totalSteps
                });
            }

            return true;
        });

        const recordingResult = await this.page.evaluate(async (desiredPlaybackRate) => {
            if (!window.__bbbRecorderInitialized) {
                window.__bbbRecorderInitialized = true;
            }

            const video = document.querySelector('video');
            if (!video) {
                throw new Error('Video element not found');
            }

            video.muted = false;
            video.volume = 1.0;

            if (video.readyState < 2) {
                await new Promise((resolve) => {
                    video.addEventListener('loadeddata', resolve, { once: true });
                });
            }

            try {
                await video.play();
            } catch (error) {
                console.warn('Automatic playback failed:', error);
            }

            const tryCaptureStream = () => {
                if (video.captureStream) {
                    try {
                        return video.captureStream();
                    } catch (err) {
                        console.warn('captureStream failed:', err);
                        return null;
                    }
                }
                if (video.mozCaptureStream) {
                    try {
                        return video.mozCaptureStream();
                    } catch (err) {
                        console.warn('mozCaptureStream failed:', err);
                    }
                }
                return null;
            };

            let captureStream = null;
            let strategy = 'displayMedia';

            const ensureHasVideo = (stream) => stream && stream.getVideoTracks && stream.getVideoTracks().length;

            const requestDisplayMedia = async () => navigator.mediaDevices.getDisplayMedia({
                video: {
                    frameRate: { ideal: 60, max: 60 },
                    width: { ideal: 1920 },
                    height: { ideal: 1080 },
                    displaySurface: 'browser'
                },
                audio: {
                    echoCancellation: false,
                    noiseSuppression: false,
                    channelCount: 2,
                    sampleRate: 48000,
                    sampleSize: 16
                }
            });

            try {
                captureStream = await requestDisplayMedia();
            } catch (err) {
                console.warn('getDisplayMedia failed, falling back to direct capture:', err);
            }

            if (!ensureHasVideo(captureStream)) {
                captureStream = tryCaptureStream();
                strategy = 'captureStream';
            }

            if (!ensureHasVideo(captureStream)) {
                throw new Error('Unable to capture playback stream');
            }

            const finalStream = new MediaStream();

            captureStream.getVideoTracks().forEach((track) => finalStream.addTrack(track));

            let audioAdded = false;
            const AudioContextConstructor = window.AudioContext || window.webkitAudioContext;

            if (AudioContextConstructor) {
                try {
                    const audioContext = new AudioContextConstructor();
                    if (audioContext.state === 'suspended') {
                        await audioContext.resume();
                    }

                    const destination = audioContext.createMediaStreamDestination();
                    const source = audioContext.createMediaElementSource(video);
                    source.connect(destination);
                    source.connect(audioContext.destination);

                    window.__bbbRecorderAudioContext = audioContext;
                    window.__bbbRecorderAudioSource = source;
                    window.__bbbRecorderAudioDestination = destination;

                    destination.stream.getAudioTracks().forEach((track) => {
                        finalStream.addTrack(track);
                        audioAdded = true;
                    });
                } catch (audioErr) {
                    console.warn('Failed to capture audio from media element:', audioErr);
                }
            }

            if (!audioAdded) {
                const audioTracks = captureStream.getAudioTracks ? captureStream.getAudioTracks() : [];
                audioTracks.forEach((track) => {
                    finalStream.addTrack(track);
                    audioAdded = true;
                });
            }

            window.mediaRecorder = new MediaRecorder(finalStream, {
                mimeType: 'video/webm;codecs=vp8,opus',
                videoBitsPerSecond: 8_000_000,
                audioBitsPerSecond: 256_000
            });

            window.__bbbRecorderStopPromise = new Promise((resolve, reject) => {
                window.mediaRecorder.onstop = () => resolve(true);
                window.mediaRecorder.onerror = (event) => reject(event.error || new Error('MediaRecorder error'));
            });

            window.mediaRecorder.ondataavailable = async (event) => {
                if (!event.data || !event.data.size) return;
                const uint8array = new Uint8Array(await event.data.arrayBuffer());
                window.saveChunk(Array.from(uint8array)).catch((error) => {
                    console.error('Failed to forward recording chunk:', error);
                });
            };

            window.__bbbRecorderStream = captureStream;
            window.mediaRecorder.start(5000);
            return {
                started: true,
                strategy
            };
        });

        if (!recordingResult?.started) {
            throw new Error('Failed to start recording');
        }

        this.captureStrategy = recordingResult.strategy || 'captureStream';
        if (this.recoverySession) {
            this.recoverySession.captureStrategy = this.captureStrategy;
            this.persistRecoveryCheckpoint(this.lastPlaybackTime, this.recoverySession.duration);
        }

        this.updateProgress(
            this.captureStrategy === 'displayMedia'
                ? 'Recording via tab capture'
                : 'Recording via direct media capture',
            70,
            { captureStrategy: this.captureStrategy }
        );

        await this.ensureVideoPlaying();
    }

    async ensureVideoPlaying() {
        if (!this.page) return;

        const retries = 5;
        for (let attempt = 0; attempt < retries; attempt += 1) {
            const playing = await this.page.evaluate(async () => {
                const video = document.querySelector('video');
                if (!video) return false;

                const playButton = document.querySelector('button[aria-label="Play"]');
                if (playButton) {
                    playButton.click();
                }

                try {
                    await video.play();
                } catch (error) {
                    console.warn('Retrying playback after failure:', error);
                }

                video.muted = false;
                video.volume = 1.0;

                return !video.paused;
            });

            if (playing) {
                return;
            }

            await sleep(2000);
        }

        throw new Error('Unable to start video playback automatically');
    }

    startRecordingMonitor() {
        if (!this.page) return;

        const interval = 5000;
        this.lastPlaybackProgressAt = Date.now();

        this.monitorInterval = setInterval(async () => {
            if (this.isStopping) return;

            try {
                const status = await this.page.evaluate(() => {
                    const video = document.querySelector('video');
                    if (!video) {
                        return null;
                    }

                    return {
                        currentTime: video.currentTime || 0,
                        duration: video.duration || 0,
                        ended: Boolean(video.ended)
                    };
                });

                if (!status) {
                    await this.recoverInterruptedRecording(new Error('Video element disappeared'));
                    return;
                }

                const { currentTime, duration, ended } = status;
                const playbackPercent = duration ? Math.min(100, Math.round((currentTime / duration) * 100)) : 0;
                const now = Date.now();

                if (currentTime > this.lastPlaybackTime + 0.25) {
                    this.lastPlaybackTime = currentTime;
                    this.lastPlaybackProgressAt = now;
                } else if (now - this.lastPlaybackProgressAt > this.maxPlaybackStallMs) {
                    const error = new Error('Video playback appears to be stalled');
                    await this.recoverInterruptedRecording(error);
                    return;
                }

                this.persistRecoveryCheckpoint(this.lastPlaybackTime, duration);

                if (this.progressCallback) {
                    this.progressCallback('progress', {
                        message: `Recording in progress (${playbackPercent}% of playback)`,
                        currentTime,
                        duration,
                        progress: Math.min(99, playbackPercent),
                        step: this.totalSteps - 1,
                        totalSteps: this.totalSteps,
                        captureStrategy: this.captureStrategy
                    });
                }

                if (ended) {
                    await this.stopRecording({ reason: 'Video playback finished' });
                    return;
                }

                const isConnected = await this.page.evaluate(() => navigator.onLine);
                if (!isConnected) {
                    await this.recoverInterruptedRecording(new Error('Network connection lost during recording'));
                }
            } catch (error) {
                console.error('Monitor error:', error);
                await this.recoverInterruptedRecording(error);
            }
        }, interval);
    }

    async recoverInterruptedRecording(error) {
        if (this.isStopping || this.isRecovering) return;
        if (!this.meetingUrl) {
            await this.stopRecording({ error });
            await this.releaseSleepPrevention();
            return;
        }

        this.isRecovering = true;
        let latestError = error;
        await this.stopRecording({ error: latestError, recovering: true });

        for (let attempt = 1; attempt <= this.maxRecoveryAttempts; attempt += 1) {
            this.isStopping = false;
            const delayMs = Math.min(5000 * (2 ** (attempt - 1)), 30000);
            this.updateProgress(
                `Recording interrupted. Reconnecting in ${Math.ceil(delayMs / 1000)}s (attempt ${attempt}/${this.maxRecoveryAttempts})...`,
                0
            );
            await sleep(delayMs);

            try {
                await this.startRecording(this.meetingUrl);
                this.isRecovering = false;
                return;
            } catch (retryError) {
                latestError = retryError;
                console.warn(`Recording resume attempt ${attempt} failed: ${retryError.message}`);
            }
        }

        this.isRecovering = false;
        this.isStopping = false;
        await this.stopRecording({ error: latestError });
        await this.releaseSleepPrevention();
    }

    async stopRecording({ reason, error, recovering = false } = {}) {
        if (this.isStopping) return;
        this.isStopping = true;

        if (this.monitorInterval) {
            clearInterval(this.monitorInterval);
            this.monitorInterval = null;
        }

        if (this.page) {
            try {
                const playbackState = await this.page.evaluate(() => {
                    const video = document.querySelector('video');
                    return video
                        ? { currentTime: video.currentTime || 0, duration: video.duration || 0 }
                        : null;
                });
                if (playbackState) {
                    this.lastPlaybackTime = Math.max(this.lastPlaybackTime, playbackState.currentTime);
                    this.persistRecoveryCheckpoint(this.lastPlaybackTime, playbackState.duration);
                }
            } catch {
                // Keep the most recent checkpoint if the page is already unavailable.
            }
        }

        if (reason && this.progressCallback) {
            this.progressCallback('progress', {
                message: reason,
                step: this.totalSteps - 1,
                totalSteps: this.totalSteps,
                progress: 99
            });
        }

        try {
            if (this.page) {
                await this.page.evaluate(async () => {
                    if (window.mediaRecorder && window.mediaRecorder.state !== 'inactive') {
                        try {
                            if (window.__bbbRecorderStopPromise) {
                                window.mediaRecorder.stop();
                                await window.__bbbRecorderStopPromise;
                            } else {
                                window.mediaRecorder.stop();
                                await new Promise((resolve) => {
                                    window.mediaRecorder.onstop = () => resolve(true);
                                });
                            }
                        } catch (err) {
                            console.error('Failed to stop media recorder:', err);
                        }
                    }
                    if (window.__bbbRecorderStream) {
                        try {
                            window.__bbbRecorderStream.getTracks().forEach((track) => track.stop());
                        } catch (streamErr) {
                            console.warn('Failed to stop capture tracks:', streamErr);
                        }
                        window.__bbbRecorderStream = null;
                    }
                    if (window.__bbbRecorderAudioSource) {
                        try {
                            window.__bbbRecorderAudioSource.disconnect();
                        } catch (disconnectErr) {
                            console.warn('Failed to disconnect audio source:', disconnectErr);
                        }
                        window.__bbbRecorderAudioSource = null;
                    }
                    if (window.__bbbRecorderAudioDestination) {
                        window.__bbbRecorderAudioDestination = null;
                    }
                    if (window.__bbbRecorderAudioContext) {
                        try {
                            window.__bbbRecorderAudioContext.close();
                        } catch (ctxErr) {
                            console.warn('Failed to close audio context:', ctxErr);
                        }
                        window.__bbbRecorderAudioContext = null;
                    }
                });
            }
        } catch (stopError) {
            console.error('Error while stopping recorder:', stopError);
        }

        try {
            await this.lastChunkPromise;
        } catch (chunkError) {
            console.error('Error waiting for pending chunk writes:', chunkError);
        }

        if (this.writeStream) {
            await new Promise((resolve, reject) => {
                this.writeStream.end(() => resolve());
                this.writeStream.once('error', reject);
            }).catch((streamError) => {
                console.error('Error closing write stream:', streamError);
            });
            this.writeStream = null;
        }

        if (this.browser) {
            try {
                await this.browser.close();
            } catch (closeError) {
                console.error('Error closing browser:', closeError);
            }
        }
        this.browser = null;
        this.page = null;

        if (error) {
            if (this.recoverySession) {
                this.recoverySession.status = 'interrupted';
                this.persistRecoveryCheckpoint();
            }

            const recoverablePaths = this.getRecoverableWebMPaths();
            const message = error.message || String(error);
            if (recoverablePaths.length) {
                console.error(`Recording data preserved at: ${recoverablePaths.join(', ')}`);
            } else if (!recovering) {
                this.cleanupTempFiles();
                if (this.recoverySession) {
                    removeRecoverySession(this.recoverySession.sessionId);
                    this.recoverySession = null;
                }
            }

            if (recovering) {
                this.updateProgress('Saved checkpoint. Preparing to resume the meeting...', 0);
                return;
            }

            if (this.errorCallback) {
                this.errorCallback(
                    recoverablePaths.length
                        ? `${message}. ${recoverablePaths.length} WebM segment(s) preserved. Start the same meeting URL again to resume.`
                        : message
                );
            }
            await this.releaseSleepPrevention();
            return;
        }

        try {
            const outputPath = await this.finalizeRecording();
            if (this.progressCallback) {
                this.progressCallback('complete', {
                    message: 'Recording completed successfully',
                    filePath: outputPath,
                    downloadUrl: this.publicDownloadUrl,
                    captureStrategy: this.captureStrategy
                });
            }
        } catch (conversionError) {
            console.error('Conversion error:', conversionError);
            const recoverablePaths = this.getRecoverableWebMPaths();
            if (this.recoverySession) {
                this.recoverySession.status = 'conversion_failed';
                writeRecoverySession(this.recoverySession);
            }
            if (recoverablePaths.length) {
                console.error(`Recording data preserved at: ${recoverablePaths.join(', ')}`);
            }
            if (this.errorCallback) {
                this.errorCallback(
                    recoverablePaths.length
                        ? `${conversionError.message}. ${recoverablePaths.length} WebM segment(s) preserved; retry the same meeting URL to retry export.`
                        : conversionError.message
                );
            }
            await this.releaseSleepPrevention();
        }
    }

    async finalizeRecording() {
        if (this.recoverySession) {
            this.recoverySession.status = 'finalizing';
            this.persistRecoveryCheckpoint();
        }

        try {
            const outputPath = await this.convertSegmentsToMP4();
            this.cleanupTempFiles();
            if (this.recoverySession) {
                removeRecoverySession(this.recoverySession.sessionId);
                this.recoverySession = null;
            }
            this.recoveryAction = null;
            await this.releaseSleepPrevention();
            return outputPath;
        } catch (error) {
            if (this.recoverySession) {
                this.recoverySession.status = 'conversion_failed';
                writeRecoverySession(this.recoverySession);
            }
            await this.releaseSleepPrevention();
            throw error;
        }
    }

    async convertWebMFile(inputPath, outputPath) {
        const resolvedInputPath = path.resolve(inputPath);
        const parsedInputPath = path.parse(resolvedInputPath);
        const resolvedOutputPath = outputPath
            ? path.resolve(outputPath)
            : path.join(parsedInputPath.dir, `${parsedInputPath.name}.mp4`);

        if (resolvedInputPath === resolvedOutputPath) {
            throw new Error('Input and output paths must be different');
        }

        ensureDir(path.dirname(resolvedOutputPath));
        return this.convertToMP4(resolvedInputPath, resolvedOutputPath);
    }

    async convertSegmentsToMP4() {
        const segmentPaths = this.getRecoverableWebMPaths();
        if (!segmentPaths.length) {
            throw new Error('No recorded video segments were found to convert');
        }

        if (segmentPaths.length === 1) {
            return this.convertToMP4(segmentPaths[0], this.outputMP4);
        }

        const concatListPath = path.join(BASE_TEMP_DIR, `concat_${this.sessionId}.ffconcat`);
        const listContents = segmentPaths
            .map((segmentPath) => `file '${segmentPath.replace(/'/g, "'\\''")}'`)
            .join('\n');

        fs.writeFileSync(concatListPath, `${listContents}\n`);
        try {
            return await this.convertToMP4(concatListPath, this.outputMP4, { concat: true });
        } finally {
            try {
                fs.unlinkSync(concatListPath);
            } catch (error) {
                if (error.code !== 'ENOENT') {
                    console.warn(`Could not remove FFmpeg segment list: ${error.message}`);
                }
            }
        }
    }

    async convertToMP4(inputPath = this.outputWebM, outputPath = this.outputMP4, { concat = false } = {}) {
        if (!inputPath || !fs.existsSync(inputPath)) {
            throw new Error('No recording data found to convert');
        }

        if (!outputPath) {
            throw new Error('No MP4 output path was provided');
        }

        const inputPaths = concat ? this.getRecoverableWebMPaths() : [inputPath];
        const inputSize = inputPaths.reduce((total, filePath) => {
            try {
                return total + fs.statSync(filePath).size;
            } catch {
                return total;
            }
        }, 0);
        if (!inputSize) {
            throw new Error('Recorded file is empty');
        }

        if (this.progressCallback) {
            this.progressCallback('progress', {
                message: 'Converting recording to MP4...'
            });
        }

        const ffmpegPath = resolveFFmpegPath();
        this.updateProgress(`Using FFmpeg: ${ffmpegPath}`);

        await new Promise((resolve, reject) => {
            const ffmpegArgs = [
                '-y',
                ...(concat ? ['-f', 'concat', '-safe', '0'] : []),
                '-i', inputPath,
                '-vf', `fps=${FFMPEG_OUTPUT_FPS}`,
                '-c:v', 'libx264',
                '-preset', FFMPEG_PRESET,
                '-crf', FFMPEG_CRF,
                '-threads', '0',
                '-c:a', 'aac',
                '-b:a', FFMPEG_AUDIO_BITRATE,
                '-movflags', '+faststart',
                outputPath
            ];

            const ffmpeg = spawn(ffmpegPath, ffmpegArgs, { stdio: ['ignore', 'ignore', 'pipe'] });

            let stderr = '';
            let inputDurationSeconds = null;
            const conversionStartedAt = Date.now();
            ffmpeg.stderr.on('data', (data) => {
                const message = data.toString();
                stderr += message;

                const durationMatch = message.match(/Duration:\s*(\d+:\d+:\d+(?:\.\d+)?)/);
                if (durationMatch) {
                    inputDurationSeconds = parseFfmpegTimestamp(durationMatch[1]);
                }

                const timeMatch = message.match(/time=(\d+:\d+:\d+\.\d+)/);
                if (timeMatch && this.progressCallback) {
                    const encodedSeconds = parseFfmpegTimestamp(timeMatch[1]);
                    if (inputDurationSeconds && encodedSeconds !== null) {
                        const conversionPercent = Math.min(99, Math.max(0, Math.round((encodedSeconds / inputDurationSeconds) * 100)));
                        const elapsedSeconds = (Date.now() - conversionStartedAt) / 1000;
                        const etaSeconds = conversionPercent > 0
                            ? (elapsedSeconds / conversionPercent) * (100 - conversionPercent)
                            : null;

                        this.progressCallback('progress', {
                            message: `Converting to MP4... ${conversionPercent}% (ETA ${formatDuration(etaSeconds)})`,
                            progress: Math.min(99, 90 + Math.round(conversionPercent * 0.09)),
                            step: this.totalSteps,
                            totalSteps: this.totalSteps
                        });
                        return;
                    }

                    this.progressCallback('progress', {
                        message: `FFmpeg processing... ${timeMatch[1]}`
                    });
                }
            });

            ffmpeg.on('error', (err) => {
                reject(new Error(`FFmpeg error: ${err.message}`));
            });

            const fileSizeMB = inputSize / (1024 * 1024);
            const estimatedDurationMs = Math.max(this.BASE_TIMEOUT, fileSizeMB * 10000 * 5);
            const timeout = setTimeout(() => {
                try {
                    ffmpeg.kill('SIGKILL');
                } catch (killError) {
                    console.error('Failed to terminate FFmpeg:', killError);
                }
                reject(new Error('FFmpeg process timed out'));
            }, estimatedDurationMs);

            ffmpeg.on('close', (code) => {
                clearTimeout(timeout);
                if (code === 0) {
                    resolve();
                } else {
                    reject(new Error(`FFmpeg exited with code ${code}: ${stderr}`));
                }
            });
        });

        return outputPath;
    }

    cleanupTempFiles() {
        for (const filePath of this.getRecoverableWebMPaths()) {
            try {
                fs.unlinkSync(filePath);
            } catch (error) {
                if (error.code !== 'ENOENT') {
                    console.warn(`Failed to remove temporary recording file ${filePath}: ${error.message}`);
                }
            }
        }
    }

    getRecoverableWebMPaths() {
        const segmentNames = this.recoverySession?.segments || [];
        const candidates = [
            ...segmentNames
                .filter((segmentName) =>
                    typeof segmentName === 'string' &&
                    path.basename(segmentName) === segmentName &&
                    /^recording_[\w-]+_part\d+\.webm$/.test(segmentName)
                )
                .map((segmentName) => path.join(BASE_TEMP_DIR, segmentName)),
            this.outputWebM
        ].filter(Boolean);

        return [...new Set(candidates)].filter((filePath) => {
            try {
                return fs.statSync(filePath).size > 0;
            } catch {
                return false;
            }
        });
    }

    getRecoverableWebMPath() {
        if (!this.outputWebM || !fs.existsSync(this.outputWebM)) return null;

        try {
            return fs.statSync(this.outputWebM).size > 0 ? this.outputWebM : null;
        } catch {
            return null;
        }
    }
}

module.exports = Recorder;
module.exports.parseFfmpegTimestamp = parseFfmpegTimestamp;
module.exports.formatDuration = formatDuration;
module.exports.isAppleSiliconHostUsingIntelNode = isAppleSiliconHostUsingIntelNode;
module.exports.assertSupportedRuntimeArchitecture = assertSupportedRuntimeArchitecture;

const fs = require('fs');
const path = require('path');
const { buildSessionSystemPrompt } = require('./prompts');
const personalContextStorage = require('./personalContextStorage');
const { sendToRenderer, initializeNewSession, saveConversationTurn, sendToOpenRouter } = require('./gemini');
const {
    ensureNativeBinary,
    ensureLlamaModel,
    ensureWhisperModel,
    getAvailablePort,
    getModelsDirectory,
    startNativeServer,
    stopNativeServer,
    waitForServer,
} = require('./native-ai-runtime');
const { LatestTaskQueue, createStreamDeadline, createRestartPolicy, describeAnswerError } = require('./reliability');
const { PreRollBuffer } = require('./audioPreRoll');
const { stripNonSpeechTags } = require('./transcriptCleanup');

let llamaProcess = null;
let llamaBaseUrl = null;
let llamaModel = null;
let whisperProcess = null;
let whisperBaseUrl = null;
let localConversationHistory = [];
let currentSystemPrompt = null;
let isLocalActive = false;
let initializationController = null;
let llamaCacheSnapshot = new Set();

let isSpeaking = false;
let speechBuffers = [];
let silenceFrameCount = 0;
let speechFrameCount = 0;
let speechPreRollBytes = 0;
// Audio kept from just before speech is detected so the first words are not clipped.
const PRE_ROLL_MS = 1000;
const preRoll = new PreRollBuffer(16000 * 2 * (PRE_ROLL_MS / 1000));
// 'llama' = fully local answers; 'openrouter' = Whisper STT + OpenRouter answers
let answerBackend = 'llama';

// Whisper can take a while on long segments with larger models, but never this long.
const WHISPER_REQUEST_TIMEOUT_MS = 30000;
// Local Llama needs longer than hosted models for the first prompt evaluation.
const LLAMA_DEADLINE = { firstTokenMs: 60000, idleMs: 30000, totalMs: 180000 };

// Questions heard while an answer is still streaming are queued (and merged) instead of dropped.
const answerQueue = new LatestTaskQueue(runAnswer, {
    merge: (pending, next) => `${pending}\n${next}`,
    onError: error => {
        console.error('[LocalAI] Answer failed:', error);
        sendToRenderer('update-status', describeAnswerError(error));
    },
});

async function runAnswer(transcription) {
    if (!isLocalActive) return;
    sendToRenderer('update-status', 'Generating response...');
    const answerStartedAt = Date.now();
    if (answerBackend === 'openrouter') {
        console.log('[LocalAI] Routing transcription to OpenRouter:', transcription);
        await sendToOpenRouter(transcription);
    } else {
        await sendToLlama(transcription);
    }
    console.log('[LocalAI] Answer generation latency:', `${Date.now() - answerStartedAt}ms`);
}

function enqueueAnswer(transcription) {
    const result = answerQueue.push(transcription);
    if (result === 'queued') {
        console.log('[LocalAI] Queued question until the current answer finishes:', transcription);
        sendToRenderer('update-status', 'Generating response... (next question queued)');
    }
    return result;
}

// Native helper supervision: restart Whisper/Llama if they die mid-session.
const nativeRestartPolicies = {
    whisper: createRestartPolicy({ maxRestarts: 3, windowMs: 120000, baseDelayMs: 500 }),
    llama: createRestartPolicy({ maxRestarts: 2, windowMs: 300000, baseDelayMs: 1000 }),
};
let nativeServerFiles = { whisper: null, llama: null };
let nativeRestartTimers = { whisper: null, llama: null };

const VAD_MODES = {
    NORMAL: { energyThreshold: 0.01, speechFramesRequired: 3, silenceFramesRequired: 30 },
    LOW_BITRATE: { energyThreshold: 0.008, speechFramesRequired: 4, silenceFramesRequired: 35 },
    AGGRESSIVE: { energyThreshold: 0.015, speechFramesRequired: 2, silenceFramesRequired: 20 },
    // Slightly stricter than before: tiny Whisper models invent phrases on low-energy noise.
    VERY_AGGRESSIVE: { energyThreshold: 0.028, speechFramesRequired: 4, silenceFramesRequired: 8 },
};

// Common Whisper hallucinations (especially tiny.en) on silence / UI noise / music.
const WHISPER_HALLUCINATION_PATTERNS = [
    /^tell me about yourself\.?$/i,
    /^thanks for watching\.?$/i,
    /^thank you for watching\.?$/i,
    /^thank you\.?$/i,
    /^thanks\.?$/i,
    /^please subscribe\.?$/i,
    /^subscribe to (my|the) channel\.?$/i,
    /^like and subscribe\.?$/i,
    /^\[?\s*(music|applause|silence|blank_audio|inaudible)\s*\]?$/i,
    /^(you|the end|goodbye|bye)\.?$/i,
    /^\.+$/,
];

// Exact example lines from the interview system prompt — never treat as live audio.
const PROMPT_EXAMPLE_PHRASES = ['tell me about yourself', "what's your experience with react?", 'why do you want to work here?'];

let vadConfig = VAD_MODES.VERY_AGGRESSIVE;
let resampleRemainder = Buffer.alloc(0);
let lastAcceptedTranscription = '';
let lastAcceptedAt = 0;

function normalizeTranscription(text) {
    return (text || '').trim().toLowerCase().replace(/[“”]/g, '"').replace(/\s+/g, ' ');
}

function isHallucinatedTranscription(text) {
    const normalized = normalizeTranscription(text);
    if (!normalized || normalized.length < 3) return true;
    if (WHISPER_HALLUCINATION_PATTERNS.some(pattern => pattern.test(normalized))) return true;
    if (PROMPT_EXAMPLE_PHRASES.includes(normalized.replace(/["']/g, ''))) return true;

    // Reject near-instant repeats of the same line (common with tiny Whisper loops).
    const now = Date.now();
    if (normalized === lastAcceptedTranscription && now - lastAcceptedAt < 15000) {
        return true;
    }

    return false;
}

function resample24kTo16k(inputBuffer) {
    const combined = Buffer.concat([resampleRemainder, inputBuffer]);
    const inputSamples = Math.floor(combined.length / 2);
    const outputSamples = Math.floor((inputSamples * 2) / 3);
    const outputBuffer = Buffer.alloc(outputSamples * 2);

    for (let i = 0; i < outputSamples; i++) {
        const sourcePosition = (i * 3) / 2;
        const sourceIndex = Math.floor(sourcePosition);
        const fraction = sourcePosition - sourceIndex;
        const firstSample = combined.readInt16LE(sourceIndex * 2);
        const secondSample = sourceIndex + 1 < inputSamples ? combined.readInt16LE((sourceIndex + 1) * 2) : firstSample;
        const interpolated = Math.round(firstSample + fraction * (secondSample - firstSample));
        outputBuffer.writeInt16LE(Math.max(-32768, Math.min(32767, interpolated)), i * 2);
    }

    const consumedInputSamples = Math.ceil((outputSamples * 3) / 2);
    const remainderStart = consumedInputSamples * 2;
    resampleRemainder = remainderStart < combined.length ? combined.slice(remainderStart) : Buffer.alloc(0);

    return outputBuffer;
}

function calculateRms(pcm16Buffer) {
    const samples = pcm16Buffer.length / 2;
    if (samples === 0) return 0;

    let sumSquares = 0;
    for (let i = 0; i < samples; i++) {
        const sample = pcm16Buffer.readInt16LE(i * 2) / 32768;
        sumSquares += sample * sample;
    }

    return Math.sqrt(sumSquares / samples);
}

function processVad(pcm16kBuffer) {
    const rms = calculateRms(pcm16kBuffer);
    const isVoice = rms > vadConfig.energyThreshold;

    if (isVoice) {
        speechFrameCount += 1;
        silenceFrameCount = 0;

        if (!isSpeaking && speechFrameCount >= vadConfig.speechFramesRequired) {
            isSpeaking = true;
            const lead = preRoll.take();
            speechPreRollBytes = lead.length;
            speechBuffers = lead.length > 0 ? [lead] : [];
            console.log('[LocalAI] Speech started (RMS:', rms.toFixed(4), ')');
            sendToRenderer('update-status', 'Listening... (speech detected)');
        }
    } else {
        silenceFrameCount += 1;
        speechFrameCount = 0;

        if (isSpeaking && silenceFrameCount >= vadConfig.silenceFramesRequired) {
            isSpeaking = false;
            const audioData = Buffer.concat(speechBuffers);
            const leadBytes = speechPreRollBytes;
            speechBuffers = [];
            speechPreRollBytes = 0;
            console.log('[LocalAI] Speech ended, accumulated', audioData.length, 'bytes (pre-roll', leadBytes, ')');
            sendToRenderer('update-status', 'Transcribing...');
            handleSpeechEnd(audioData, leadBytes);
            return;
        }
    }

    if (isSpeaking) {
        speechBuffers.push(Buffer.from(pcm16kBuffer));
    } else {
        preRoll.push(pcm16kBuffer);
    }
}

function createWavBuffer(pcm16Buffer) {
    const header = Buffer.alloc(44);
    const byteRate = 16000 * 2;

    header.write('RIFF', 0);
    header.writeUInt32LE(36 + pcm16Buffer.length, 4);
    header.write('WAVE', 8);
    header.write('fmt ', 12);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(1, 22);
    header.writeUInt32LE(16000, 24);
    header.writeUInt32LE(byteRate, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write('data', 36);
    header.writeUInt32LE(pcm16Buffer.length, 40);

    return Buffer.concat([header, pcm16Buffer]);
}

async function transcribeAudio(pcm16kBuffer) {
    if (!whisperBaseUrl) {
        throw new Error('Whisper server is not running');
    }

    const wavBuffer = createWavBuffer(pcm16kBuffer);
    const formData = new FormData();
    formData.append('file', new Blob([wavBuffer], { type: 'audio/wav' }), 'speech.wav');
    formData.append('response_format', 'json');
    formData.append('temperature', '0.0');
    formData.append('language', 'en');

    let response;
    try {
        response = await fetch(`${whisperBaseUrl}/inference`, {
            method: 'POST',
            body: formData,
            signal: AbortSignal.timeout(WHISPER_REQUEST_TIMEOUT_MS),
        });
    } catch (error) {
        if (error.name === 'TimeoutError' || error.name === 'AbortError') {
            // A hung Whisper server never recovers by itself; recycle it.
            restartNativeServer('whisper', 'inference timed out');
            throw new Error(`Whisper did not respond within ${WHISPER_REQUEST_TIMEOUT_MS / 1000}s`);
        }
        throw error;
    }

    if (!response.ok) {
        throw new Error(`Whisper server returned HTTP ${response.status}`);
    }

    const result = await response.json();
    const text = result.text?.trim() || '';
    console.log('[LocalAI] Transcription:', text);
    return text;
}

async function handleSpeechEnd(audioData, preRollBytes = 0) {
    if (!isLocalActive) return;
    const speechEndAt = Date.now();
    // Gate on the detected speech only; the pre-roll is mostly quiet lead-in and would
    // otherwise pad short noise past the length check and dilute the energy check.
    const detectedSpeech = preRollBytes > 0 ? audioData.subarray(preRollBytes) : audioData;

    // Require ~0.75s of 16 kHz mono PCM before asking Whisper (cuts silence hallucinations).
    if (detectedSpeech.length < 24000) {
        console.log('[LocalAI] Audio too short, skipping');
        sendToRenderer('update-status', 'Listening...');
        return;
    }

    const segmentRms = calculateRms(detectedSpeech);
    if (segmentRms < vadConfig.energyThreshold * 0.85) {
        console.log('[LocalAI] Segment energy too low, skipping (RMS:', segmentRms.toFixed(4), ')');
        sendToRenderer('update-status', 'Listening...');
        return;
    }

    try {
        const transcription = stripNonSpeechTags(await transcribeAudio(audioData));
        console.log('[LocalAI] Speech-to-text latency:', `${Date.now() - speechEndAt}ms`);

        if (!transcription || transcription.length < 2) {
            console.log('[LocalAI] Empty transcription, skipping');
            sendToRenderer('update-status', 'Listening...');
            return;
        }

        if (isHallucinatedTranscription(transcription)) {
            console.log('[LocalAI] Ignoring hallucinated / example transcription:', transcription);
            sendToRenderer('update-status', 'Listening...');
            return;
        }

        lastAcceptedTranscription = normalizeTranscription(transcription);
        lastAcceptedAt = Date.now();

        enqueueAnswer(transcription);
    } catch (error) {
        console.error('[LocalAI] Transcription error:', error);
        sendToRenderer('update-status', 'Transcription error: ' + error.message);
    }
}

async function readStreamingResponse(response, onText, onChunk = null) {
    const decoder = new TextDecoder();
    let pendingText = '';
    let fullText = '';

    for await (const chunk of response.body) {
        if (onChunk) onChunk();
        pendingText += decoder.decode(chunk, { stream: true });
        const lines = pendingText.split('\n');
        pendingText = lines.pop() || '';

        for (const line of lines) {
            if (!line.startsWith('data: ')) continue;

            const data = line.slice(6).trim();
            if (!data || data === '[DONE]') continue;

            let event;
            try {
                event = JSON.parse(data);
            } catch {
                continue;
            }
            const token = event.choices?.[0]?.delta?.content || '';
            if (!token) continue;

            fullText += token;
            onText(fullText);
        }
    }

    return fullText;
}

async function requestLlama(messages, onText) {
    if (!llamaBaseUrl) {
        throw new Error('Llama server is not running');
    }

    const deadline = createStreamDeadline(LLAMA_DEADLINE);
    let receivedText = false;
    try {
        const response = await fetch(`${llamaBaseUrl}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: 'local',
                messages,
                stream: true,
                max_tokens: 2048,
                chat_template_kwargs: {
                    enable_thinking: false,
                },
            }),
            signal: deadline.signal,
        });

        if (!response.ok || !response.body) {
            const errorText = await response.text().catch(() => '');
            throw new Error(`Llama server returned HTTP ${response.status}: ${errorText}`);
        }

        return await readStreamingResponse(
            response,
            text => {
                if (!receivedText) {
                    receivedText = true;
                    deadline.firstToken();
                }
                onText(text);
            },
            deadline.activity
        );
    } catch (error) {
        throw deadline.timeoutError || error;
    } finally {
        deadline.dispose();
    }
}

async function sendToLlama(transcription) {
    localConversationHistory.push({
        role: 'user',
        content: transcription.trim(),
    });

    if (localConversationHistory.length > 20) {
        localConversationHistory = localConversationHistory.slice(-20);
    }

    try {
        const messages = [{ role: 'system', content: currentSystemPrompt || 'You are a helpful assistant.' }, ...localConversationHistory];

        let isFirst = true;
        const fullText = await requestLlama(messages, text => {
            sendToRenderer(isFirst ? 'new-response' : 'update-response', text);
            isFirst = false;
        });

        if (fullText.trim()) {
            localConversationHistory.push({
                role: 'assistant',
                content: fullText.trim(),
            });
            saveConversationTurn(transcription, fullText);
        }

        console.log('[LocalAI] Llama response completed');
        sendToRenderer('update-status', 'Listening...');
    } catch (error) {
        console.error('[LocalAI] Llama error:', error);
        sendToRenderer('update-status', 'Local AI error: ' + error.message);
        throw error;
    }
}

function formatDownloadStatus(label, progress) {
    if (!progress.expectedBytes) {
        return `Downloading ${label}...`;
    }

    const percentage = Math.floor((progress.downloadedBytes / progress.expectedBytes) * 100);
    return `Downloading ${label}... ${percentage}%`;
}

function sendDownloadProgress(label, progress = null) {
    const percentage = progress?.expectedBytes ? Math.min(100, Math.floor((progress.downloadedBytes / progress.expectedBytes) * 100)) : null;
    sendToRenderer('local-ai-download-progress', {
        active: true,
        label,
        percentage,
    });
}

function getDirectoryEntries(directoryPath) {
    if (!fs.existsSync(directoryPath)) {
        return new Set();
    }

    const entries = new Set();
    const visit = currentPath => {
        for (const entry of fs.readdirSync(currentPath, { withFileTypes: true })) {
            const entryPath = path.join(currentPath, entry.name);
            entries.add(entryPath);
            if (entry.isDirectory()) {
                visit(entryPath);
            }
        }
    };

    visit(directoryPath);
    return entries;
}

function removeNewLlamaCacheEntries() {
    const cacheDirectory = path.join(getModelsDirectory(), 'llama');
    const currentEntries = Array.from(getDirectoryEntries(cacheDirectory));
    currentEntries.sort((first, second) => second.length - first.length);

    for (const entryPath of currentEntries) {
        if (!llamaCacheSnapshot.has(entryPath)) {
            fs.rmSync(entryPath, { recursive: true, force: true });
        }
    }
}

async function prepareWhisperFiles(whisperModel, signal) {
    const binaryProgress = label => progress => {
        sendToRenderer('update-status', formatDownloadStatus(label, progress));
        sendDownloadProgress(label, progress);
    };

    sendDownloadProgress('Checking Whisper runner');
    const whisperBinaryPath = await ensureNativeBinary('whisper', binaryProgress('Whisper runner'), signal);

    let whisperModelPath;
    sendToRenderer('whisper-downloading', true);
    try {
        sendDownloadProgress('Checking Whisper model');
        whisperModelPath = await ensureWhisperModel(whisperModel, binaryProgress('Whisper model'), signal);
    } finally {
        sendToRenderer('whisper-downloading', false);
    }

    return { whisperBinaryPath, whisperModelPath };
}

async function prepareNativeFiles(llamaModelReference, whisperModel, signal) {
    const binaryProgress = label => progress => {
        sendToRenderer('update-status', formatDownloadStatus(label, progress));
        sendDownloadProgress(label, progress);
    };

    sendDownloadProgress('Checking Llama runner');
    const llamaBinaryPath = await ensureNativeBinary('llama', binaryProgress('Llama runner'), signal);

    const whisperFiles = await prepareWhisperFiles(whisperModel, signal);

    sendDownloadProgress('Checking language model');
    const llamaFiles = await ensureLlamaModel(llamaModelReference, binaryProgress('Language model'), binaryProgress('Vision model'), signal);
    return {
        llamaBinaryPath,
        whisperBinaryPath: whisperFiles.whisperBinaryPath,
        whisperModelPath: whisperFiles.whisperModelPath,
        llamaModelPath: llamaFiles.modelPath,
        projectorPath: llamaFiles.projectorPath,
    };
}

function validatePreparedNativeFiles(nativeFiles) {
    const requiredFiles = [
        ['Llama runner', nativeFiles.llamaBinaryPath],
        ['Whisper runner', nativeFiles.whisperBinaryPath],
        ['Whisper model', nativeFiles.whisperModelPath],
        ['Language model', nativeFiles.llamaModelPath],
        ['Vision model', nativeFiles.projectorPath],
    ];

    for (const [label, filePath] of requiredFiles) {
        if (!filePath || !fs.existsSync(filePath)) {
            throw new Error(`${label} path is invalid: ${filePath}`);
        }
    }
}

function superviseNativeProcess(kind, childProcess) {
    childProcess.once('exit', code => {
        const current = kind === 'whisper' ? whisperProcess : llamaProcess;
        if (childProcess !== current || !isLocalActive) return; // stopped on purpose
        console.error(`[LocalAI] ${kind} server exited unexpectedly (code ${code})`);
        if (kind === 'whisper') {
            whisperProcess = null;
            whisperBaseUrl = null;
        } else {
            llamaProcess = null;
            llamaBaseUrl = null;
        }
        scheduleNativeRestart(kind, `exited with code ${code}`);
    });
}

function scheduleNativeRestart(kind, reason) {
    if (!isLocalActive || nativeRestartTimers[kind] || !nativeServerFiles[kind]) return;

    const label = kind === 'whisper' ? 'Transcription' : 'Local language model';
    const delay = nativeRestartPolicies[kind].next();
    if (delay === null) {
        sendToRenderer('update-status', `${label} keeps crashing. Stop and restart the session.`);
        return;
    }

    console.warn(`[LocalAI] Restarting ${kind} server in ${delay}ms (${reason})`);
    sendToRenderer('update-status', `${label} stopped. Restarting...`);
    nativeRestartTimers[kind] = setTimeout(async () => {
        nativeRestartTimers[kind] = null;
        if (!isLocalActive) return;
        try {
            const files = nativeServerFiles[kind];
            if (kind === 'whisper') {
                await startWhisperServer(files.executablePath, files.modelPath);
            } else {
                await startLlamaServer(files.executablePath, files.modelPath, files.projectorPath);
            }
            console.log(`[LocalAI] ${kind} server restarted`);
            sendToRenderer('update-status', 'Listening...');
        } catch (error) {
            console.error(`[LocalAI] Failed to restart ${kind} server:`, error);
            scheduleNativeRestart(kind, error.message);
        }
    }, delay);
}

/** Kill and restart a helper that is alive but unresponsive. */
function restartNativeServer(kind, reason) {
    const current = kind === 'whisper' ? whisperProcess : llamaProcess;
    if (current) {
        console.warn(`[LocalAI] Recycling ${kind} server: ${reason}`);
        current.kill('SIGKILL'); // the exit handler schedules the restart
    } else {
        scheduleNativeRestart(kind, reason);
    }
}

function clearNativeRestartTimers() {
    for (const kind of Object.keys(nativeRestartTimers)) {
        clearTimeout(nativeRestartTimers[kind]);
        nativeRestartTimers[kind] = null;
    }
}

async function startWhisperServer(executablePath, modelPath) {
    nativeServerFiles.whisper = { executablePath, modelPath };
    const port = await getAvailablePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const childProcess = startNativeServer({
        executablePath,
        arguments: ['-m', modelPath, '--host', '127.0.0.1', '--port', String(port)],
        name: 'Whisper',
    });
    whisperProcess = childProcess;
    superviseNativeProcess('whisper', childProcess);

    await waitForServer(`${baseUrl}/`, childProcess, 120000);
    whisperBaseUrl = baseUrl;
}

async function startLlamaServer(executablePath, modelPath, projectorPath) {
    if (!modelPath || !fs.existsSync(modelPath)) {
        throw new Error(`Language model path is invalid: ${modelPath}`);
    }
    if (!projectorPath || !fs.existsSync(projectorPath)) {
        throw new Error(`Vision model path is invalid: ${projectorPath}`);
    }

    nativeServerFiles.llama = { executablePath, modelPath, projectorPath };
    const port = await getAvailablePort();
    const argumentsList = [
        '--host',
        '127.0.0.1',
        '--port',
        String(port),
        '--alias',
        'local',
        '-c',
        '8192',
        '-m',
        modelPath,
        '--mmproj',
        projectorPath,
    ];

    if (process.platform === 'darwin') {
        argumentsList.push('-ngl', '99');
    }

    const baseUrl = `http://127.0.0.1:${port}`;
    const childProcess = startNativeServer({
        executablePath,
        arguments: argumentsList,
        name: 'Llama',
    });
    llamaProcess = childProcess;
    superviseNativeProcess('llama', childProcess);

    await waitForServer(`${baseUrl}/health`, childProcess, 30 * 60 * 1000);
    llamaBaseUrl = baseUrl;
}

function resetSpeechState() {
    isSpeaking = false;
    speechBuffers = [];
    silenceFrameCount = 0;
    speechFrameCount = 0;
    speechPreRollBytes = 0;
    preRoll.clear();
    resampleRemainder = Buffer.alloc(0);
    answerQueue.clear();
    lastAcceptedTranscription = '';
    lastAcceptedAt = 0;
}

async function initializeLocalSession(model, whisperModel, profile, customPrompt) {
    console.log('[LocalAI] Initializing native local session:', { model, whisperModel, profile });
    sendToRenderer('session-initializing', true);

    try {
        closeLocalSession();
        answerBackend = 'llama';
        initializationController = new AbortController();
        llamaCacheSnapshot = getDirectoryEntries(path.join(getModelsDirectory(), 'llama'));
        currentSystemPrompt = buildSessionSystemPrompt(profile, customPrompt, false, personalContextStorage.getPersonalContext());
        llamaModel = model;

        const nativeFiles = await prepareNativeFiles(model, whisperModel, initializationController.signal);
        validatePreparedNativeFiles(nativeFiles);

        sendToRenderer('update-status', 'Starting Whisper...');
        sendDownloadProgress('Starting Whisper');
        await startWhisperServer(nativeFiles.whisperBinaryPath, nativeFiles.whisperModelPath);

        sendToRenderer('update-status', 'Loading local language model...');
        sendDownloadProgress('Loading language model');
        await startLlamaServer(nativeFiles.llamaBinaryPath, nativeFiles.llamaModelPath, nativeFiles.projectorPath);

        resetSpeechState();
        localConversationHistory = [];

        initializeNewSession(profile, customPrompt);
        isLocalActive = true;
        initializationController = null;
        sendToRenderer('local-ai-download-progress', { active: false });
        sendToRenderer('session-initializing', false);
        sendToRenderer('update-status', 'Local AI ready - Listening...');
        console.log('[LocalAI] Native session initialized successfully');
        return true;
    } catch (error) {
        const wasCancelled = error.name === 'AbortError' || initializationController?.signal.aborted;
        if (wasCancelled) {
            console.log('[LocalAI] Initialization cancelled');
        } else {
            console.error('[LocalAI] Initialization error:', error);
        }
        closeLocalSession();
        if (wasCancelled) {
            removeNewLlamaCacheEntries();
        }
        sendToRenderer('local-ai-download-progress', { active: false });
        sendToRenderer('session-initializing', false);
        sendToRenderer('update-status', wasCancelled ? 'Local AI download cancelled' : 'Local AI error: ' + error.message);
        return false;
    }
}

async function initializeWhisperOpenRouterSession(whisperModel, profile, customPrompt) {
    console.log('[LocalAI] Initializing Whisper + OpenRouter session:', { whisperModel, profile });
    sendToRenderer('session-initializing', true);

    try {
        closeLocalSession();
        answerBackend = 'openrouter';
        initializationController = new AbortController();
        currentSystemPrompt = buildSessionSystemPrompt(profile, customPrompt, false, personalContextStorage.getPersonalContext());

        const whisperFiles = await prepareWhisperFiles(whisperModel, initializationController.signal);
        if (!whisperFiles.whisperBinaryPath || !fs.existsSync(whisperFiles.whisperBinaryPath)) {
            throw new Error(`Whisper runner path is invalid: ${whisperFiles.whisperBinaryPath}`);
        }
        if (!whisperFiles.whisperModelPath || !fs.existsSync(whisperFiles.whisperModelPath)) {
            throw new Error(`Whisper model path is invalid: ${whisperFiles.whisperModelPath}`);
        }

        sendToRenderer('update-status', 'Starting Whisper...');
        sendDownloadProgress('Starting Whisper');
        await startWhisperServer(whisperFiles.whisperBinaryPath, whisperFiles.whisperModelPath);

        resetSpeechState();
        localConversationHistory = [];

        initializeNewSession(profile, customPrompt);
        isLocalActive = true;
        initializationController = null;
        sendToRenderer('local-ai-download-progress', { active: false });
        sendToRenderer('session-initializing', false);
        sendToRenderer('update-status', 'Whisper + OpenRouter ready - Listening...');
        console.log('[LocalAI] Whisper + OpenRouter session initialized successfully');
        return true;
    } catch (error) {
        const wasCancelled = error.name === 'AbortError' || initializationController?.signal.aborted;
        if (wasCancelled) {
            console.log('[LocalAI] Whisper + OpenRouter initialization cancelled');
        } else {
            console.error('[LocalAI] Whisper + OpenRouter initialization error:', error);
        }
        closeLocalSession();
        sendToRenderer('local-ai-download-progress', { active: false });
        sendToRenderer('session-initializing', false);
        sendToRenderer('update-status', wasCancelled ? 'Whisper download cancelled' : 'Whisper + OpenRouter error: ' + error.message);
        return false;
    }
}

function processLocalAudio(monoChunk24k) {
    if (!isLocalActive) return;

    const pcm16k = resample24kTo16k(monoChunk24k);
    if (pcm16k.length > 0) {
        processVad(pcm16k);
    }
}

function closeLocalSession() {
    isLocalActive = false;
    clearNativeRestartTimers();
    nativeServerFiles = { whisper: null, llama: null };
    for (const policy of Object.values(nativeRestartPolicies)) policy.reset();
    answerBackend = 'llama';
    initializationController?.abort();
    initializationController = null;
    stopNativeServer(llamaProcess);
    stopNativeServer(whisperProcess);
    llamaProcess = null;
    whisperProcess = null;
    llamaBaseUrl = null;
    whisperBaseUrl = null;
    llamaModel = null;
    resetSpeechState();
    localConversationHistory = [];
    currentSystemPrompt = null;
}

async function cancelLocalInitialization() {
    if (!initializationController) {
        return false;
    }

    initializationController.abort();
    stopNativeServer(llamaProcess);
    stopNativeServer(whisperProcess);
    await new Promise(resolve => setTimeout(resolve, 300));
    removeNewLlamaCacheEntries();
    sendToRenderer('local-ai-download-progress', { active: false });
    sendToRenderer('session-initializing', false);
    return true;
}

function isLocalSessionActive() {
    return isLocalActive;
}

async function sendLocalText(text) {
    if (!isLocalActive) {
        return { success: false, error: 'No active local session' };
    }

    if (answerBackend !== 'openrouter' && !llamaProcess) {
        return { success: false, error: 'No active local language model' };
    }

    // Typed questions share the voice queue so they never collide with an in-flight answer.
    enqueueAnswer(text.trim());
    return { success: true };
}

async function sendLocalImage(base64Data, prompt) {
    if (!isLocalActive || !llamaProcess) {
        return { success: false, error: 'No active local session' };
    }

    const userMessage = {
        role: 'user',
        content: [
            { type: 'text', text: prompt },
            {
                type: 'image_url',
                image_url: {
                    url: `data:image/jpeg;base64,${base64Data}`,
                },
            },
        ],
    };

    localConversationHistory.push({ role: 'user', content: prompt });
    if (localConversationHistory.length > 20) {
        localConversationHistory = localConversationHistory.slice(-20);
    }

    try {
        sendToRenderer('update-status', 'Analyzing image...');
        const messages = [
            { role: 'system', content: currentSystemPrompt || 'You are a helpful assistant.' },
            ...localConversationHistory.slice(0, -1),
            userMessage,
        ];

        let isFirst = true;
        const fullText = await requestLlama(messages, text => {
            sendToRenderer(isFirst ? 'new-response' : 'update-response', text);
            isFirst = false;
        });

        if (fullText.trim()) {
            localConversationHistory.push({ role: 'assistant', content: fullText.trim() });
            saveConversationTurn(prompt, fullText);
        }

        sendToRenderer('update-status', 'Listening...');
        return { success: true, text: fullText, model: llamaModel };
    } catch (error) {
        console.error('[LocalAI] Image error:', error);
        sendToRenderer('update-status', 'Local AI image error: ' + error.message);
        return { success: false, error: error.message };
    }
}

module.exports = {
    initializeLocalSession,
    initializeWhisperOpenRouterSession,
    cancelLocalInitialization,
    processLocalAudio,
    closeLocalSession,
    isLocalSessionActive,
    sendLocalText,
    sendLocalImage,
};

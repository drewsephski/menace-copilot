const { GoogleGenAI, Modality } = require('@google/genai');
const { BrowserWindow, ipcMain, powerSaveBlocker } = require('electron');
const { spawn } = require('child_process');
const { saveDebugAudio } = require('../audioUtils');
const { buildSessionSystemPrompt } = require('./prompts');
const { DEFAULT_ANSWER_MODEL, getAnswerModelOptions } = require('../config/answerModel');
const personalContextStorage = require('./personalContextStorage');
const { renderPersonalContextForProfile } = require('./personalContext/render');
const {
    getAvailableModel,
    incrementLimitCount,
    getApiKey,
    incrementCharUsage,
    getConfig,
    getPreferences,
    updatePreference,
    getCredentials,
} = require('../storage');
const { getOpenRouterAccess, getUserOpenRouterApiKey } = require('./openrouterCredentials');
const { streamHostedChatCompletion } = require('./hostedAiClient');
const { createStreamDeadline, runWithRetry, describeAnswerError, HttpStatusError, parseRetryAfter, createRestartPolicy } = require('./reliability');
const polar = require('./polar');
const { connectCloud, sendCloudAudio, sendCloudText, sendCloudImage, closeCloud, isCloudActive, setOnTurnComplete } = require('./cloud');
const { startTransportLog, logTransportEvent, closeTransportLog } = require('./transportLogger');

// Lazy-loaded to avoid circular dependency (localai.js imports from gemini.js)
let _localai = null;
function getLocalAi() {
    if (!_localai) _localai = require('./localai');
    return _localai;
}

// Provider mode: 'byok', 'cloud', 'local', or 'whisper_openrouter'
let currentProviderMode = 'byok';

function usesLocalWhisper() {
    return currentProviderMode === 'local' || currentProviderMode === 'whisper_openrouter';
}

// OpenRouter conversation history for context
let answerConversationHistory = [];

// Conversation tracking variables
let currentSessionId = null;
let currentTranscription = '';
let conversationHistory = [];
let screenAnalysisHistory = [];
let currentProfile = null;
let currentCustomPrompt = null;
let isInitializingSession = false;
let currentSystemPrompt = null;

function resolveSystemPrompt(profile, profileContext, searchAvailable) {
    const personalContext = personalContextStorage.getPersonalContext();
    return buildSessionSystemPrompt(profile, profileContext || '', searchAvailable, personalContext);
}

function buildCloudUserContext(profile, profileContext) {
    const personalContext = personalContextStorage.getPersonalContext();
    const personalRendered = renderPersonalContextForProfile(personalContext, profile);
    const parts = [];
    if (personalRendered) {
        parts.push(`Personal context:\n${personalRendered}`);
    }
    const sessionText = (profileContext || '').trim();
    if (sessionText) {
        parts.push(`Session context:\n${sessionText}`);
    }
    return parts.join('\n\n');
}

function formatSpeakerResults(results) {
    let text = '';
    for (const result of results) {
        if (result.transcript && result.speakerId) {
            const speakerLabel = result.speakerId === 1 ? 'Other participant' : 'You';
            text += `[${speakerLabel}]: ${result.transcript}\n`;
        }
    }
    return text;
}

module.exports.formatSpeakerResults = formatSpeakerResults;

// Audio capture variables
let systemAudioProc = null;
let messageBuffer = '';
let openRouterRequestStartedForTurn = false;

const OPENROUTER_API_URL = 'https://openrouter.ai/api/v1/chat/completions';
const OPENROUTER_MAX_TOKENS = 16384;
const OPENROUTER_VISION_MODEL = DEFAULT_ANSWER_MODEL;
// Deadlines keep one stalled request from freezing the session (see utils/reliability.js).
const ANSWER_DEADLINE = { firstTokenMs: 15000, idleMs: 20000, totalMs: 90000 };
const VISION_DEADLINE = { firstTokenMs: 30000, idleMs: 25000, totalMs: 120000 };
const ANSWER_RETRIES = 1;
const OPENROUTER_EMPTY_RESPONSE_MESSAGE =
    'OpenRouter reached the maximum token limit before returning a final answer. Try a shorter prompt or a different model.';

// Reconnection variables
let isUserClosing = false;
let sessionParams = null;
let reconnectAttempts = 0;
const MAX_RECONNECT_ATTEMPTS = 3;
const RECONNECT_DELAY = 2000;

// Keep macOS from suspending/throttling the app (App Nap) while a session is live.
let sessionPowerBlockerId = null;

function beginSessionPowerGuard() {
    if (sessionPowerBlockerId !== null && powerSaveBlocker.isStarted(sessionPowerBlockerId)) return;
    try {
        sessionPowerBlockerId = powerSaveBlocker.start('prevent-app-suspension');
    } catch (error) {
        console.warn('Could not start power save blocker:', error.message);
        sessionPowerBlockerId = null;
    }
}

function endSessionPowerGuard() {
    if (sessionPowerBlockerId === null) return;
    try {
        if (powerSaveBlocker.isStarted(sessionPowerBlockerId)) powerSaveBlocker.stop(sessionPowerBlockerId);
    } catch (error) {
        console.warn('Could not stop power save blocker:', error.message);
    }
    sessionPowerBlockerId = null;
}

function sendToRenderer(channel, data) {
    const windows = BrowserWindow.getAllWindows();
    if (windows.length > 0) {
        windows[0].webContents.send(channel, data);
    }
}

// Build context message for session restoration
function buildContextMessage() {
    const lastTurns = conversationHistory.slice(-20);
    const validTurns = lastTurns.filter(turn => turn.transcription?.trim() && turn.ai_response?.trim());

    if (validTurns.length === 0) return null;

    const contextLines = validTurns.map(turn => `[Other participant]: ${turn.transcription.trim()}\n[Your answer]: ${turn.ai_response.trim()}`);

    return `Session reconnected. Here's the conversation so far:\n\n${contextLines.join('\n\n')}\n\nContinue from here.`;
}

// Conversation management functions
function initializeNewSession(profile = null, customPrompt = null) {
    currentSessionId = Date.now().toString();
    startTransportLog(currentSessionId);
    currentTranscription = '';
    openRouterRequestStartedForTurn = false;
    conversationHistory = [];
    screenAnalysisHistory = [];
    answerConversationHistory = [];
    currentProfile = profile;
    currentCustomPrompt = customPrompt;
    console.log('New conversation session started:', currentSessionId, 'profile:', profile);

    // Save initial session with profile context
    if (profile) {
        sendToRenderer('save-session-context', {
            sessionId: currentSessionId,
            profile: profile,
            customPrompt: customPrompt || '',
        });
    }
}

function saveConversationTurn(transcription, aiResponse) {
    if (!currentSessionId) {
        initializeNewSession();
    }

    const conversationTurn = {
        timestamp: Date.now(),
        transcription: transcription.trim(),
        ai_response: aiResponse.trim(),
    };

    conversationHistory.push(conversationTurn);
    console.log('Saved conversation turn:', conversationTurn);

    // Send to renderer to save in IndexedDB
    sendToRenderer('save-conversation-turn', {
        sessionId: currentSessionId,
        turn: conversationTurn,
        fullHistory: conversationHistory,
    });
}

function saveScreenAnalysis(prompt, response, model) {
    if (!currentSessionId) {
        initializeNewSession();
    }

    const analysisEntry = {
        timestamp: Date.now(),
        prompt: prompt,
        response: response.trim(),
        model: model,
    };

    screenAnalysisHistory.push(analysisEntry);
    console.log('Saved screen analysis:', analysisEntry);

    // Send to renderer to save
    sendToRenderer('save-screen-analysis', {
        sessionId: currentSessionId,
        analysis: analysisEntry,
        fullHistory: screenAnalysisHistory,
        profile: currentProfile,
        customPrompt: currentCustomPrompt,
    });
}

function getCurrentSessionData() {
    return {
        sessionId: currentSessionId,
        history: conversationHistory,
    };
}

function isGoogleSearchEnabled() {
    const prefs = getPreferences();
    return Boolean(prefs.googleSearchEnabled);
}

async function getEnabledTools() {
    const tools = [];

    if (isGoogleSearchEnabled()) {
        tools.push({ googleSearch: {} });
        console.log('Added Google Search tool');
    } else {
        console.log('Google Search tool disabled');
    }

    return tools;
}

function canRouteAnswersViaOpenRouter() {
    return getOpenRouterAccess().available;
}

function hasOpenRouterKey() {
    return canRouteAnswersViaOpenRouter();
}

function usesHostedAnswerGateway() {
    const source = getOpenRouterAccess().source;
    return source === 'hosted' || source === 'hosted-unconfigured';
}

async function ensureLicensedSession() {
    const gate = await polar.requireActiveLicense();
    if (!gate.ok) {
        sendToRenderer('update-status', gate.error);
        return false;
    }
    return true;
}

function sendFinalTranscriptionToOpenRouter() {
    if (!hasOpenRouterKey() || openRouterRequestStartedForTurn) {
        return;
    }

    const transcription = currentTranscription.trim();
    if (transcription === '') {
        return;
    }

    openRouterRequestStartedForTurn = true;
    sendToOpenRouter(transcription);
}

function trimConversationHistoryForGemma(history, maxChars = 42000) {
    if (!history || history.length === 0) return [];
    let totalChars = 0;
    const trimmed = [];

    for (let i = history.length - 1; i >= 0; i--) {
        const turn = history[i];
        const turnChars = (turn.content || '').length;

        if (totalChars + turnChars > maxChars) break;
        totalChars += turnChars;
        trimmed.unshift(turn);
    }
    return trimmed;
}

function stripThinkingTags(text) {
    const trimmedStart = text.trimStart();
    if ('<think>'.startsWith(trimmedStart)) {
        return '';
    }

    return text.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, '').trim();
}

async function readOpenRouterSseStream(response, eventPrefix, onDisplayText, onChunk = null) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let fullText = '';
    let finishReason = null;
    let isFirst = true;

    while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        if (onChunk) onChunk();
        buffer += decoder.decode(value, { stream: true });
        logTransportEvent(`${eventPrefix}.stream_chunk`, { chunk: buffer.slice(-2000) });

        while (true) {
            const lineEnd = buffer.indexOf('\n');
            if (lineEnd === -1) break;

            const line = buffer.slice(0, lineEnd).trim();
            buffer = buffer.slice(lineEnd + 1);

            if (!line || line.startsWith(':')) continue;
            if (!line.startsWith('data: ')) continue;

            const data = line.slice(6);
            if (data === '[DONE]') continue;

            try {
                const json = JSON.parse(data);
                logTransportEvent(`${eventPrefix}.stream_event`, json);
                finishReason = json.choices?.[0]?.finish_reason || finishReason;
                const token = json.choices?.[0]?.delta?.content || '';
                if (!token) continue;

                fullText += token;
                const displayText = stripThinkingTags(fullText);
                if (displayText) {
                    onDisplayText(displayText, isFirst);
                    isFirst = false;
                }
            } catch (parseError) {
                logTransportEvent(`${eventPrefix}.stream_parse_error`, {
                    data,
                    error: parseError.message,
                });
            }
        }
    }

    return { fullText, finishReason };
}

/**
 * One streaming answer attempt against the hosted gateway or the user's OpenRouter key,
 * bounded by a deadline. Errors are tagged `partial` when text already reached the UI.
 */
async function streamAnswerOnce({ model, messages, eventPrefix, deadlineOptions, onDisplayText, extraBody = {} }) {
    const deadline = createStreamDeadline(deadlineOptions);
    let lastDisplayText = '';
    const handleText = (displayText, isFirst) => {
        if (!lastDisplayText) deadline.firstToken();
        lastDisplayText = displayText;
        onDisplayText(displayText, isFirst);
    };

    try {
        if (usesHostedAnswerGateway()) {
            return await streamHostedChatCompletion({
                model,
                messages,
                signal: deadline.signal,
                onChunk: deadline.activity,
                onToken: handleText,
            });
        }

        const openRouterApiKey = getUserOpenRouterApiKey();
        if (!openRouterApiKey) {
            throw new Error('OpenRouter key required.');
        }

        const response = await fetch(OPENROUTER_API_URL, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${openRouterApiKey}`,
                'Content-Type': 'application/json',
                'HTTP-Referer': 'https://openrouter.ai',
                'X-OpenRouter-Title': 'menace-agent',
            },
            body: JSON.stringify({
                model,
                messages,
                stream: true,
                ...getAnswerModelOptions(model),
                max_tokens: OPENROUTER_MAX_TOKENS,
                ...extraBody,
            }),
            signal: deadline.signal,
        });

        if (!response.ok) {
            const errorText = await response.text().catch(() => '');
            console.error('OpenRouter API error:', response.status, errorText);
            logTransportEvent(`${eventPrefix}.http_error`, { status: response.status, body: errorText });
            throw new HttpStatusError(response.status, `OpenRouter error: ${response.status}`, {
                retryAfterSec: parseRetryAfter(response, errorText),
                body: errorText.slice(0, 500),
            });
        }

        logTransportEvent(`${eventPrefix}.http_response`, { status: response.status });
        return await readOpenRouterSseStream(response, eventPrefix, handleText, deadline.activity);
    } catch (error) {
        const finalError = deadline.timeoutError || error;
        if (lastDisplayText) {
            finalError.partial = true;
            finalError.partialText = lastDisplayText;
        }
        throw finalError;
    } finally {
        deadline.dispose();
    }
}

function streamAnswerWithRetry(options) {
    return runWithRetry(() => streamAnswerOnce(options), {
        retries: ANSWER_RETRIES,
        onRetry: (error, attempt) => {
            console.warn(`Answer attempt failed (${error.message}); retrying (${attempt}/${ANSWER_RETRIES})`);
            logTransportEvent(`${options.eventPrefix}.retry`, { attempt, error: error.message, status: error.status || null });
            sendToRenderer('update-status', 'Retrying answer...');
        },
    });
}

async function sendToOpenRouter(transcription) {
    const access = getOpenRouterAccess();
    if (!access.available) {
        console.log('No OpenRouter or hosted gateway access configured, skipping answer routing');
        sendToRenderer('update-status', 'No AI access configured. Activate your pass or add a key on the home screen.');
        return;
    }

    if (!transcription || transcription.trim() === '') {
        console.log('Empty transcription, skipping OpenRouter');
        return;
    }

    const config = getConfig();
    const modelToUse = config.openrouterModel;

    if (process.env.MENACE_DEBUG_TRANSPORT === '1') {
        console.log(`Sending answer request (${modelToUse}, ${access.source})`);
    }
    logTransportEvent('openrouter.text.request', {
        model: modelToUse,
        transcription,
        source: access.source,
    });

    const userTurn = { role: 'user', content: transcription.trim() };
    answerConversationHistory.push(userTurn);

    if (answerConversationHistory.length > 20) {
        answerConversationHistory = answerConversationHistory.slice(-20);
    }

    const messages = [{ role: 'system', content: currentSystemPrompt || 'You are a helpful assistant.' }, ...answerConversationHistory];

    let fullText = '';
    let finishReason = 'stop';
    try {
        const result = await streamAnswerWithRetry({
            model: modelToUse,
            messages,
            eventPrefix: 'openrouter.text',
            deadlineOptions: ANSWER_DEADLINE,
            extraBody: { temperature: 0.7 },
            onDisplayText: (displayText, isFirst) => {
                sendToRenderer(isFirst ? 'new-response' : 'update-response', displayText);
            },
        });
        fullText = result.fullText;
        finishReason = result.finishReason;
    } catch (error) {
        console.error('Error calling answer API:', error);
        logTransportEvent('openrouter.text.error', {
            error: error.message,
            status: error.status || null,
            partial: Boolean(error.partial),
        });

        const partialAnswer = error.partial ? stripThinkingTags(error.partialText || '') : '';
        if (partialAnswer) {
            answerConversationHistory.push({ role: 'assistant', content: partialAnswer });
            saveConversationTurn(transcription, partialAnswer);
            sendToRenderer('update-status', 'Answer was cut off. Ask again if you need more.');
            return;
        }

        // Keep history alternating user/assistant so the next question isn't skewed.
        const index = answerConversationHistory.lastIndexOf(userTurn);
        if (index !== -1) answerConversationHistory.splice(index, 1);
        sendToRenderer('update-status', describeAnswerError(error));
        return;
    }

    const cleanedResponse = stripThinkingTags(fullText);
    const modelKey = modelToUse.split('/').pop();

    const systemPromptChars = (currentSystemPrompt || 'You are a helpful assistant.').length;
    const historyChars = answerConversationHistory.reduce((sum, msg) => sum + (msg.content || '').length, 0);
    const inputChars = systemPromptChars + historyChars;
    const outputChars = cleanedResponse.length;

    incrementCharUsage('openrouter', modelKey, inputChars + outputChars);

    if (cleanedResponse) {
        answerConversationHistory.push({
            role: 'assistant',
            content: cleanedResponse,
        });

        saveConversationTurn(transcription, cleanedResponse);
    } else {
        console.warn(`OpenRouter returned no final answer (${modelToUse})`);
        logTransportEvent('openrouter.text.empty_response', {
            model: modelToUse,
            fullText,
            finishReason,
        });
        const index = answerConversationHistory.lastIndexOf(userTurn);
        if (index !== -1) answerConversationHistory.splice(index, 1);
        sendToRenderer('new-response', OPENROUTER_EMPTY_RESPONSE_MESSAGE);
        sendToRenderer('update-status', 'OpenRouter reached the token limit');
        return;
    }

    logTransportEvent('openrouter.text.completed', {
        model: modelToUse,
        response: cleanedResponse,
    });
    console.log(`OpenRouter response completed (${modelToUse})`);
    sendToRenderer('update-status', 'Listening...');
}

async function sendToGemma(transcription) {
    const apiKey = getApiKey();
    if (!apiKey) {
        console.log('No Gemini API key configured');
        return;
    }

    if (!transcription || transcription.trim() === '') {
        console.log('Empty transcription, skipping Gemma');
        return;
    }

    if (process.env.MENACE_DEBUG_TRANSPORT === '1') {
        console.log('Sending to Gemma');
    }

    answerConversationHistory.push({
        role: 'user',
        content: transcription.trim(),
    });

    const trimmedHistory = trimConversationHistoryForGemma(answerConversationHistory, 42000);

    try {
        const ai = new GoogleGenAI({ apiKey: apiKey });

        const messages = trimmedHistory.map(msg => ({
            role: msg.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: msg.content }],
        }));

        const systemPrompt = currentSystemPrompt || 'You are a helpful assistant.';
        const messagesWithSystem = [
            { role: 'user', parts: [{ text: systemPrompt }] },
            { role: 'model', parts: [{ text: 'Understood. I will follow these instructions.' }] },
            ...messages,
        ];

        const response = await ai.models.generateContentStream({
            model: 'gemma-4-26b-a4b-it',
            contents: messagesWithSystem,
        });

        let fullText = '';
        let isFirst = true;

        for await (const chunk of response) {
            const chunkText = chunk.text;
            if (chunkText) {
                fullText += chunkText;
                sendToRenderer(isFirst ? 'new-response' : 'update-response', fullText);
                isFirst = false;
            }
        }

        const systemPromptChars = (currentSystemPrompt || 'You are a helpful assistant.').length;
        const historyChars = trimmedHistory.reduce((sum, msg) => sum + (msg.content || '').length, 0);
        const inputChars = systemPromptChars + historyChars;
        const outputChars = fullText.length;

        incrementCharUsage('gemini', 'gemma-4-26b-a4b-it', inputChars + outputChars);

        if (fullText.trim()) {
            answerConversationHistory.push({
                role: 'assistant',
                content: fullText.trim(),
            });

            if (answerConversationHistory.length > 40) {
                answerConversationHistory = answerConversationHistory.slice(-40);
            }

            saveConversationTurn(transcription, fullText);
        }

        console.log('Gemma response completed');
        sendToRenderer('update-status', 'Listening...');
    } catch (error) {
        console.error('Error calling Gemma API:', error);
        sendToRenderer('update-status', 'Gemma error: ' + error.message);
    }
}

async function initializeGeminiSession(apiKey, customPrompt = '', profile = 'sales', language = 'en-US', isReconnect = false) {
    if (isInitializingSession) {
        console.log('Session initialization already in progress');
        return false;
    }

    isInitializingSession = true;
    if (!isReconnect) {
        sendToRenderer('session-initializing', true);
    }

    // Store params for reconnection
    if (!isReconnect) {
        sessionParams = { apiKey, customPrompt, profile, language };
        reconnectAttempts = 0;
    }

    const client = new GoogleGenAI({
        vertexai: false,
        apiKey: apiKey,
        httpOptions: { apiVersion: 'v1alpha' },
    });

    // Get enabled tools first to determine Google Search status
    const enabledTools = await getEnabledTools();
    const googleSearchEnabled = enabledTools.some(tool => tool.googleSearch);
    // OpenRouter generates live answers when configured — it has no Google Search tool.
    const searchInPrompt = googleSearchEnabled && !hasOpenRouterKey();

    const systemPrompt = resolveSystemPrompt(profile, customPrompt, searchInPrompt);
    currentSystemPrompt = systemPrompt; // Store for OpenRouter

    // Initialize new conversation session only on first connect
    if (!isReconnect) {
        initializeNewSession(profile, customPrompt);
    }

    try {
        const session = await client.live.connect({
            model: getConfig().geminiLiveModel,
            callbacks: {
                onopen: function () {
                    logTransportEvent('gemini.live.opened', {});
                    sendToRenderer('update-status', 'Live session connected');
                },
                onmessage: function (message) {
                    console.log('----------------', message);
                    logTransportEvent('gemini.live.message', message);

                    // Handle input transcription (what was spoken)
                    if (message.serverContent?.inputTranscription?.results) {
                        currentTranscription += formatSpeakerResults(message.serverContent.inputTranscription.results);
                    } else if (message.serverContent?.inputTranscription?.text) {
                        const text = message.serverContent.inputTranscription.text;
                        if (text.trim() !== '') {
                            currentTranscription += text;
                        }
                    }

                    if (!hasOpenRouterKey() && message.serverContent?.outputTranscription?.text) {
                        const isFirstChunk = messageBuffer === '';
                        messageBuffer += message.serverContent.outputTranscription.text;
                        sendToRenderer(isFirstChunk ? 'new-response' : 'update-response', messageBuffer);
                    }

                    if (message.serverContent?.generationComplete) {
                        if (currentTranscription.trim() !== '') {
                            if (!hasOpenRouterKey() && messageBuffer.trim() !== '') {
                                saveConversationTurn(currentTranscription, messageBuffer);
                            }
                            currentTranscription = '';
                        }
                        messageBuffer = '';
                    }

                    if (message.serverContent?.turnComplete) {
                        // Wait for the full interviewer turn before calling OpenRouter —
                        // firing on every partial transcription chunk caused repeat answers.
                        sendFinalTranscriptionToOpenRouter();
                        currentTranscription = '';
                        messageBuffer = '';
                        // Reset after this turn is handed off so the next question can fire.
                        queueMicrotask(() => {
                            openRouterRequestStartedForTurn = false;
                        });
                        sendToRenderer('update-status', 'Listening...');
                    }
                },
                onerror: function (e) {
                    console.log('Session error:', e.message);
                    logTransportEvent('gemini.live.error', {
                        error: e.message,
                    });
                    sendToRenderer('update-status', 'Error: ' + e.message);
                },
                onclose: function (e) {
                    console.log('Session closed:', e.reason);
                    logTransportEvent('gemini.live.closed', {
                        reason: e.reason,
                    });

                    // Don't reconnect if user intentionally closed
                    if (isUserClosing) {
                        isUserClosing = false;
                        closeTransportLog();
                        sendToRenderer('update-status', 'Session closed');
                        return;
                    }

                    // Attempt reconnection
                    if (sessionParams && reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
                        attemptReconnect();
                    } else {
                        closeTransportLog();
                        sendToRenderer('update-status', 'Session closed');
                    }
                },
            },
            config: {
                responseModalities: [Modality.AUDIO],
                // proactiveAudio invents interviewer questions (often from prompt examples)
                // when the audio stream is quiet — keep it off for interview use.
                proactivity: { proactiveAudio: false },
                outputAudioTranscription: {},
                tools: enabledTools,
                // Enable speaker diarization
                inputAudioTranscription: {
                    enableSpeakerDiarization: true,
                    minSpeakerCount: 2,
                    maxSpeakerCount: 2,
                },
                contextWindowCompression: { slidingWindow: {} },
                speechConfig: { languageCode: language },
                systemInstruction: {
                    parts: [{ text: systemPrompt }],
                },
            },
        });

        isInitializingSession = false;
        if (!isReconnect) {
            sendToRenderer('session-initializing', false);
        }
        return session;
    } catch (error) {
        console.error('Failed to initialize Gemini session:', error);
        isInitializingSession = false;
        if (!isReconnect) {
            sendToRenderer('session-initializing', false);
        }
        return null;
    }
}

async function attemptReconnect() {
    reconnectAttempts++;
    console.log(`Reconnection attempt ${reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS}`);

    // Clear stale buffers
    messageBuffer = '';
    currentTranscription = '';
    // Don't reset answerConversationHistory to preserve context across reconnects

    sendToRenderer('update-status', `Reconnecting... (${reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS})`);

    // Wait before attempting
    await new Promise(resolve => setTimeout(resolve, RECONNECT_DELAY));

    try {
        const session = await initializeGeminiSession(
            sessionParams.apiKey,
            sessionParams.customPrompt,
            sessionParams.profile,
            sessionParams.language,
            true // isReconnect
        );

        if (session && global.geminiSessionRef) {
            global.geminiSessionRef.current = session;

            // Restore context from conversation history via text message
            const contextMessage = buildContextMessage();
            if (contextMessage) {
                try {
                    console.log('Restoring conversation context...');
                    await session.sendRealtimeInput({ text: contextMessage });
                } catch (contextError) {
                    console.error('Failed to restore context:', contextError);
                    // Continue without context - better than failing
                }
            }

            // Don't reset reconnectAttempts here - let it reset on next fresh session
            sendToRenderer('update-status', 'Reconnected! Listening...');
            console.log('Session reconnected successfully');
            return true;
        }
    } catch (error) {
        console.error(`Reconnection attempt ${reconnectAttempts} failed:`, error);
    }

    // If we still have attempts left, try again
    if (reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
        return attemptReconnect();
    }

    // Max attempts reached - notify frontend
    console.log('Max reconnection attempts reached');
    sendToRenderer('reconnect-failed', {
        message: 'Tried 3 times to reconnect. Must be upstream/network issues. Try restarting or download updated app from site.',
    });
    sessionParams = null;
    return false;
}

function killExistingSystemAudioDump() {
    return new Promise(resolve => {
        console.log('Checking for existing SystemAudioDump processes...');

        // Kill any existing SystemAudioDump processes (including the helper .app binary)
        const killProc = spawn('pkill', ['-f', 'SystemAudioDump'], {
            stdio: 'ignore',
        });

        killProc.on('close', code => {
            if (code === 0) {
                console.log('Killed existing SystemAudioDump processes');
            } else {
                console.log('No existing SystemAudioDump processes found');
            }
            resolve();
        });

        killProc.on('error', err => {
            console.log('Error checking for existing processes (this is normal):', err.message);
            resolve();
        });

        // Timeout after 2 seconds
        setTimeout(() => {
            killProc.kill();
            resolve();
        }, 2000);
    });
}

function resolveMacOSSystemAudioDumpPath() {
    const { app } = require('electron');
    const fs = require('fs');
    const path = require('path');

    // On macOS 26+, SystemAudioDump can report permissions OK while streaming
    // silence unless it is attributed to an app that has Screen/System Audio
    // Recording permission. Prefer helpers inside the host .app bundle first.
    const electronHelper = path.join(path.dirname(process.execPath), '..', 'Helpers', 'SystemAudioDump');

    const candidates = app.isPackaged
        ? [
              path.join(process.resourcesPath, 'CheatingDaddyAudio.app', 'Contents', 'MacOS', 'CheatingDaddyAudio'),
              path.join(process.resourcesPath, 'CheatingDaddyAudio.app', 'Contents', 'MacOS', 'SystemAudioDump'),
              path.join(process.resourcesPath, 'SystemAudioDump'),
              electronHelper,
          ]
        : [
              electronHelper,
              path.join(__dirname, '../assets/CheatingDaddyAudio.app/Contents/MacOS/CheatingDaddyAudio'),
              path.join(__dirname, '../assets/CheatingDaddyAudio.app/Contents/MacOS/SystemAudioDump'),
              path.join(__dirname, '../assets/SystemAudioDump'),
          ];

    for (const candidate of candidates) {
        if (fs.existsSync(candidate)) {
            return candidate;
        }
    }

    return candidates[candidates.length - 1];
}

// SystemAudioDump watchdog: the helper streams real-time PCM (zeros during silence), so a
// data gap means it hung, and an exit while a session wants audio means it crashed or was
// interrupted (device switch, sleep, permission change). Both restart with bounded backoff.
const SYSTEM_AUDIO_STALL_MS = 15000;
const SYSTEM_AUDIO_SILENCE_WARN_MS = 45000;
const SYSTEM_AUDIO_SOUND_THRESHOLD = 64; // int16 amplitude; anything above is real sound
const systemAudioRestartPolicy = createRestartPolicy({ maxRestarts: 3, windowMs: 60000, baseDelayMs: 500 });
let systemAudioWanted = false;
let systemAudioSessionRef = null;
let systemAudioRestartTimer = null;
let systemAudioWatchdogTimer = null;
let systemAudioLastDataAt = 0;
let systemAudioStartedAt = 0;
let systemAudioHeardSound = false;
let systemAudioSilenceWarned = false;

function chunkHasSound(pcm16Buffer) {
    for (let i = 0; i + 1 < pcm16Buffer.length; i += 2) {
        if (Math.abs(pcm16Buffer.readInt16LE(i)) > SYSTEM_AUDIO_SOUND_THRESHOLD) {
            return true;
        }
    }
    return false;
}

function clearSystemAudioTimers() {
    clearTimeout(systemAudioRestartTimer);
    clearInterval(systemAudioWatchdogTimer);
    systemAudioRestartTimer = null;
    systemAudioWatchdogTimer = null;
}

function scheduleSystemAudioRestart(reason) {
    if (!systemAudioWanted || systemAudioRestartTimer) return;

    const delay = systemAudioRestartPolicy.next();
    if (delay === null) {
        console.error('SystemAudioDump keeps stopping; giving up:', reason);
        systemAudioWanted = false;
        clearSystemAudioTimers();
        sendToRenderer(
            'update-status',
            'System audio capture keeps stopping. Check Screen & System Audio Recording permission, then restart the session.'
        );
        return;
    }

    console.warn(`SystemAudioDump ${reason}; restarting in ${delay}ms`);
    sendToRenderer('update-status', 'Audio capture interrupted. Reconnecting...');
    systemAudioRestartTimer = setTimeout(async () => {
        systemAudioRestartTimer = null;
        if (!systemAudioWanted) return;
        const started = await spawnSystemAudioDump(systemAudioSessionRef);
        if (started) {
            sendToRenderer('update-status', 'Listening...');
        } else {
            scheduleSystemAudioRestart('failed to start');
        }
    }, delay);
}

function checkSystemAudioHealth() {
    if (!systemAudioWanted) return;
    const now = Date.now();

    if (systemAudioProc && systemAudioLastDataAt && now - systemAudioLastDataAt > SYSTEM_AUDIO_STALL_MS) {
        console.warn(`SystemAudioDump produced no data for ${now - systemAudioLastDataAt}ms; killing it`);
        systemAudioLastDataAt = 0;
        systemAudioProc.kill('SIGKILL'); // the close handler schedules the restart
        return;
    }

    if (!systemAudioHeardSound && !systemAudioSilenceWarned && now - systemAudioStartedAt > SYSTEM_AUDIO_SILENCE_WARN_MS) {
        systemAudioSilenceWarned = true;
        sendToRenderer('update-status', 'No system audio heard yet. Play some audio, or check Screen & System Audio Recording permission.');
    }
}

async function spawnSystemAudioDump(geminiSessionRef) {
    // Kill any existing SystemAudioDump processes first
    await killExistingSystemAudioDump();
    if (!systemAudioWanted) return false;

    const systemAudioPath = resolveMacOSSystemAudioDumpPath();
    console.log('SystemAudioDump path:', systemAudioPath);

    const proc = spawn(systemAudioPath, [], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env },
    });

    if (!proc.pid) {
        console.error('Failed to start SystemAudioDump');
        proc.on('error', () => {});
        return false;
    }

    systemAudioProc = proc;
    systemAudioLastDataAt = Date.now();
    console.log('SystemAudioDump started with PID:', proc.pid);

    const CHUNK_DURATION = 0.1;
    const SAMPLE_RATE = 24000;
    const BYTES_PER_SAMPLE = 2;
    const CHANNELS = 2;
    const CHUNK_SIZE = SAMPLE_RATE * BYTES_PER_SAMPLE * CHANNELS * CHUNK_DURATION;

    let audioBuffer = Buffer.alloc(0);

    proc.stdout.on('data', data => {
        systemAudioLastDataAt = Date.now();
        audioBuffer = Buffer.concat([audioBuffer, data]);

        while (audioBuffer.length >= CHUNK_SIZE) {
            const chunk = audioBuffer.slice(0, CHUNK_SIZE);
            audioBuffer = audioBuffer.slice(CHUNK_SIZE);

            const monoChunk = CHANNELS === 2 ? convertStereoToMono(chunk) : chunk;

            if (!systemAudioHeardSound && chunkHasSound(monoChunk)) {
                systemAudioHeardSound = true;
                if (systemAudioSilenceWarned) {
                    sendToRenderer('update-status', 'Listening...');
                }
            }

            if (currentProviderMode === 'cloud') {
                sendCloudAudio(monoChunk);
            } else if (usesLocalWhisper()) {
                getLocalAi().processLocalAudio(monoChunk);
            } else {
                const base64Data = monoChunk.toString('base64');
                sendAudioToGemini(base64Data, geminiSessionRef);
            }

            if (process.env.DEBUG_AUDIO) {
                console.log(`Processed audio chunk: ${chunk.length} bytes`);
                saveDebugAudio(monoChunk, 'system_audio');
            }
        }

        const maxBufferSize = SAMPLE_RATE * BYTES_PER_SAMPLE * 1;
        if (audioBuffer.length > maxBufferSize) {
            audioBuffer = audioBuffer.slice(-maxBufferSize);
        }
    });

    proc.stderr.on('data', data => {
        console.error('SystemAudioDump stderr:', data.toString());
    });

    proc.on('close', code => {
        console.log('SystemAudioDump process closed with code:', code);
        if (proc !== systemAudioProc) return; // stopped on purpose or already replaced
        systemAudioProc = null;
        scheduleSystemAudioRestart(`exited with code ${code}`);
    });

    proc.on('error', err => {
        console.error('SystemAudioDump process error:', err);
        if (proc !== systemAudioProc) return;
        systemAudioProc = null;
        scheduleSystemAudioRestart(`errored: ${err.message}`);
    });

    return true;
}

async function startMacOSAudioCapture(geminiSessionRef) {
    if (process.platform !== 'darwin') return false;

    console.log('Starting macOS audio capture with SystemAudioDump...');
    clearSystemAudioTimers();
    systemAudioWanted = true;
    systemAudioSessionRef = geminiSessionRef;
    systemAudioRestartPolicy.reset();
    systemAudioStartedAt = Date.now();
    systemAudioHeardSound = false;
    systemAudioSilenceWarned = false;

    const started = await spawnSystemAudioDump(geminiSessionRef);
    if (!started) {
        systemAudioWanted = false;
        return false;
    }

    systemAudioWatchdogTimer = setInterval(checkSystemAudioHealth, 5000);
    return true;
}

/** Restart capture after sleep/wake or a device change, if a session is using it. */
function restartMacOSAudioCapture(reason = 'restart requested') {
    if (!systemAudioWanted) return false;
    systemAudioRestartPolicy.reset();
    if (systemAudioProc) {
        console.log(`Restarting SystemAudioDump: ${reason}`);
        systemAudioProc.kill('SIGKILL'); // the close handler restarts it
    } else {
        scheduleSystemAudioRestart(reason);
    }
    return true;
}

function convertStereoToMono(stereoBuffer) {
    const samples = stereoBuffer.length / 4;
    const monoBuffer = Buffer.alloc(samples * 2);

    for (let i = 0; i < samples; i++) {
        const leftSample = stereoBuffer.readInt16LE(i * 4);
        monoBuffer.writeInt16LE(leftSample, i * 2);
    }

    return monoBuffer;
}

function stopMacOSAudioCapture() {
    systemAudioWanted = false;
    clearSystemAudioTimers();
    if (systemAudioProc) {
        console.log('Stopping SystemAudioDump...');
        const proc = systemAudioProc;
        systemAudioProc = null;
        proc.kill('SIGTERM');
    }
}

async function sendAudioToGemini(base64Data, geminiSessionRef) {
    if (!geminiSessionRef.current) return;

    try {
        process.stdout.write('.');
        await geminiSessionRef.current.sendRealtimeInput({
            audio: {
                data: base64Data,
                mimeType: 'audio/pcm;rate=24000',
            },
        });
    } catch (error) {
        console.error('Error sending audio to Gemini:', error);
    }
}

async function sendImageToOpenRouter(base64Data, prompt) {
    const access = getOpenRouterAccess();
    if (!access.available) {
        return {
            success: false,
            error: 'Screen context is unavailable. Use a pass with included AI, or add a Gemini API key on the home screen.',
        };
    }

    const model = OPENROUTER_VISION_MODEL;
    const messages = [
        { role: 'system', content: currentSystemPrompt || 'You are a helpful assistant.' },
        {
            role: 'user',
            content: [
                { type: 'text', text: prompt },
                {
                    type: 'image_url',
                    image_url: { url: `data:image/jpeg;base64,${base64Data}` },
                },
            ],
        },
    ];

    try {
        console.log(`Sending image answer request (${model}, ${access.source}, streaming)...`);
        logTransportEvent('openrouter.vision.request', { model, prompt, source: access.source });

        const { fullText } = await streamAnswerWithRetry({
            model,
            messages,
            eventPrefix: 'openrouter.vision',
            deadlineOptions: VISION_DEADLINE,
            onDisplayText: (displayText, isFirst) => {
                sendToRenderer(isFirst ? 'new-response' : 'update-response', displayText);
            },
        });

        const cleanedResponse = stripThinkingTags(fullText || '');
        const modelKey = model.split('/').pop();
        incrementCharUsage('openrouter', modelKey, prompt.length + cleanedResponse.length);

        if (cleanedResponse) {
            saveScreenAnalysis(prompt, cleanedResponse, model);
        }

        console.log(`Image response completed (${model})`);
        return { success: true, text: cleanedResponse, model };
    } catch (error) {
        console.error('Error sending image answer request:', error);
        logTransportEvent('openrouter.vision.error', { error: error.message, status: error.status || null });
        const partialAnswer = error.partial ? stripThinkingTags(error.partialText || '') : '';
        if (partialAnswer) {
            saveScreenAnalysis(prompt, partialAnswer, model);
            return { success: true, text: partialAnswer, model, partial: true };
        }
        return { success: false, error: describeAnswerError(error) };
    }
}

async function sendImageToGeminiHttp(base64Data, prompt) {
    // Get available model based on rate limits
    const model = getAvailableModel();

    const apiKey = getApiKey();
    if (!apiKey) {
        return await sendImageToOpenRouter(base64Data, prompt);
    }

    try {
        const ai = new GoogleGenAI({ apiKey: apiKey });

        const contents = [
            {
                inlineData: {
                    mimeType: 'image/jpeg',
                    data: base64Data,
                },
            },
            { text: prompt },
        ];

        console.log(`Sending image to ${model} (streaming)...`);
        const response = await ai.models.generateContentStream({
            model: model,
            contents: contents,
        });

        // Increment count after successful call
        incrementLimitCount(model);

        // Stream the response
        let fullText = '';
        let isFirst = true;
        for await (const chunk of response) {
            const chunkText = chunk.text;
            if (chunkText) {
                fullText += chunkText;
                // Send to renderer - new response for first chunk, update for subsequent
                sendToRenderer(isFirst ? 'new-response' : 'update-response', fullText);
                isFirst = false;
            }
        }

        console.log(`Image response completed from ${model}`);

        // Save screen analysis to history
        saveScreenAnalysis(prompt, fullText, model);

        return { success: true, text: fullText, model: model };
    } catch (error) {
        console.error('Error sending image to Gemini HTTP:', error);
        return { success: false, error: error.message };
    }
}

function setupGeminiIpcHandlers(geminiSessionRef) {
    // Store the geminiSessionRef globally for reconnection access
    global.geminiSessionRef = geminiSessionRef;

    ipcMain.handle('initialize-cloud', async (event, profile, userContext) => {
        if (!(await ensureLicensedSession())) {
            return false;
        }

        const token = getCredentials().cloudToken || '';
        if (!token.trim()) {
            sendToRenderer('update-status', 'Cloud token not configured.');
            return false;
        }

        try {
            currentProviderMode = 'cloud';
            initializeNewSession(profile);
            setOnTurnComplete((transcription, response) => {
                saveConversationTurn(transcription, response);
            });
            sendToRenderer('session-initializing', true);
            const profileContext = require('../storage').getProfileContext(profile) || userContext || '';
            const cloudContext = buildCloudUserContext(profile, profileContext);
            await connectCloud(token, profile, cloudContext);
            sendToRenderer('session-initializing', false);
            beginSessionPowerGuard();
            return true;
        } catch (err) {
            console.error('[Cloud] Init error:', err);
            currentProviderMode = 'byok';
            sendToRenderer('session-initializing', false);
            return false;
        }
    });

    ipcMain.handle('initialize-gemini', async (event, customPrompt, profile = 'sales', language = 'en-US') => {
        if (!(await ensureLicensedSession())) {
            return false;
        }

        const apiKey = getApiKey();
        if (!apiKey || !apiKey.trim()) {
            sendToRenderer('update-status', 'Add your Gemini API key on the home screen.');
            return false;
        }

        currentProviderMode = 'byok';
        const session = await initializeGeminiSession(apiKey, customPrompt, profile, language);
        if (session) {
            geminiSessionRef.current = session;
            beginSessionPowerGuard();
            return true;
        }
        return false;
    });

    ipcMain.handle('initialize-local', async (event, localLlmModel, whisperModel, profile, customPrompt) => {
        if (!(await ensureLicensedSession())) {
            return false;
        }

        currentProviderMode = 'local';
        const success = await getLocalAi().initializeLocalSession(localLlmModel, whisperModel, profile, customPrompt);
        if (success) {
            beginSessionPowerGuard();
        } else {
            currentProviderMode = 'byok';
        }
        return success;
    });

    ipcMain.handle('initialize-whisper-openrouter', async (event, whisperModel, profile, customPrompt) => {
        if (!(await ensureLicensedSession())) {
            return false;
        }

        if (!hasOpenRouterKey()) {
            sendToRenderer('update-status', 'Add your OpenRouter key on the home screen, or choose a pass with included AI.');
            return false;
        }

        currentProviderMode = 'whisper_openrouter';
        currentSystemPrompt = resolveSystemPrompt(profile, customPrompt || '', false);
        const success = await getLocalAi().initializeWhisperOpenRouterSession(whisperModel, profile, customPrompt || '');
        if (success) {
            beginSessionPowerGuard();
        } else {
            currentProviderMode = 'byok';
            currentSystemPrompt = null;
        }
        return success;
    });

    ipcMain.handle('cancel-local-initialization', async () => {
        const cancelled = await getLocalAi().cancelLocalInitialization();
        if (cancelled) {
            currentProviderMode = 'byok';
        }
        return cancelled;
    });

    ipcMain.handle('send-audio-content', async (event, { data, mimeType }) => {
        if (currentProviderMode === 'cloud') {
            try {
                const pcmBuffer = Buffer.from(data, 'base64');
                sendCloudAudio(pcmBuffer);
                return { success: true };
            } catch (error) {
                console.error('Error sending cloud audio:', error);
                return { success: false, error: error.message };
            }
        }
        if (usesLocalWhisper()) {
            try {
                const pcmBuffer = Buffer.from(data, 'base64');
                getLocalAi().processLocalAudio(pcmBuffer);
                return { success: true };
            } catch (error) {
                console.error('Error sending local audio:', error);
                return { success: false, error: error.message };
            }
        }
        if (!geminiSessionRef.current) return { success: false, error: 'No active Gemini session' };
        try {
            process.stdout.write('.');
            await geminiSessionRef.current.sendRealtimeInput({
                audio: { data: data, mimeType: mimeType },
            });
            return { success: true };
        } catch (error) {
            console.error('Error sending system audio:', error);
            return { success: false, error: error.message };
        }
    });

    // Handle microphone audio on a separate channel
    ipcMain.handle('send-mic-audio-content', async (event, { data, mimeType }) => {
        if (currentProviderMode === 'cloud') {
            try {
                const pcmBuffer = Buffer.from(data, 'base64');
                sendCloudAudio(pcmBuffer);
                return { success: true };
            } catch (error) {
                console.error('Error sending cloud mic audio:', error);
                return { success: false, error: error.message };
            }
        }
        if (usesLocalWhisper()) {
            try {
                const pcmBuffer = Buffer.from(data, 'base64');
                getLocalAi().processLocalAudio(pcmBuffer);
                return { success: true };
            } catch (error) {
                console.error('Error sending local mic audio:', error);
                return { success: false, error: error.message };
            }
        }
        if (!geminiSessionRef.current) return { success: false, error: 'No active Gemini session' };
        try {
            process.stdout.write(',');
            await geminiSessionRef.current.sendRealtimeInput({
                audio: { data: data, mimeType: mimeType },
            });
            return { success: true };
        } catch (error) {
            console.error('Error sending mic audio:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('send-image-content', async (event, { data, prompt }) => {
        try {
            if (!data || typeof data !== 'string') {
                console.error('Invalid image data received');
                return { success: false, error: 'Invalid image data' };
            }

            const buffer = Buffer.from(data, 'base64');

            if (buffer.length < 1000) {
                console.error(`Image buffer too small: ${buffer.length} bytes`);
                return { success: false, error: 'Image buffer too small' };
            }

            process.stdout.write('!');

            if (currentProviderMode === 'cloud') {
                const sent = sendCloudImage(data);
                if (!sent) {
                    return { success: false, error: 'Cloud connection not active' };
                }
                return { success: true, model: 'cloud' };
            }

            if (currentProviderMode === 'local') {
                const result = await getLocalAi().sendLocalImage(data, prompt);
                return result;
            }

            if (currentProviderMode === 'whisper_openrouter') {
                const geminiKey = getApiKey();
                if (geminiKey) {
                    return await sendImageToGeminiHttp(data, prompt);
                }
                return await sendImageToOpenRouter(data, prompt);
            }

            // Gemini Live / BYOK: prefer direct Gemini HTTP when a key is configured.
            const result = await sendImageToGeminiHttp(data, prompt);
            return result;
        } catch (error) {
            console.error('Error sending image:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('send-text-message', async (event, text) => {
        if (!text || typeof text !== 'string' || text.trim().length === 0) {
            return { success: false, error: 'Invalid text message' };
        }

        if (currentProviderMode === 'cloud') {
            try {
                console.log('Sending text to cloud:', text);
                sendCloudText(text.trim());
                return { success: true };
            } catch (error) {
                console.error('Error sending cloud text:', error);
                return { success: false, error: error.message };
            }
        }

        if (usesLocalWhisper()) {
            try {
                console.log(
                    currentProviderMode === 'whisper_openrouter' ? 'Sending text via Whisper+OpenRouter path:' : 'Sending text to local Llama:',
                    text
                );
                return await getLocalAi().sendLocalText(text.trim());
            } catch (error) {
                console.error('Error sending local/hybrid text:', error);
                return { success: false, error: error.message };
            }
        }

        if (!geminiSessionRef.current) return { success: false, error: 'No active Gemini session' };

        try {
            console.log('Sending text message:', text);

            if (hasOpenRouterKey()) {
                openRouterRequestStartedForTurn = true;
                sendToOpenRouter(text.trim());
            }

            await geminiSessionRef.current.sendRealtimeInput({ text: text.trim() });
            return { success: true };
        } catch (error) {
            console.error('Error sending text:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('start-macos-audio', async event => {
        if (process.platform !== 'darwin') {
            return {
                success: false,
                error: 'macOS audio capture only available on macOS',
            };
        }

        try {
            const success = await startMacOSAudioCapture(geminiSessionRef);
            return { success };
        } catch (error) {
            console.error('Error starting macOS audio capture:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('stop-macos-audio', async event => {
        try {
            stopMacOSAudioCapture();
            return { success: true };
        } catch (error) {
            console.error('Error stopping macOS audio capture:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('close-session', async event => {
        try {
            stopMacOSAudioCapture();
            endSessionPowerGuard();

            if (currentProviderMode === 'cloud') {
                closeCloud();
                currentProviderMode = 'byok';
                closeTransportLog();
                return { success: true };
            }

            if (usesLocalWhisper()) {
                getLocalAi().closeLocalSession();
                currentProviderMode = 'byok';
                closeTransportLog();
                return { success: true };
            }

            // Set flag to prevent reconnection attempts
            isUserClosing = true;
            sessionParams = null;

            // Cleanup session
            if (geminiSessionRef.current) {
                await geminiSessionRef.current.close();
                geminiSessionRef.current = null;
            } else {
                closeTransportLog();
            }

            return { success: true };
        } catch (error) {
            console.error('Error closing session:', error);
            return { success: false, error: error.message };
        }
    });

    // Conversation history IPC handlers
    ipcMain.handle('get-current-session', async event => {
        try {
            return { success: true, data: getCurrentSessionData() };
        } catch (error) {
            console.error('Error getting current session:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('start-new-session', async event => {
        try {
            initializeNewSession();
            return { success: true, sessionId: currentSessionId };
        } catch (error) {
            console.error('Error starting new session:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('update-google-search-setting', async (event, enabled) => {
        try {
            updatePreference('googleSearchEnabled', Boolean(enabled));
            console.log('Google Search setting updated to:', Boolean(enabled));
            return { success: true };
        } catch (error) {
            console.error('Error updating Google Search setting:', error);
            return { success: false, error: error.message };
        }
    });
}

module.exports = {
    initializeGeminiSession,
    getEnabledTools,
    isGoogleSearchEnabled,
    sendToRenderer,
    initializeNewSession,
    saveConversationTurn,
    getCurrentSessionData,
    killExistingSystemAudioDump,
    startMacOSAudioCapture,
    convertStereoToMono,
    stopMacOSAudioCapture,
    restartMacOSAudioCapture,
    endSessionPowerGuard,
    sendAudioToGemini,
    sendImageToGeminiHttp,
    sendToOpenRouter,
    setupGeminiIpcHandlers,
    formatSpeakerResults,
};

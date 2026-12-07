const fs = require('fs');
const path = require('path');
const os = require('os');
const { encryptCredentialFields, decryptCredentialFields, migrateCredentialsFile } = require('./utils/secureCredentials');
const { DEFAULT_ANSWER_MODEL } = require('./config/answerModel');

const CONFIG_VERSION = 1;

// Default values
const DEFAULT_CONFIG = {
    configVersion: CONFIG_VERSION,
    onboarded: false,
    layout: 'normal',
    geminiLiveModel: 'gemini-3.1-flash-live-preview',
    openrouterModel: DEFAULT_ANSWER_MODEL,
};

const DEFAULT_CREDENTIALS = {
    apiKey: '',
    openrouterApiKey: '',
    licenseKey: '',
    licenseActivationId: '',
    licenseValidatedAt: 0,
};

const SESSION_PROFILE_IDS = ['sales', 'meeting', 'interview', 'negotiation', 'presentation', 'custom'];

const DEFAULT_PROFILE_CONTEXTS = Object.fromEntries(SESSION_PROFILE_IDS.map(id => [id, '']));

function normalizeStoredProfileId(profileId) {
    if (!profileId || typeof profileId !== 'string') {
        return 'sales';
    }
    if (profileId === 'exam') {
        return 'custom';
    }
    if (SESSION_PROFILE_IDS.includes(profileId)) {
        return profileId;
    }
    return 'sales';
}

const DEFAULT_PREFERENCES = {
    customPrompt: '',
    profileContexts: DEFAULT_PROFILE_CONTEXTS,
    providerMode: 'whisper_openrouter',
    selectedProfile: 'sales',
    selectedLanguage: 'en-US',
    selectedScreenshotInterval: '5',
    selectedImageQuality: 'medium',
    advancedMode: false,
    audioMode: 'speaker_only',
    fontSize: 20,
    backgroundTransparency: 0.8,
    googleSearchEnabled: false,
    localLlmModel: 'unsloth/Qwen3.5-4B-GGUF:Q4_K_M',
    whisperModel: 'base.en',
    theme: 'dark',
    windowLayer: 'overlay',
};

const DEFAULT_KEYBINDS = null; // null means use system defaults

const DEFAULT_LIMITS = {
    data: [], // Array of { date: 'YYYY-MM-DD', flash: { count }, flashLite: { count }, openrouter: { [model]: { chars } }, gemini: { 'gemma-4-26b-a4b-it': { chars } } }
};

// Get the config directory path based on OS
function getConfigDir() {
    if (process.env.NODE_ENV === 'test' && process.env.MENACE_TEST_CONFIG_DIR) {
        return process.env.MENACE_TEST_CONFIG_DIR;
    }

    const platform = os.platform();
    let base;

    if (platform === 'win32') {
        base = path.join(os.homedir(), 'AppData', 'Roaming');
    } else if (platform === 'darwin') {
        base = path.join(os.homedir(), 'Library', 'Application Support');
    } else {
        base = path.join(os.homedir(), '.config');
    }

    const configDir = path.join(base, 'menace-agent-config');
    const legacyDir = path.join(base, 'cheating-daddy-config');

    // One-time migrate from the previous product identity when present.
    if (!fs.existsSync(configDir) && fs.existsSync(legacyDir)) {
        try {
            fs.cpSync(legacyDir, configDir, { recursive: true });
            console.log('Migrated config from cheating-daddy-config to menace-agent-config');
        } catch (error) {
            console.warn('Config migration failed:', error.message);
        }
    }

    return configDir;
}

// File paths
function getConfigPath() {
    return path.join(getConfigDir(), 'config.json');
}

function getCredentialsPath() {
    return path.join(getConfigDir(), 'credentials.json');
}

function getPreferencesPath() {
    return path.join(getConfigDir(), 'preferences.json');
}

function getKeybindsPath() {
    return path.join(getConfigDir(), 'keybinds.json');
}

function getLimitsPath() {
    return path.join(getConfigDir(), 'limits.json');
}

function getHistoryDir() {
    return path.join(getConfigDir(), 'history');
}

// Helper to read JSON file safely
function readJsonFile(filePath, defaultValue) {
    try {
        if (fs.existsSync(filePath)) {
            const data = fs.readFileSync(filePath, 'utf8');
            return JSON.parse(data);
        }
    } catch (error) {
        console.warn(`Error reading ${filePath}:`, error.message);
    }
    return defaultValue;
}

// Helper to write JSON file safely
function writeJsonFile(filePath, data) {
    try {
        const dir = path.dirname(filePath);
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }
        fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
        return true;
    } catch (error) {
        console.error(`Error writing ${filePath}:`, error.message);
        return false;
    }
}

// Check if we need to reset (no configVersion or wrong version)
function needsReset() {
    const configPath = getConfigPath();
    if (!fs.existsSync(configPath)) {
        return true;
    }

    try {
        const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        return !config.configVersion || config.configVersion !== CONFIG_VERSION;
    } catch {
        return true;
    }
}

// Wipe and reinitialize the config directory
function resetConfigDir() {
    const configDir = getConfigDir();

    console.log('Resetting config directory...');

    // Remove existing directory if it exists
    if (fs.existsSync(configDir)) {
        fs.rmSync(configDir, { recursive: true, force: true });
    }

    // Create fresh directory structure
    fs.mkdirSync(configDir, { recursive: true });
    fs.mkdirSync(getHistoryDir(), { recursive: true });

    // Initialize with defaults
    writeJsonFile(getConfigPath(), DEFAULT_CONFIG);
    writeJsonFile(getCredentialsPath(), DEFAULT_CREDENTIALS);
    writeJsonFile(getPreferencesPath(), DEFAULT_PREFERENCES);

    console.log('Config directory initialized with defaults');
}

const LEGACY_OPENROUTER_MODELS = new Set(['google/gemini-2.5-flash', 'google/gemini-2.5-flash-lite']);

function migrateOpenRouterDefaults() {
    const saved = readJsonFile(getConfigPath(), {});
    if (saved.openrouterDefaultsV2) {
        return;
    }

    const next = { ...saved };
    if (!next.openrouterModel || next.openrouterModel === 'google/gemini-2.5-flash') {
        next.openrouterModel = DEFAULT_CONFIG.openrouterModel;
    }
    delete next.disableOpenRouterThinking;
    delete next.disableGroqThinking;
    next.openrouterDefaultsV2 = true;
    writeJsonFile(getConfigPath(), next);
}

function migrateOpenRouterFlashDefaults() {
    const saved = readJsonFile(getConfigPath(), {});
    if (saved.openrouterDefaultsV3) {
        return;
    }

    const next = { ...saved };
    if (!next.openrouterModel || LEGACY_OPENROUTER_MODELS.has(next.openrouterModel)) {
        next.openrouterModel = DEFAULT_CONFIG.openrouterModel;
    }
    next.openrouterDefaultsV3 = true;
    writeJsonFile(getConfigPath(), next);
}

function migrateOpenRouterGlmDefaults() {
    const saved = readJsonFile(getConfigPath(), {});
    if (saved.openrouterDefaultsV4) {
        return;
    }

    const next = { ...saved, openrouterDefaultsV4: true };
    if (!next.openrouterModel || next.openrouterModel === 'google/gemini-3.5-flash-lite' || LEGACY_OPENROUTER_MODELS.has(next.openrouterModel)) {
        next.openrouterModel = DEFAULT_CONFIG.openrouterModel;
    }
    writeJsonFile(getConfigPath(), next);
}

// Haiku 5.5 replaced GLM 5.3 Flash as the default answer model (faster first words).
function migrateOpenRouterHaikuDefaults() {
    const saved = readJsonFile(getConfigPath(), {});
    if (saved.openrouterDefaultsV5) {
        return;
    }

    const next = { ...saved, openrouterDefaultsV5: true };
    if (!next.openrouterModel || next.openrouterModel === 'z-ai/glm-5.3-flash') {
        next.openrouterModel = DEFAULT_CONFIG.openrouterModel;
    }
    writeJsonFile(getConfigPath(), next);
}

// Initialize storage - call this on app startup
function initializeStorage() {
    if (needsReset()) {
        resetConfigDir();
    } else {
        // Ensure history directory exists
        const historyDir = getHistoryDir();
        if (!fs.existsSync(historyDir)) {
            fs.mkdirSync(historyDir, { recursive: true });
        }
        migrateOpenRouterDefaults();
        migrateOpenRouterFlashDefaults();
        migrateOpenRouterGlmDefaults();
        migrateOpenRouterHaikuDefaults();
        migrateProfileContexts();
        migrateFontSizePreference();
        migrateCredentialsFile(getCredentialsPath());
    }
}

function normalizeFontSize(value) {
    if (typeof value === 'number' && Number.isFinite(value)) {
        return Math.min(32, Math.max(12, Math.round(value)));
    }

    if (typeof value === 'string') {
        const trimmed = value.trim().toLowerCase();
        const numeric = Number.parseInt(trimmed, 10);
        if (Number.isFinite(numeric)) {
            return Math.min(32, Math.max(12, numeric));
        }

        const named = {
            small: 16,
            medium: 20,
            large: 24,
        };
        if (named[trimmed]) {
            return named[trimmed];
        }
    }

    return DEFAULT_PREFERENCES.fontSize;
}

function migrateFontSizePreference() {
    const prefsPath = getPreferencesPath();
    const saved = readJsonFile(prefsPath, {});
    if (saved.fontSizeMigrated) {
        return;
    }

    const next = { ...saved };
    next.fontSize = normalizeFontSize(saved.fontSize);
    next.fontSizeMigrated = true;
    writeJsonFile(prefsPath, next);
}

function migrateProfileContexts() {
    const prefsPath = getPreferencesPath();
    const saved = readJsonFile(prefsPath, {});
    if (saved.profileContextsMigrated) {
        return;
    }

    const next = { ...saved };
    const contexts = { ...DEFAULT_PROFILE_CONTEXTS, ...(saved.profileContexts || {}) };
    const legacyProfile = normalizeStoredProfileId(saved.selectedProfile || 'interview');
    const legacyPrompt = typeof saved.customPrompt === 'string' ? saved.customPrompt.trim() : '';

    if (legacyPrompt && !contexts[legacyProfile]) {
        contexts[legacyProfile] = legacyPrompt;
    }

    next.profileContexts = contexts;
    next.selectedProfile = legacyProfile;
    next.customPrompt = contexts[legacyProfile] || legacyPrompt || '';
    next.profileContextsMigrated = true;
    writeJsonFile(prefsPath, next);
}

// ============ CONFIG ============

function getConfig() {
    const saved = readJsonFile(getConfigPath(), {});
    const {
        groqModel,
        groqImageModel: _groqImageModel,
        disableGroqThinking: _disableGroqThinking,
        disableOpenRouterThinking: _disableOpenRouterThinking,
        ...rest
    } = saved;

    return {
        ...DEFAULT_CONFIG,
        ...rest,
        openrouterModel: rest.openrouterModel || groqModel || DEFAULT_CONFIG.openrouterModel,
    };
}

function setConfig(config) {
    const current = getConfig();
    const updated = { ...current, ...config, configVersion: CONFIG_VERSION };
    return writeJsonFile(getConfigPath(), updated);
}

function updateConfig(key, value) {
    const config = getConfig();
    config[key] = value;
    return writeJsonFile(getConfigPath(), config);
}

// ============ CREDENTIALS ============

function getCredentials() {
    const stored = readJsonFile(getCredentialsPath(), DEFAULT_CREDENTIALS);
    return decryptCredentialFields(stored);
}

function setCredentials(credentials) {
    const current = getCredentials();
    const merged = { ...current, ...credentials };
    const toStore = encryptCredentialFields(merged);
    return writeJsonFile(getCredentialsPath(), toStore);
}

function getApiKey() {
    return getCredentials().apiKey || '';
}

function setApiKey(apiKey) {
    return setCredentials({ apiKey });
}

function getOpenRouterApiKey() {
    return getCredentials().openrouterApiKey || '';
}

function setOpenRouterApiKey(openrouterApiKey) {
    return setCredentials({ openrouterApiKey });
}

function getLicense() {
    const creds = getCredentials();
    return {
        key: typeof creds.licenseKey === 'string' ? creds.licenseKey : '',
        activationId: typeof creds.licenseActivationId === 'string' ? creds.licenseActivationId : '',
        validatedAt: Number.isFinite(creds.licenseValidatedAt) ? creds.licenseValidatedAt : 0,
        benefitId: typeof creds.licenseBenefitId === 'string' ? creds.licenseBenefitId : '',
    };
}

function setLicense({ key, activationId, validatedAt, benefitId }) {
    const current = getLicense();
    return setCredentials({
        licenseKey: key === undefined ? current.key : key,
        licenseActivationId: activationId === undefined ? current.activationId : activationId,
        licenseValidatedAt: validatedAt === undefined ? current.validatedAt : validatedAt,
        licenseBenefitId: benefitId === undefined ? current.benefitId : benefitId,
    });
}

function clearLicense() {
    return setCredentials({
        licenseKey: '',
        licenseActivationId: '',
        licenseValidatedAt: 0,
        licenseBenefitId: '',
    });
}

// ============ PREFERENCES ============

function getPreferences() {
    const saved = readJsonFile(getPreferencesPath(), {});
    const preferences = { ...DEFAULT_PREFERENCES, ...saved };
    const legacyWhisperModels = {
        'Xenova/whisper-tiny': 'tiny.en',
        'Xenova/whisper-base': 'base.en',
        'Xenova/whisper-small': 'small.en',
    };

    preferences.whisperModel = legacyWhisperModels[preferences.whisperModel] || preferences.whisperModel;
    preferences.fontSize = normalizeFontSize(preferences.fontSize);
    preferences.windowLayer = preferences.windowLayer === 'normal' ? 'normal' : 'overlay';
    preferences.selectedProfile = normalizeStoredProfileId(preferences.selectedProfile);
    preferences.profileContexts = {
        ...DEFAULT_PROFILE_CONTEXTS,
        ...(preferences.profileContexts || {}),
    };

    const activeProfile = preferences.selectedProfile;
    const activeContext = preferences.profileContexts[activeProfile] || '';
    if (!preferences.customPrompt && activeContext) {
        preferences.customPrompt = activeContext;
    }

    return preferences;
}

function getProfileContext(profileId) {
    const preferences = getPreferences();
    const id = normalizeStoredProfileId(profileId || preferences.selectedProfile);
    const fromContexts = preferences.profileContexts?.[id];
    if (typeof fromContexts === 'string' && fromContexts.trim()) {
        return fromContexts.trim();
    }

    if (id === preferences.selectedProfile && typeof preferences.customPrompt === 'string') {
        return preferences.customPrompt.trim();
    }

    return '';
}

function setProfileContext(profileId, context) {
    const preferences = getPreferences();
    const id = normalizeStoredProfileId(profileId);
    const text = typeof context === 'string' ? context : '';
    const profileContexts = {
        ...preferences.profileContexts,
        [id]: text,
    };

    const updates = { profileContexts };
    if (id === preferences.selectedProfile) {
        updates.customPrompt = text;
    }

    return setPreferences(updates);
}

function setPreferences(preferences) {
    const current = getPreferences();
    const updated = { ...current, ...preferences };
    return writeJsonFile(getPreferencesPath(), updated);
}

function updatePreference(key, value) {
    const preferences = getPreferences();
    preferences[key] = value;
    return writeJsonFile(getPreferencesPath(), preferences);
}

// ============ KEYBINDS ============

function getKeybinds() {
    return readJsonFile(getKeybindsPath(), DEFAULT_KEYBINDS);
}

function setKeybinds(keybinds) {
    return writeJsonFile(getKeybindsPath(), keybinds);
}

// ============ LIMITS (Rate Limiting) ============

function getLimits() {
    return readJsonFile(getLimitsPath(), DEFAULT_LIMITS);
}

function setLimits(limits) {
    return writeJsonFile(getLimitsPath(), limits);
}

function getTodayDateString() {
    const now = new Date();
    return now.toISOString().split('T')[0]; // YYYY-MM-DD
}

function getTodayLimits() {
    const limits = getLimits();
    const today = getTodayDateString();

    // Find today's entry
    const todayEntry = limits.data.find(entry => entry.date === today);

    if (todayEntry) {
        // ensure new fields exist
        if (!todayEntry.groq) {
            todayEntry.groq = {
                'qwen3-32b': { chars: 0, limit: 1500000 },
                'gpt-oss-120b': { chars: 0, limit: 600000 },
                'gpt-oss-20b': { chars: 0, limit: 600000 },
                'kimi-k2-instruct': { chars: 0, limit: 600000 },
            };
        }
        if (!todayEntry.openrouter) {
            todayEntry.openrouter = {};
        }
        if (!todayEntry.gemini) {
            todayEntry.gemini = {
                'gemma-4-26b-a4b-it': { chars: 0 },
            };
        }
        setLimits(limits);
        return todayEntry;
    }

    // No entry for today - clean old entries and create new one
    limits.data = limits.data.filter(entry => entry.date === today);
    const newEntry = {
        date: today,
        flash: { count: 0 },
        flashLite: { count: 0 },
        groq: {
            'qwen3-32b': { chars: 0, limit: 1500000 },
            'gpt-oss-120b': { chars: 0, limit: 600000 },
            'gpt-oss-20b': { chars: 0, limit: 600000 },
            'kimi-k2-instruct': { chars: 0, limit: 600000 },
        },
        openrouter: {},
        gemini: {
            'gemma-4-26b-a4b-it': { chars: 0 },
        },
    };
    limits.data.push(newEntry);
    setLimits(limits);

    return newEntry;
}

function incrementLimitCount(model) {
    const limits = getLimits();
    const today = getTodayDateString();

    // Find or create today's entry
    let todayEntry = limits.data.find(entry => entry.date === today);

    if (!todayEntry) {
        // Clean old entries and create new one
        limits.data = [];
        todayEntry = {
            date: today,
            flash: { count: 0 },
            flashLite: { count: 0 },
        };
        limits.data.push(todayEntry);
    } else {
        // Clean old entries, keep only today
        limits.data = limits.data.filter(entry => entry.date === today);
    }

    // Increment the appropriate model count
    if (model === 'gemini-3.6-flash' || model === 'gemini-2.5-flash') {
        todayEntry.flash.count++;
    } else if (model === 'gemini-3.5-flash-lite' || model === 'gemini-2.5-flash-lite') {
        todayEntry.flashLite.count++;
    }

    setLimits(limits);
    return todayEntry;
}

function incrementCharUsage(provider, model, charCount) {
    getTodayLimits();

    const limits = getLimits();
    const today = getTodayDateString();
    const todayEntry = limits.data.find(entry => entry.date === today);

    if (!todayEntry[provider]) {
        todayEntry[provider] = {};
    }
    if (!todayEntry[provider][model]) {
        todayEntry[provider][model] = { chars: 0 };
    }

    todayEntry[provider][model].chars += charCount;
    setLimits(limits);

    return todayEntry;
}

function getAvailableModel() {
    const todayLimits = getTodayLimits();

    // RPD limits: flash = 20, flash-lite = 20
    // After both exhausted, fall back to flash (for paid API users)
    // gemini-2.5-flash is retired for new users — use 3.6 / 3.5-lite.
    if (todayLimits.flash.count < 20) {
        return 'gemini-3.6-flash';
    } else if (todayLimits.flashLite.count < 20) {
        return 'gemini-3.5-flash-lite';
    }

    return 'gemini-3.6-flash'; // Default to flash for paid API users
}

function getModelForToday() {
    const todayEntry = getTodayLimits();
    const groq = todayEntry.groq;

    if (groq['gpt-oss-120b'].chars < groq['gpt-oss-120b'].limit) {
        return 'openai/gpt-oss-120b';
    }
    if (groq['gpt-oss-20b'].chars < groq['gpt-oss-20b'].limit) {
        return 'openai/gpt-oss-20b';
    }
    if (groq['kimi-k2-instruct'].chars < groq['kimi-k2-instruct'].limit) {
        return 'moonshotai/kimi-k2-instruct';
    }

    // All limits exhausted
    return null;
}

// ============ HISTORY ============

function getSessionPath(sessionId) {
    return path.join(getHistoryDir(), `${sessionId}.json`);
}

function saveSession(sessionId, data) {
    const sessionPath = getSessionPath(sessionId);

    // Load existing session to preserve metadata
    const existingSession = readJsonFile(sessionPath, null);

    const sessionData = {
        sessionId,
        createdAt: existingSession?.createdAt || parseInt(sessionId),
        lastUpdated: Date.now(),
        // Profile context - set once when session starts
        profile: data.profile || existingSession?.profile || null,
        customPrompt: data.customPrompt || existingSession?.customPrompt || null,
        // Conversation data
        conversationHistory: data.conversationHistory || existingSession?.conversationHistory || [],
        screenAnalysisHistory: data.screenAnalysisHistory || existingSession?.screenAnalysisHistory || [],
    };
    return writeJsonFile(sessionPath, sessionData);
}

function getSession(sessionId) {
    return readJsonFile(getSessionPath(sessionId), null);
}

function getAllSessions() {
    const historyDir = getHistoryDir();

    try {
        if (!fs.existsSync(historyDir)) {
            return [];
        }

        const files = fs
            .readdirSync(historyDir)
            .filter(f => f.endsWith('.json'))
            .sort((a, b) => {
                // Sort by timestamp descending (newest first)
                const tsA = parseInt(a.replace('.json', ''));
                const tsB = parseInt(b.replace('.json', ''));
                return tsB - tsA;
            });

        return files
            .map(file => {
                const sessionId = file.replace('.json', '');
                const data = readJsonFile(path.join(historyDir, file), null);
                if (data) {
                    return {
                        sessionId,
                        createdAt: data.createdAt,
                        lastUpdated: data.lastUpdated,
                        messageCount: data.conversationHistory?.length || 0,
                        screenAnalysisCount: data.screenAnalysisHistory?.length || 0,
                        profile: data.profile || null,
                        customPrompt: data.customPrompt || null,
                    };
                }
                return null;
            })
            .filter(Boolean);
    } catch (error) {
        console.error('Error reading sessions:', error.message);
        return [];
    }
}

function deleteSession(sessionId) {
    const sessionPath = getSessionPath(sessionId);
    try {
        if (fs.existsSync(sessionPath)) {
            fs.unlinkSync(sessionPath);
            return true;
        }
    } catch (error) {
        console.error('Error deleting session:', error.message);
    }
    return false;
}

function deleteAllSessions() {
    const historyDir = getHistoryDir();
    try {
        if (fs.existsSync(historyDir)) {
            const files = fs.readdirSync(historyDir).filter(f => f.endsWith('.json'));
            files.forEach(file => {
                fs.unlinkSync(path.join(historyDir, file));
            });
        }
        return true;
    } catch (error) {
        console.error('Error deleting all sessions:', error.message);
        return false;
    }
}

// ============ CLEAR ALL DATA ============

function clearAllData() {
    try {
        require('./utils/personalContextStorage').clearPersonalContext();
    } catch (error) {
        console.warn('Could not clear personal context during reset:', error.message);
    }
    resetConfigDir();
    return true;
}

module.exports = {
    // Initialization
    initializeStorage,
    getConfigDir,

    // Config
    getConfig,
    setConfig,
    updateConfig,

    // Credentials
    getCredentials,
    setCredentials,
    getApiKey,
    setApiKey,
    getOpenRouterApiKey,
    setOpenRouterApiKey,
    getLicense,
    setLicense,
    clearLicense,

    // Preferences
    DEFAULT_PREFERENCES,
    getPreferences,
    setPreferences,
    updatePreference,
    getProfileContext,
    setProfileContext,
    normalizeStoredProfileId,
    normalizeFontSize,

    // Keybinds
    getKeybinds,
    setKeybinds,

    // Limits (Rate Limiting)
    getLimits,
    setLimits,
    getTodayLimits,
    incrementLimitCount,
    getAvailableModel,
    incrementCharUsage,
    getModelForToday,

    // History
    saveSession,
    getSession,
    getAllSessions,
    deleteSession,
    deleteAllSessions,

    // Clear all
    clearAllData,
};

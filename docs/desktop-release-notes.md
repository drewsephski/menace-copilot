Menace Agent 1.0.4 fixes common interview questions being silently ignored.

- "Tell me about yourself", "What's your experience with React?" and "Why do you want to work here?" are answered again. A filter meant to catch Whisper glitches was discarding these real questions.
- Genuine Whisper glitches such as "Thanks for watching" or "[BLANK_AUDIO]" are still filtered out, and instant repeats of the same line are still ignored.
- Existing settings, license access, personal context, voice samples and conversation history remain outside the app bundle and are retained during updates.

Apple Silicon macOS release. Existing updater-enabled installations can download this stable release from inside Menace.

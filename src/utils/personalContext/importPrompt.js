'use strict';

const { PERSONAL_CONTEXT_SCHEMA } = require('./constants');

function buildChatGPTPersonalContextExportPrompt() {
    return `Create a portable personal profile for another AI assistant (Menace Agent). Use only information you currently know or remember about me from our conversations and any profile details I have shared with you.

Include stable background, skills, work/career history, projects, goals, interests, preferences, communication style, recurring commitments, and useful constraints when you have them.

Rules:
- Do not guess or invent facts.
- Mark uncertain items with confidence "medium"; well-established items use "high".
- Use lastKnown (YYYY-MM-DD) for time-sensitive facts when you know approximate timing; otherwise null.
- Do NOT include passwords, API keys, authentication secrets, account numbers, exact street addresses, or other credentials.
- Exclude highly sensitive information by default (medical, financial account details, etc.).
- For "projects", write one detailed entry per project (up to 2000 characters each), because interviewers ask specific questions about them. Cover: the project name and what it does, who it is for, my role, the tech stack, how it is built (architecture, data model, key services and integrations), the main features, the hardest problems I hit and how I solved them, important design decisions and tradeoffs, and results or current status. Include every project you know about, including side projects.
- For "voice", copy up to 8 passages I actually wrote to you, verbatim, that show how I naturally talk (casual explanations and answers work best; 1–5 sentences each). Keep my wording, slang and punctuation; do not polish them. Also list phrases I use often and words I never use. Skip anything sensitive.
- Return ONLY valid JSON — no markdown fences, no commentary, no preamble.
- Use EXACTLY this schema identifier: ${PERSONAL_CONTEXT_SCHEMA}

Return JSON matching this structure (empty arrays are fine; omit categories you have no facts for):

{
  "schema": "${PERSONAL_CONTEXT_SCHEMA}",
  "generatedAt": "<ISO-8601 datetime or null>",
  "source": "chatgpt",
  "identity": [{ "fact": "string", "confidence": "high|medium", "lastKnown": "YYYY-MM-DD|null" }],
  "background": [],
  "skills": [],
  "career": [],
  "projects": [],
  "goals": [],
  "interests": [],
  "preferences": [],
  "constraints": [],
  "recurringContext": [],
  "communication": {
    "tone": [],
    "formatPreferences": [],
    "avoid": []
  },
  "voice": {
    "samples": ["<a passage in my own words>"],
    "phrases": ["<phrase I often use>"],
    "avoidPhrases": ["<word or phrase I never use>"]
  }
}

Voice entries are plain strings. Every other array item must use: { "fact": "...", "confidence": "high|medium", "lastKnown": "YYYY-MM-DD|null" }`;
}

module.exports = {
    buildChatGPTPersonalContextExportPrompt,
};

// Gemini 2.5 Flash AI Assistant for Family Boggle (Server-Side Only!)
// Supports:
//  1) Audio transcription of a player reading their paper list (from WebRTC peer stream, mixed call, or host mic)
//  2) Vision OCR scanning of a snapped photo of a handwritten paper Boggle sheet
// Zero extra npm packages required — uses Node's built-in fetch().

import { normalizeWord } from '../shared/boggle.js';

const DEFAULT_MODEL = 'gemini-2.5-flash';

function formatBoardForPrompt(letters) {
  if (!Array.isArray(letters) || letters.length === 0) return '(no board)';
  return letters.map((row) => row.join(' ')).join('\n');
}

function parseWordsFromGeminiText(rawText, minLen = 3) {
  if (!rawText) return [];
  // Strip optional markdown code fences if present
  const cleaned = String(rawText)
    .replace(/```json\s*/gi, '')
    .replace(/```\s*/g, '')
    .trim();

  let arr = null;
  try {
    const parsed = JSON.parse(cleaned);
    if (Array.isArray(parsed)) arr = parsed;
    else if (parsed && Array.isArray(parsed.words)) arr = parsed.words;
  } catch {
    // Fallback: extract uppercase/alpha tokens if model returned plain list
    arr = cleaned.split(/[\s,;\n\r]+/);
  }

  if (!Array.isArray(arr)) return [];
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const w = normalizeWord(item);
    if (w.length >= minLen && w.length <= 22 && !seen.has(w)) {
      seen.add(w);
      out.push(w);
    }
  }
  return out;
}

export class GeminiBoggleAI {
  constructor({ apiKey = '', model = DEFAULT_MODEL, fetchImpl = fetch } = {}) {
    this.apiKey = String(apiKey || '').trim();
    this.model = String(model || DEFAULT_MODEL).trim();
    this.fetchImpl = fetchImpl;
  }

  isEnabled() {
    return Boolean(this.apiKey);
  }

  async _callGemini(parts) {
    if (!this.isEnabled()) {
      throw new Error('GEMINI_API_KEY is not configured on the server.');
    }
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.model)}:generateContent?key=${encodeURIComponent(this.apiKey)}`;
    const body = {
      contents: [{ role: 'user', parts }],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: 'application/json',
      },
    };

    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      let detail = `HTTP ${res.status}`;
      try {
        const errJson = await res.json();
        detail = errJson?.error?.message || detail;
      } catch {}
      throw new Error(`Gemini API error: ${detail}`);
    }

    const data = await res.json();
    const text = data?.candidates?.[0]?.content?.parts
      ?.map((p) => p.text || '')
      .join('\n')
      .trim();
    return text || '';
  }

  async transcribeAudio({ base64Audio, mimeType = 'audio/webm', boardLetters, minWordLength = 5 }) {
    const boardText = formatBoardForPrompt(boardLetters);
    const prompt = [
      'You are transcribing a family member reading their Boggle word list aloud during a remote game night.',
      `Current Boggle board:\n${boardText}`,
      `Minimum word length in this game is ${minWordLength} letters.`,
      'Instructions:',
      '- Extract ONLY the candidate Boggle words the speaker intentionally read from their list.',
      '- Ignore background laughter, filler words ("um", "uh", "wait", "next", "okay", "I also have", "that is it"), and side conversation.',
      '- When a spoken word is ambiguous (homophones like courts/quartz or flour/flower), prefer the spelling that can be formed from the letters on the board above.',
      '- IMPORTANT: If the speaker clearly reads a made-up, misspelled, or questionable word as one of their Boggle answers, STILL include it so the family can challenge it!',
      '- Return STRICT JSON only: {"words": ["WORDONE", "WORDTWO"]} in uppercase letters with no duplicates.',
    ].join('\n');

    const text = await this._callGemini([
      { text: prompt },
      { inline_data: { mime_type: mimeType, data: base64Audio } },
    ]);

    return parseWordsFromGeminiText(text, Math.max(3, minWordLength - 1));
  }

  async scanPaperImage({ base64Image, mimeType = 'image/jpeg', boardLetters, minWordLength = 5 }) {
    const boardText = formatBoardForPrompt(boardLetters);
    const prompt = [
      'You are reading a photo of a handwritten paper Boggle word list from a family game night.',
      `Current Boggle board:\n${boardText}`,
      `Minimum word length in this game is ${minWordLength} letters.`,
      'Instructions:',
      '- Read every handwritten Boggle word written on the paper.',
      '- Skip words that are clearly crossed out with a line through them.',
      '- When handwriting is slightly messy or ambiguous, use the letters on the Boggle board above to disambiguate the intended spelling.',
      '- IMPORTANT: If a player wrote a made-up or questionable word (not crossed out), STILL include it so the family can challenge it!',
      '- Return STRICT JSON only: {"words": ["WORDONE", "WORDTWO"]} in uppercase letters with no duplicates.',
    ].join('\n');

    const text = await this._callGemini([
      { text: prompt },
      { inline_data: { mime_type: mimeType, data: base64Image } },
    ]);

    return parseWordsFromGeminiText(text, Math.max(3, minWordLength - 1));
  }
}

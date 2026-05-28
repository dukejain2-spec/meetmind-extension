// content.js — MeetMind floating widget injected into every page

// Prevent double injection
if (document.getElementById('meetmind-widget')) {
  throw new Error('MeetMind already loaded');
}

// ── Detect platform ───────────────────────────────────────────────
const host = location.hostname;
const PLATFORM =
  host.includes('meet.google.com')  ? 'Google Meet'  :
  host.includes('zoom.us')          ? 'Zoom'         :
  host.includes('teams.microsoft')  ? 'Teams'        :
  host.includes('whereby.com')      ? 'Whereby'      :
  host.includes('discord.com')      ? 'Discord'      : 'Web Page';

// ── State ─────────────────────────────────────────────────────────
let mediaRecorder   = null;
let audioChunks     = [];
let recognition     = null;
let isRecording     = false;
let timerInterval   = null;
let seconds         = 0;
let finalTranscript = '';
let interimTrans    = '';
let fullTranscript  = '';
let audioSource     = 'mic'; // 'mic' | 'tab' | 'both'
let panelOpen       = false;

const SPEECH_LANG = {
  hi:   { web: 'hi-IN', whisper: 'hi' },
  en:   { web: 'en-US', whisper: 'en' },
  auto: { web: null,    whisper: null }
};

function resolveSpeechLang(speechLanguage) {
  const key = speechLanguage && SPEECH_LANG[speechLanguage] ? speechLanguage : 'hi';
  return { key, ...SPEECH_LANG[key] };
}

// ── Build widget DOM ──────────────────────────────────────────────
const widget = document.createElement('div');
widget.id = 'meetmind-widget';
widget.innerHTML = `
  <!-- Collapsed pill -->
  <div id="mm-pill">
    <span id="mm-dot"></span>
    <span id="mm-pill-label">MeetMind</span>
    <span id="mm-pill-timer"></span>
  </div>

  <!-- Expanded panel -->
  <div id="mm-panel">
    <div id="mm-header">
      <span id="mm-title">⬛ MEETMIND · ${PLATFORM.toUpperCase()}</span>
      <span id="mm-close">✕</span>
    </div>
    <div id="mm-body">

      <!-- Audio source selector -->
      <div class="mm-source-row">
        <span class="mm-source-btn active" data-src="mic">🎙 Mic</span>
        <span class="mm-source-btn" data-src="tab">🔊 Tab Audio</span>
        <span class="mm-source-btn" data-src="both">⊕ Both</span>
      </div>

      <!-- Record button -->
      <span id="mm-rec-btn">⏺ &nbsp;Start Recording</span>

      <!-- Transcript -->
      <div id="mm-transcript"><span class="mm-placeholder">Transcript appears here…</span></div>

      <!-- Error -->
      <div class="mm-error" id="mm-error"></div>

      <!-- Generate notes -->
      <span id="mm-gen-btn">✦ &nbsp;Generate Notes</span>

      <!-- Loading -->
      <div class="mm-loading" id="mm-loading" style="display:none;">
        <span class="mm-spinner"></span>
        <span class="mm-loading-txt" id="mm-loading-txt">Processing…</span>
      </div>

      <!-- Notes output -->
      <div id="mm-notes"></div>

      <!-- Action buttons (shown after notes ready) -->
      <div class="mm-action-row" id="mm-actions" style="display:none;">
        <span class="mm-action-btn" id="mm-copy-notes">⎘ Copy</span>
        <span class="mm-action-btn" id="mm-copy-trans">⎘ Transcript</span>
        <span class="mm-action-btn" id="mm-reset">↺ Reset</span>
      </div>

      <!-- Cost -->
      <span id="mm-cost"></span>
    </div>
  </div>
`;

document.body.appendChild(widget);

// ── Element refs ──────────────────────────────────────────────────
const pill       = document.getElementById('mm-pill');
const panel      = document.getElementById('mm-panel');
const dot        = document.getElementById('mm-dot');
const pillLabel  = document.getElementById('mm-pill-label');
const pillTimer  = document.getElementById('mm-pill-timer');
const closeBtn   = document.getElementById('mm-close');
const recBtn     = document.getElementById('mm-rec-btn');
const transcript = document.getElementById('mm-transcript');
const genBtn     = document.getElementById('mm-gen-btn');
const notes      = document.getElementById('mm-notes');
const loading    = document.getElementById('mm-loading');
const loadingTxt = document.getElementById('mm-loading-txt');
const errorEl    = document.getElementById('mm-error');
const actions    = document.getElementById('mm-actions');
const costEl     = document.getElementById('mm-cost');

// ── Panel toggle ──────────────────────────────────────────────────
pill.addEventListener('click', () => {
  panelOpen = !panelOpen;
  panel.classList.toggle('open', panelOpen);
});
closeBtn.addEventListener('click', () => {
  panelOpen = false;
  panel.classList.remove('open');
});

// ── Source selector ───────────────────────────────────────────────
document.querySelectorAll('.mm-source-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.mm-source-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    audioSource = btn.dataset.src;
  });
});

// ── Record button ─────────────────────────────────────────────────
recBtn.addEventListener('click', () => {
  isRecording ? stopRecording() : startRecording();
});

// ── Start recording ───────────────────────────────────────────────
async function startRecording() {
  hideError();

  // Get API key from storage
  const { openaiKey } = await getStorage();
  if (!openaiKey) {
    showError('No OpenAI key found. Set it in the MeetMind popup (click extension icon).');
    return;
  }

  try {
    let stream;

    if (audioSource === 'mic' || audioSource === 'both') {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    }

    // Tab audio capture (requires background)
    if (audioSource === 'tab' || audioSource === 'both') {
      // For tab audio we rely on the stream from background via tabCapture
      // Simplified: merge mic + tab audio via AudioContext
      const tabRes = await chrome.runtime.sendMessage({ type: 'START_TAB_CAPTURE' });
      if (tabRes?.ok && tabRes.streamId) {
        const tabStream = await navigator.mediaDevices.getUserMedia({
          audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: tabRes.streamId } }
        });
        if (audioSource === 'both' && stream) {
          const ctx = new AudioContext();
          const dest = ctx.createMediaStreamDestination();
          ctx.createMediaStreamSource(stream).connect(dest);
          ctx.createMediaStreamSource(tabStream).connect(dest);
          stream = dest.stream;
        } else {
          stream = tabStream;
        }
      }
    }

    if (!stream) throw new Error('No audio stream available');

    // Start MediaRecorder
    audioChunks = [];
    const mime = getSupportedMime();
    mediaRecorder = new MediaRecorder(stream, { mimeType: mime });
    mediaRecorder.ondataavailable = e => { if (e.data.size > 0) audioChunks.push(e.data); };
    mediaRecorder.start(1000);
    isRecording = true;
    seconds = 0;

    // Start live speech preview
    startSpeechRecognition();

    // Start timer
    timerInterval = setInterval(() => {
      seconds++;
      const m = String(Math.floor(seconds/60)).padStart(2,'0');
      const s = String(seconds%60).padStart(2,'0');
      pillTimer.textContent = m+':'+s;
      pillTimer.style.display = 'block';
    }, 1000);

    // UI
    recBtn.textContent = '⏹  Stop Recording';
    recBtn.classList.add('recording');
    dot.className = 'live';
    pillLabel.textContent = 'Recording…';
    genBtn.style.display = 'none';
    notes.style.display  = 'none';
    actions.style.display = 'none';

  } catch(err) {
    showError('Mic access error: ' + err.message);
  }
}

// ── Stop recording ────────────────────────────────────────────────
function stopRecording() {
  if (!isRecording) return;
  isRecording = false;
  clearInterval(timerInterval);

  if (recognition) { recognition.onend = null; recognition.stop(); recognition = null; }

  mediaRecorder.onstop = async () => {
    const blob = new Blob(audioChunks, { type: getSupportedMime() });
    mediaRecorder.stream.getTracks().forEach(t => t.stop());
    await transcribeWithWhisper(blob);
  };
  mediaRecorder.stop();

  recBtn.textContent = '⏺  Start Recording';
  recBtn.classList.remove('recording');
  dot.className = '';
  pillLabel.textContent = 'Processing…';
}

// ── Speech recognition (live preview) ────────────────────────────
async function startSpeechRecognition() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) return;
  const { speechLanguage } = await getStorage();
  const { web } = resolveSpeechLang(speechLanguage);
  recognition = new SR();
  recognition.continuous = true;
  recognition.interimResults = true;
  if (web) recognition.lang = web;
  recognition.onresult = e => {
    interimTrans = '';
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const t = e.results[i][0].transcript;
      if (e.results[i].isFinal) finalTranscript += t + ' ';
      else interimTrans += t;
    }
    renderTranscript();
  };
  recognition.onend = () => { if (isRecording) recognition.start(); };
  recognition.start();
}

function renderTranscript() {
  transcript.innerHTML = finalTranscript +
    (interimTrans ? `<span class="mm-interim">${interimTrans}</span>` : '');
  transcript.scrollTop = transcript.scrollHeight;
}

// ── Whisper transcription ─────────────────────────────────────────
async function transcribeWithWhisper(blob) {
  loadingTxt.textContent = 'Transcribing with Whisper…';
  loading.style.display = 'flex';
  pillLabel.textContent = 'Transcribing…';

  const { openaiKey, speechLanguage } = await getStorage();
  const { whisper } = resolveSpeechLang(speechLanguage);

  try {
    const ext  = blob.type.includes('mp4') ? 'mp4' : blob.type.includes('ogg') ? 'ogg' : 'webm';
    const form = new FormData();
    form.append('file', blob, `audio.${ext}`);
    form.append('model', 'whisper-1');
    form.append('response_format', 'text');
    if (whisper) form.append('language', whisper);

    const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${openaiKey}` },
      body: form
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error?.message || 'Whisper error ' + res.status);
    }

    fullTranscript = (await res.text()).trim();
    if (fullTranscript) {
      finalTranscript = fullTranscript;
      renderTranscript();
    }

    loading.style.display = 'none';
    genBtn.style.display = 'block';
    dot.className = 'done';
    pillLabel.textContent = 'Ready';
    costEl.textContent = `whisper: $${(seconds/60*0.006).toFixed(4)}`;

  } catch(err) {
    loading.style.display = 'none';
    showError('Whisper: ' + err.message);
    pillLabel.textContent = 'Error';
  }
}

// ── GPT-4o notes ──────────────────────────────────────────────────
genBtn.addEventListener('click', async () => {
  const text = fullTranscript || finalTranscript.trim();
  if (!text) return;

  const { openaiKey } = await getStorage();
  genBtn.disabled = true;
  loadingTxt.textContent = 'Generating notes with GPT-4o…';
  loading.style.display = 'flex';
  notes.style.display = 'none';
  hideError();
  pillLabel.textContent = 'Analysing…';

  const prompt = `Analyse this meeting transcript and produce structured notes.

PLATFORM: ${PLATFORM}
TRANSCRIPT:
"""
${text}
"""

RULES:
- Write EVERYTHING in English only (headings, bullets, body text).
- If the transcript is in Hindi, Urdu, or any other language, translate the meaning into English in your notes.
- Do not use Hindi, Urdu, or non-Latin scripts anywhere in the output.

Return ONLY clean HTML using h2, h3, p, ul, li. No markdown, no preamble.
Include: meeting title (h2), Summary, Key Discussion Points, Decisions Made, Action Items, Next Steps, Follow-up Questions.`;

  try {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${openaiKey}`
      },
      body: JSON.stringify({
        model: 'gpt-4o',
        max_tokens: 1200,
        messages: [
          {
            role: 'system',
            content: 'You are a meeting notes assistant. You always write notes in English only, never in Urdu, Hindi, or other languages.'
          },
          { role: 'user', content: prompt }
        ]
      })
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error?.message || 'GPT-4o error ' + res.status);
    }

    const data = await res.json();
    const html = data.choices?.[0]?.message?.content || '';
    const usage = data.usage || {};

    loading.style.display = 'none';
    notes.innerHTML = html.replace(/```html|```/g,'').trim();
    notes.style.display = 'block';
    actions.style.display = 'flex';
    genBtn.disabled = false;
    pillLabel.textContent = 'Notes Ready ✓';
    dot.className = 'done';

    const wc = (seconds/60*0.006).toFixed(4);
    const gc = ((usage.prompt_tokens||0)*0.0000025 + (usage.completion_tokens||0)*0.00001).toFixed(4);
    costEl.textContent = `total: $${(+wc + +gc).toFixed(4)}`;

  } catch(err) {
    loading.style.display = 'none';
    genBtn.disabled = false;
    showError('GPT-4o: ' + err.message);
  }
});

// ── Action buttons ────────────────────────────────────────────────
document.getElementById('mm-copy-notes').addEventListener('click', () => {
  navigator.clipboard.writeText(notes.innerText).then(() => {
    document.getElementById('mm-copy-notes').textContent = '✓ Copied';
    setTimeout(() => document.getElementById('mm-copy-notes').textContent = '⎘ Copy', 2000);
  });
});

document.getElementById('mm-copy-trans').addEventListener('click', () => {
  navigator.clipboard.writeText(fullTranscript || finalTranscript.trim()).then(() => {
    document.getElementById('mm-copy-trans').textContent = '✓ Copied';
    setTimeout(() => document.getElementById('mm-copy-trans').textContent = '⎘ Transcript', 2000);
  });
});

document.getElementById('mm-reset').addEventListener('click', resetAll);

function resetAll() {
  if (isRecording) stopRecording();
  finalTranscript = ''; interimTrans = ''; fullTranscript = ''; audioChunks = [];
  seconds = 0;
  transcript.innerHTML = '<span class="mm-placeholder">Transcript appears here…</span>';
  notes.style.display = 'none'; notes.innerHTML = '';
  genBtn.style.display = 'none'; genBtn.disabled = false;
  actions.style.display = 'none';
  pillLabel.textContent = 'MeetMind';
  pillTimer.style.display = 'none';
  dot.className = '';
  costEl.textContent = '';
  hideError();
}

// ── Helpers ───────────────────────────────────────────────────────
function getSupportedMime() {
  const types = ['audio/webm;codecs=opus','audio/webm','audio/ogg;codecs=opus','audio/mp4'];
  for (const t of types) if (MediaRecorder.isTypeSupported(t)) return t;
  return 'audio/webm';
}
function getStorage() {
  return new Promise(res => chrome.runtime.sendMessage({ type: 'GET_STORAGE' }, res));
}
function showError(msg) { errorEl.textContent = '⚠ ' + msg; errorEl.classList.add('show'); }
function hideError() { errorEl.classList.remove('show'); }

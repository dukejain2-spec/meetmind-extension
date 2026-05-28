// background.js — MeetMind Service Worker

// ── Message router ────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'GET_STORAGE') {
    chrome.storage.sync.get(['openaiKey', 'speechLanguage'], (res) => sendResponse(res));
    return true;
  }
  if (msg.type === 'SET_STORAGE') {
    chrome.storage.sync.set(msg.data, () => sendResponse({ ok: true }));
    return true;
  }
  if (msg.type === 'START_TAB_CAPTURE') {
    startTabCapture(sender.tab.id, sendResponse);
    return true;
  }
  if (msg.type === 'OPEN_POPUP') {
    chrome.action.openPopup();
    return true;
  }
});

// ── Tab audio capture ─────────────────────────────────────────────
async function startTabCapture(tabId, sendResponse) {
  try {
    // tabCapture gives us a MediaStream of the tab's audio output
    chrome.tabCapture.capture({ audio: true, video: false }, (stream) => {
      if (chrome.runtime.lastError || !stream) {
        sendResponse({ ok: false, error: chrome.runtime.lastError?.message || 'Tab capture failed' });
        return;
      }
      // Store stream reference — content script will use microphone directly;
      // tab capture stream ID is passed back for combined recording
      sendResponse({ ok: true, streamId: stream.id });
    });
  } catch (err) {
    sendResponse({ ok: false, error: err.message });
  }
}

// ── Install handler ────────────────────────────────────────────────
chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.sync.get(['speechLanguage'], (res) => {
    if (!res.speechLanguage) {
      chrome.storage.sync.set({ speechLanguage: 'hi' });
    }
  });
  console.log('MeetMind installed');
});

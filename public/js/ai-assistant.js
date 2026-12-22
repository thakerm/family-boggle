// Client helpers for Host-only Gemini Flash AI Audio Recording & Paper Photo Scanning

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const str = String(reader.result || '');
      const comma = str.indexOf(',');
      resolve(comma !== -1 ? str.slice(comma + 1) : str);
    };
    reader.onerror = () => reject(new Error('Failed to encode media.'));
    reader.readAsDataURL(blob);
  });
}

function pickSupportedAudioMime() {
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/mp4',
    'audio/ogg;codecs=opus',
  ];
  for (const type of candidates) {
    if (window.MediaRecorder && MediaRecorder.isTypeSupported(type)) return type;
  }
  return '';
}

export class AiAudioRecorder {
  constructor() {
    this.recorder = null;
    this.chunks = [];
    this.cleanupFns = [];
    this.startedAt = 0;
    this.mimeType = 'audio/webm';
    this.recording = false;
  }

  async start({ sourceMode = 'auto', targetPlayerId, selfId, videoChat }) {
    if (this.recording) return;
    if (!window.MediaRecorder) {
      throw new Error('Audio recording is not supported in this browser.');
    }

    this.chunks = [];
    this.cleanupFns = [];
    let stream = null;
    let sourceLabel = 'Host Mic';

    if (sourceMode === 'mixed' && videoChat?.joined) {
      const mixed = videoChat.createMixedCallAudio();
      if (mixed) {
        stream = mixed.stream;
        this.cleanupFns.push(() => mixed.cleanup());
        sourceLabel = `All Call Audio (${mixed.trackCount} stream${mixed.trackCount === 1 ? '' : 's'})`;
      }
    } else if (sourceMode === 'auto' && videoChat?.joined) {
      const peerStream = videoChat.getPeerAudioStream(targetPlayerId, selfId);
      if (peerStream) {
        stream = peerStream;
        sourceLabel = targetPlayerId === selfId ? 'Host Mic (Video Call)' : "Player's WebRTC Audio";
      } else {
        // Fallback to mixed call audio if target isn't separately on camera (e.g., sharing a teammate's laptop!)
        const mixed = videoChat.createMixedCallAudio();
        if (mixed) {
          stream = mixed.stream;
          this.cleanupFns.push(() => mixed.cleanup());
          sourceLabel = 'All Call Audio';
        }
      }
    }

    // Final fallback: capture directly from Host's microphone
    if (!stream) {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error('Microphone requires HTTPS (e.g. https://boggle.thaker.us).');
      }
      const micStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      stream = micStream;
      this.cleanupFns.push(() => {
        for (const t of micStream.getTracks()) t.stop();
      });
      sourceLabel = 'Host Mic';
    }

    const mime = pickSupportedAudioMime();
    const rec = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
    this.mimeType = rec.mimeType || mime || 'audio/webm';
    rec.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) this.chunks.push(e.data);
    };

    this.recorder = rec;
    this.startedAt = Date.now();
    this.recording = true;
    rec.start(250);
    return { sourceLabel };
  }

  stop() {
    if (!this.recording || !this.recorder) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      const rec = this.recorder;
      rec.onstop = async () => {
        this.recording = false;
        this.recorder = null;
        for (const fn of this.cleanupFns) {
          try { fn(); } catch {}
        }
        this.cleanupFns = [];
        const durationSec = Math.max(1, Math.round((Date.now() - this.startedAt) / 1000));
        try {
          const blob = new Blob(this.chunks, { type: this.mimeType });
          const audioBase64 = await blobToBase64(blob);
          resolve({ audioBase64, mimeType: this.mimeType, durationSec });
        } catch (err) {
          reject(err);
        }
      };
      try {
        rec.stop();
      } catch (err) {
        this.recording = false;
        reject(err);
      }
    });
  }

  abort() {
    this.recording = false;
    if (this.recorder) {
      try {
        this.recorder.onstop = null;
        this.recorder.stop();
      } catch {}
      this.recorder = null;
    }
    for (const fn of this.cleanupFns) {
      try { fn(); } catch {}
    }
    this.cleanupFns = [];
  }
}

// Resize & compress a photographed handwritten Boggle sheet (~150KB JPEG) before sending to server
export function compressPaperPhoto(file, maxDim = 1400) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const objUrl = URL.createObjectURL(file);
    img.onload = () => {
      try {
        let { width, height } = img;
        if (width > maxDim || height > maxDim) {
          const scale = maxDim / Math.max(width, height);
          width = Math.round(width * scale);
          height = Math.round(height * scale);
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, width, height);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.84);
        const comma = dataUrl.indexOf(',');
        resolve({
          imageBase64: comma !== -1 ? dataUrl.slice(comma + 1) : dataUrl,
          mimeType: 'image/jpeg',
        });
      } catch (err) {
        reject(err);
      } finally {
        URL.revokeObjectURL(objUrl);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(objUrl);
      reject(new Error('Could not read that image file.'));
    };
    img.src = objUrl;
  });
}

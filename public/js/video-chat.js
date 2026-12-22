// Built-in WebRTC Mesh Video & Audio Chat for Family Boggle
// Gracefully handles missing camera/mic (auto-fallback to audio-only, video-only, or watch/listen-only!)

const ICE_CONFIG = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
  ],
};

export class FamilyVideoChat {
  constructor({ sendWS, containerEl, onStatusChange }) {
    this.sendWS = sendWS;
    this.containerEl = containerEl;
    this.onStatusChange = onStatusChange;
    this.localStream = null;
    this.joined = false;
    this.audioEnabled = false;
    this.videoEnabled = false;
    this.peers = new Map();
    this.localTile = null;
    this.myNickname = 'You';
  }

  async _acquireMedia(wantVideo) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error(
        'Camera/mic requires HTTPS (e.g. https://boggle.thaker.us) or localhost.'
      );
    }

    // Attempt 1: Preferred constraints (audio + video if requested)
    if (wantVideo) {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: true,
          video: { width: { ideal: 480 }, height: { ideal: 360 }, frameRate: { ideal: 20 } },
        });
        return { stream, note: 'Joined family video call!' };
      } catch (err) {
        if (err.name === 'NotAllowedError' || err.name === 'SecurityError') {
          throw new Error('Camera/mic permission was denied in your browser.');
        }
        // Attempt 2: Plain { audio: true, video: true } without resolution constraints
        try {
          const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
          return { stream, note: 'Joined family video call!' };
        } catch (err2) {
          if (err2.name === 'NotAllowedError' || err2.name === 'SecurityError') {
            throw new Error('Camera/mic permission was denied in your browser.');
          }
          // Fall through to graceful partial-device / watch-only fallback
        }
      }
    }

    // Attempt 3: Audio-only fallback (e.g., desktop with microphone but no webcam)
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      return {
        stream,
        note: wantVideo ? 'No camera detected — joined with audio only!' : 'Joined audio call!',
      };
    } catch (errAudio) {
      if (errAudio.name === 'NotAllowedError' || errAudio.name === 'SecurityError') {
        throw new Error('Microphone permission was denied in your browser.');
      }
    }

    // Attempt 4: Video-only fallback (e.g., webcam without mic)
    if (wantVideo) {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: true });
        return { stream, note: 'No microphone detected — joined with video only!' };
      } catch {
        // Fall through to watch/listen-only
      }
    }

    // Attempt 5: No camera & no mic detected -> still join in Watch & Listen Only mode!
    return {
      stream: null,
      note: 'No camera or mic detected — joined in Watch & Listen mode!',
    };
  }

  async join({ video = true, nickname = 'You' }) {
    if (this.joined) return { note: 'Already in call.' };
    this.myNickname = nickname;

    const { stream, note } = await this._acquireMedia(video);
    this.localStream = stream;
    this.joined = true;
    this.audioEnabled = Boolean(stream && stream.getAudioTracks().length > 0);
    this.videoEnabled = Boolean(stream && stream.getVideoTracks().length > 0);

    if (this.localStream && this.videoEnabled) {
      this._renderLocalTile();
    }

    this.sendWS({
      type: 'rtc_join',
      audioEnabled: this.audioEnabled,
      videoEnabled: this.videoEnabled,
    });
    this.onStatusChange?.();
    return { note };
  }

  leave() {
    if (!this.joined) return;
    this.joined = false;
    this.audioEnabled = false;
    this.videoEnabled = false;
    this.sendWS({ type: 'rtc_leave' });

    for (const peerId of Array.from(this.peers.keys())) {
      this._removePeer(peerId);
    }
    if (this.localStream) {
      for (const track of this.localStream.getTracks()) track.stop();
      this.localStream = null;
    }
    if (this.localTile) {
      this.localTile.remove();
      this.localTile = null;
    }
    this.onStatusChange?.();
  }

  hasMicTrack() {
    return Boolean(this.localStream && this.localStream.getAudioTracks().length > 0);
  }

  hasCamTrack() {
    return Boolean(this.localStream && this.localStream.getVideoTracks().length > 0);
  }

  // Return a clean audio-only MediaStream for a specific remote peer (or local mic if self)
  getPeerAudioStream(peerId, selfId) {
    if (peerId === selfId) {
      const tracks = this.localStream ? this.localStream.getAudioTracks() : [];
      return tracks.length > 0 ? new MediaStream(tracks) : null;
    }
    const entry = this.peers.get(peerId);
    const remoteStream = entry?.videoEl?.srcObject;
    if (!remoteStream) return null;
    const tracks = remoteStream.getAudioTracks();
    return tracks.length > 0 ? new MediaStream(tracks) : null;
  }

  // Mix ALL active WebRTC remote peer audio tracks + local mic into one combined stream
  createMixedCallAudio() {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;

    const audioStreams = [];
    if (this.localStream && this.localStream.getAudioTracks().length > 0) {
      audioStreams.push(new MediaStream(this.localStream.getAudioTracks()));
    }
    for (const entry of this.peers.values()) {
      const s = entry.videoEl?.srcObject;
      if (s && s.getAudioTracks().length > 0) {
        audioStreams.push(new MediaStream(s.getAudioTracks()));
      }
    }
    if (audioStreams.length === 0) return null;

    const ctx = new AudioCtx();
    const dest = ctx.createMediaStreamDestination();
    const sources = [];
    for (const st of audioStreams) {
      try {
        const src = ctx.createMediaStreamSource(st);
        src.connect(dest);
        sources.push(src);
      } catch {}
    }
    return {
      stream: dest.stream,
      trackCount: sources.length,
      cleanup() {
        for (const s of sources) {
          try { s.disconnect(); } catch {}
        }
        ctx.close().catch(() => {});
      },
    };
  }

  toggleMic() {
    if (!this.hasMicTrack()) return false;
    this.audioEnabled = !this.audioEnabled;
    for (const t of this.localStream.getAudioTracks()) {
      t.enabled = this.audioEnabled;
    }
    this._updateLocalLabel();
    this.sendWS({
      type: 'rtc_media_state',
      audioEnabled: this.audioEnabled,
      videoEnabled: this.videoEnabled,
    });
    return this.audioEnabled;
  }

  toggleCam() {
    if (!this.hasCamTrack()) return false;
    this.videoEnabled = !this.videoEnabled;
    for (const t of this.localStream.getVideoTracks()) t.enabled = this.videoEnabled;
    this._updateLocalLabel();
    this.sendWS({
      type: 'rtc_media_state',
      audioEnabled: this.audioEnabled,
      videoEnabled: this.videoEnabled,
    });
    return this.videoEnabled;
  }

  _renderLocalTile() {
    if (this.localTile) this.localTile.remove();
    const tile = document.createElement('div');
    tile.className = 'video-tile local';

    const video = document.createElement('video');
    video.autoplay = true;
    video.muted = true;
    video.playsInline = true;
    video.srcObject = this.localStream;

    const label = document.createElement('span');
    label.className = 'video-label';
    tile.append(video, label);
    this.containerEl.prepend(tile);
    this.localTile = tile;
    this._localLabelEl = label;
    this._updateLocalLabel();
  }

  _updateLocalLabel() {
    if (!this._localLabelEl) return;
    const micTag = this.audioEnabled ? '' : ' (Muted)';
    const camTag = this.videoEnabled ? '' : ' (Cam Off)';
    this._localLabelEl.textContent = `${this.myNickname} (You)${micTag}${camTag}`;
  }

  async handleExistingPeers(peers) {
    if (!this.joined) return;
    for (const peer of peers || []) {
      await this._createPeerConnection(peer.id, peer.nickname, true);
    }
  }

  handlePeerJoined(peer) {
    if (!this.joined || !peer?.id) return;
    if (!this.peers.has(peer.id)) {
      this._createPeerConnection(peer.id, peer.nickname, false);
    }
  }

  handlePeerLeft(peerId) {
    this._removePeer(peerId);
  }

  handleMediaState(peerId, audioEnabled, videoEnabled) {
    const p = this.peers.get(peerId);
    if (!p) return;
    p.audioEnabled = audioEnabled;
    p.videoEnabled = videoEnabled;
    const micTag = audioEnabled ? '' : ' (Muted)';
    p.labelEl.textContent = `${p.nickname}${micTag}`;
  }

  async handleSignal(fromId, fromNickname, signal) {
    if (!this.joined || !signal) return;
    let entry = this.peers.get(fromId);
    if (!entry) {
      entry = await this._createPeerConnection(fromId, fromNickname || 'Family', false);
    }
    const { pc } = entry;

    try {
      if (signal.type === 'offer') {
        await pc.setRemoteDescription(new RTCSessionDescription(signal));
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        this.sendWS({ type: 'rtc_signal', to: fromId, signal: pc.localDescription });
      } else if (signal.type === 'answer') {
        await pc.setRemoteDescription(new RTCSessionDescription(signal));
      } else if (signal.candidate) {
        await pc.addIceCandidate(new RTCIceCandidate(signal.candidate));
      }
    } catch {
      // Ignore transient ICE negotiation race conditions
    }
  }

  async _createPeerConnection(peerId, nickname, initiator) {
    const pc = new RTCPeerConnection(ICE_CONFIG);

    const hasAudio = this.hasMicTrack();
    const hasVideo = this.hasCamTrack();

    if (this.localStream) {
      for (const track of this.localStream.getTracks()) {
        pc.addTrack(track, this.localStream);
      }
    }
    // Ensure we can STILL receive remote audio/video even if we have no local mic or camera!
    if (!hasAudio) pc.addTransceiver('audio', { direction: 'recvonly' });
    if (!hasVideo) pc.addTransceiver('video', { direction: 'recvonly' });

    const tile = document.createElement('div');
    tile.className = 'video-tile';

    const video = document.createElement('video');
    video.autoplay = true;
    video.playsInline = true;

    const label = document.createElement('span');
    label.className = 'video-label';
    label.textContent = nickname;

    tile.append(video, label);
    this.containerEl.append(tile);

    const entry = {
      pc,
      nickname,
      tileEl: tile,
      videoEl: video,
      labelEl: label,
      audioEnabled: true,
      videoEnabled: true,
    };
    this.peers.set(peerId, entry);

    pc.ontrack = (ev) => {
      if (ev.streams && ev.streams[0]) {
        video.srcObject = ev.streams[0];
      } else {
        if (!video.srcObject) video.srcObject = new MediaStream();
        video.srcObject.addTrack(ev.track);
      }
    };

    pc.onicecandidate = (ev) => {
      if (ev.candidate) {
        this.sendWS({
          type: 'rtc_signal',
          to: peerId,
          signal: { candidate: ev.candidate },
        });
      }
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        this._removePeer(peerId);
      }
    };

    if (initiator) {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      this.sendWS({ type: 'rtc_signal', to: peerId, signal: pc.localDescription });
    }

    this.onStatusChange?.();
    return entry;
  }

  _removePeer(peerId) {
    const entry = this.peers.get(peerId);
    if (!entry) return;
    try {
      entry.pc.close();
    } catch {}
    entry.tileEl.remove();
    this.peers.delete(peerId);
    this.onStatusChange?.();
  }
}

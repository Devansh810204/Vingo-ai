const socket = io();

// --- CONFIGURATION ---
const STUN_CONFIG = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };

// --- STATE VARIABLES ---
let localStream;
let myUsername = "User-" + Math.floor(Math.random() * 1000);
let roomId = "";
let myLang = "en-US";
let listenLang = "en-US";
let recognition;
let subtitlesOn = true;
const peers = {};

// Mobile recording and focusing state
let mobileRecorder;
let mobileAudioChunks = [];
let mobileRecordingInterval = null;
let focusedId = "local";

// --- MEDIA & AUDIO STATES ---
let isMuted = true;            // Local mic starts muted
let isVideoOff = true;         // Local camera starts off
let originalAudioOn = false;   // Remote speaker's real voice starts muted
let aiAudioOn = true;          // AI translated voice starts enabled

// --- 1. SETUP, INTERACTIVE WARM BACKGROUND & NAVIGATION ---

document.addEventListener('DOMContentLoaded', () => {
    // Keyboard shortcuts
    document.getElementById('username')?.addEventListener('keypress', (e) => {
        if (e.key === 'Enter') goToSetup();
    });

    document.getElementById('room-id')?.addEventListener('keypress', (e) => {
        if (e.key === 'Enter') joinRoom();
    });

    document.getElementById('chat-msg-input')?.addEventListener('keypress', (e) => {
        if (e.key === 'Enter') sendManualChat();
    });

    initWarmInteractiveBackground();
});

function initWarmInteractiveBackground() {
    const canvas = document.getElementById('warm-bg-canvas');
    const cursorGlow = document.getElementById('cursor-glow');
    const orb1 = document.getElementById('bg-orb-1');
    const orb2 = document.getElementById('bg-orb-2');
    const orb3 = document.getElementById('bg-orb-3');

    const pointer = { x: window.innerWidth / 2, y: window.innerHeight / 2, active: false };

    function updatePointer(clientX, clientY) {
        pointer.x = clientX;
        pointer.y = clientY;
        pointer.active = true;

        if (cursorGlow) {
            cursorGlow.style.left = `${clientX}px`;
            cursorGlow.style.top = `${clientY}px`;
            cursorGlow.style.opacity = '0.95';
        }

        const dx = (clientX - window.innerWidth / 2) / 28;
        const dy = (clientY - window.innerHeight / 2) / 28;
        if (orb1) orb1.style.transform = `translate(${dx * 0.85}px, ${dy * 0.85}px)`;
        if (orb2) orb2.style.transform = `translate(${dx * -1.25}px, ${dy * -1.25}px)`;
        if (orb3) orb3.style.transform = `translate(calc(-50% + ${dx * 0.5}px), calc(-50% + ${dy * -0.5}px))`;
    }

    document.addEventListener('mousemove', (e) => updatePointer(e.clientX, e.clientY));
    document.addEventListener('touchmove', (e) => {
        if (e.touches[0]) updatePointer(e.touches[0].clientX, e.touches[0].clientY);
    }, { passive: true });
    document.addEventListener('mouseleave', () => {
        pointer.active = false;
        if (cursorGlow) cursorGlow.style.opacity = '0.45';
    });

    // Click ripple on background
    document.addEventListener('click', (e) => {
        const tag = e.target.tagName;
        if (tag === 'INPUT' || tag === 'BUTTON' || tag === 'SELECT' || tag === 'OPTION' || tag === 'TEXTAREA' ||
            e.target.closest('video') || e.target.closest('.video-wrapper') || e.target.closest('.control-btn') ||
            e.target.closest('.glass-card') || e.target.closest('.settings-panel') || e.target.closest('.chat-panel') ||
            e.target.closest('.top-bar')) {
            return;
        }

        const ripple = document.createElement('div');
        ripple.className = 'bg-ripple';
        ripple.style.left = `${e.clientX}px`;
        ripple.style.top = `${e.clientY}px`;

        const container = document.querySelector('.bg-orbs-container');
        if (container) {
            container.appendChild(ripple);
            setTimeout(() => ripple.remove(), 900);
        }
    });

    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let width = canvas.width = window.innerWidth;
    let height = canvas.height = window.innerHeight;

    window.addEventListener('resize', () => {
        width = canvas.width = window.innerWidth;
        height = canvas.height = window.innerHeight;
    });

    const palette = [
        'rgba(217, 83, 38, 0.42)',
        'rgba(245, 158, 11, 0.44)',
        'rgba(249, 115, 22, 0.36)',
        'rgba(232, 111, 82, 0.38)'
    ];

    const particleCount = Math.min(58, Math.max(28, Math.floor((width * height) / 26000)));
    const particles = Array.from({ length: particleCount }, () => ({
        x: Math.random() * width,
        y: Math.random() * height,
        vx: (Math.random() - 0.5) * 0.55,
        vy: (Math.random() - 0.5) * 0.55,
        baseRadius: 2 + Math.random() * 2.8,
        color: palette[Math.floor(Math.random() * palette.length)]
    }));

    function animate() {
        ctx.clearRect(0, 0, width, height);

        for (let i = 0; i < particles.length; i++) {
            const p = particles[i];
            p.x += p.vx;
            p.y += p.vy;

            if (p.x < 0 || p.x > width) p.vx *= -1;
            if (p.y < 0 || p.y > height) p.vy *= -1;

            let radius = p.baseRadius;
            if (pointer.active) {
                const dx = pointer.x - p.x;
                const dy = pointer.y - p.y;
                const dist = Math.hypot(dx, dy);

                if (dist < 170) {
                    const strength = (170 - dist) / 170;
                    radius += strength * 2.4;

                    // Gently swirl/attract toward hovered mouse cursor
                    p.x += dx * 0.008 * strength;
                    p.y += dy * 0.008 * strength;

                    ctx.beginPath();
                    ctx.moveTo(p.x, p.y);
                    ctx.lineTo(pointer.x, pointer.y);
                    ctx.strokeStyle = `rgba(217, 83, 38, ${(0.22 * strength).toFixed(3)})`;
                    ctx.lineWidth = 1.15;
                    ctx.stroke();
                }
            }

            // Connect nearby particles softly
            for (let j = i + 1; j < particles.length; j++) {
                const q = particles[j];
                const distPQ = Math.hypot(p.x - q.x, p.y - q.y);
                if (distPQ < 130) {
                    ctx.beginPath();
                    ctx.moveTo(p.x, p.y);
                    ctx.lineTo(q.x, q.y);
                    ctx.strokeStyle = `rgba(217, 83, 38, ${(0.12 * (1 - distPQ / 130)).toFixed(3)})`;
                    ctx.lineWidth = 0.85;
                    ctx.stroke();
                }
            }

            ctx.beginPath();
            ctx.arc(p.x, p.y, radius, 0, Math.PI * 2);
            ctx.fillStyle = p.color;
            ctx.fill();
        }

        requestAnimationFrame(animate);
    }

    requestAnimationFrame(animate);
}

function goToSetup() {
    const input = document.getElementById('username');
    if (input.value.trim()) myUsername = input.value.trim();
    else return alert("Please enter a display name");

    document.getElementById('login-screen').classList.remove('active');
    document.getElementById('setup-screen').classList.add('active');
}

function toggleSettings() {
    document.getElementById('settings-panel').classList.toggle('hidden');
}

function copyRoomCode() {
    if (!roomId) return;
    navigator.clipboard?.writeText(roomId).then(() => {
        const tag = document.getElementById('display-room-id');
        if (!tag) return;
        const orig = tag.innerText;
        tag.innerText = 'Copied!';
        setTimeout(() => { tag.innerText = orig; }, 1200);
    }).catch(() => {});
}

function updateLangPairBadge() {
    const badge = document.getElementById('lang-pair-badge');
    if (!badge) return;
    const src = myLang.split('-')[0].toUpperCase();
    const dst = listenLang.split('-')[0].toUpperCase();
    badge.innerText = `${src} → ${dst}`;
}

function bindVideoAspectRatio(videoEl, wrapperEl) {
    if (!videoEl || !wrapperEl) return;
    const syncAR = () => {
        if (videoEl.videoWidth > 0 && videoEl.videoHeight > 0) {
            wrapperEl.style.setProperty('--ar', String(videoEl.videoWidth / videoEl.videoHeight));
        }
    };
    videoEl.addEventListener('loadedmetadata', syncAR);
    videoEl.addEventListener('resize', syncAR);
}

function updateWrapperMediaUI(wrapper, { camOn, micOn }) {
    if (!wrapper) return;
    if (typeof camOn === 'boolean') {
        wrapper.classList.toggle('cam-off', !camOn);
    }
    if (typeof micOn === 'boolean') {
        const badge = wrapper.querySelector('.mic-state-badge');
        if (badge) {
            badge.classList.toggle('muted', !micOn);
            badge.title = micOn ? 'Microphone On' : 'Microphone Muted';
            badge.innerHTML = micOn
                ? `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/></svg>`
                : `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="2" x2="22" y1="2" y2="22"/><path d="M18.89 13.23A7.12 7.12 0 0 0 19 12v-2"/><path d="M5 10v1.7a7 7 0 0 0 12.07 4.9"/><rect width="6" height="12" x="9" y="5" rx="3"/></svg>`;
        }
    }
}

async function joinRoom() {
    roomId = document.getElementById('room-id').value.trim();
    if (!roomId) return alert("Please enter a Room ID");

    myLang = document.getElementById('setup-my-lang').value;
    listenLang = document.getElementById('setup-listen-lang').value;

    // Unlock Speech Synthesis Engine for iOS/Safari
    if (window.speechSynthesis) {
        const unlockUtterance = new SpeechSynthesisUtterance('');
        window.speechSynthesis.speak(unlockUtterance);
    }

    // Sync UI
    document.getElementById('in-call-my-lang').value = myLang;
    document.getElementById('in-call-listen-lang').value = listenLang;
    updateLangPairBadge();

    document.getElementById('setup-screen').classList.remove('active');
    document.getElementById('call-screen').classList.add('active');
    document.getElementById('display-room-id').innerText = roomId;

    const localWrapper = document.getElementById('local-wrapper');
    const localVideo = document.getElementById('local-video');
    document.querySelector('#local-wrapper .label').innerText = `${myUsername} (You)`;
    const avatarInitial = document.getElementById('local-avatar-initial');
    const avatarName = document.getElementById('local-avatar-name');
    if (avatarInitial) avatarInitial.innerText = myUsername.charAt(0).toUpperCase();
    if (avatarName) avatarName.innerText = myUsername;

    bindVideoAspectRatio(localVideo, localWrapper);

    try {
        localStream = await navigator.mediaDevices.getUserMedia({
            video: true,
            audio: { echoCancellation: true, noiseSuppression: true }
        });

        // Default Mic & Cam OFF on join
        if (localStream.getAudioTracks()[0]) localStream.getAudioTracks()[0].enabled = false;
        if (localStream.getVideoTracks()[0]) localStream.getVideoTracks()[0].enabled = false;

        updateInitialButtonState();
        updateWrapperMediaUI(localWrapper, { camOn: false, micOn: false });

        localVideo.srcObject = localStream;

        initSpeechRecognition();
        socket.emit('join-room', roomId, myUsername, myLang);
        updateParticipantCount();

    } catch (err) {
        console.error("Media Error:", err);
        alert("⚠️ Camera/Mic Error: " + err.message);
    }
}

function updateInitialButtonState() {
    const muteBtn = document.getElementById('mute-btn');
    const videoBtn = document.getElementById('video-btn');
    const aiAudioBtn = document.getElementById('ai-audio-btn');
    const realAudioBtn = document.getElementById('audio-btn');

    if (muteBtn) {
        muteBtn.classList.remove('active');
        const label = muteBtn.querySelector('.btn-label');
        if (label) label.innerText = "Unmute";
    }

    if (videoBtn) {
        videoBtn.classList.add('danger');
        videoBtn.classList.remove('active');
        const label = videoBtn.querySelector('.btn-label');
        if (label) label.innerText = "Cam Off";
    }

    if (aiAudioBtn) {
        aiAudioBtn.classList.toggle('active', aiAudioOn);
        aiAudioBtn.classList.toggle('danger', !aiAudioOn);
        const label = aiAudioBtn.querySelector('.btn-label');
        if (label) label.innerText = aiAudioOn ? "AI Voice" : "AI Off";
    }

    if (realAudioBtn) {
        realAudioBtn.classList.toggle('active', originalAudioOn);
        realAudioBtn.classList.toggle('danger', !originalAudioOn);
        const label = realAudioBtn.querySelector('.btn-label');
        if (label) label.innerText = originalAudioOn ? "Real Voice" : "Real Off";
    }
}

function updateLanguages() {
    myLang = document.getElementById('in-call-my-lang').value;
    listenLang = document.getElementById('in-call-listen-lang').value;
    updateLangPairBadge();

    if (recognition) {
        recognition.lang = myLang;
        try { recognition.stop(); } catch (e) {}
    }
    toggleSettings();
}

// --- 2. SPEECH RECOGNITION ---

function initSpeechRecognition() {
    const isMobile = /Android|iPhone|iPad|iPod|webOS|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);
    if (isMobile) {
        console.log("Mobile device detected. SpeechRecognition bypassed in favor of Gemini audio streaming.");
        return;
    }

    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) return alert("Browser not supported. Use Chrome.");

    recognition = new SpeechRecognition();
    recognition.lang = myLang;
    recognition.continuous = true;
    recognition.interimResults = true;

    recognition.onstart = () => {
        setAIStatus('listening', 'AI Listening...');
        document.getElementById('local-wrapper').classList.add('speaking');
    };

    recognition.onerror = () => {
        setAIStatus('', 'AI Standby');
        document.getElementById('local-wrapper').classList.remove('speaking');
    };

    recognition.onend = () => {
        document.getElementById('local-wrapper').classList.remove('speaking');
        setAIStatus('', 'AI Standby');
        if (!isMuted) {
            try { recognition.start(); } catch (e) {}
        }
    };

    let lastInterimEmit = 0;
    recognition.onresult = (event) => {
        let interimTranscript = '';
        let finalTranscript = '';

        for (let i = event.resultIndex; i < event.results.length; ++i) {
            if (event.results[i].isFinal) {
                finalTranscript += event.results[i][0].transcript;
            } else {
                interimTranscript += event.results[i][0].transcript;
            }
        }

        if (finalTranscript.trim() !== '') {
            socket.emit('speak-data', { roomId, text: finalTranscript.trim(), sourceLang: myLang, username: myUsername, isFinal: true });
            displayLocalSubtitles(finalTranscript.trim(), true);
        } else if (interimTranscript.trim() !== '') {
            displayLocalSubtitles(interimTranscript.trim(), false);
            const now = Date.now();
            if (now - lastInterimEmit > 1000) {
                lastInterimEmit = now;
                socket.emit('speak-data', { roomId, text: interimTranscript.trim(), sourceLang: myLang, username: myUsername, isFinal: false });
            }
        }
    };

    if (!isMuted) {
        try { recognition.start(); } catch (e) {}
    }
}

function setAIStatus(state, text) {
    const dot = document.querySelector('.status-dot');
    const label = document.getElementById('ai-status-text');
    if (!dot || !label) return;

    dot.className = 'status-dot ' + state;
    label.innerText = text;
}

// --- 3. TRANSLATION & TEXT-TO-SPEECH ---

let subtitleCounter = 0;

socket.on('receive-speak-data', async (data) => {
    // Self-speech from mobile Gemini transcription: display locally, skip TTS feedback
    if (data.userId === socket.id) {
        displayLocalSubtitles(data.text, true);
        return;
    }

    let finalText = data.text;
    const sourceCode = data.sourceLang.split('-')[0];
    const targetCode = listenLang.split('-')[0];

    const wrapper = document.getElementById(`wrapper-${data.userId}`);
    if (wrapper) wrapper.classList.add('speaking');

    if (sourceCode !== targetCode) {
        if (data.isFinal !== false) setAIStatus('translating', 'Gemini Translating...');
        try {
            finalText = await translateText(data.text, data.sourceLang, listenLang);
        } catch (err) {
            console.error(err);
        }
        if (data.isFinal !== false) setAIStatus(isMuted ? '' : 'listening', isMuted ? 'AI Standby' : 'AI Listening...');
    }

    if (wrapper && data.isFinal !== false) setTimeout(() => wrapper.classList.remove('speaking'), 3000);

    const currentCounter = ++subtitleCounter;

    if (subtitlesOn && finalText) {
        const subBox = document.getElementById('subtitle-text');
        const container = document.querySelector('.glass-subtitle');
        if (subBox) {
            const suffix = data.isFinal === false ? ' <span style="opacity:0.6">...</span>' : '';
            subBox.innerHTML = `<span style="color:#fbbf24; font-weight:700;">${data.username}:</span> ${finalText}${suffix}`;
            if (container) container.classList.add('visible');

            if (data.isFinal !== false) {
                appendChatMessage(data.username, finalText, false);
                setTimeout(() => {
                    if (subtitleCounter === currentCounter && container) {
                        container.classList.remove('visible');
                    }
                }, 6000);
            }
        }
    }

    if (aiAudioOn && finalText && data.isFinal !== false) {
        speakText(finalText, listenLang);
    }
});

function displayLocalSubtitles(text, isFinal) {
    if (!subtitlesOn) return;
    const currentCounter = ++subtitleCounter;
    const subBox = document.getElementById('subtitle-text');
    const container = document.querySelector('.glass-subtitle');
    if (subBox) {
        const suffix = isFinal === false ? ' <span style="opacity:0.6">...</span>' : '';
        subBox.innerHTML = `<span style="color:#fbbf24; font-weight:700;">You:</span> ${text}${suffix}`;
        if (container) container.classList.add('visible');

        if (isFinal !== false) {
            appendChatMessage('You', text, true);
            setTimeout(() => {
                if (subtitleCounter === currentCounter && container) {
                    container.classList.remove('visible');
                }
            }, 6000);
        }
    }
}

async function translateText(text, source, target) {
    if (source.split('-')[0] === target.split('-')[0]) return text;

    return new Promise((resolve) => {
        const contextToken = Math.random().toString(36).substring(7);
        const timeout = setTimeout(() => resolve(text), 9000);

        const listener = (data) => {
            if (data.contextToken === contextToken) {
                clearTimeout(timeout);
                socket.off('translation-result', listener);
                resolve(data.translatedText || data.originalText);
            }
        };

        socket.on('translation-result', listener);
        socket.emit('request-translation', { text, sourceCode: source, targetCode: target, contextToken });
    });
}

function speakText(text, lang) {
    if (!aiAudioOn || !window.speechSynthesis) return;
    const u = new SpeechSynthesisUtterance(text);
    u.lang = lang;
    const voices = window.speechSynthesis.getVoices();
    if (voices && voices.length > 0) {
        const prefix = lang.split('-')[0].toLowerCase();
        const exactMatch = voices.find(v => v.lang.toLowerCase() === lang.toLowerCase());
        const langMatch = voices.find(v => v.lang.toLowerCase().startsWith(prefix));
        if (exactMatch || langMatch) u.voice = exactMatch || langMatch;
    }
    window.speechSynthesis.speak(u);
}

// --- 4. WEBRTC ---

socket.on('user-connected', async (data) => {
    const pc = createPeer(data.userId, data.username, { camOn: data.camOn, micOn: data.micOn });
    peers[data.userId] = pc;
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    socket.emit('offer', { target: data.userId, offer: offer });
});

socket.on('offer', async (data) => {
    const pc = createPeer(data.callerId, data.callerName, { camOn: data.camOn, micOn: data.micOn });
    peers[data.callerId] = pc;
    await pc.setRemoteDescription(data.offer);
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    socket.emit('answer', { target: data.callerId, answer: answer });
});

socket.on('answer', async (data) => {
    if (peers[data.responderId]) {
        await peers[data.responderId].setRemoteDescription(data.answer);
        const wrapper = document.getElementById(`wrapper-${data.responderId}`);
        updateWrapperMediaUI(wrapper, { camOn: data.camOn, micOn: data.micOn });
    }
});

socket.on('ice-candidate', async (data) => {
    if (peers[data.senderId]) await peers[data.senderId].addIceCandidate(data.candidate);
});

socket.on('media-state', (data) => {
    const wrapper = document.getElementById(`wrapper-${data.userId}`);
    updateWrapperMediaUI(wrapper, { camOn: data.camOn, micOn: data.micOn });
});

socket.on('user-disconnected', (userId) => {
    if (peers[userId]) peers[userId].close();
    delete peers[userId];

    if (focusedId === userId) {
        focusWrapper('local');
    }

    const el = document.getElementById(`wrapper-${userId}`);
    if (el) el.remove();

    updateParticipantCount();
});

function createPeer(userId, username, initialState = { camOn: false, micOn: false }) {
    const pc = new RTCPeerConnection(STUN_CONFIG);
    localStream.getTracks().forEach(track => pc.addTrack(track, localStream));

    pc.ontrack = (event) => {
        if (!document.getElementById(`wrapper-${userId}`)) {
            const div = document.createElement('div');
            div.className = 'video-wrapper';
            if (!initialState.camOn) div.classList.add('cam-off');
            div.id = `wrapper-${userId}`;
            div.onclick = () => focusWrapper(userId);

            const vid = document.createElement('video');
            vid.srcObject = event.streams[0];
            vid.autoplay = true;
            vid.playsInline = true;
            vid.muted = !originalAudioOn;
            bindVideoAspectRatio(vid, div);

            const camOverlay = document.createElement('div');
            camOverlay.className = 'cam-off-overlay';
            camOverlay.innerHTML = `
                <div class="avatar-circle">${(username || 'U').charAt(0).toUpperCase()}</div>
                <span class="cam-off-name">${username}</span>
                <span class="cam-off-pill">Camera Off</span>
            `;

            const badgeBar = document.createElement('div');
            badgeBar.className = 'video-badge-bar';

            const lbl = document.createElement('span');
            lbl.className = 'label';
            lbl.innerText = username;

            const micBadge = document.createElement('span');
            micBadge.className = 'mic-state-badge';

            badgeBar.appendChild(lbl);
            badgeBar.appendChild(micBadge);

            div.appendChild(vid);
            div.appendChild(camOverlay);
            div.appendChild(badgeBar);

            updateWrapperMediaUI(div, initialState);

            document.getElementById('participants-list').appendChild(div);
            updateParticipantCount();
        }
    };

    pc.onicecandidate = (e) => {
        if (e.candidate) socket.emit('ice-candidate', { target: userId, candidate: e.candidate });
    };
    return pc;
}

// --- 5. CONTROLS ---

function toggleMute() {
    isMuted = !isMuted;

    if (localStream && localStream.getAudioTracks()[0]) {
        localStream.getAudioTracks()[0].enabled = !isMuted;
    }

    const btn = document.getElementById('mute-btn');
    if (btn) {
        btn.classList.toggle('active', !isMuted);
        const label = btn.querySelector('.btn-label');
        if (label) label.innerText = isMuted ? "Unmute" : "Mute";
    }

    updateWrapperMediaUI(document.getElementById('local-wrapper'), { micOn: !isMuted });
    socket.emit('media-state', { roomId, camOn: !isVideoOff, micOn: !isMuted });

    const isMobile = /Android|iPhone|iPad|iPod|webOS|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);

    if (isMuted) {
        if (isMobile) {
            stopMobileRecording();
        } else {
            setAIStatus('', 'AI Standby');
            document.getElementById('local-wrapper').classList.remove('speaking');
            try { recognition.stop(); } catch (e) {}
        }
    } else {
        if (isMobile) {
            startMobileRecording();
        } else {
            setAIStatus('listening', 'AI Listening...');
            try { recognition.start(); } catch (e) {}
        }
    }
}

function toggleVideo() {
    isVideoOff = !isVideoOff;

    if (localStream && localStream.getVideoTracks()[0]) {
        localStream.getVideoTracks()[0].enabled = !isVideoOff;
    }

    const btn = document.getElementById('video-btn');
    if (btn) {
        btn.classList.toggle('danger', isVideoOff);
        btn.classList.toggle('active', !isVideoOff);
        const label = btn.querySelector('.btn-label');
        if (label) label.innerText = isVideoOff ? "Cam Off" : "Cam On";
    }

    updateWrapperMediaUI(document.getElementById('local-wrapper'), { camOn: !isVideoOff });
    socket.emit('media-state', { roomId, camOn: !isVideoOff, micOn: !isMuted });
}

function toggleSubtitles() {
    subtitlesOn = !subtitlesOn;
    document.getElementById('cc-btn').classList.toggle('active', subtitlesOn);
    if (!subtitlesOn) {
        document.querySelector('.glass-subtitle')?.classList.remove('visible');
    }
}

function toggleAIAudio() {
    aiAudioOn = !aiAudioOn;

    if (!aiAudioOn && window.speechSynthesis) {
        window.speechSynthesis.cancel();
    }

    const btn = document.getElementById('ai-audio-btn');
    if (btn) {
        btn.classList.toggle('active', aiAudioOn);
        btn.classList.toggle('danger', !aiAudioOn);
        const label = btn.querySelector('.btn-label');
        if (label) label.innerText = aiAudioOn ? "AI Voice" : "AI Off";
    }
}

function toggleOriginalAudio() {
    originalAudioOn = !originalAudioOn;

    // Toggle all remote participants' real audio (both in main stage and participants list)
    const remoteVideos = document.querySelectorAll('#meeting-container .video-wrapper:not(#local-wrapper) video');
    remoteVideos.forEach(vid => {
        vid.muted = !originalAudioOn;
        if (originalAudioOn) {
            vid.play().catch(() => {});
        }
    });

    const btn = document.getElementById('audio-btn');
    if (btn) {
        btn.classList.toggle('danger', !originalAudioOn);
        btn.classList.toggle('active', originalAudioOn);
        const label = btn.querySelector('.btn-label');
        if (label) label.innerText = originalAudioOn ? "Real Voice" : "Real Off";
    }
}

function leaveCall() {
    if (window.speechSynthesis) window.speechSynthesis.cancel();
    location.reload();
}

// --- 6. CHAT PANEL ---
let chatOpen = false;

function toggleChat() {
    chatOpen = !chatOpen;
    const panel = document.getElementById('chat-panel');
    const btn = document.getElementById('chat-btn');
    if (chatOpen) {
        panel.classList.remove('hidden');
        btn.classList.add('active');
    } else {
        panel.classList.add('hidden');
        btn.classList.remove('active');
    }
}

function sendManualChat() {
    const input = document.getElementById('chat-msg-input');
    const text = input.value.trim();
    if (!text) return;

    appendChatMessage('You', text, true);
    displayLocalSubtitles(text, true);
    socket.emit('speak-data', { roomId, text, sourceLang: myLang, username: myUsername, isFinal: true });
    input.value = '';
}

function appendChatMessage(author, text, isSelf) {
    const container = document.getElementById('chat-messages');
    if (!container) return;
    const msg = document.createElement('div');
    msg.className = `chat-message ${isSelf ? 'self' : 'other'}`;
    msg.innerHTML = `<div class="msg-author">${author}</div><div>${text}</div>`;
    container.appendChild(msg);
    container.scrollTop = container.scrollHeight;
}

// --- 7. MEETING LAYOUT & STAGE FOCUS FUNCTIONS ---

function focusWrapper(targetId) {
    if (focusedId === targetId) return;

    const mainStage = document.getElementById('main-stage');
    const participantsList = document.getElementById('participants-list');
    if (!mainStage || !participantsList) return;

    const currentFocusedWrapper = mainStage.querySelector('.video-wrapper');
    const newFocusedWrapper = document.getElementById(targetId === 'local' ? 'local-wrapper' : `wrapper-${targetId}`);
    if (!newFocusedWrapper) return;

    if (currentFocusedWrapper) {
        currentFocusedWrapper.classList.remove('focused');
        participantsList.appendChild(currentFocusedWrapper);
        const vid = currentFocusedWrapper.querySelector('video');
        if (vid) vid.play().catch(() => {});
    }

    newFocusedWrapper.classList.add('focused');
    mainStage.appendChild(newFocusedWrapper);
    const vid = newFocusedWrapper.querySelector('video');
    if (vid) vid.play().catch(() => {});

    focusedId = targetId;

    const container = document.getElementById('participants-container');
    if (container) container.classList.remove('active');

    updateParticipantCount();
}

function updateParticipantCount() {
    const total = Object.keys(peers).length;
    const badge = document.getElementById('participant-count');
    if (badge) badge.innerText = total + 1;

    const container = document.getElementById('participants-container');
    const toggleBtn = document.getElementById('toggle-participants-btn');

    if (container) {
        if (total === 0) {
            container.classList.add('alone');
            if (toggleBtn) toggleBtn.style.display = 'none';
        } else {
            container.classList.remove('alone');
            if (toggleBtn) toggleBtn.style.display = 'inline-flex';
        }
    }
}

function toggleMobileParticipants() {
    const container = document.getElementById('participants-container');
    if (container) container.classList.toggle('active');
}

// --- 8. GEMINI MOBILE RECORDING PIPELINE ---

function startMobileRecording() {
    if (!localStream) return;

    if (mobileRecordingInterval) clearInterval(mobileRecordingInterval);
    if (mobileRecorder && mobileRecorder.state !== 'inactive') {
        try { mobileRecorder.stop(); } catch (e) {}
    }

    mobileAudioChunks = [];

    const audioTrack = localStream.getAudioTracks()[0];
    if (!audioTrack) return;

    const audioStream = new MediaStream([audioTrack]);
    try {
        mobileRecorder = new MediaRecorder(audioStream, { mimeType: 'audio/webm' });
    } catch (e) {
        try {
            mobileRecorder = new MediaRecorder(audioStream);
        } catch (err) {
            console.error("MediaRecorder not supported on this device:", err);
            return;
        }
    }

    mobileRecorder.ondataavailable = (e) => {
        if (e.data.size > 0) {
            mobileAudioChunks.push(e.data);
        }
    };

    mobileRecorder.onstop = () => {
        const audioBlob = new Blob(mobileAudioChunks, { type: mobileRecorder.mimeType || 'audio/webm' });
        mobileAudioChunks = [];

        if (audioBlob.size < 1200) return;

        const reader = new FileReader();
        reader.readAsDataURL(audioBlob);
        reader.onloadend = () => {
            const base64Data = reader.result.split(',')[1];
            socket.emit('request-audio-transcription', {
                base64Audio: base64Data,
                mimeType: mobileRecorder.mimeType || 'audio/webm',
                sourceLang: myLang
            });
        };
    };

    setAIStatus('listening', 'AI Mobile Recording...');
    document.getElementById('local-wrapper').classList.add('speaking');

    try {
        mobileRecorder.start();
    } catch (e) {
        console.error("Error starting mobile recording:", e);
    }

    mobileRecordingInterval = setInterval(() => {
        if (mobileRecorder && mobileRecorder.state === 'recording') {
            try {
                mobileRecorder.stop();
                mobileRecorder.start();
            } catch (e) {
                console.error("Error cycling mobile recording:", e);
            }
        }
    }, 4000);
}

function stopMobileRecording() {
    if (mobileRecordingInterval) {
        clearInterval(mobileRecordingInterval);
        mobileRecordingInterval = null;
    }

    if (mobileRecorder && mobileRecorder.state !== 'inactive') {
        try { mobileRecorder.stop(); } catch (e) {}
    }

    setAIStatus('', 'AI Standby');
    document.getElementById('local-wrapper').classList.remove('speaking');
}

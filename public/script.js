const socket = io();

// --- CONFIGURATION ---
const STUN_CONFIG = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };

// --- STATE VARIABLES ---
let localStream = null;
let screenStream = null;
let isScreenSharing = false;

let myUsername = 'User-' + Math.floor(Math.random() * 1000);
let roomId = '';
let myLang = 'en-US';
let listenLang = 'en-US';
let recognition = null;
let subtitlesOn = true;
const peers = {};

// Lobby / Host Security State
let setupMode = 'join'; // 'join' | 'host'
let hostGeneratedCode = '';
let inviteRoomParam = '';
let preJoinMicOn = false;
let preJoinCamOn = false;
let isHost = false;
let currentRoomState = {
    hostId: null,
    accessMode: 'anyone',
    allowOthersMuteHost: false,
    participants: []
};
const pendingRequests = new Map(); // requestId -> { requestId, username }

// Mobile recording and focusing state
let mobileRecorder = null;
let mobileAudioChunks = [];
let mobileRecordingInterval = null;
let mobileAudioCtx = null;
let mobilePeakLevel = 0;
let mobileMeterTimer = null;
let focusedId = 'local';

// Media & Audio Controls
let isMuted = true;
let isVideoOff = true;
let originalAudioOn = false;
let aiAudioOn = true;

// --- 1. INITIALIZATION, DEVICE DETECTION, INVITE LINKS & BACKGROUND ---

let deviceProfile = {
    os: 'unknown',
    deviceClass: 'desktop', // 'mobile' | 'tablet' | 'desktop'
    isMobileOrTablet: false,
    supportsScreenShare: true
};

function detectDeviceProfile() {
    const ua = navigator.userAgent || '';
    const touchPoints = navigator.maxTouchPoints || 0;
    const width = window.innerWidth || 1024;

    const isAndroid = /Android/i.test(ua);
    const isIPhone = /iPhone|iPod/i.test(ua);
    const isIPad = /iPad/i.test(ua) || (/Macintosh/i.test(ua) && touchPoints > 1);
    const isMac = /Macintosh/i.test(ua) && touchPoints <= 1;
    const isWindows = /Windows/i.test(ua);

    let os = 'linux';
    if (isAndroid) os = 'android';
    else if (isIPhone || isIPad) os = 'ios';
    else if (isMac) os = 'macos';
    else if (isWindows) os = 'windows';

    let deviceClass = 'desktop';
    if (isIPhone || (isAndroid && (/Mobile/i.test(ua) || width < 640))) {
        deviceClass = 'mobile';
    } else if (isIPad || (isAndroid && !/Mobile/i.test(ua)) || (touchPoints > 1 && width <= 1024)) {
        deviceClass = 'tablet';
    } else if (width <= 600) {
        deviceClass = 'mobile';
    }

    const supportsScreenShare = Boolean(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia)
        && deviceClass === 'desktop';

    deviceProfile = {
        os,
        deviceClass,
        isMobileOrTablet: deviceClass === 'mobile' || deviceClass === 'tablet',
        supportsScreenShare
    };

    const body = document.body;
    if (body) {
        body.classList.remove(
            'device-mobile', 'device-tablet', 'device-desktop',
            'platform-android', 'platform-ios', 'platform-macos', 'platform-windows', 'platform-linux',
            'no-screen-share'
        );
        body.classList.add(`device-${deviceClass}`, `platform-${os}`);
        if (!supportsScreenShare) body.classList.add('no-screen-share');
    }
}

function isMobileDevice() {
    return deviceProfile.isMobileOrTablet;
}

document.addEventListener('DOMContentLoaded', () => {
    detectDeviceProfile();
    window.addEventListener('resize', detectDeviceProfile);
    window.addEventListener('orientationchange', detectDeviceProfile);

    // Preload TTS voices so English & Hindi playback starts with zero delay
    if (window.speechSynthesis) {
        window.speechSynthesis.getVoices();
        window.speechSynthesis.onvoiceschanged = () => {
            window.speechSynthesis.getVoices();
        };
    }

    document.getElementById('username')?.addEventListener('keypress', (e) => {
        if (e.key === 'Enter') goToSetup();
    });

    document.getElementById('room-id')?.addEventListener('keypress', (e) => {
        if (e.key === 'Enter') joinRoom();
    });

    document.getElementById('chat-msg-input')?.addEventListener('keypress', (e) => {
        if (e.key === 'Enter') sendManualChat();
    });

    // Check for ?room=XXXXXXXX invite link parameter
    const urlParams = new URLSearchParams(window.location.search);
    const invitedRoom = urlParams.get('room');
    if (invitedRoom && invitedRoom.trim()) {
        inviteRoomParam = invitedRoom.trim();
        const banner = document.getElementById('invite-banner');
        const preview = document.getElementById('invite-room-preview');
        const roomInput = document.getElementById('room-id');
        if (preview) preview.innerText = inviteRoomParam;
        if (banner) banner.classList.remove('hidden');
        if (roomInput) roomInput.value = inviteRoomParam;
        setupMode = 'join';
    }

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

    document.addEventListener('click', (e) => {
        const tag = e.target.tagName;
        if (tag === 'INPUT' || tag === 'BUTTON' || tag === 'SELECT' || tag === 'OPTION' || tag === 'TEXTAREA' ||
            e.target.closest('video') || e.target.closest('.video-wrapper') || e.target.closest('.control-btn') ||
            e.target.closest('.glass-card') || e.target.closest('.settings-panel') || e.target.closest('.chat-panel') ||
            e.target.closest('.top-bar') || e.target.closest('.join-request-card')) {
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

// --- 2. LOBBY NAVIGATION, RANDOM CODES & PERMISSIONS ---

function showToast(message) {
    const container = document.getElementById('toast-container');
    if (!container) return;
    const toast = document.createElement('div');
    toast.className = 'toast-item';
    toast.innerText = message;
    container.appendChild(toast);
    setTimeout(() => toast.remove(), 3200);
}

function generateRoomCode(length = 10) {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code = '';
    for (let i = 0; i < length; i++) {
        code += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return code;
}

function buildInviteLink(code) {
    return `${window.location.origin}/?room=${encodeURIComponent(code)}`;
}

function copyTextValue(text, msg = 'Copied!') {
    if (!text) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(() => showToast(msg)).catch(() => fallbackCopy(text, msg));
    } else {
        fallbackCopy(text, msg);
    }
}

function fallbackCopy(text, msg) {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try {
        document.execCommand('copy');
        showToast(msg);
    } catch (e) {
        showToast('Copy failed — copy manually');
    }
    ta.remove();
}

function copyRoomCode() {
    copyTextValue(roomId, `Room code ${roomId} copied!`);
}

function copyInviteLink() {
    if (!roomId) return;
    copyTextValue(buildInviteLink(roomId), 'Meeting invite link copied!');
}

function goToSetup() {
    const input = document.getElementById('username');
    if (input && input.value.trim()) {
        myUsername = input.value.trim();
    } else {
        showToast('Please enter your Display Name');
        input?.focus();
        return;
    }

    const welcomeLabel = document.getElementById('setup-welcome-name');
    if (welcomeLabel) welcomeLabel.innerText = myUsername;

    document.getElementById('login-screen').classList.remove('active');
    document.getElementById('setup-screen').classList.add('active');

    selectSetupMode(inviteRoomParam ? 'join' : setupMode);
}

function backToLogin() {
    document.getElementById('setup-screen').classList.remove('active');
    document.getElementById('login-screen').classList.add('active');
}

function selectSetupMode(mode) {
    setupMode = mode === 'host' ? 'host' : 'join';

    document.getElementById('mode-join-btn')?.classList.toggle('active', setupMode === 'join');
    document.getElementById('mode-host-btn')?.classList.toggle('active', setupMode === 'host');

    document.getElementById('join-mode-section')?.classList.toggle('hidden', setupMode !== 'join');
    document.getElementById('host-mode-section')?.classList.toggle('hidden', setupMode !== 'host');

    const submitLabel = document.getElementById('setup-submit-label');
    if (submitLabel) {
        submitLabel.innerText = setupMode === 'host' ? 'Start the Meeting' : 'Join Meeting';
    }

    if (setupMode === 'host' && !hostGeneratedCode) {
        regenerateHostCode();
    }
}

function regenerateHostCode() {
    hostGeneratedCode = generateRoomCode(10);
    const codeDisplay = document.getElementById('host-room-code-display');
    const linkInput = document.getElementById('host-invite-link-input');
    if (codeDisplay) codeDisplay.innerText = hostGeneratedCode;
    if (linkInput) linkInput.value = buildInviteLink(hostGeneratedCode);
}

function updatePreJoinPermissionUI() {
    const micBtn = document.getElementById('pre-mic-toggle');
    const micDot = document.getElementById('pre-mic-dot');
    const micLabel = document.getElementById('pre-mic-label');

    const camBtn = document.getElementById('pre-cam-toggle');
    const camDot = document.getElementById('pre-cam-dot');
    const camLabel = document.getElementById('pre-cam-label');

    if (micBtn && micDot && micLabel) {
        micBtn.classList.toggle('on', preJoinMicOn);
        micDot.classList.toggle('off', !preJoinMicOn);
        micLabel.innerText = preJoinMicOn ? 'Mic: On' : 'Mic: Off';
    }

    if (camBtn && camDot && camLabel) {
        camBtn.classList.toggle('on', preJoinCamOn);
        camDot.classList.toggle('off', !preJoinCamOn);
        camLabel.innerText = preJoinCamOn ? 'Camera: On' : 'Camera: Off';
    }
}

async function acquireOptionalStream(wantAudio, wantVideo) {
    if (localStream && (localStream.getAudioTracks().length > 0 || localStream.getVideoTracks().length > 0)) {
        return localStream;
    }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        return new MediaStream();
    }

    try {
        return await navigator.mediaDevices.getUserMedia({
            video: wantVideo ? true : true,
            audio: wantAudio ? { echoCancellation: true, noiseSuppression: true } : { echoCancellation: true, noiseSuppression: true }
        });
    } catch (bothErr) {
        // Try audio-only if camera missing or denied
        try {
            return await navigator.mediaDevices.getUserMedia({
                video: false,
                audio: { echoCancellation: true, noiseSuppression: true }
            });
        } catch (audioErr) {
            // Try video-only if mic missing or denied
            try {
                return await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
            } catch (noneErr) {
                return new MediaStream();
            }
        }
    }
}

async function requestPreJoinPermissions(inCall = false) {
    const statusEl = document.getElementById('perm-status-text');
    try {
        localStream = null;
        const stream = await acquireOptionalStream(true, true);
        localStream = stream;

        const hasAudio = stream.getAudioTracks().length > 0;
        const hasVideo = stream.getVideoTracks().length > 0;

        if (hasAudio) stream.getAudioTracks().forEach(t => { t.enabled = inCall ? !isMuted : preJoinMicOn; });
        if (hasVideo) stream.getVideoTracks().forEach(t => { t.enabled = inCall ? !isVideoOff : preJoinCamOn; });

        if (inCall) {
            const localVideo = document.getElementById('local-video');
            if (localVideo) localVideo.srcObject = localStream;
            syncTracksToAllPeers();
            showToast(`Devices ready (Mic: ${hasAudio ? 'OK' : 'No'}, Cam: ${hasVideo ? 'OK' : 'No'})`);
            return;
        }

        if (statusEl) {
            if (hasAudio && hasVideo) statusEl.innerText = 'Camera & Microphone access granted.';
            else if (hasAudio) statusEl.innerText = 'Microphone ready (no camera detected or denied).';
            else if (hasVideo) statusEl.innerText = 'Camera ready (no microphone detected or denied).';
            else statusEl.innerText = 'Joining in listen/chat mode (no camera/mic permission).';
        }
        showToast('Device check complete');
    } catch (err) {
        if (statusEl) statusEl.innerText = 'Permissions skipped — you can still join the meeting.';
    }
}

async function togglePreJoinMic() {
    preJoinMicOn = !preJoinMicOn;
    updatePreJoinPermissionUI();
    if (preJoinMicOn && !localStream) {
        await requestPreJoinPermissions(false);
    } else if (localStream && localStream.getAudioTracks()[0]) {
        localStream.getAudioTracks()[0].enabled = preJoinMicOn;
    }
}

async function togglePreJoinCam() {
    preJoinCamOn = !preJoinCamOn;
    updatePreJoinPermissionUI();
    if (preJoinCamOn && !localStream) {
        await requestPreJoinPermissions(false);
    } else if (localStream && localStream.getVideoTracks()[0]) {
        localStream.getVideoTracks()[0].enabled = preJoinCamOn;
    }
}

// --- 3. JOIN / HOST ROOM & APPROVAL FLOW ---

async function joinRoom() {
    if (setupMode === 'host') {
        if (!hostGeneratedCode) regenerateHostCode();
        roomId = hostGeneratedCode;
    } else {
        roomId = (document.getElementById('room-id')?.value || '').trim();
        if (!roomId) {
            showToast('Please enter a Meeting Room Code');
            return;
        }
    }

    myLang = document.getElementById('setup-my-lang').value;
    listenLang = document.getElementById('setup-listen-lang').value;

    // Unlock Speech Synthesis Engine for iOS/Safari
    if (window.speechSynthesis) {
        try {
            window.speechSynthesis.speak(new SpeechSynthesisUtterance(''));
        } catch (e) {}
    }

    // Acquire media optionally — never block joining if denied/missing
    localStream = await acquireOptionalStream(preJoinMicOn, preJoinCamOn);
    const hasAudioTrack = localStream.getAudioTracks().length > 0;
    const hasVideoTrack = localStream.getVideoTracks().length > 0;

    isMuted = !(preJoinMicOn && hasAudioTrack);
    isVideoOff = !(preJoinCamOn && hasVideoTrack);

    if (hasAudioTrack) localStream.getAudioTracks().forEach(t => { t.enabled = !isMuted; });
    if (hasVideoTrack) localStream.getVideoTracks().forEach(t => { t.enabled = !isVideoOff; });

    const accessMode = document.getElementById('pre-access-mode')?.value || 'anyone';
    const allowOthersMuteHost = document.getElementById('pre-mute-host-rule')?.value === 'anyone';

    socket.emit('join-room', {
        roomId,
        clientId: getClientId(),
        username: myUsername,
        myLang,
        listenLang,
        camOn: !isVideoOff,
        micOn: !isMuted,
        mode: setupMode,
        accessMode,
        allowOthersMuteHost
    });
}

function getClientId() {
    let cid = localStorage.getItem('vingo_client_id');
    if (!cid) {
        cid = 'vg_' + Math.random().toString(36).slice(2, 11) + Date.now().toString(36);
        try { localStorage.setItem('vingo_client_id', cid); } catch (e) {}
    }
    return cid;
}

socket.on('join-pending', (data) => {
    const card = document.getElementById('waiting-approval-card');
    if (card) {
        const msgEl = card.querySelector('p');
        if (msgEl) {
            msgEl.innerText = data?.wasRemoved
                ? 'You were removed earlier by the host. Waiting for host permission to rejoin...'
                : 'The host has received your request to join this protected room.';
        }
        card.classList.remove('hidden');
    }
    const btn = document.getElementById('setup-submit-btn');
    if (btn) btn.disabled = true;
});

socket.on('join-denied', (data) => {
    document.getElementById('waiting-approval-card')?.classList.add('hidden');
    const btn = document.getElementById('setup-submit-btn');
    if (btn) btn.disabled = false;
    showToast(data?.reason || 'Host denied entry to the meeting.');
});

socket.on('join-approved', (data) => {
    document.getElementById('waiting-approval-card')?.classList.add('hidden');
    const btn = document.getElementById('setup-submit-btn');
    if (btn) btn.disabled = false;

    isHost = Boolean(data?.isHost);
    currentRoomState.hostId = data?.hostId || null;
    currentRoomState.accessMode = data?.accessMode || 'anyone';
    currentRoomState.allowOthersMuteHost = Boolean(data?.allowOthersMuteHost);

    // Sync in-call UI
    document.getElementById('in-call-my-lang').value = myLang;
    document.getElementById('in-call-listen-lang').value = listenLang;
    updateLangPairBadge();

    document.getElementById('setup-screen').classList.remove('active');
    document.getElementById('call-screen').classList.add('active');
    document.getElementById('display-room-id').innerText = roomId;
    const settingsCode = document.getElementById('settings-room-code');
    if (settingsCode) settingsCode.innerText = roomId;

    const localWrapper = document.getElementById('local-wrapper');
    const localVideo = document.getElementById('local-video');
    document.querySelector('#local-wrapper .label').innerText = `${myUsername} (You)`;
    const avatarInitial = document.getElementById('local-avatar-initial');
    const avatarName = document.getElementById('local-avatar-name');
    if (avatarInitial) avatarInitial.innerText = myUsername.charAt(0).toUpperCase();
    if (avatarName) avatarName.innerText = myUsername;

    bindVideoAspectRatio(localVideo, localWrapper);
    if (localVideo && localStream) localVideo.srcObject = localStream;

    updateInitialButtonState();
    updateWrapperMediaUI(localWrapper, { camOn: !isVideoOff, micOn: !isMuted });
    syncHostUIControls();

    // Start speech pipeline if unmuted on join
    initSpeechRecognition();
    if (!isMuted) {
        if (isMobileDevice()) startMobileRecording();
        else {
            try { recognition?.start(); } catch (e) {}
        }
    }

    updateParticipantCount();
});

// --- 4. UNIFIED SETTINGS, LANGUAGE & HOST SECURITY ---

function toggleSettings() {
    const panel = document.getElementById('settings-panel');
    panel.classList.toggle('hidden');
    if (!panel.classList.contains('hidden')) {
        document.getElementById('settings-alert-dot')?.classList.add('hidden');
    }
}

function updateLangPairBadge() {
    const badge = document.getElementById('lang-pair-badge');
    if (!badge) return;
    const src = myLang.split('-')[0].toUpperCase();
    const dst = listenLang.split('-')[0].toUpperCase();
    badge.innerText = `${src} → ${dst}`;
}

function updateLanguages(closePanel = false) {
    myLang = document.getElementById('in-call-my-lang').value;
    listenLang = document.getElementById('in-call-listen-lang').value;
    updateLangPairBadge();

    socket.emit('update-languages', { myLang, listenLang });

    if (recognition) {
        recognition.lang = myLang;
        try { recognition.stop(); } catch (e) {}
    }
    showToast(`Languages updated: Speak ${myLang.split('-')[0].toUpperCase()}, Hear ${listenLang.split('-')[0].toUpperCase()}`);
    if (closePanel) toggleSettings();
}

function syncHostUIControls() {
    const hostBadge = document.getElementById('host-badge');
    const hostSection = document.getElementById('host-controls-section');
    const guestHostMute = document.getElementById('guest-host-mute-section');
    const recordBtn = document.getElementById('record-btn');

    if (document.body) document.body.classList.toggle('is-host', isHost);
    if (hostBadge) hostBadge.classList.toggle('hidden', !isHost);
    if (hostSection) hostSection.classList.toggle('hidden', !isHost);
    if (recordBtn) recordBtn.classList.toggle('hidden', !isHost);

    const accessSelect = document.getElementById('in-call-access-mode');
    const muteRuleSelect = document.getElementById('in-call-mute-host-rule');
    if (accessSelect) accessSelect.value = currentRoomState.accessMode;
    if (muteRuleSelect) muteRuleSelect.value = currentRoomState.allowOthersMuteHost ? 'anyone' : 'host-only';

    // Show "Mute Host" option to guests only if Host allowed anyone to mute host
    if (guestHostMute) {
        const showGuestMuteHost = !isHost && currentRoomState.allowOthersMuteHost && currentRoomState.hostId;
        guestHostMute.classList.toggle('hidden', !showGuestMuteHost);
    }

    renderSettingsParticipantLists();
}

function pushHostSecuritySettings() {
    if (!isHost) return;
    const accessMode = document.getElementById('in-call-access-mode')?.value || 'anyone';
    const allowOthersMuteHost = document.getElementById('in-call-mute-host-rule')?.value === 'anyone';
    socket.emit('update-host-settings', { roomId, accessMode, allowOthersMuteHost });
    showToast('Security settings updated');
}

function hostRespondJoin(requestId, allow) {
    socket.emit('host-respond-join', { roomId, requestId, allow });
    pendingRequests.delete(requestId);
    renderPendingRequests();
}

function renderPendingRequests() {
    const banner = document.getElementById('join-requests-banner');
    const settingsWrap = document.getElementById('settings-pending-wrap');
    const settingsList = document.getElementById('settings-pending-list');
    const alertDot = document.getElementById('settings-alert-dot');

    if (banner) banner.innerHTML = '';
    if (settingsList) settingsList.innerHTML = '';

    const items = Array.from(pendingRequests.values());
    if (settingsWrap) settingsWrap.classList.toggle('hidden', items.length === 0);
    if (alertDot) alertDot.classList.toggle('hidden', items.length === 0);

    items.forEach((req) => {
        const reqLabel = req.wasRemoved
            ? `<strong>${escapeHtml(req.username)}</strong> (removed earlier) wants to rejoin`
            : `<strong>${escapeHtml(req.username)}</strong> wants to join this meeting`;

        if (banner) {
            const card = document.createElement('div');
            card.className = 'join-request-card';
            card.innerHTML = `
                <div>${reqLabel}</div>
                <div class="req-actions">
                    <button type="button" class="mini-action-btn primary" onclick="hostRespondJoin('${req.requestId}', true)">Allow</button>
                    <button type="button" class="mini-action-btn danger" onclick="hostRespondJoin('${req.requestId}', false)">Deny</button>
                </div>
            `;
            banner.appendChild(card);
        }

        if (settingsList) {
            const row = document.createElement('div');
            row.className = 'settings-participant-row';
            row.innerHTML = `
                <span>${escapeHtml(req.username)}${req.wasRemoved ? ' (removed)' : ''}</span>
                <div class="settings-participant-actions">
                    <button type="button" class="mini-action-btn primary" onclick="hostRespondJoin('${req.requestId}', true)">Allow</button>
                    <button type="button" class="mini-action-btn danger" onclick="hostRespondJoin('${req.requestId}', false)">Deny</button>
                </div>
            `;
            settingsList.appendChild(row);
        }
    });
}

function renderSettingsParticipantLists() {
    const listEl = document.getElementById('settings-participants-list');
    if (!listEl) return;
    listEl.innerHTML = '';

    const others = (currentRoomState.participants || []).filter(p => p.userId !== socket.id);
    if (others.length === 0) {
        listEl.innerHTML = '<div class="perm-status-note">No other participants yet.</div>';
        return;
    }

    others.forEach((p) => {
        const row = document.createElement('div');
        row.className = 'settings-participant-row';
        row.innerHTML = `
            <span>${escapeHtml(p.username)} ${p.micOn ? '🎙️' : '🔇'} ${p.camOn ? '📹' : ''}</span>
            <div class="settings-participant-actions">
                <button type="button" class="mini-action-btn danger" onclick="hostMuteParticipant('${p.userId}')">Mute</button>
                <button type="button" class="mini-action-btn danger" onclick="hostCamOffParticipant('${p.userId}')">Cam Off</button>
                <button type="button" class="mini-action-btn danger" onclick="hostRemoveParticipant('${p.userId}')">Remove</button>
            </div>
        `;
        listEl.appendChild(row);
    });
}

function hostMuteAll() {
    if (!isHost) return;
    socket.emit('moderate-mute', { roomId, targetId: 'all' });
    showToast('Muted all participants');
}

function hostMuteParticipant(targetId) {
    socket.emit('moderate-mute', { roomId, targetId });
}

function hostCamOffAll() {
    if (!isHost) return;
    socket.emit('moderate-cam-off', { roomId, targetId: 'all' });
    showToast('Turned off all participant cameras');
}

function hostCamOffParticipant(targetId) {
    socket.emit('moderate-cam-off', { roomId, targetId });
}

function hostRemoveParticipant(targetId) {
    if (!isHost) return;
    socket.emit('moderate-remove', { roomId, targetId });
    showToast('Participant removed from meeting');
}

function guestMuteHost() {
    if (!currentRoomState.hostId) return;
    socket.emit('moderate-mute', { roomId, targetId: currentRoomState.hostId });
}

socket.on('room-state', (state) => {
    currentRoomState = state;
    isHost = state.hostId === socket.id;
    syncHostUIControls();
});

socket.on('join-request', (req) => {
    pendingRequests.set(req.requestId, req);
    renderPendingRequests();
    showToast(`${req.username} is asking to join`);
});

socket.on('join-request-cancelled', ({ requestId }) => {
    pendingRequests.delete(requestId);
    renderPendingRequests();
});

socket.on('promoted-to-host', (data) => {
    isHost = true;
    currentRoomState.hostId = socket.id;
    currentRoomState.accessMode = data?.accessMode || 'anyone';
    currentRoomState.allowOthersMuteHost = Boolean(data?.allowOthersMuteHost);
    syncHostUIControls();
    showToast('You are now the Meeting Host');
});

socket.on('force-mute', ({ byUsername }) => {
    if (!isMuted) toggleMute();
    showToast(`${byUsername || 'Host'} muted your microphone`);
});

socket.on('force-cam-off', ({ byUsername }) => {
    if (isScreenSharing) stopScreenShare();
    if (!isVideoOff) toggleVideo();
    showToast(`${byUsername || 'Host'} turned off your camera`);
});

socket.on('moderation-blocked', ({ message }) => {
    showToast(message || 'Action restricted by Host');
});

socket.on('kicked-from-room', ({ byUsername }) => {
    exitVideoFullscreen();
    if (isMeetingRecording) stopHostRecording(false);
    if (isScreenSharing) stopScreenShare();
    if (window.speechSynthesis) window.speechSynthesis.cancel();

    stopMobileRecording(true);
    try { recognition?.stop(); } catch (e) {}

    Object.values(peers).forEach(pc => {
        try { pc.close(); } catch (e) {}
    });
    Object.keys(peers).forEach(id => {
        delete peers[id];
        document.getElementById(`wrapper-${id}`)?.remove();
    });

    focusedId = 'local';
    const mainStage = document.getElementById('main-stage');
    const localWrapper = document.getElementById('local-wrapper');
    if (mainStage && localWrapper && localWrapper.parentElement !== mainStage) {
        localWrapper.classList.add('focused');
        mainStage.appendChild(localWrapper);
    }

    isHost = false;
    isMuted = true;
    isVideoOff = true;
    if (localStream) {
        localStream.getTracks().forEach(t => { t.enabled = false; });
    }

    document.getElementById('settings-panel')?.classList.add('hidden');
    document.getElementById('chat-panel')?.classList.add('hidden');
    document.getElementById('call-screen')?.classList.remove('active');
    document.getElementById('setup-screen')?.classList.add('active');

    selectSetupMode('join');
    const roomInput = document.getElementById('room-id');
    if (roomInput && roomId) roomInput.value = roomId;

    showToast(`You were removed from the meeting by ${byUsername || 'the Host'}. Rejoining requires Host approval.`);
});

// --- 5. SPEECH RECOGNITION & MOBILE GEMINI PIPELINE ---

function initSpeechRecognition() {
    if (isMobileDevice()) {
        console.log('Mobile/tablet device detected: using VAD-segmented Gemini audio pipeline.');
        return;
    }

    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) {
        console.warn('Web Speech API unavailable; falling back to VAD audio pipeline.');
        return;
    }

    recognition = new SpeechRecognition();
    recognition.lang = myLang;
    recognition.continuous = true;
    recognition.interimResults = true;

    recognition.onstart = () => {
        document.getElementById('local-wrapper')?.classList.add('speaking');
    };

    recognition.onerror = (e) => {
        if (e?.error !== 'no-speech') {
            document.getElementById('local-wrapper')?.classList.remove('speaking');
        }
    };

    recognition.onend = () => {
        document.getElementById('local-wrapper')?.classList.remove('speaking');
        if (!isMuted) {
            setTimeout(() => {
                if (!isMuted && recognition) {
                    try { recognition.start(); } catch (e) {}
                }
            }, 80);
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
            socket.emit('speak-data', {
                roomId,
                text: finalTranscript.trim(),
                sourceLang: myLang,
                username: myUsername,
                isFinal: true
            });
            displayLocalSubtitles(finalTranscript.trim(), true);
        } else if (interimTranscript.trim() !== '') {
            displayLocalSubtitles(interimTranscript.trim(), false);
            const now = Date.now();
            if (now - lastInterimEmit > 450) {
                lastInterimEmit = now;
                socket.emit('speak-data', {
                    roomId,
                    text: interimTranscript.trim(),
                    sourceLang: myLang,
                    username: myUsername,
                    isFinal: false
                });
            }
        }
    };
}

function setAIStatus() {
    // AI Standby indicator intentionally removed from top bar for cleaner UI
}

// --- 6. REAL-TIME TRANSLATION & TEXT-TO-SPEECH ---

let subtitleCounter = 0;

socket.on('receive-speak-data', async (data) => {
    // Self-speech echo prevention (still display local subtitles & chat)
    if (data.userId === socket.id) {
        displayLocalSubtitles(data.text, true);
        return;
    }

    const wrapper = document.getElementById(`wrapper-${data.userId}`);
    if (wrapper) wrapper.classList.add('speaking');

    const myTargetPrefix = listenLang.split('-')[0].toLowerCase();
    const serverTargetPrefix = (data.targetLang || '').split('-')[0].toLowerCase();
    const sourcePrefix = (data.sourceLang || '').split('-')[0].toLowerCase();

    let finalText = data.translatedText || data.text;

    // Only call backup client->server translation if server didn't already translate to our current listenLang
    if (sourcePrefix !== myTargetPrefix && serverTargetPrefix !== myTargetPrefix) {
        if (data.isFinal !== false) setAIStatus('translating', 'Translating...');
        try {
            finalText = await translateText(data.originalText || data.text, data.sourceLang, listenLang);
        } catch (err) {
            console.error(err);
        }
        if (data.isFinal !== false) {
            setAIStatus(isMuted ? '' : 'listening', isMuted ? 'AI Standby' : 'AI Listening...');
        }
    }

    if (wrapper && data.isFinal !== false) {
        setTimeout(() => wrapper.classList.remove('speaking'), 2500);
    }

    const currentCounter = ++subtitleCounter;

    if (subtitlesOn && finalText) {
        const subBox = document.getElementById('subtitle-text');
        const container = document.querySelector('.glass-subtitle');
        if (subBox) {
            const suffix = data.isFinal === false ? ' <span style="opacity:0.6">...</span>' : '';
            subBox.innerHTML = `<span style="color:#fbbf24; font-weight:700;">${escapeHtml(data.username)}:</span> ${escapeHtml(finalText)}${suffix}`;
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

socket.on('transcription-warning', ({ message }) => {
    showToast(message || 'Mobile audio transcription unavailable.');
});

function displayLocalSubtitles(text, isFinal) {
    if (!subtitlesOn) return;
    const currentCounter = ++subtitleCounter;
    const subBox = document.getElementById('subtitle-text');
    const container = document.querySelector('.glass-subtitle');
    if (subBox) {
        const suffix = isFinal === false ? ' <span style="opacity:0.6">...</span>' : '';
        subBox.innerHTML = `<span style="color:#fbbf24; font-weight:700;">You:</span> ${escapeHtml(text)}${suffix}`;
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
        const timeout = setTimeout(() => resolve(text), 5000);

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

let activeUtteranceCount = 0;

function speakText(text, lang) {
    if (!aiAudioOn || !window.speechSynthesis || !text) return;

    // Prevent stale TTS backlog from accumulating multi-second delays
    if (activeUtteranceCount >= 2) {
        window.speechSynthesis.cancel();
        activeUtteranceCount = 0;
    }

    if (window.speechSynthesis.paused) {
        window.speechSynthesis.resume();
    }

    const u = new SpeechSynthesisUtterance(text);
    u.lang = lang;
    u.rate = 1.06;

    const voices = window.speechSynthesis.getVoices();
    if (voices && voices.length > 0) {
        const prefix = lang.split('-')[0].toLowerCase();
        const exactMatch = voices.find(v => v.lang.toLowerCase() === lang.toLowerCase());
        const langMatch = voices.find(v => v.lang.toLowerCase().startsWith(prefix));
        if (exactMatch || langMatch) u.voice = exactMatch || langMatch;
    }

    activeUtteranceCount++;
    u.onend = () => { activeUtteranceCount = Math.max(0, activeUtteranceCount - 1); };
    u.onerror = () => { activeUtteranceCount = Math.max(0, activeUtteranceCount - 1); };

    window.speechSynthesis.speak(u);
}

// --- 7. WEBRTC & VIDEO STAGE ---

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

function updateWrapperMediaUI(wrapper, { camOn, micOn, screenSharing }) {
    if (!wrapper) return;
    if (typeof camOn === 'boolean') {
        wrapper.classList.toggle('cam-off', !camOn && !screenSharing);
    }
    if (typeof screenSharing === 'boolean') {
        wrapper.classList.toggle('screen-sharing', screenSharing);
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

function syncTracksToAllPeers() {
    if (!localStream) return;
    const videoTrack = isScreenSharing && screenStream ? screenStream.getVideoTracks()[0] : localStream.getVideoTracks()[0];
    const audioTrack = localStream.getAudioTracks()[0];

    Object.values(peers).forEach((pc) => {
        const senders = pc.getSenders();
        if (videoTrack) {
            const vSender = senders.find(s => s.track && s.track.kind === 'video');
            if (vSender) vSender.replaceTrack(videoTrack).catch(() => {});
        }
        if (audioTrack) {
            const aSender = senders.find(s => s.track && s.track.kind === 'audio');
            if (aSender) aSender.replaceTrack(audioTrack).catch(() => {});
        }
    });
}

socket.on('user-connected', async (data) => {
    const pc = createPeer(data.userId, data.username, { camOn: data.camOn, micOn: data.micOn });
    peers[data.userId] = pc;
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    socket.emit('offer', { target: data.userId, offer });
});

socket.on('offer', async (data) => {
    const pc = createPeer(data.callerId, data.callerName, {
        camOn: data.camOn,
        micOn: data.micOn,
        screenSharing: data.screenSharing
    });
    peers[data.callerId] = pc;
    await pc.setRemoteDescription(data.offer);
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    socket.emit('answer', { target: data.callerId, answer });
});

socket.on('answer', async (data) => {
    if (peers[data.responderId]) {
        await peers[data.responderId].setRemoteDescription(data.answer);
        const wrapper = document.getElementById(`wrapper-${data.responderId}`);
        updateWrapperMediaUI(wrapper, {
            camOn: data.camOn,
            micOn: data.micOn,
            screenSharing: data.screenSharing
        });
    }
});

socket.on('ice-candidate', async (data) => {
    if (peers[data.senderId]) await peers[data.senderId].addIceCandidate(data.candidate);
});

socket.on('media-state', (data) => {
    const wrapper = document.getElementById(`wrapper-${data.userId}`);
    updateWrapperMediaUI(wrapper, {
        camOn: data.camOn,
        micOn: data.micOn,
        screenSharing: data.screenSharing
    });
    // Auto-focus presenter when someone starts screen sharing
    if (data.screenSharing && wrapper) {
        focusWrapper(data.userId);
    }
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

function createPeer(userId, username, initialState = { camOn: false, micOn: false, screenSharing: false }) {
    const pc = new RTCPeerConnection(STUN_CONFIG);

    const activeVideoTrack = isScreenSharing && screenStream
        ? screenStream.getVideoTracks()[0]
        : localStream?.getVideoTracks()[0];
    const activeAudioTrack = localStream?.getAudioTracks()[0];

    if (activeAudioTrack) {
        pc.addTrack(activeAudioTrack, localStream);
    } else {
        pc.addTransceiver('audio', { direction: 'sendrecv' });
    }

    if (activeVideoTrack) {
        pc.addTrack(activeVideoTrack, isScreenSharing && screenStream ? screenStream : localStream);
    } else {
        pc.addTransceiver('video', { direction: 'sendrecv' });
    }

    pc.ontrack = (event) => {
        let div = document.getElementById(`wrapper-${userId}`);
        if (!div) {
            div = document.createElement('div');
            div.className = 'video-wrapper';
            if (!initialState.camOn && !initialState.screenSharing) div.classList.add('cam-off');
            if (initialState.screenSharing) div.classList.add('screen-sharing');
            div.id = `wrapper-${userId}`;
            div.onclick = () => focusWrapper(userId);

            const vid = document.createElement('video');
            vid.srcObject = event.streams[0] || new MediaStream([event.track]);
            vid.autoplay = true;
            vid.playsInline = true;
            vid.muted = !originalAudioOn;
            bindVideoAspectRatio(vid, div);

            const camOverlay = document.createElement('div');
            camOverlay.className = 'cam-off-overlay';
            camOverlay.innerHTML = `
                <div class="avatar-circle">${escapeHtml((username || 'U').charAt(0).toUpperCase())}</div>
                <span class="cam-off-name">${escapeHtml(username)}</span>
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

            const fsBtn = document.createElement('button');
            fsBtn.type = 'button';
            fsBtn.className = 'fullscreen-toggle-btn';
            fsBtn.title = 'Toggle Fullscreen';
            fsBtn.onclick = (e) => {
                e.stopPropagation();
                toggleVideoFullscreen(userId);
            };
            fsBtn.innerHTML = `
                <svg class="fs-enter-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                    <polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" x2="14" y1="3" y2="10"/><line x1="3" x2="10" y1="21" y2="14"/>
                </svg>
                <svg class="fs-exit-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                    <polyline points="4 14 10 14 10 20"/><polyline points="20 10 14 10 14 4"/><line x1="14" x2="21" y1="10" y2="3"/><line x1="3" x2="10" y1="21" y2="14"/>
                </svg>
            `;

            div.appendChild(vid);
            div.appendChild(camOverlay);
            div.appendChild(badgeBar);
            div.appendChild(fsBtn);

            updateWrapperMediaUI(div, initialState);

            document.getElementById('participants-list').appendChild(div);
            updateParticipantCount();
            if (isMeetingRecording) syncRecordingAudioSources();
        } else {
            const vid = div.querySelector('video');
            if (vid && event.streams[0]) vid.srcObject = event.streams[0];
            if (isMeetingRecording) syncRecordingAudioSources();
        }
    };

    pc.onicecandidate = (e) => {
        if (e.candidate) socket.emit('ice-candidate', { target: userId, candidate: e.candidate });
    };
    return pc;
}

// --- 8. CALL CONTROLS & SCREEN SHARE ---

function updateInitialButtonState() {
    const muteBtn = document.getElementById('mute-btn');
    const videoBtn = document.getElementById('video-btn');
    const aiAudioBtn = document.getElementById('ai-audio-btn');
    const realAudioBtn = document.getElementById('audio-btn');

    if (muteBtn) {
        muteBtn.classList.toggle('active', !isMuted);
        const label = muteBtn.querySelector('.btn-label');
        if (label) label.innerText = isMuted ? 'Unmute' : 'Mute';
    }

    if (videoBtn) {
        videoBtn.classList.toggle('danger', isVideoOff);
        videoBtn.classList.toggle('active', !isVideoOff);
        const label = videoBtn.querySelector('.btn-label');
        if (label) label.innerText = isVideoOff ? 'Cam Off' : 'Cam On';
    }

    if (aiAudioBtn) {
        aiAudioBtn.classList.toggle('active', aiAudioOn);
        aiAudioBtn.classList.toggle('danger', !aiAudioOn);
        const label = aiAudioBtn.querySelector('.btn-label');
        if (label) label.innerText = aiAudioOn ? 'AI Voice' : 'AI Off';
    }

    if (realAudioBtn) {
        realAudioBtn.classList.toggle('active', originalAudioOn);
        realAudioBtn.classList.toggle('danger', !originalAudioOn);
        const label = realAudioBtn.querySelector('.btn-label');
        if (label) label.innerText = originalAudioOn ? 'Real Voice' : 'Real Off';
    }
}

async function toggleMute() {
    if (isMuted && (!localStream || localStream.getAudioTracks().length === 0)) {
        await requestPreJoinPermissions(true);
    }

    if (!localStream || localStream.getAudioTracks().length === 0) {
        showToast('No microphone available');
        return;
    }

    isMuted = !isMuted;
    localStream.getAudioTracks().forEach(t => { t.enabled = !isMuted; });

    const btn = document.getElementById('mute-btn');
    if (btn) {
        btn.classList.toggle('active', !isMuted);
        const label = btn.querySelector('.btn-label');
        if (label) label.innerText = isMuted ? 'Unmute' : 'Mute';
    }

    updateWrapperMediaUI(document.getElementById('local-wrapper'), { micOn: !isMuted });
    socket.emit('media-state', { roomId, camOn: !isVideoOff, micOn: !isMuted, screenSharing: isScreenSharing });

    const useMobilePipeline = isMobileDevice() || !recognition;
    if (isMuted) {
        if (useMobilePipeline) stopMobileRecording();
        else {
            document.getElementById('local-wrapper')?.classList.remove('speaking');
            try { recognition?.stop(); } catch (e) {}
        }
    } else {
        if (useMobilePipeline) startMobileRecording();
        else {
            try { recognition?.start(); } catch (e) {}
        }
    }
}

async function toggleVideo() {
    if (isVideoOff && (!localStream || localStream.getVideoTracks().length === 0)) {
        await requestPreJoinPermissions(true);
    }

    if (!localStream || localStream.getVideoTracks().length === 0) {
        showToast('No camera available');
        return;
    }

    isVideoOff = !isVideoOff;
    localStream.getVideoTracks().forEach(t => { t.enabled = !isVideoOff; });

    const btn = document.getElementById('video-btn');
    if (btn) {
        btn.classList.toggle('danger', isVideoOff);
        btn.classList.toggle('active', !isVideoOff);
        const label = btn.querySelector('.btn-label');
        if (label) label.innerText = isVideoOff ? 'Cam Off' : 'Cam On';
    }

    updateWrapperMediaUI(document.getElementById('local-wrapper'), {
        camOn: !isVideoOff,
        screenSharing: isScreenSharing
    });
    socket.emit('media-state', { roomId, camOn: !isVideoOff, micOn: !isMuted, screenSharing: isScreenSharing });
}

async function toggleScreenShare() {
    if (isScreenSharing) {
        stopScreenShare();
        return;
    }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
        showToast('Screen sharing is not supported on this browser/device');
        return;
    }

    try {
        screenStream = await navigator.mediaDevices.getDisplayMedia({
            video: { cursor: 'always' },
            audio: false
        });
    } catch (err) {
        // User cancelled prompt
        return;
    }

    const screenTrack = screenStream.getVideoTracks()[0];
    if (!screenTrack) return;

    isScreenSharing = true;

    // Replace outgoing video track on all peers (or inform peers if peer started recvonly)
    Object.values(peers).forEach((pc) => {
        const sender = pc.getSenders().find(s => s.track && s.track.kind === 'video')
            || pc.getSenders().find(s => !s.track && pc.getTransceivers().some(t => t.sender === s && t.receiver.track?.kind === 'video'));
        if (sender) {
            sender.replaceTrack(screenTrack).catch(() => {});
        } else {
            pc.addTrack(screenTrack, screenStream);
        }
    });

    const localVideo = document.getElementById('local-video');
    const localWrapper = document.getElementById('local-wrapper');
    if (localVideo) localVideo.srcObject = screenStream;
    updateWrapperMediaUI(localWrapper, { camOn: true, screenSharing: true });
    focusWrapper('local');

    const btn = document.getElementById('screen-btn');
    if (btn) {
        btn.classList.add('active');
        const label = btn.querySelector('.btn-label');
        if (label) label.innerText = 'Sharing';
    }

    socket.emit('media-state', { roomId, camOn: !isVideoOff, micOn: !isMuted, screenSharing: true });

    screenTrack.onended = () => {
        stopScreenShare();
    };
}

function stopScreenShare() {
    if (!isScreenSharing) return;
    isScreenSharing = false;

    if (screenStream) {
        screenStream.getTracks().forEach(t => t.stop());
        screenStream = null;
    }

    const camTrack = localStream?.getVideoTracks()[0] || null;
    Object.values(peers).forEach((pc) => {
        const sender = pc.getSenders().find(s => s.track && s.track.kind === 'video');
        if (sender) sender.replaceTrack(camTrack).catch(() => {});
    });

    const localVideo = document.getElementById('local-video');
    const localWrapper = document.getElementById('local-wrapper');
    if (localVideo && localStream) localVideo.srcObject = localStream;
    updateWrapperMediaUI(localWrapper, { camOn: !isVideoOff, screenSharing: false });

    const btn = document.getElementById('screen-btn');
    if (btn) {
        btn.classList.remove('active');
        const label = btn.querySelector('.btn-label');
        if (label) label.innerText = 'Present';
    }

    socket.emit('media-state', { roomId, camOn: !isVideoOff, micOn: !isMuted, screenSharing: false });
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
        activeUtteranceCount = 0;
    }

    const btn = document.getElementById('ai-audio-btn');
    if (btn) {
        btn.classList.toggle('active', aiAudioOn);
        btn.classList.toggle('danger', !aiAudioOn);
        const label = btn.querySelector('.btn-label');
        if (label) label.innerText = aiAudioOn ? 'AI Voice' : 'AI Off';
    }
}

function toggleOriginalAudio() {
    originalAudioOn = !originalAudioOn;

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
        if (label) label.innerText = originalAudioOn ? 'Real Voice' : 'Real Off';
    }
}

function leaveCall() {
    if (window.speechSynthesis) window.speechSynthesis.cancel();
    if (isScreenSharing) stopScreenShare();
    window.location.href = window.location.pathname;
}

// --- 9. CHAT PANEL ---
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
    msg.innerHTML = `<div class="msg-author">${escapeHtml(author)}</div><div>${escapeHtml(text)}</div>`;
    container.appendChild(msg);
    container.scrollTop = container.scrollHeight;
}

// --- 10. STAGE FOCUS & PARTICIPANTS ---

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

    document.getElementById('participants-container')?.classList.remove('active');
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
    document.getElementById('participants-container')?.classList.toggle('active');
}

// --- 11. PAUSE-DETECTION (VAD) MOBILE GEMINI AUDIO PIPELINE ---

function startMobileRecording() {
    if (!localStream) return;

    stopMobileRecording(false);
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
            console.error('MediaRecorder not supported:', err);
            return;
        }
    }

    let chunkStartTime = Date.now();
    let speechDetected = false;
    let lastSpeechAt = 0;

    mobileRecorder.ondataavailable = (e) => {
        if (e.data.size > 0) mobileAudioChunks.push(e.data);
    };

    mobileRecorder.onstop = () => {
        const hadSpeech = speechDetected;
        const peak = mobilePeakLevel;
        mobilePeakLevel = 0;
        speechDetected = false;
        chunkStartTime = Date.now();
        lastSpeechAt = 0;

        const audioBlob = new Blob(mobileAudioChunks, { type: mobileRecorder.mimeType || 'audio/webm' });
        mobileAudioChunks = [];

        if (hadSpeech && audioBlob.size >= 900 && (!mobileAudioCtx || peak >= 4)) {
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
        }

        // Immediately start next recording window if mic is still unmuted
        if (!isMuted && mobileRecorder && mobileRecorder.state === 'inactive') {
            try { mobileRecorder.start(); } catch (e) {}
        }
    };

    // Voice Activity Detection (VAD): flush complete sentences right after a 520ms pause
    try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (AudioCtx) {
            mobileAudioCtx = new AudioCtx();
            const source = mobileAudioCtx.createMediaStreamSource(audioStream);
            const analyser = mobileAudioCtx.createAnalyser();
            analyser.fftSize = 256;
            source.connect(analyser);
            const buf = new Uint8Array(analyser.frequencyBinCount);
            mobilePeakLevel = 0;

            mobileMeterTimer = setInterval(() => {
                if (!mobileRecorder || mobileRecorder.state !== 'recording') return;

                analyser.getByteTimeDomainData(buf);
                let maxDev = 0;
                for (let i = 0; i < buf.length; i++) {
                    const dev = Math.abs(buf[i] - 128);
                    if (dev > maxDev) maxDev = dev;
                }

                const now = Date.now();
                if (maxDev >= 5) {
                    speechDetected = true;
                    lastSpeechAt = now;
                    if (maxDev > mobilePeakLevel) mobilePeakLevel = maxDev;
                }

                const elapsed = now - chunkStartTime;
                const silenceAfterSpeech = speechDetected ? (now - lastSpeechAt) : 0;

                if ((speechDetected && elapsed >= 850 && silenceAfterSpeech >= 520) ||
                    (speechDetected && elapsed >= 4800) ||
                    (!speechDetected && elapsed >= 3000)) {
                    try { mobileRecorder.stop(); } catch (e) {}
                }
            }, 60);
        } else {
            mobileRecordingInterval = setInterval(() => {
                if (mobileRecorder && mobileRecorder.state === 'recording') {
                    speechDetected = true;
                    try { mobileRecorder.stop(); } catch (e) {}
                }
            }, 2200);
        }
    } catch (e) {}

    document.getElementById('local-wrapper')?.classList.add('speaking');
    try { mobileRecorder.start(); } catch (e) {}
}

function stopMobileRecording(updateStatus = true) {
    if (mobileRecordingInterval) {
        clearInterval(mobileRecordingInterval);
        mobileRecordingInterval = null;
    }
    if (mobileMeterTimer) {
        clearInterval(mobileMeterTimer);
        mobileMeterTimer = null;
    }
    if (mobileRecorder && mobileRecorder.state !== 'inactive') {
        try { mobileRecorder.stop(); } catch (e) {}
    }
    if (mobileAudioCtx) {
        try { mobileAudioCtx.close(); } catch (e) {}
        mobileAudioCtx = null;
    }

    if (updateStatus) {
        document.getElementById('local-wrapper')?.classList.remove('speaking');
    }
}

function escapeHtml(str) {
    return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

// --- 12. FULLSCREEN VIDEO / PRESENTATION MODE WITH AUTO-HIDING CONTROLS ---

let isVideoFullscreen = false;
let fsIdleTimer = null;

function toggleVideoFullscreen(targetId = focusedId) {
    const wrapper = document.getElementById(targetId === 'local' ? 'local-wrapper' : `wrapper-${targetId}`);
    if (!wrapper) return;

    // If clicking fullscreen on a different focused target while not already fullscreen, focus it first
    if (!isVideoFullscreen) {
        if (wrapper.classList.contains('cam-off') && !wrapper.classList.contains('screen-sharing')) {
            showToast('Open camera or share screen to view in fullscreen');
            return;
        }
        focusWrapper(targetId);
        enterVideoFullscreen();
    } else if (focusedId !== targetId) {
        focusWrapper(targetId);
        revealFullscreenControls();
    } else {
        exitVideoFullscreen();
    }
}

function enterVideoFullscreen() {
    isVideoFullscreen = true;
    document.body.classList.add('video-fullscreen', 'fs-controls-visible');

    const callScreen = document.getElementById('call-screen');
    const req = callScreen?.requestFullscreen || callScreen?.webkitRequestFullscreen;
    if (req) {
        try {
            Promise.resolve(req.call(callScreen)).catch(() => {});
        } catch (e) {}
    }

    scheduleFullscreenIdleHide();
}

function exitVideoFullscreen() {
    isVideoFullscreen = false;
    clearTimeout(fsIdleTimer);
    document.body.classList.remove('video-fullscreen', 'fs-controls-visible');

    const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
    if (fsEl) {
        const exitFn = document.exitFullscreen || document.webkitExitFullscreen;
        if (exitFn) {
            try { Promise.resolve(exitFn.call(document)).catch(() => {}); } catch (e) {}
        }
    }
}

function revealFullscreenControls() {
    if (!isVideoFullscreen) return;
    document.body.classList.add('fs-controls-visible');
    scheduleFullscreenIdleHide();
}

function scheduleFullscreenIdleHide() {
    clearTimeout(fsIdleTimer);
    if (!isVideoFullscreen) return;

    fsIdleTimer = setTimeout(() => {
        if (!isVideoFullscreen) return;
        // Keep controls visible if mouse is hovering controls/settings/chat or a panel is open
        const hoveringControls = document.querySelector('.controls-bar:hover, .top-bar:hover, .fullscreen-toggle-btn:hover');
        const settingsOpen = !document.getElementById('settings-panel')?.classList.contains('hidden');
        const chatOpenPanel = !document.getElementById('chat-panel')?.classList.contains('hidden');
        if (hoveringControls || settingsOpen || chatOpenPanel) {
            scheduleFullscreenIdleHide();
            return;
        }
        document.body.classList.remove('fs-controls-visible');
    }, 2400);
}

['mousemove', 'mousedown', 'touchstart', 'keydown'].forEach((evt) => {
    document.addEventListener(evt, () => {
        if (isVideoFullscreen) revealFullscreenControls();
    }, { passive: true });
});

document.addEventListener('fullscreenchange', () => {
    if (!document.fullscreenElement && isVideoFullscreen) {
        isVideoFullscreen = false;
        clearTimeout(fsIdleTimer);
        document.body.classList.remove('video-fullscreen', 'fs-controls-visible');
    }
});

document.addEventListener('webkitfullscreenchange', () => {
    if (!document.webkitFullscreenElement && isVideoFullscreen) {
        isVideoFullscreen = false;
        clearTimeout(fsIdleTimer);
        document.body.classList.remove('video-fullscreen', 'fs-controls-visible');
    }
});

// --- 13. HOST-ONLY HD LIVE COMPOSITE MEETING RECORDING ---

let isMeetingRecording = false;
let recordingDirHandle = null;
let meetingRecorder = null;
let meetingRecChunks = [];
let recCanvas = null;
let recAnimFrame = null;
let recAudioCtx = null;
let recAudioDest = null;
const recConnectedTracks = new Set();
let recStartTime = 0;
let recTimerInterval = null;

async function selectRecordingFolder() {
    if (!isHost) {
        showToast('Only the Host can record the meeting');
        return false;
    }
    if (!window.showDirectoryPicker) {
        showToast('Direct folder selection is supported in Chrome/Edge desktop; downloads will be used here.');
        return false;
    }
    try {
        recordingDirHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
        const status = document.getElementById('recording-folder-status');
        if (status) status.innerText = `Saving recordings to folder: ${recordingDirHandle.name}`;
        showToast(`Recording folder set: ${recordingDirHandle.name}`);
        return true;
    } catch (err) {
        return false;
    }
}

async function toggleHostRecording() {
    if (!isHost) {
        showToast('Only the Host can record this meeting');
        return;
    }

    if (isMeetingRecording) {
        stopHostRecording(true);
        return;
    }

    // Prompt Host to choose their destination folder synchronously inside click gesture
    if (!recordingDirHandle && window.showDirectoryPicker) {
        await selectRecordingFolder();
    }

    startHostRecording();
}

function syncRecordingAudioSources() {
    if (!recAudioCtx || !recAudioDest) return;

    const addAudioStream = (stream) => {
        if (!stream) return;
        stream.getAudioTracks().forEach((track) => {
            if (recConnectedTracks.has(track.id)) return;
            recConnectedTracks.add(track.id);
            try {
                const src = recAudioCtx.createMediaStreamSource(new MediaStream([track]));
                src.connect(recAudioDest);
            } catch (e) {}
        });
    };

    addAudioStream(localStream);
    document.querySelectorAll('#meeting-container video').forEach((vid) => {
        if (vid.srcObject) addAudioStream(vid.srcObject);
    });
}

function startHostRecording() {
    recCanvas = document.createElement('canvas');
    recCanvas.width = 1920;
    recCanvas.height = 1080;
    const ctx = recCanvas.getContext('2d');
    if (!ctx) {
        showToast('Canvas recording unavailable');
        return;
    }

    recStartTime = Date.now();
    isMeetingRecording = true;
    meetingRecChunks = [];
    recConnectedTracks.clear();

    // Mix local + all remote WebRTC audio tracks
    try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (AudioCtx) {
            recAudioCtx = new AudioCtx();
            recAudioDest = recAudioCtx.createMediaStreamDestination();
            syncRecordingAudioSources();
        }
    } catch (e) {}

    const canvasStream = recCanvas.captureStream(30);
    const combinedTracks = [...canvasStream.getVideoTracks()];
    if (recAudioDest) {
        combinedTracks.push(...recAudioDest.stream.getAudioTracks());
    }
    const combinedStream = new MediaStream(combinedTracks);

    const mimeCandidates = [
        'video/webm;codecs=vp9,opus',
        'video/webm;codecs=vp8,opus',
        'video/webm'
    ];
    const chosenMime = mimeCandidates.find(m => MediaRecorder.isTypeSupported(m)) || '';

    try {
        meetingRecorder = new MediaRecorder(combinedStream, {
            ...(chosenMime ? { mimeType: chosenMime } : {}),
            videoBitsPerSecond: 5000000,
            audioBitsPerSecond: 192000
        });
    } catch (e) {
        meetingRecorder = new MediaRecorder(combinedStream);
    }

    meetingRecorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) meetingRecChunks.push(e.data);
    };

    meetingRecorder.onstop = async () => {
        const blob = new Blob(meetingRecChunks, { type: meetingRecorder.mimeType || 'video/webm' });
        meetingRecChunks = [];
        await saveRecordingBlob(blob);
    };

    // 30 FPS HD live meeting composite loop
    const renderLoop = () => {
        if (!isMeetingRecording) return;
        renderMeetingCompositeFrame(ctx, recCanvas.width, recCanvas.height);
        recAnimFrame = requestAnimationFrame(renderLoop);
    };
    renderLoop();

    meetingRecorder.start(1000);
    updateRecordingUI(true);
    recTimerInterval = setInterval(() => {
        syncRecordingAudioSources();
        updateRecordingTimerUI();
    }, 1000);

    showToast('HD Meeting Recording started');
}

function stopHostRecording(saveOutput = true) {
    isMeetingRecording = false;
    if (recAnimFrame) cancelAnimationFrame(recAnimFrame);
    if (recTimerInterval) clearInterval(recTimerInterval);
    updateRecordingUI(false);

    if (meetingRecorder && meetingRecorder.state !== 'inactive') {
        if (!saveOutput) {
            meetingRecorder.onstop = null;
        }
        try { meetingRecorder.stop(); } catch (e) {}
    }

    if (recAudioCtx) {
        try { recAudioCtx.close(); } catch (e) {}
        recAudioCtx = null;
        recAudioDest = null;
    }
    recConnectedTracks.clear();
}

async function saveRecordingBlob(blob) {
    if (!blob || blob.size === 0) return;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const filename = `Vingo-Meeting-${roomId || 'Room'}-${stamp}.webm`;

    if (recordingDirHandle) {
        try {
            const fileHandle = await recordingDirHandle.getFileHandle(filename, { create: true });
            const writable = await fileHandle.createWritable();
            await writable.write(blob);
            await writable.close();
            showToast(`Saved HD recording to "${recordingDirHandle.name}/${filename}"`);
            return;
        } catch (err) {
            console.warn('Folder write failed, falling back to download:', err);
        }
    }

    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    showToast(`Downloaded HD recording: ${filename}`);
}

function updateRecordingUI(active) {
    const btn = document.getElementById('record-btn');
    const label = document.getElementById('record-btn-label');
    const settingsBtn = document.getElementById('settings-record-btn');

    if (btn) btn.classList.toggle('recording', active);
    if (label) label.innerText = active ? '00:00' : 'Record';
    if (settingsBtn) {
        settingsBtn.innerText = active ? 'Stop Recording' : 'Start Recording';
        settingsBtn.classList.toggle('danger', active);
        settingsBtn.classList.toggle('primary', !active);
    }
}

function updateRecordingTimerUI() {
    if (!isMeetingRecording) return;
    const sec = Math.floor((Date.now() - recStartTime) / 1000);
    const mm = String(Math.floor(sec / 60)).padStart(2, '0');
    const ss = String(sec % 60).padStart(2, '0');
    const label = document.getElementById('record-btn-label');
    if (label) label.innerText = `${mm}:${ss}`;
}

function drawRoundedRectPath(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
}

function drawParticipantTileOnCanvas(ctx, wrapper, x, y, w, h) {
    const vid = wrapper?.querySelector('video');
    const nameText = wrapper?.querySelector('.label')?.innerText || 'Participant';
    const isCamOff = wrapper?.classList.contains('cam-off') && !wrapper?.classList.contains('screen-sharing');
    const isScreen = wrapper?.classList.contains('screen-sharing');
    const isSpeaking = wrapper?.classList.contains('speaking');

    ctx.save();
    drawRoundedRectPath(ctx, x, y, w, h, 26);
    ctx.clip();

    if (!isCamOff && vid && vid.readyState >= 2 && vid.videoWidth > 0) {
        ctx.fillStyle = '#18110d';
        ctx.fillRect(x, y, w, h);

        const vw = vid.videoWidth;
        const vh = vid.videoHeight;
        const scale = isScreen
            ? Math.min(w / vw, h / vh)
            : Math.max(w / vw, h / vh);
        const dw = vw * scale;
        const dh = vh * scale;
        ctx.drawImage(vid, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
    } else {
        const cardGrad = ctx.createLinearGradient(x, y, x + w, y + h);
        cardGrad.addColorStop(0, '#fff7ed');
        cardGrad.addColorStop(1, '#fbdcc4');
        ctx.fillStyle = cardGrad;
        ctx.fillRect(x, y, w, h);

        const r = Math.min(w, h) * 0.14;
        const avGrad = ctx.createLinearGradient(x, y, x + w, y + h);
        avGrad.addColorStop(0, '#d95326');
        avGrad.addColorStop(1, '#f59e0b');
        ctx.fillStyle = avGrad;
        ctx.beginPath();
        ctx.arc(x + w / 2, y + h / 2 - 12, r, 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = '#ffffff';
        ctx.font = `700 ${Math.round(r * 0.9)}px "Space Grotesk", sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(nameText.charAt(0).toUpperCase(), x + w / 2, y + h / 2 - 12);
    }

    // Name pill
    ctx.font = '600 22px "Plus Jakarta Sans", sans-serif';
    const textW = ctx.measureText(nameText).width;
    drawRoundedRectPath(ctx, x + 18, y + h - 54, textW + 28, 36, 18);
    ctx.fillStyle = 'rgba(42, 29, 21, 0.78)';
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(nameText, x + 32, y + h - 36);

    ctx.restore();

    // Tile border / speaking glow
    ctx.save();
    drawRoundedRectPath(ctx, x, y, w, h, 26);
    ctx.lineWidth = isSpeaking ? 5 : 2;
    ctx.strokeStyle = isSpeaking ? '#f59e0b' : 'rgba(255, 255, 255, 0.8)';
    ctx.stroke();
    ctx.restore();
}

function renderMeetingCompositeFrame(ctx, W, H) {
    // Warm studio backdrop matching live UI
    const bg = ctx.createLinearGradient(0, 0, W, H);
    bg.addColorStop(0, '#fffaf3');
    bg.addColorStop(0.5, '#fdebd6');
    bg.addColorStop(1, '#f8dcc7');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);

    const mainWrapper = document.querySelector('#main-stage .video-wrapper');
    const sideWrappers = Array.from(document.querySelectorAll('#participants-list .video-wrapper'));

    const pad = 34;
    const topOffset = 82;
    const availH = H - topOffset - pad;

    if (sideWrappers.length === 0) {
        if (mainWrapper) {
            drawParticipantTileOnCanvas(ctx, mainWrapper, pad, topOffset, W - pad * 2, availH);
        }
    } else {
        const sideW = 340;
        const mainW = W - pad * 3 - sideW;
        if (mainWrapper) {
            drawParticipantTileOnCanvas(ctx, mainWrapper, pad, topOffset, mainW, availH);
        }
        const maxTiles = Math.min(4, sideWrappers.length);
        const gap = 16;
        const tileH = (availH - gap * (maxTiles - 1)) / maxTiles;
        for (let i = 0; i < maxTiles; i++) {
            drawParticipantTileOnCanvas(
                ctx,
                sideWrappers[i],
                pad * 2 + mainW,
                topOffset + i * (tileH + gap),
                sideW,
                tileH
            );
        }
    }

    // Live translated subtitle bar
    const subContainer = document.querySelector('.glass-subtitle');
    const subText = document.getElementById('subtitle-text')?.innerText || '';
    if (subContainer && subContainer.classList.contains('visible') && subText) {
        ctx.save();
        ctx.font = '600 28px "Plus Jakarta Sans", sans-serif';
        const maxSubW = Math.min(W - 140, Math.max(420, ctx.measureText(subText).width + 72));
        const subX = (W - maxSubW) / 2;
        const subY = H - 104;
        drawRoundedRectPath(ctx, subX, subY, maxSubW, 58, 20);
        ctx.fillStyle = 'rgba(42, 29, 21, 0.86)';
        ctx.fill();
        ctx.fillStyle = '#fffaf3';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(subText.slice(0, 95), W / 2, subY + 29);
        ctx.restore();
    }

    // Top Header Bar Watermark + REC Timer
    const sec = Math.floor((Date.now() - recStartTime) / 1000);
    const mm = String(Math.floor(sec / 60)).padStart(2, '0');
    const ss = String(sec % 60).padStart(2, '0');
    const headerText = `Vingo AI  •  Room ${roomId}  •  ● REC ${mm}:${ss}`;

    ctx.save();
    ctx.font = '700 22px "Space Grotesk", sans-serif';
    const hw = ctx.measureText(headerText).width + 44;
    drawRoundedRectPath(ctx, pad, 20, hw, 44, 22);
    ctx.fillStyle = 'rgba(42, 29, 21, 0.82)';
    ctx.fill();
    ctx.fillStyle = '#fffaf3';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(headerText, pad + 22, 42);
    ctx.restore();
}

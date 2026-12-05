/* server.js */
require('dotenv').config();
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const { GoogleGenAI } = require('@google/genai');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
    cors: {
        origin: '*',
        methods: ['GET', 'POST']
    }
});

app.use(express.static(path.join(__dirname, 'public')));

// Initialize Gemini Client only when GEMINI_API_KEY is configured
const ai = process.env.GEMINI_API_KEY
    ? new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY })
    : null;

// Fast low-latency Gemini model priority for real-time speech & translation
const TRANSLATION_MODELS = [
    process.env.GEMINI_MODEL,
    'gemini-4-hydrogen',
    'gemini-3.5-flash-lite',
    'gemini-2.5-flash',
    'gemini-4-carbon'
].filter(Boolean);

const AUDIO_MODELS = [
    process.env.GEMINI_AUDIO_MODEL,
    'gemini-4-hydrogen',
    'gemini-2.5-flash',
    'gemini-4-carbon'
].filter(Boolean);

const unavailableModels = new Set();

// Simple bounded in-memory translation cache: key -> translatedText
const translationCache = new Map();
const MAX_CACHE_ENTRIES = 1000;

function getCachedTranslation(key) {
    if (!translationCache.has(key)) return null;
    const val = translationCache.get(key);
    translationCache.delete(key);
    translationCache.set(key, val);
    return val;
}

function setCachedTranslation(key, val) {
    if (translationCache.size >= MAX_CACHE_ENTRIES) {
        const oldestKey = translationCache.keys().next().value;
        translationCache.delete(oldestKey);
    }
    translationCache.set(key, val);
}

function withTimeout(promise, ms) {
    return Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error(`Timeout after ${ms}ms`)), ms))
    ]);
}

async function generateWithGemini(modelList, contents, systemInstruction, timeoutMs = 4500) {
    if (!ai) {
        throw new Error('GEMINI_API_KEY is not configured.');
    }

    let lastError = null;
    for (const model of modelList) {
        if (unavailableModels.has(model)) continue;

        try {
            const config = { systemInstruction };
            if (model.startsWith('gemini-4')) {
                config.thinkingConfig = { thinkingLevel: 'MINIMAL' };
            } else if (model.includes('2.5-flash')) {
                config.thinkingConfig = { thinkingBudget: 0 };
            }

            const response = await withTimeout(
                ai.models.generateContent({ model, contents, config }),
                timeoutMs
            );
            return { text: (response.text || '').trim(), model };
        } catch (error) {
            lastError = error;
            const status = error?.status || error?.code;
            const msg = String(error?.message || '');
            console.warn(`[Gemini] Model '${model}' failed (${status || 'err'}): ${msg}`);

            if (status === 403 || status === 404 || /not found|permission|access/i.test(msg)) {
                unavailableModels.add(model);
            }
        }
    }

    throw lastError || new Error('All configured Gemini models failed.');
}

// Fast Google Translate fallback when GEMINI_API_KEY is absent or Gemini times out
async function translateViaFallback(text, sourceLang, targetLang) {
    const sl = (sourceLang || 'auto').split('-')[0].toLowerCase();
    const tl = (targetLang || 'en').split('-')[0].toLowerCase();
    if (sl === tl) return text;

    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(sl)}&tl=${encodeURIComponent(tl)}&dt=t&q=${encodeURIComponent(text)}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);

    try {
        const res = await fetch(url, { signal: controller.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (Array.isArray(data) && Array.isArray(data[0])) {
            const joined = data[0].map(part => (Array.isArray(part) ? part[0] : '')).join('').trim();
            if (joined) return joined;
        }
        throw new Error('Unexpected fallback payload');
    } finally {
        clearTimeout(timer);
    }
}

async function translateTextSmart(text, sourceLang, targetLang) {
    const cleanText = (text || '').trim();
    if (!cleanText) return { translatedText: '', engine: 'none' };

    const srcCode = (sourceLang || 'en-US').split('-')[0].toLowerCase();
    const dstCode = (targetLang || 'en-US').split('-')[0].toLowerCase();
    if (srcCode === dstCode) return { translatedText: cleanText, engine: 'same' };

    const cacheKey = `${srcCode}->${dstCode}::${cleanText}`;
    const cached = getCachedTranslation(cacheKey);
    if (cached) return { translatedText: cached, engine: 'cache' };

    // 1. Try Gemini fast model first when key is configured
    if (ai) {
        try {
            const systemInstruction =
                'You are a fast real-time spoken conference interpreter. Translate naturally and accurately, preserving speaker meaning and tone. Output ONLY the exact translated text with punctuation—no quotes, labels, or explanations.';
            const prompt = `Translate from ${sourceLang} to ${targetLang}:\n${cleanText}`;
            const { text: out, model } = await generateWithGemini(TRANSLATION_MODELS, prompt, systemInstruction, 3500);
            if (out) {
                setCachedTranslation(cacheKey, out);
                return { translatedText: out, engine: model };
            }
        } catch (err) {
            console.warn('[Translate] Gemini failed, switching to fast fallback:', err.message);
        }
    }

    // 2. Sub-second GTX fallback so listeners never receive untranslated original text
    try {
        const fallbackOut = await translateViaFallback(cleanText, srcCode, dstCode);
        if (fallbackOut) {
            setCachedTranslation(cacheKey, fallbackOut);
            return { translatedText: fallbackOut, engine: 'fallback-gtx' };
        }
    } catch (err) {
        console.error('[Translate] Fallback error:', err.message);
    }

    return { translatedText: cleanText, engine: 'passthrough' };
}

// Room & user state
// users[socketId] = { roomId, username, myLang, listenLang, camOn, micOn, screenSharing, isHost }
// rooms[roomId] = { hostId, accessMode: 'anyone'|'approval', allowOthersMuteHost: boolean, pending: Map<socketId, { username, myLang, listenLang, camOn, micOn }> }
const users = {};
const rooms = {};

function getOrCreateRoom(roomId, creatorSocketId, options = {}) {
    if (!rooms[roomId]) {
        rooms[roomId] = {
            hostId: creatorSocketId || null,
            accessMode: options.accessMode === 'approval' ? 'approval' : 'anyone',
            allowOthersMuteHost: Boolean(options.allowOthersMuteHost),
            pending: new Map()
        };
    }
    return rooms[roomId];
}

function getRoomParticipants(roomId) {
    const list = [];
    for (const [id, info] of Object.entries(users)) {
        if (info.roomId === roomId) {
            list.push({
                userId: id,
                username: info.username,
                myLang: info.myLang,
                listenLang: info.listenLang,
                camOn: info.camOn,
                micOn: info.micOn,
                screenSharing: info.screenSharing,
                isHost: info.isHost
            });
        }
    }
    return list;
}

function emitRoomState(roomId) {
    const room = rooms[roomId];
    if (!room) return;
    io.to(roomId).emit('room-state', {
        roomId,
        hostId: room.hostId,
        accessMode: room.accessMode,
        allowOthersMuteHost: room.allowOthersMuteHost,
        participants: getRoomParticipants(roomId)
    });
}

function admitUserToRoom(socket, roomId, { username, myLang, listenLang, camOn, micOn, isHost }) {
    const room = getOrCreateRoom(roomId, isHost ? socket.id : null);
    if (isHost && !room.hostId) {
        room.hostId = socket.id;
    }

    const userIsHost = room.hostId === socket.id;
    socket.join(roomId);
    users[socket.id] = {
        roomId,
        username: username || 'Guest',
        myLang: myLang || 'en-US',
        listenLang: listenLang || 'en-US',
        camOn: Boolean(camOn),
        micOn: Boolean(micOn),
        screenSharing: false,
        isHost: userIsHost
    };

    socket.emit('join-approved', {
        roomId,
        isHost: userIsHost,
        hostId: room.hostId,
        accessMode: room.accessMode,
        allowOthersMuteHost: room.allowOthersMuteHost
    });

    socket.to(roomId).emit('user-connected', {
        userId: socket.id,
        username: users[socket.id].username,
        camOn: users[socket.id].camOn,
        micOn: users[socket.id].micOn,
        isHost: userIsHost
    });

    emitRoomState(roomId);
}

// Fan-out translated speech directly to every listener in their chosen listenLang
async function broadcastTranslatedSpeech(senderSocketId, roomId, text, sourceLang, username, isFinal) {
    const roomSockets = io.sockets.adapter.rooms.get(roomId);
    if (!roomSockets) return;

    const targetLangs = new Set();
    for (const sid of roomSockets) {
        if (sid === senderSocketId) continue;
        const listener = users[sid];
        if (listener && listener.listenLang) {
            targetLangs.add(listener.listenLang);
        }
    }

    const translationsByLang = {};
    await Promise.all(
        Array.from(targetLangs).map(async (targetLang) => {
            const res = await translateTextSmart(text, sourceLang, targetLang);
            translationsByLang[targetLang] = res.translatedText;
        })
    );

    for (const sid of roomSockets) {
        if (sid === senderSocketId) {
            // Send sender their own transcribed speech if from mobile backend STT
            continue;
        }
        const listener = users[sid];
        const targetLang = listener?.listenLang || sourceLang;
        io.to(sid).emit('receive-speak-data', {
            userId: senderSocketId,
            username,
            sourceLang,
            originalText: text,
            text: translationsByLang[targetLang] ?? text,
            translatedText: translationsByLang[targetLang] ?? text,
            targetLang,
            isFinal
        });
    }
}

io.on('connection', (socket) => {
    console.log('User connected:', socket.id);

    socket.on('join-room', (roomIdOrPayload, legacyUsername, legacyMyLang) => {
        // Support both legacy positional args and new structured object
        let payload;
        if (typeof roomIdOrPayload === 'object' && roomIdOrPayload !== null) {
            payload = roomIdOrPayload;
        } else {
            payload = {
                roomId: roomIdOrPayload,
                username: legacyUsername,
                myLang: legacyMyLang,
                listenLang: legacyMyLang,
                mode: 'join'
            };
        }

        const roomId = String(payload.roomId || '').trim();
        if (!roomId) return;

        const isCreatingHost = payload.mode === 'host';
        const existingRoom = rooms[roomId];

        if (isCreatingHost) {
            const room = getOrCreateRoom(roomId, socket.id, {
                accessMode: payload.accessMode,
                allowOthersMuteHost: payload.allowOthersMuteHost
            });
            // If room exists with no active host, claim host
            if (!room.hostId || !users[room.hostId]) {
                room.hostId = socket.id;
                room.accessMode = payload.accessMode === 'approval' ? 'approval' : 'anyone';
                room.allowOthersMuteHost = Boolean(payload.allowOthersMuteHost);
            }
            admitUserToRoom(socket, roomId, { ...payload, isHost: room.hostId === socket.id });
            return;
        }

        // Joining an existing (or new direct-join) room
        if (!existingRoom) {
            // Direct join into an empty room: create open room with first participant as host
            getOrCreateRoom(roomId, socket.id, { accessMode: 'anyone', allowOthersMuteHost: false });
            admitUserToRoom(socket, roomId, { ...payload, isHost: true });
            return;
        }

        if (existingRoom.accessMode === 'approval' && existingRoom.hostId && users[existingRoom.hostId]) {
            existingRoom.pending.set(socket.id, {
                socketId: socket.id,
                username: payload.username || 'Guest',
                myLang: payload.myLang || 'en-US',
                listenLang: payload.listenLang || 'en-US',
                camOn: Boolean(payload.camOn),
                micOn: Boolean(payload.micOn)
            });

            socket.emit('join-pending', { roomId });
            io.to(existingRoom.hostId).emit('join-request', {
                requestId: socket.id,
                username: payload.username || 'Guest',
                roomId
            });
            return;
        }

        admitUserToRoom(socket, roomId, { ...payload, isHost: false });
    });

    // Host admits or denies a pending join request
    socket.on('host-respond-join', ({ roomId, requestId, allow }) => {
        const room = rooms[roomId];
        if (!room || room.hostId !== socket.id) return;

        const pendingUser = room.pending.get(requestId);
        if (!pendingUser) return;
        room.pending.delete(requestId);

        const targetSocket = io.sockets.sockets.get(requestId);
        if (!targetSocket) return;

        if (allow) {
            admitUserToRoom(targetSocket, roomId, { ...pendingUser, isHost: false });
        } else {
            targetSocket.emit('join-denied', { roomId, reason: 'The host declined your request to join.' });
        }
    });

    // Host updates security settings live before/during call
    socket.on('update-host-settings', ({ roomId, accessMode, allowOthersMuteHost }) => {
        const room = rooms[roomId];
        if (!room || room.hostId !== socket.id) return;

        if (accessMode === 'anyone' || accessMode === 'approval') {
            room.accessMode = accessMode;
        }
        if (typeof allowOthersMuteHost === 'boolean') {
            room.allowOthersMuteHost = allowOthersMuteHost;
        }

        // If switched to 'anyone', auto-admit any currently waiting users
        if (room.accessMode === 'anyone' && room.pending.size > 0) {
            for (const [reqId, pendingUser] of room.pending.entries()) {
                const targetSocket = io.sockets.sockets.get(reqId);
                if (targetSocket) {
                    admitUserToRoom(targetSocket, roomId, { ...pendingUser, isHost: false });
                }
            }
            room.pending.clear();
        }

        emitRoomState(roomId);
    });

    // Host or authorized user mutes a specific participant or everyone
    socket.on('moderate-mute', ({ roomId, targetId }) => {
        const room = rooms[roomId];
        if (!room || !users[socket.id] || users[socket.id].roomId !== roomId) return;

        const senderIsHost = room.hostId === socket.id;

        if (targetId === 'all') {
            if (!senderIsHost) return;
            for (const [sid, u] of Object.entries(users)) {
                if (u.roomId === roomId && sid !== socket.id) {
                    u.micOn = false;
                    io.to(sid).emit('force-mute', { byUsername: users[socket.id].username });
                }
            }
            emitRoomState(roomId);
            return;
        }

        const targetUser = users[targetId];
        if (!targetUser || targetUser.roomId !== roomId) return;

        // Protect host from being muted unless allowOthersMuteHost is enabled
        if (targetId === room.hostId && !senderIsHost && !room.allowOthersMuteHost) {
            socket.emit('moderation-blocked', { message: 'Only the host can mute the host.' });
            return;
        }

        if (!senderIsHost && targetId !== room.hostId) return;

        targetUser.micOn = false;
        io.to(targetId).emit('force-mute', { byUsername: users[socket.id].username });
        emitRoomState(roomId);
    });

    // Host turns off camera for a specific participant or everyone
    socket.on('moderate-cam-off', ({ roomId, targetId }) => {
        const room = rooms[roomId];
        if (!room || room.hostId !== socket.id) return;

        if (targetId === 'all') {
            for (const [sid, u] of Object.entries(users)) {
                if (u.roomId === roomId && sid !== socket.id) {
                    u.camOn = false;
                    u.screenSharing = false;
                    io.to(sid).emit('force-cam-off', { byUsername: users[socket.id].username });
                }
            }
            emitRoomState(roomId);
            return;
        }

        const targetUser = users[targetId];
        if (!targetUser || targetUser.roomId !== roomId) return;

        targetUser.camOn = false;
        targetUser.screenSharing = false;
        io.to(targetId).emit('force-cam-off', { byUsername: users[socket.id].username });
        emitRoomState(roomId);
    });

    // Sync user language changes mid-call so server fan-out uses latest listenLang
    socket.on('update-languages', ({ myLang, listenLang }) => {
        const user = users[socket.id];
        if (!user) return;
        if (myLang) user.myLang = myLang;
        if (listenLang) user.listenLang = listenLang;
        emitRoomState(user.roomId);
    });

    // Sync camera/microphone/screen-share badges across participants
    socket.on('media-state', (data) => {
        const user = users[socket.id];
        if (user) {
            if (typeof data.camOn === 'boolean') user.camOn = data.camOn;
            if (typeof data.micOn === 'boolean') user.micOn = data.micOn;
            if (typeof data.screenSharing === 'boolean') user.screenSharing = data.screenSharing;
        }
        if (data.roomId) {
            socket.to(data.roomId).emit('media-state', {
                userId: socket.id,
                camOn: Boolean(data.camOn),
                micOn: Boolean(data.micOn),
                screenSharing: Boolean(data.screenSharing)
            });
            emitRoomState(data.roomId);
        }
    });

    // WebRTC Signaling
    socket.on('offer', (data) => {
        const caller = users[socket.id] || {};
        io.to(data.target).emit('offer', {
            offer: data.offer,
            callerId: socket.id,
            callerName: caller.username || 'Unknown',
            camOn: Boolean(caller.camOn),
            micOn: Boolean(caller.micOn),
            screenSharing: Boolean(caller.screenSharing),
            isHost: Boolean(caller.isHost)
        });
    });

    socket.on('answer', (data) => {
        const responder = users[socket.id] || {};
        io.to(data.target).emit('answer', {
            answer: data.answer,
            responderId: socket.id,
            camOn: Boolean(responder.camOn),
            micOn: Boolean(responder.micOn),
            screenSharing: Boolean(responder.screenSharing),
            isHost: Boolean(responder.isHost)
        });
    });

    socket.on('ice-candidate', (data) => {
        io.to(data.target).emit('ice-candidate', {
            candidate: data.candidate,
            senderId: socket.id
        });
    });

    // Live Speech / Chat Broadcast with Parallel Per-Listener Translation
    socket.on('speak-data', async (data) => {
        // data: { roomId, text, sourceLang, username, isFinal }
        const roomId = data.roomId || users[socket.id]?.roomId;
        if (!roomId || !data.text) return;

        await broadcastTranslatedSpeech(
            socket.id,
            roomId,
            data.text,
            data.sourceLang || users[socket.id]?.myLang || 'en-US',
            data.username || users[socket.id]?.username || 'User',
            data.isFinal !== false
        );
    });

    // Direct translation request endpoint (backup if listener switches language mid-sentence)
    socket.on('request-translation', async (data) => {
        const res = await translateTextSmart(data.text, data.sourceCode, data.targetCode);
        socket.emit('translation-result', {
            translatedText: res.translatedText || data.text,
            originalText: data.text,
            contextToken: data.contextToken,
            model: res.engine
        });
    });

    // Fast Mobile Audio Transcription via Gemini + Immediate Per-Listener Translation
    socket.on('request-audio-transcription', async (data) => {
        if (!ai) {
            socket.emit('transcription-warning', {
                message: 'Server GEMINI_API_KEY missing: mobile audio transcription requires GEMINI_API_KEY.'
            });
            return;
        }

        const user = users[socket.id];
        if (!user) return;

        try {
            const systemInstruction =
                'You are a fast, exact speech-to-text transcriber for live meetings. Return ONLY the verbatim spoken words in the speaker language with clean punctuation. Return empty string on silence or background noise.';
            const prompt = `Transcribe spoken words accurately. Expected spoken locale: '${data.sourceLang}'.`;

            const { text, model } = await generateWithGemini(
                AUDIO_MODELS,
                [
                    {
                        inlineData: {
                            data: data.base64Audio,
                            mimeType: data.mimeType
                        }
                    },
                    prompt
                ],
                systemInstruction,
                5500
            );

            if (text && text.length > 1) {
                console.log(`[${model} Transcribed] Room ${user.roomId} - ${user.username}: ${text}`);

                // Send transcribed text back to speaker for local caption/chat display
                socket.emit('receive-speak-data', {
                    userId: socket.id,
                    text,
                    translatedText: text,
                    sourceLang: data.sourceLang,
                    targetLang: data.sourceLang,
                    username: user.username,
                    isFinal: true
                });

                // Translate in parallel for every other listener in their chosen listenLang
                await broadcastTranslatedSpeech(
                    socket.id,
                    user.roomId,
                    text,
                    data.sourceLang,
                    user.username,
                    true
                );
            }
        } catch (error) {
            console.error('Gemini Audio Transcription Error:', error.message);
        }
    });

    // Handle cleanup on disconnect (including pending requests & host reassignment)
    socket.on('disconnect', () => {
        // Remove if user was waiting in any pending room
        for (const [rId, room] of Object.entries(rooms)) {
            if (room.pending.has(socket.id)) {
                room.pending.delete(socket.id);
                if (room.hostId && users[room.hostId]) {
                    io.to(room.hostId).emit('join-request-cancelled', { requestId: socket.id });
                }
            }
        }

        const user = users[socket.id];
        if (!user) return;

        const { roomId } = user;
        delete users[socket.id];
        socket.to(roomId).emit('user-disconnected', socket.id);

        const room = rooms[roomId];
        if (room) {
            const remaining = getRoomParticipants(roomId);
            if (remaining.length === 0) {
                delete rooms[roomId];
            } else {
                if (room.hostId === socket.id) {
                    const nextHost = remaining[0];
                    room.hostId = nextHost.userId;
                    users[nextHost.userId].isHost = true;
                    io.to(nextHost.userId).emit('promoted-to-host', {
                        roomId,
                        accessMode: room.accessMode,
                        allowOthersMuteHost: room.allowOthersMuteHost
                    });
                }
                emitRoomState(roomId);
            }
        }
    });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
    console.log(`Server running on port ${PORT} (Gemini API ${ai ? 'enabled' : 'not configured - using fallback text translator'})`);
});

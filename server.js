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

// Fastest Gemini models for real-time English <-> Hindi translation & audio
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

// Bounded in-memory LRU cache for instant repeated English <-> Hindi phrases
const translationCache = new Map();
const MAX_CACHE_ENTRIES = 1500;

function normalizeLangCode(code) {
    const base = String(code || 'en-US').split('-')[0].toLowerCase();
    return base === 'hi' ? 'hi' : 'en';
}

function getLangLabel(baseCode) {
    return baseCode === 'hi' ? 'Hindi (हिन्दी)' : 'English';
}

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

async function generateWithGemini(modelList, contents, systemInstruction, timeoutMs = 2600, extraConfig = {}) {
    if (!ai) {
        throw new Error('GEMINI_API_KEY is not configured.');
    }

    let lastError = null;
    for (const model of modelList) {
        if (unavailableModels.has(model)) continue;

        try {
            const config = { systemInstruction, ...extraConfig };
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

// Sub-200ms GTX fallback & instant live interim translator for English <-> Hindi
async function translateViaFallback(text, sourceBase, targetBase) {
    if (sourceBase === targetBase) return text;

    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(sourceBase)}&tl=${encodeURIComponent(targetBase)}&dt=t&q=${encodeURIComponent(text)}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2200);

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

// Specialized English <-> Hindi translation engine
async function translateEnglishHindi(text, sourceLang, targetLang, preferFast = false) {
    const cleanText = (text || '').trim();
    if (!cleanText) return { translatedText: '', engine: 'none' };

    const srcBase = normalizeLangCode(sourceLang);
    const dstBase = normalizeLangCode(targetLang);
    if (srcBase === dstBase) return { translatedText: cleanText, engine: 'same' };

    const cacheKey = `${srcBase}->${dstBase}::${cleanText}`;
    const cached = getCachedTranslation(cacheKey);
    if (cached) return { translatedText: cached, engine: 'cache' };

    // For live interim captions while speaker is mid-sentence, prioritize <200ms speed
    if (preferFast) {
        try {
            const fastOut = await translateViaFallback(cleanText, srcBase, dstBase);
            if (fastOut) return { translatedText: fastOut, engine: 'fast-gtx' };
        } catch (e) {}
    }

    // High-accuracy English <-> Hindi Gemini interpreter for final spoken sentences
    if (ai) {
        try {
            const systemInstruction = dstBase === 'hi'
                ? 'You are a real-time English-to-Hindi conference interpreter. Translate spoken English (including casual phrasing and technical terms) into natural, accurate conversational Hindi written strictly in Devanagari script. Output ONLY the translated Hindi sentence with punctuation—no Roman Hindi, no quotes, no notes.'
                : 'You are a real-time Hindi-to-English conference interpreter. Translate spoken Hindi (Devanagari or Hinglish) into natural, grammatically accurate conversational English. Output ONLY the translated English sentence with punctuation—no quotes, no notes.';

            const prompt = `Translate ${getLangLabel(srcBase)} to ${getLangLabel(dstBase)}:\n${cleanText}`;
            const { text: out, model } = await generateWithGemini(TRANSLATION_MODELS, prompt, systemInstruction, 2600);
            if (out) {
                setCachedTranslation(cacheKey, out);
                return { translatedText: out, engine: model };
            }
        } catch (err) {
            console.warn('[Translate] Gemini failed, switching to fast fallback:', err.message);
        }
    }

    // Reliable fast fallback so translation never fails back to source language
    try {
        const fallbackOut = await translateViaFallback(cleanText, srcBase, dstBase);
        if (fallbackOut) {
            setCachedTranslation(cacheKey, fallbackOut);
            return { translatedText: fallbackOut, engine: 'fallback-gtx' };
        }
    } catch (err) {
        console.error('[Translate] Fallback error:', err.message);
    }

    return { translatedText: cleanText, engine: 'passthrough' };
}

// Single-pass mobile audio transcription + English <-> Hindi translation in 1 Gemini call
async function transcribeAndTranslateAudio(base64Audio, mimeType, sourceLang, needsOtherLang) {
    const srcBase = normalizeLangCode(sourceLang);
    const otherBase = srcBase === 'hi' ? 'en' : 'hi';

    if (!needsOtherLang) {
        const systemInstruction = srcBase === 'hi'
            ? 'You are a verbatim Hindi speech transcriber. Output ONLY the exact spoken Hindi words in Devanagari script with clean punctuation. Return an empty string on silence or background noise.'
            : 'You are a verbatim English speech transcriber. Output ONLY the exact spoken English words with clean punctuation. Return an empty string on silence or background noise.';

        const { text, model } = await generateWithGemini(
            AUDIO_MODELS,
            [{ inlineData: { data: base64Audio, mimeType } }, `Transcribe ${getLangLabel(srcBase)} speech.`],
            systemInstruction,
            4000
        );
        return { transcript: text, translations: { [srcBase]: text }, model };
    }

    const systemInstruction = srcBase === 'hi'
        ? 'Listen to this Hindi speech (which may contain Hinglish words) and return ONLY valid JSON: {"transcript":"exact spoken words in Devanagari Hindi","translation":"natural accurate English translation"}. If silent or noise only, return {"transcript":"","translation":""}.'
        : 'Listen to this English speech and return ONLY valid JSON: {"transcript":"exact spoken English","translation":"natural accurate conversational Hindi in Devanagari script"}. If silent or noise only, return {"transcript":"","translation":""}.';

    const { text: raw, model } = await generateWithGemini(
        AUDIO_MODELS,
        [{ inlineData: { data: base64Audio, mimeType } }, `Transcribe (${srcBase}) and translate to ${otherBase}.`],
        systemInstruction,
        4500,
        { responseMimeType: 'application/json' }
    );

    let transcript = '';
    let translation = '';
    try {
        const parsed = JSON.parse(raw);
        transcript = String(parsed.transcript || '').trim();
        translation = String(parsed.translation || '').trim();
    } catch (e) {
        transcript = raw.trim();
    }

    if (transcript && !translation) {
        const res = await translateEnglishHindi(transcript, srcBase, otherBase, false);
        translation = res.translatedText;
    }

    return {
        transcript,
        translations: {
            [srcBase]: transcript,
            [otherBase]: translation || transcript
        },
        model
    };
}

// Room & user state
const users = {};
const rooms = {};

function getOrCreateRoom(roomId, creatorSocketId, options = {}) {
    if (!rooms[roomId]) {
        rooms[roomId] = {
            hostId: creatorSocketId || null,
            accessMode: options.accessMode === 'approval' ? 'approval' : 'anyone',
            allowOthersMuteHost: Boolean(options.allowOthersMuteHost),
            pending: new Map(),
            removedClientIds: new Set()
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

function admitUserToRoom(socket, roomId, { username, clientId, myLang, listenLang, camOn, micOn, isHost }) {
    const room = getOrCreateRoom(roomId, isHost ? socket.id : null);
    if (isHost && !room.hostId) {
        room.hostId = socket.id;
    }

    const userIsHost = room.hostId === socket.id;
    socket.join(roomId);
    users[socket.id] = {
        roomId,
        clientId: clientId || socket.id,
        username: username || 'Guest',
        myLang: normalizeLangCode(myLang) === 'hi' ? 'hi-IN' : 'en-US',
        listenLang: normalizeLangCode(listenLang) === 'hi' ? 'hi-IN' : 'en-US',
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

// Parallel per-listener English <-> Hindi broadcast
async function broadcastTranslatedSpeech(senderSocketId, roomId, text, sourceLang, username, isFinal, precomputedByBase = null) {
    const roomSockets = io.sockets.adapter.rooms.get(roomId);
    if (!roomSockets) return;

    const srcBase = normalizeLangCode(sourceLang);
    const neededBases = new Set();
    for (const sid of roomSockets) {
        if (sid === senderSocketId) continue;
        const listener = users[sid];
        if (listener) {
            neededBases.add(normalizeLangCode(listener.listenLang));
        }
    }

    const translationsByBase = { ...(precomputedByBase || {}), [srcBase]: text };
    await Promise.all(
        Array.from(neededBases).map(async (dstBase) => {
            if (translationsByBase[dstBase]) return;
            const res = await translateEnglishHindi(text, srcBase, dstBase, !isFinal);
            translationsByBase[dstBase] = res.translatedText;
        })
    );

    for (const sid of roomSockets) {
        if (sid === senderSocketId) continue;
        const listener = users[sid];
        const dstLang = listener?.listenLang || 'en-US';
        const dstBase = normalizeLangCode(dstLang);
        const translated = translationsByBase[dstBase] ?? text;

        io.to(sid).emit('receive-speak-data', {
            userId: senderSocketId,
            username,
            sourceLang: srcBase === 'hi' ? 'hi-IN' : 'en-US',
            originalText: text,
            text: translated,
            translatedText: translated,
            targetLang: dstLang,
            isFinal
        });
    }
}

io.on('connection', (socket) => {
    console.log('User connected:', socket.id);

    socket.on('join-room', (roomIdOrPayload, legacyUsername, legacyMyLang) => {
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
            if (!room.hostId || !users[room.hostId]) {
                room.hostId = socket.id;
                room.accessMode = payload.accessMode === 'approval' ? 'approval' : 'anyone';
                room.allowOthersMuteHost = Boolean(payload.allowOthersMuteHost);
            }
            admitUserToRoom(socket, roomId, { ...payload, isHost: room.hostId === socket.id });
            return;
        }

        if (!existingRoom) {
            getOrCreateRoom(roomId, socket.id, { accessMode: 'anyone', allowOthersMuteHost: false });
            admitUserToRoom(socket, roomId, { ...payload, isHost: true });
            return;
        }

        const clientId = String(payload.clientId || socket.id);
        const isRemovedUser = existingRoom.removedClientIds && existingRoom.removedClientIds.has(clientId);

        if ((existingRoom.accessMode === 'approval' || isRemovedUser) && existingRoom.hostId && users[existingRoom.hostId]) {
            existingRoom.pending.set(socket.id, {
                socketId: socket.id,
                clientId,
                username: payload.username || 'Guest',
                myLang: payload.myLang || 'en-US',
                listenLang: payload.listenLang || 'en-US',
                camOn: Boolean(payload.camOn),
                micOn: Boolean(payload.micOn),
                wasRemoved: Boolean(isRemovedUser)
            });

            socket.emit('join-pending', {
                roomId,
                wasRemoved: Boolean(isRemovedUser)
            });
            io.to(existingRoom.hostId).emit('join-request', {
                requestId: socket.id,
                username: payload.username || 'Guest',
                roomId,
                wasRemoved: Boolean(isRemovedUser)
            });
            return;
        }

        admitUserToRoom(socket, roomId, { ...payload, clientId, isHost: false });
    });

    socket.on('host-respond-join', ({ roomId, requestId, allow }) => {
        const room = rooms[roomId];
        if (!room || room.hostId !== socket.id) return;

        const pendingUser = room.pending.get(requestId);
        if (!pendingUser) return;
        room.pending.delete(requestId);

        const targetSocket = io.sockets.sockets.get(requestId);
        if (!targetSocket) return;

        if (allow) {
            if (pendingUser.clientId && room.removedClientIds) {
                room.removedClientIds.delete(pendingUser.clientId);
            }
            admitUserToRoom(targetSocket, roomId, { ...pendingUser, isHost: false });
        } else {
            targetSocket.emit('join-denied', { roomId, reason: 'The host declined your request to join.' });
        }
    });

    socket.on('update-host-settings', ({ roomId, accessMode, allowOthersMuteHost }) => {
        const room = rooms[roomId];
        if (!room || room.hostId !== socket.id) return;

        if (accessMode === 'anyone' || accessMode === 'approval') {
            room.accessMode = accessMode;
        }
        if (typeof allowOthersMuteHost === 'boolean') {
            room.allowOthersMuteHost = allowOthersMuteHost;
        }

        // Only auto-admit non-removed pending users when switched to 'anyone'
        if (room.accessMode === 'anyone' && room.pending.size > 0) {
            for (const [reqId, pendingUser] of Array.from(room.pending.entries())) {
                if (pendingUser.wasRemoved) continue;
                room.pending.delete(reqId);
                const targetSocket = io.sockets.sockets.get(reqId);
                if (targetSocket) {
                    admitUserToRoom(targetSocket, roomId, { ...pendingUser, isHost: false });
                }
            }
        }

        emitRoomState(roomId);
    });

    // Host removes a participant; removed user requires Host approval even when room is open
    socket.on('moderate-remove', ({ roomId, targetId }) => {
        const room = rooms[roomId];
        if (!room || room.hostId !== socket.id || !targetId || targetId === socket.id) return;

        const targetUser = users[targetId];
        if (!targetUser || targetUser.roomId !== roomId) return;

        if (targetUser.clientId) {
            room.removedClientIds.add(targetUser.clientId);
        }

        const targetSocket = io.sockets.sockets.get(targetId);
        if (targetSocket) {
            targetSocket.leave(roomId);
            targetSocket.emit('kicked-from-room', {
                roomId,
                byUsername: users[socket.id]?.username || 'Host'
            });
        }

        delete users[targetId];
        io.to(roomId).emit('user-disconnected', targetId);
        emitRoomState(roomId);
    });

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

        if (targetId === room.hostId && !senderIsHost && !room.allowOthersMuteHost) {
            socket.emit('moderation-blocked', { message: 'Only the host can mute the host.' });
            return;
        }

        if (!senderIsHost && targetId !== room.hostId) return;

        targetUser.micOn = false;
        io.to(targetId).emit('force-mute', { byUsername: users[socket.id].username });
        emitRoomState(roomId);
    });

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

    socket.on('update-languages', ({ myLang, listenLang }) => {
        const user = users[socket.id];
        if (!user) return;
        if (myLang) user.myLang = normalizeLangCode(myLang) === 'hi' ? 'hi-IN' : 'en-US';
        if (listenLang) user.listenLang = normalizeLangCode(listenLang) === 'hi' ? 'hi-IN' : 'en-US';
        emitRoomState(user.roomId);
    });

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

    socket.on('speak-data', async (data) => {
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

    socket.on('request-translation', async (data) => {
        const res = await translateEnglishHindi(data.text, data.sourceCode, data.targetCode, false);
        socket.emit('translation-result', {
            translatedText: res.translatedText || data.text,
            originalText: data.text,
            contextToken: data.contextToken,
            model: res.engine
        });
    });

    // Single-pass mobile audio transcription + English <-> Hindi translation
    socket.on('request-audio-transcription', async (data) => {
        if (!ai) {
            socket.emit('transcription-warning', {
                message: 'Server GEMINI_API_KEY missing: mobile audio transcription requires GEMINI_API_KEY.'
            });
            return;
        }

        const user = users[socket.id];
        if (!user) return;

        const roomSockets = io.sockets.adapter.rooms.get(user.roomId);
        const srcBase = normalizeLangCode(data.sourceLang);
        let needsOtherLang = false;
        if (roomSockets) {
            for (const sid of roomSockets) {
                if (sid === socket.id) continue;
                if (users[sid] && normalizeLangCode(users[sid].listenLang) !== srcBase) {
                    needsOtherLang = true;
                    break;
                }
            }
        }

        try {
            const { transcript, translations, model } = await transcribeAndTranslateAudio(
                data.base64Audio,
                data.mimeType,
                data.sourceLang,
                needsOtherLang
            );

            if (transcript && transcript.length > 1) {
                console.log(`[${model} Audio] Room ${user.roomId} - ${user.username}: ${transcript}`);

                socket.emit('receive-speak-data', {
                    userId: socket.id,
                    text: transcript,
                    translatedText: transcript,
                    sourceLang: data.sourceLang,
                    targetLang: data.sourceLang,
                    username: user.username,
                    isFinal: true
                });

                await broadcastTranslatedSpeech(
                    socket.id,
                    user.roomId,
                    transcript,
                    data.sourceLang,
                    user.username,
                    true,
                    translations
                );
            }
        } catch (error) {
            console.error('Gemini Audio Transcription Error:', error.message);
        }
    });

    socket.on('disconnect', () => {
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
    console.log(`Server running on port ${PORT} (Hindi <-> English mode | Gemini ${ai ? 'enabled' : 'fallback GTX'})`);
});

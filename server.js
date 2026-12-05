/* server.js */
require('dotenv').config();
const express = require('express');
const http = require('http');
const { Server } = require("socket.io");
const path = require('path');
const { GoogleGenAI } = require('@google/genai');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
    cors: {
        origin: "*",
        methods: ["GET", "POST"]
    }
});

app.use(express.static(path.join(__dirname, 'public')));

// Initialize Gemini Client only when GEMINI_API_KEY is configured
const ai = process.env.GEMINI_API_KEY
    ? new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY })
    : null;

// Ordered Gemini model priority: flagship Gemini 4 Carbon -> Gemini 4 Hydrogen -> 3.1 Pro -> 2.5 Pro
const MODEL_PRIORITY = [
    process.env.GEMINI_MODEL,
    'gemini-4-carbon',
    'gemini-4-hydrogen',
    'gemini-3.1-pro-preview',
    'gemini-2.5-pro'
].filter(Boolean);

const unavailableModels = new Set();

async function generateWithBestModel(contents, systemInstruction) {
    if (!ai) {
        throw new Error('GEMINI_API_KEY is not configured.');
    }
    let lastError = null;

    for (const model of MODEL_PRIORITY) {
        if (unavailableModels.has(model)) continue;

        try {
            const config = { systemInstruction };
            if (model.startsWith('gemini-4')) {
                // Keep real-time latency low while retaining Gemini 4 reasoning accuracy
                config.thinkingConfig = { thinkingLevel: 'LOW' };
            }

            const response = await ai.models.generateContent({
                model,
                contents,
                config
            });

            return { text: (response.text || '').trim(), model };
        } catch (error) {
            lastError = error;
            const status = error?.status || error?.code;
            const msg = String(error?.message || '');
            console.warn(`[Gemini] Model '${model}' failed (${status || 'err'}): ${msg}`);

            // Cache permanently unavailable models (e.g., tier-restricted 403 or missing 404)
            if (status === 403 || status === 404 || /not found|permission|access/i.test(msg)) {
                unavailableModels.add(model);
            }
        }
    }

    throw lastError || new Error('All configured Gemini models failed.');
}

// Store user info: { socketId: { roomId, username, myLang, camOn, micOn } }
const users = {}; 

io.on('connection', (socket) => {
    console.log('User connected:', socket.id);

    socket.on('join-room', (roomId, username, myLang) => {
        socket.join(roomId);
        users[socket.id] = { roomId, username, myLang, camOn: false, micOn: false };

        // Tell everyone else in the room that a new user joined, sending their name and media state
        socket.to(roomId).emit('user-connected', {
            userId: socket.id,
            username: username,
            camOn: false,
            micOn: false
        });

        // Handle disconnect
        socket.on('disconnect', () => {
            socket.to(roomId).emit('user-disconnected', socket.id);
            delete users[socket.id];
        });
    });

    // Sync camera/microphone visual badges across participants
    socket.on('media-state', (data) => {
        if (users[socket.id]) {
            users[socket.id].camOn = Boolean(data.camOn);
            users[socket.id].micOn = Boolean(data.micOn);
        }
        if (data.roomId) {
            socket.to(data.roomId).emit('media-state', {
                userId: socket.id,
                camOn: Boolean(data.camOn),
                micOn: Boolean(data.micOn)
            });
        }
    });

    // Handle Signaling (Offer/Answer/Ice) - Directed to specific user
    socket.on('offer', (data) => {
        const caller = users[socket.id] || {};
        io.to(data.target).emit('offer', {
            offer: data.offer,
            callerId: socket.id,
            callerName: caller.username || "Unknown",
            camOn: Boolean(caller.camOn),
            micOn: Boolean(caller.micOn)
        });
    });

    socket.on('answer', (data) => {
        const responder = users[socket.id] || {};
        io.to(data.target).emit('answer', {
            answer: data.answer,
            responderId: socket.id,
            camOn: Boolean(responder.camOn),
            micOn: Boolean(responder.micOn)
        });
    });

    socket.on('ice-candidate', (data) => {
        io.to(data.target).emit('ice-candidate', {
            candidate: data.candidate,
            senderId: socket.id
        });
    });

    // Handle Translation Data (Broadcast to room)
    socket.on('speak-data', (data) => {
        // data contains: { roomId, text, sourceLang, username, isFinal }
        socket.broadcast.to(data.roomId).emit('receive-speak-data', data);
    });

    // Handle Secure Backend Translation via Gemini 4
    socket.on('request-translation', async (data) => {
        // data contains: { text, sourceCode, targetCode, contextToken }
        if (!process.env.GEMINI_API_KEY) {
            return socket.emit('translation-result', { error: "No API Key configured on server.", originalText: data.text, contextToken: data.contextToken });
        }

        try {
            const systemInstruction =
                "You are a precision real-time conference interpreter. Translate spoken dialogue accurately, preserving intent, tone, idioms, and proper nouns. Output ONLY the translated text with natural punctuation—no quotes, labels, notes, or markdown.";
            const prompt = `Translate from language '${data.sourceCode}' to '${data.targetCode}':\n${data.text}`;

            const { text, model } = await generateWithBestModel(prompt, systemInstruction);

            socket.emit('translation-result', {
                translatedText: text || data.text,
                originalText: data.text,
                contextToken: data.contextToken,
                model
            });
        } catch (error) {
            console.error("Gemini API Error:", error);
            socket.emit('translation-result', { error: "API Failure", originalText: data.text, contextToken: data.contextToken });
        }
    });

    // Handle Mobile Audio Transcription via Gemini 4
    socket.on('request-audio-transcription', async (data) => {
        // data contains: { base64Audio, mimeType, sourceLang }
        if (!process.env.GEMINI_API_KEY) {
            console.warn("No Gemini API key configured for audio transcription.");
            return;
        }

        try {
            const systemInstruction =
                "You are an exact multilingual speech-to-text transcriber for live video meetings. Return ONLY the verbatim spoken words in the speaker's language, with clean punctuation. If the audio contains only silence, breathing, or unintelligible background noise, return an empty string.";
            const prompt = `Transcribe the speech accurately. Expected spoken language locale: '${data.sourceLang}'.`;

            const { text, model } = await generateWithBestModel([
                {
                    inlineData: {
                        data: data.base64Audio,
                        mimeType: data.mimeType
                    }
                },
                prompt
            ], systemInstruction);

            if (text && text.length > 1) {
                console.log(`[${model} Transcribed] Room ${users[socket.id]?.roomId} - ${users[socket.id]?.username}: ${text}`);

                const roomId = users[socket.id]?.roomId;
                if (roomId) {
                    io.to(roomId).emit('receive-speak-data', {
                        userId: socket.id,
                        text: text,
                        sourceLang: data.sourceLang,
                        username: users[socket.id]?.username || "User",
                        isFinal: true
                    });
                }
            }
        } catch (error) {
            console.error("Gemini Audio Transcription Error:", error);
        }
    });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
});

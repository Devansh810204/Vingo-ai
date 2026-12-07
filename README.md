# Vingo AI — Real-Time English ↔ Hindi Multilingual Meeting Platform

**Live Deployment:** [https://vingo-ai.onrender.com](https://vingo-ai.onrender.com)

Vingo AI is a real-time web video conferencing platform built for seamless **English ↔ Hindi** communication. Combining WebRTC peer-to-peer media streaming, screen sharing, Host security controls, and low-latency AI translation, Vingo AI delivers live translated captions and synthesized speech in each participant's chosen language directly inside the meeting room.

---

## ✨ Available Features

- **Real-Time English ↔ Hindi Translation & Voice Synthesis**
  - Each participant independently selects **I Speak** (`English` or `Hindi`) and **I Want to Hear** (`English` or `Hindi`).
  - Live captions display on screen and update the scrollable **Live Transcript & Chat** drawer (`#chat-panel`), while **SpeechSynthesis** speaks the translation aloud in Devanagari Hindi or conversational English.
- **Dual Independent Audio Controls**
  - **AI Voice (`AI Voice` / `AI Off`):** Mute or unmute the synthesized AI translated voice without affecting video or captions.
  - **Real Voice (`Real Voice` / `Real Off`):** Mute or unmute the remote speaker's original WebRTC microphone audio.
- **Screen Sharing (`Present`)**
  - Present your screen over WebRTC (`getDisplayMedia`), automatically focusing the presenter on the Main Stage with crisp aspect-preserved (`object-fit: contain`) rendering.
- **Fullscreen Video & Presentation Mode**
  - Available via the bottom-right fullscreen button on any open camera feed or active screen share.
  - Hides the participants sidebar during fullscreen and automatically hides all UI controls after `2.4s` of mouse/touch inactivity, revealing them again on cursor movement.
- **Host vs. Join Lobby, 10-Character Room Codes & Shareable Links**
  - **Host a Meeting:** Generates a random 10-character alphanumeric Room Code and shareable `?room=<code>` invite link with one-click copy controls.
  - **Join a Meeting:** Supports entering a room code manually or opening an invite link directly, with optional (non-compulsory) pre-join Microphone, Camera, and device access controls.
- **Host Security & Participant Moderation (Unified `Settings` Panel)**
  - **Access Control:** Choose between **Anyone with the link** or **Only allowed members (Ask Host)** with live Allow / Deny approval notifications.
  - **Audio & Camera Moderation:** Mute everyone or any individual participant, turn off everyone's or any individual participant's camera, and configure **Who can mute the Host** (`Only Host` vs. `Anyone`).
  - **Remove Participant:** Host can remove any participant from the meeting; any removed participant must request and receive explicit Host approval to rejoin, even when room access is set to **Anyone with the link**.
- **Host-Only 1080p HD Live Meeting Recording**
  - Host can record the meeting in `1920×1080` (`30fps`, `5 Mbps` video + `192 kbps` mixed WebRTC audio) compositing the Main Stage, side participants, live translated subtitles, and room `REC` overlay.
  - Saves directly to the Host's chosen folder via the **File System Access API** (`Choose Folder`), with automatic browser download fallback.
- **Light Warm Interactive Studio UI & Auto Device Detection**
  - Light warm cream/apricot/terracotta glassmorphism with mouse-hover spotlight, interactive particle canvas, parallax orbs, click ripples, and a transparent camera-hugging stage.
  - Automatically detects Android phones, iPhones, tablets/iPads, MacBooks, and laptops to adapt top-bar navigation, unified Settings sheets, mobile controls, and speech capture pipelines.

---

## 🛠️ Technology Stack

### Backend & Signaling
- **Node.js & Express (`express`):** Serves static frontend assets and manages application runtime.
- **Socket.io (`socket.io`):** Powers real-time WebRTC signaling (`offer`, `answer`, `ice-candidate`), room security & moderation events, `media-state` sync, and parallel per-listener translation fan-out.
- **Dotenv (`dotenv`):** Loads environment configuration (`GEMINI_API_KEY`, `PORT`, optional model overrides).

### AI & Real-Time Translation Engine
- **Google Gen AI Node SDK (`@google/genai`):**
  - Low-latency translation models prioritized for real-time English ↔ Hindi: `gemini-4-hydrogen` (`thinkingLevel: MINIMAL`), `gemini-3.5-flash-lite`, `gemini-2.5-flash` (`thinkingBudget: 0`), and `gemini-4-carbon`.
  - **Single-Pass Mobile Audio Pipeline:** Transcribes and translates mobile audio chunks (`request-audio-transcription`) in a single structured JSON Gemini call when listeners require the opposite language.
- **Sub-200ms Fallback & LRU Cache:** Bounded in-memory LRU translation cache (`1,500` entries) and automatic Google Translate (`translate.googleapis.com`) fallback for instant live interim captions and uninterrupted translation.

### Frontend & Media APIs
- **WebRTC (`RTCPeerConnection`, `getUserMedia`, `getDisplayMedia`):** Peer-to-peer video, audio, screen sharing, and `sendrecv` transceiver handling for listen/view-only participants.
- **Web Speech API (`SpeechRecognition`) & `SpeechSynthesis`:** Continuous desktop speech dictation and native English/Hindi voice playback with voice preloading.
- **MediaRecorder API & Web Audio API (`AudioContext`, `AnalyserNode`):** Pause-detection Voice Activity Detection (VAD) on mobile devices (`520ms` post-speech silence flush) and multi-stream audio mixing for Host recordings.
- **HTML5 Canvas (`captureStream`) & File System Access API (`showDirectoryPicker`):** 1080p live meeting composite recording and direct save-to-folder output, plus interactive background particle rendering.
- **CSS3 (`container-type: size`, Flexbox/Grid, Media Queries):** Aspect-ratio-hugging video stage, fullscreen auto-hide transitions, and responsive layouts across mobile, tablet, and desktop.

---

## 📐 System Architecture

```mermaid
sequenceDiagram
    autonumber
    actor Host as Host (Desktop / Laptop)
    actor Guest as Guest (Android / Mobile)
    participant Srv as Node.js & Socket.io Server
    participant AI as Gemini 4 / Fast Translation Engine

    Note over Host, Guest: 1. HOST SECURITY & WEBRTC CONNECT
    Host->>Srv: join-room (mode: host, 10-char code, accessMode)
    Guest->>Srv: join-room (roomId, clientId, myLang: hi-IN, listenLang: en-US)
    alt Approval Required or Removed Earlier
        Srv-->>Host: join-request (Allow / Deny)
        Host->>Srv: host-respond-join (allow: true)
    end
    Srv-->>Host: user-connected
    Host->>Srv: Offer SDP / ICE
    Guest->>Srv: Answer SDP / ICE
    Note over Host, Guest: Peer-to-Peer Video, Audio & Screen Share Established

    Note over Guest, AI: 2. MOBILE VAD AUDIO -> SINGLE-PASS TRANSLATION
    Guest->>Guest: MediaRecorder + AnalyserNode detects 520ms speech pause
    Guest->>Srv: request-audio-transcription (base64 audio, hi-IN)
    Srv->>AI: Single-pass transcribe (Hindi) + translate (English)
    AI-->>Srv: JSON { transcript, translation }
    Srv-->>Guest: receive-speak-data (Hindi transcript)
    Srv-->>Host: receive-speak-data (English translation)
    Host->>Host: Render English Subtitles + Speak via SpeechSynthesis

    Note over Host, AI: 3. DESKTOP SPEECH -> PER-LISTENER FAN-OUT
    Host->>Srv: speak-data (English text, isFinal)
    Srv->>AI: Translate once per unique room listenLang
    AI-->>Srv: Hindi translation (Devanagari)
    Srv-->>Guest: receive-speak-data (Hindi text)
    Guest->>Guest: Render Hindi Subtitles + Speak via SpeechSynthesis (hi-IN)
```

---

## 📁 Project Structure

```text
Vingo-ai/
├── public/
│   ├── index.html       # Lobby (Host/Join), Unified Settings, Stage, Fullscreen & Dock
│   ├── style.css        # Light Warm UI, responsive Android/Tablet/Desktop & fullscreen styles
│   └── script.js        # Device detection, WebRTC, VAD mobile pipeline, fullscreen & 1080p recorder
├── server.js            # Express + Socket.io server, Host security & English <-> Hindi translation
├── package.json         # Dependencies, scripts & metadata
└── README.md            # Project documentation
```

---

## 🚀 Local Setup & Deployment

1. **Clone the repository:**
   ```bash
   git clone https://github.com/Devansh810204/Vingo-ai.git
   cd Vingo-ai
   ```

2. **Install dependencies:**
   ```bash
   npm install
   ```

3. **Configure environment variables:**
   Create a `.env` file in the root directory:
   ```env
   GEMINI_API_KEY=your_gemini_api_key_here
   PORT=3000
   ```

4. **Start the server:**
   ```bash
   npm start
   ```
   Or with hot-reloading in development:
   ```bash
   npm run dev
   ```

5. **Open in browser:**
   - Deployed: [https://vingo-ai.onrender.com](https://vingo-ai.onrender.com)
   - Local: `http://localhost:3000` *(HTTPS is required for camera/mic access across separate LAN devices.)*

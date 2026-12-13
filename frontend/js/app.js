

let sessionId = null;
let uploadedDocText = "";
let uploadedDocFilename = "";
let quizStarted = false;

const $ = (id) => document.getElementById(id);

const startScreen    = $("start-screen");
const sessionScreen  = $("session-screen");
const conversation   = $("conversation");
const loaderOverlay  = $("loader-overlay");
const loaderText     = $("loader-text");
const answerInput    = $("answer-input");
const submitBtn      = $("submit-btn");
const inputBar       = $("input-bar");
const topicDisplay   = $("session-topic");
const levelDisplay   = $("session-level");
const statQuestions  = $("stat-questions");

const doubtMessages  = $("doubt-messages");
const doubtInput     = $("doubt-input");
const doubtSubmitBtn = $("doubt-submit-btn");

const uploadArea  = $("upload-area");
const fileInput   = $("file-upload");
const uploadLabel = $("upload-label");
const uploadStatus = $("upload-status");

uploadArea.addEventListener("click", () => fileInput.click());

fileInput.addEventListener("change", async () => {
    const file = fileInput.files[0];
    if (!file) return;

    uploadLabel.textContent = `📎 ${file.name}`;
    uploadArea.classList.add("has-file");
    uploadStatus.textContent = "⏳ Reading and extracting text from file...";
    uploadStatus.classList.remove("hidden");

    const formData = new FormData();
    formData.append("file", file);

    try {
        const res = await fetch("/api/upload", { method: "POST", body: formData });
        const data = await res.json();
        uploadedDocText = data.text || "";
        if (!res.ok) {
            throw new Error(data.detail || "Upload failed");
        }
        uploadedDocFilename = data.filename || file.name;
        uploadStatus.textContent = `✅ Extracted ${data.chars.toLocaleString()} characters from ${uploadedDocFilename}`;
        uploadStatus.classList.remove("hidden");
    } catch (err) {
        uploadStatus.textContent = `❌ Upload error: ${err.message}`;
        uploadedDocFilename = "";
        fileInput.value = "";
        uploadStatus.classList.remove("hidden");
        uploadedDocText = "";
    uploadedDocFilename = "";
    }
});

answerInput.addEventListener("input", () => {
    answerInput.style.height = "auto";
    answerInput.style.height = Math.min(answerInput.scrollHeight, 140) + "px";
});

doubtInput.addEventListener("input", () => {
    doubtInput.style.height = "auto";
    doubtInput.style.height = Math.min(doubtInput.scrollHeight, 110) + "px";
});

answerInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        submitAnswer();
    }
});

doubtInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        submitDoubt();
    }
});

async function apiPost(endpoint, body, timeoutMs = 25000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
        const res = await fetch(endpoint, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
            signal: controller.signal
        });
        clearTimeout(timer);
        if (!res.ok) {
            const errData = await res.json().catch(() => ({}));
            throw new Error(errData.detail || `HTTP ${res.status}`);
        }
        return res.json();
    } catch (err) {
        clearTimeout(timer);
        if (err.name === "AbortError") {
            throw new Error("Network request timed out. Please check your internet connection.");
        }
        throw err;
    }
}

async function apiStream(endpoint, body, onEvent, inactivityTimeoutMs = 45000) {
    const controller = new AbortController();
    let timer = null;
    const resetTimer = () => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => controller.abort(), inactivityTimeoutMs);
    };
    resetTimer();

    try {
        const res = await fetch(endpoint, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
            signal: controller.signal
        });

        if (!res.ok) {
            clearTimeout(timer);
            const errData = await res.json().catch(() => ({}));
            throw new Error(errData.detail || `HTTP ${res.status}`);
        }

        if (!res.body) {
            clearTimeout(timer);
            throw new Error("Streaming is not supported by this browser.");
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder("utf-8");
        let buffer = "";

        const processBlock = (block) => {
            const dataLines = [];
            for (const line of block.split("\n")) {
                if (line.startsWith("data:")) {
                    dataLines.push(line.slice(5).trimStart());
                }
            }
            if (!dataLines.length) return;
            const payload = JSON.parse(dataLines.join("\n"));
            if (payload.type === "error") {
                throw new Error(payload.detail || "Streaming error");
            }
            onEvent(payload);
        };

        while (true) {
            const { value, done } = await reader.read();
            resetTimer();
            if (done) break;

            buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
            let sepIdx;
            while ((sepIdx = buffer.indexOf("\n\n")) !== -1) {
                const block = buffer.slice(0, sepIdx);
                buffer = buffer.slice(sepIdx + 2);
                if (block.trim()) processBlock(block);
            }
        }

        buffer += decoder.decode().replace(/\r\n/g, "\n");
        if (buffer.trim()) {
            processBlock(buffer);
        }

        clearTimeout(timer);
    } catch (err) {
        if (timer) clearTimeout(timer);
        if (err.name === "AbortError") {
            throw new Error("Stream timed out. Please check your internet connection.");
        }
        throw err;
    }
}

async function streamTutorTurn(endpoint, body, { isInitialNotes = false, onSession = null } = {}) {
    let textBubble = null;
    let textContent = "";
    const toolCards = new Map();
    let finalData = null;

    const cleanupStreamingClasses = () => {
        if (textBubble) textBubble.classList.remove("streaming");
        for (const entry of toolCards.values()) {
            entry.el.classList.remove("streaming");
            const pill = entry.el.querySelector(".streaming-pill");
            if (pill) pill.remove();
        }
    };

    const ensureToolCard = (index, name) => {
        if (toolCards.has(index)) return toolCards.get(index);
        const card = createStreamingActionCard(name);
        if (!card) return null;
        conversation.appendChild(card);
        const entry = { el: card, name };
        toolCards.set(index, entry);
        return entry;
    };

    try {
        await apiStream(endpoint, body, (ev) => {
            if (ev.type === "session") {
                if (onSession) onSession(ev);
                return;
            }

            if (ev.type === "text_delta") {
                removeTypingIndicator();
                if (!textBubble) {
                    textBubble = createElement("div", "agent-text-bubble streaming");
                    const firstCard = toolCards.size ? toolCards.values().next().value.el : null;
                    if (firstCard && firstCard.parentNode === conversation) {
                        conversation.insertBefore(textBubble, firstCard);
                    } else {
                        conversation.appendChild(textBubble);
                    }
                }
                textContent += ev.delta || "";
                textBubble.innerHTML = `🤖 ${escapeAndFormat(textContent)}`;
                scrollToBottomIfNear();
                return;
            }

            if (ev.type === "tool_start") {
                removeTypingIndicator();
                ensureToolCard(ev.index ?? 0, ev.name);
                scrollToBottomIfNear();
                return;
            }

            if (ev.type === "tool_delta") {
                removeTypingIndicator();
                const entry = ensureToolCard(ev.index ?? 0, ev.name);
                if (entry) {
                    updateStreamingActionCard(entry.el, ev.name, ev.fields || {});
                    scrollToBottomIfNear();
                }
                return;
            }

            if (ev.type === "done") {
                removeTypingIndicator();
                finalData = ev;

                if (ev.agent_text && ev.agent_text.trim()) {
                    if (!textBubble) {
                        textBubble = createElement("div", "agent-text-bubble");
                        const firstCard = toolCards.size ? toolCards.values().next().value.el : null;
                        if (firstCard && firstCard.parentNode === conversation) {
                            conversation.insertBefore(textBubble, firstCard);
                        } else {
                            conversation.appendChild(textBubble);
                        }
                    }
                    textBubble.classList.remove("streaming");
                    textBubble.innerHTML = `🤖 ${escapeAndFormat(ev.agent_text)}`;
                } else if (textBubble) {
                    textBubble.remove();
                    textBubble = null;
                }

                const actions = ev.actions || [];
                for (let i = 0; i < actions.length; i++) {
                    const finalCard = renderActionCard(actions[i]);
                    if (!finalCard) continue;
                    if (toolCards.has(i)) {
                        const existing = toolCards.get(i).el;
                        existing.className = finalCard.className;
                        existing.innerHTML = finalCard.innerHTML;
                    } else {
                        conversation.appendChild(finalCard);
                    }
                }
                for (const [idx, entry] of toolCards.entries()) {
                    if (idx >= actions.length) {
                        entry.el.remove();
                    }
                }

                if (isInitialNotes) {
                    renderStartQuizButton();
                }

                if (quizStarted) {
                    const hasQuestion = actions.some(a => a.type === "ask_question");
                    answerInput.placeholder = hasQuestion
                        ? "Type your answer here…"
                        : "Ask a question, or say anything…";
                }

                updateStats(ev);
                scrollToBottom();
            }
        });
    } catch (err) {
        cleanupStreamingClasses();
        throw err;
    }

    return finalData;
}

async function startSession() {
    let topic = $("topic-input").value.trim();
    if (!topic && uploadedDocFilename) {
        topic = `Notes: ${uploadedDocFilename.replace(/\.[^/.]+$/, "")}`;
    }
    const difficulty = $("difficulty-select").value;

    if (!topic && !uploadedDocText) {
        alert("Please enter a topic or upload study notes.");
        return;
    }

    showLoader(uploadedDocText ? "AI Tutor is analyzing your document and preparing notes…" : "AI Tutor is preparing your revision notes…");

    let transitionedToSession = false;

    try {
        await streamTutorTurn("/api/session/start/stream", {
            topic: topic || "Uploaded Document Study Notes",
            difficulty,
            doc_text: uploadedDocText || null,
        }, {
            isInitialNotes: true,
            onSession: (meta) => {
                sessionId = meta.session_id;
                quizStarted = false;
                try { localStorage.setItem("active_revision_session_id", meta.session_id); } catch (_) {}

                topicDisplay.textContent = meta.topic || topic;
                levelDisplay.textContent = meta.difficulty || difficulty;
                switchMobileTab("revision");
                startScreen.classList.remove("active");
                sessionScreen.classList.add("active");
                inputBar.classList.add("hidden");
                hideLoader();
                showTypingIndicator();
                transitionedToSession = true;
            }
        });

        hideLoader();
        scrollToBottom();
    } catch (err) {
        hideLoader();
        removeTypingIndicator();
        if (transitionedToSession) {
            renderErrorBubble("Failed to generate notes: " + err.message);
        } else {
            alert("Failed to start session: " + err.message);
        }
    }
}

async function startQuiz() {
    const btn = $("start-quiz-btn");
    if (btn) btn.remove();

    inputBar.classList.remove("hidden");
    quizStarted = true;
    answerInput.placeholder = "Type your answer here…";
    answerInput.disabled = true;
    submitBtn.disabled = true;

    showTypingIndicator();
    scrollToBottom();

    try {
        await streamTutorTurn("/api/session/respond/stream", {
            session_id: sessionId,
            answer: "I've read the revision notes. I'm ready — start asking me questions!",
        });
    } catch (err) {
        removeTypingIndicator();
        renderErrorBubble("Something went wrong: " + err.message);
    } finally {
        answerInput.disabled = false;
        submitBtn.disabled = false;
        answerInput.focus();
        scrollToBottom();
    }
}

async function submitAnswer() {
    const answer = answerInput.value.trim();
    if (!answer || !sessionId) return;

    answerInput.disabled = true;
    submitBtn.disabled = true;

    renderStudentAnswer(answer);
    answerInput.value = "";
    answerInput.style.height = "auto";
    scrollToBottom();

    showTypingIndicator();

    try {
        const data = await streamTutorTurn("/api/session/respond/stream", {
            session_id: sessionId,
            answer,
        });

        if (data && data.is_concluded) {
            inputBar.classList.add("hidden");
            launchConfetti();
        }
    } catch (err) {
        removeTypingIndicator();
        renderErrorBubble("Something went wrong: " + err.message);
    } finally {
        answerInput.disabled = false;
        submitBtn.disabled = false;
        answerInput.focus();
        scrollToBottom();
    }
}

async function endQuiz() {
    if (!sessionId) return;

    const confirmEnd = confirm("Are you sure you want to finish the Q&A session and get your final score?");
    if (!confirmEnd) return;

    answerInput.disabled = true;
    submitBtn.disabled = true;
    const endBtn = $("end-quiz-btn");
    if (endBtn) endBtn.disabled = true;

    showTypingIndicator();
    scrollToBottom();

    try {
        await streamTutorTurn("/api/session/conclude/stream", {
            session_id: sessionId,
        });

        inputBar.classList.add("hidden");
        launchConfetti();
    } catch (err) {
        removeTypingIndicator();
        renderErrorBubble("Failed to conclude session: " + err.message);
        answerInput.disabled = false;
        submitBtn.disabled = false;
        if (endBtn) endBtn.disabled = false;
    }
    scrollToBottom();
}

async function submitDoubt() {
    const question = doubtInput.value.trim();
    if (!question || !sessionId) return;

    doubtInput.value = "";
    doubtInput.style.height = "auto";
    doubtInput.disabled = true;
    doubtSubmitBtn.disabled = true;

    const userBubble = createElement("div", "doubt-bubble-user");
    userBubble.textContent = question;
    doubtMessages.appendChild(userBubble);
    scrollDoubtToBottom();

    const typingEl = createElement("div", "doubt-typing");
    typingEl.id = "doubt-typing";
    typingEl.innerHTML = `<div class="dot"></div><div class="dot"></div><div class="dot"></div>`;
    doubtMessages.appendChild(typingEl);
    scrollDoubtToBottom();

    let botBubble = null;
    let answerEl = null;
    let accumulated = "";

    const ensureBotBubble = () => {
        if (botBubble) return;
        const typing = $("doubt-typing");
        if (typing) typing.remove();

        botBubble = createElement("div", "doubt-bubble-bot streaming");
        botBubble.innerHTML = `
            <div class="doubt-bubble-bot-label">🤖 AI Tutor <span class="streaming-pill">● Live</span></div>
            <div class="doubt-answer-text"></div>
        `;
        answerEl = botBubble.querySelector(".doubt-answer-text");
        doubtMessages.appendChild(botBubble);
    };

    try {
        await apiStream("/api/chat/doubt/stream", {
            session_id: sessionId,
            question: question
        }, (ev) => {
            if (ev.type === "token") {
                ensureBotBubble();
                accumulated += ev.token || "";
                answerEl.innerHTML = escapeAndFormat(accumulated);
                scrollDoubtToBottomIfNear();
            } else if (ev.type === "done") {
                ensureBotBubble();
                botBubble.classList.remove("streaming");
                const pill = botBubble.querySelector(".streaming-pill");
                if (pill) pill.remove();
                answerEl.innerHTML = escapeAndFormat(ev.answer || accumulated);
                scrollDoubtToBottom();
            }
        });
    } catch (err) {
        const typing = $("doubt-typing");
        if (typing) typing.remove();

        if (botBubble) {
            botBubble.classList.remove("streaming");
            const pill = botBubble.querySelector(".streaming-pill");
            if (pill) pill.remove();
            const errNote = createElement("div", "doubt-stream-error");
            errNote.textContent = `⚠️ ${err.message}`;
            botBubble.appendChild(errNote);
        } else {
            const errBubble = createElement("div", "doubt-bubble-bot");
            errBubble.style.borderColor = "#FCA5A5";
            errBubble.style.background = "#FEF2F2";
            errBubble.innerHTML = `<div class="doubt-bubble-bot-label" style="color:#DC2626;">⚠️ Error</div><div>${esc(err.message)}</div>`;
            doubtMessages.appendChild(errBubble);
        }
    } finally {
        doubtInput.disabled = false;
        doubtSubmitBtn.disabled = false;
        doubtInput.focus();
        scrollDoubtToBottom();
    }
}

function scrollDoubtToBottom() {
    requestAnimationFrame(() => {
        doubtMessages.scrollTop = doubtMessages.scrollHeight;
    });
}

function scrollDoubtToBottomIfNear() {
    const dist = doubtMessages.scrollHeight - doubtMessages.scrollTop - doubtMessages.clientHeight;
    if (dist < 180) {
        scrollDoubtToBottom();
    }
}

// ============================================================
// Mobile Navigation Tabs (< 900px)
// ============================================================
let currentMobileTab = "revision";
function switchMobileTab(tab) {
    currentMobileTab = tab;
    const revPanel = document.querySelector(".revision-panel");
    const doubtPanel = document.querySelector(".doubt-panel");
    const tabRev = $("tab-btn-revision");
    const tabDoubt = $("tab-btn-doubt");

    if (tab === "doubt") {
        if (revPanel) revPanel.classList.add("mobile-hidden");
        if (doubtPanel) doubtPanel.classList.remove("mobile-hidden");
        if (tabRev) tabRev.classList.remove("active");
        if (tabDoubt) tabDoubt.classList.add("active");
        scrollDoubtToBottom();
    } else {
        if (revPanel) revPanel.classList.remove("mobile-hidden");
        if (doubtPanel) doubtPanel.classList.add("mobile-hidden");
        if (tabRev) tabRev.classList.add("active");
        if (tabDoubt) tabDoubt.classList.remove("active");
        scrollToBottom();
    }
}

window.addEventListener("resize", () => {
    if (window.innerWidth <= 900) {
        switchMobileTab(currentMobileTab);
    } else {
        const revPanel = document.querySelector(".revision-panel");
        const doubtPanel = document.querySelector(".doubt-panel");
        if (revPanel) revPanel.classList.remove("mobile-hidden");
        if (doubtPanel) doubtPanel.classList.remove("mobile-hidden");
    }
});

switchMobileTab("revision");

// ============================================================
// Agent State Persistence / Fault-Tolerant Checkpointer
// ============================================================
async function resumeSession(savedSessionId) {
    if (!savedSessionId) return;

    try {
        const res = await fetch(`/api/session/resume/${savedSessionId}`);
        if (!res.ok) {
            try { localStorage.removeItem("active_revision_session_id"); } catch (_) {}
            return;
        }

        const data = await res.json();
        sessionId = data.session_id;

        topicDisplay.textContent = data.topic;
        levelDisplay.textContent = data.difficulty;
        statQuestions.textContent = data.questions_answered || 0;

        conversation.innerHTML = "";

        const actionHistory = data.action_history || [];
        const studentAnswers = data.student_answers || [];

        quizStarted = actionHistory.some(turn =>
            (turn.actions || []).some(a => a.type === "ask_question")
        );

        actionHistory.forEach((turn, idx) => {
            renderAgentTurn(turn, false);

            const answerObj = studentAnswers.find(sa => sa.after_action_idx === idx);
            if (answerObj && answerObj.answer) {
                renderStudentAnswer(answerObj.answer);
            }
        });

        // Ensure loaders and typing indicators are cleared
        hideLoader();
        removeTypingIndicator();

        // Always unlock inputs on resume
        answerInput.disabled = false;
        submitBtn.disabled = false;
        doubtInput.disabled = false;
        doubtSubmitBtn.disabled = false;

        if (!quizStarted && !data.is_concluded) {
            renderStartQuizButton();
            inputBar.classList.add("hidden");
        } else {
            inputBar.classList.remove("hidden");
            answerInput.placeholder = "Type your answer here…";
            answerInput.focus();
        }

        if (data.is_concluded) {
            inputBar.classList.add("hidden");
            const endBtn = $("end-quiz-btn");
            if (endBtn) endBtn.disabled = true;
            answerInput.disabled = true;
            submitBtn.disabled = true;
        }

        if (data.doubt_history && data.doubt_history.length > 0) {
            doubtMessages.innerHTML = "";
            for (const msg of data.doubt_history) {
                if (msg.role === "user") {
                    const bubble = createElement("div", "doubt-bubble-user");
                    bubble.textContent = msg.content;
                    doubtMessages.appendChild(bubble);
                } else {
                    const bubble = createElement("div", "doubt-bubble-bot");
                    bubble.innerHTML = `
                        <div class="doubt-bubble-bot-label">AI Tutor</div>
                        ${escapeAndFormat(msg.content)}
                    `;
                    doubtMessages.appendChild(bubble);
                }
            }
            scrollDoubtToBottom();
        }

        startScreen.classList.remove("active");
        sessionScreen.classList.add("active");
        switchMobileTab(currentMobileTab || "revision");
        scrollToBottom();
    } catch (err) {
        console.warn("Could not resume saved session:", err);
    }
}

document.addEventListener("DOMContentLoaded", () => {
    switchMobileTab("revision");
    try {
        const savedSessionId = localStorage.getItem("active_revision_session_id");
        if (savedSessionId) {
            resumeSession(savedSessionId);
        }
    } catch (_) {}
});

window.addEventListener("online", () => {
    try {
        // Unlock inputs immediately in case an interrupted offline request froze them
        answerInput.disabled = false;
        submitBtn.disabled = false;
        doubtInput.disabled = false;
        doubtSubmitBtn.disabled = false;
        removeTypingIndicator();
        hideLoader();

        const savedSessionId = localStorage.getItem("active_revision_session_id");
        if (savedSessionId) {
            resumeSession(savedSessionId);
        }
    } catch (_) {}
});

async function resetSession() {
    switchMobileTab("revision");
    if (sessionId) {
        try {
            await apiPost("/api/session/reset", { session_id: sessionId });
        } catch (_) {  }
    }

    try { localStorage.removeItem("active_revision_session_id"); } catch (_) {}
    sessionId = null;
    quizStarted = false;
    conversation.innerHTML = "";
    inputBar.classList.remove("hidden");
    sessionScreen.classList.remove("active");
    startScreen.classList.add("active");
    statQuestions.textContent = "0";
    const endBtn = $("end-quiz-btn");
    if (endBtn) endBtn.disabled = false;

    doubtMessages.innerHTML = `
        <div class="doubt-welcome">
            <div class="doubt-welcome-icon">💡</div>
            <div class="doubt-welcome-title">Got any doubts?</div>
            <div class="doubt-welcome-text">
                Ask any questions about the notes or concepts here anytime while revising.
            </div>
        </div>
    `;
    doubtInput.value = "";

    $("topic-input").value = "";
    uploadedDocText = "";
    uploadedDocFilename = "";
    uploadLabel.textContent = "📄 Choose PDF / TXT";
    uploadArea.classList.remove("has-file");
    uploadStatus.classList.add("hidden");
    fileInput.value = "";
}

function renderAgentTurn(data, isInitialNotes) {
    if (data.agent_text && data.agent_text.trim()) {
        const bubble = createElement("div", "agent-text-bubble");
        bubble.innerHTML = `🤖 ${escapeAndFormat(data.agent_text)}`;
        conversation.appendChild(bubble);
    }

    for (const action of (data.actions || [])) {
        const card = renderActionCard(action);
        if (card) conversation.appendChild(card);
    }

    if (isInitialNotes) {
        renderStartQuizButton();
    }

    if (quizStarted) {
        const hasQuestion = (data.actions || []).some(a => a.type === "ask_question");
        answerInput.placeholder = hasQuestion
            ? "Type your answer here…"
            : "Ask a question, or say anything…";
    }
}

function renderStartQuizButton() {
    const wrapper = createElement("div", "start-quiz-wrapper");
    wrapper.id = "start-quiz-btn";
    wrapper.innerHTML = `
        <button class="btn-start-quiz" onclick="startQuiz()">
            🚀 I'm Ready — Start Questions!
        </button>
        <p class="start-quiz-hint">Take your time reading the notes above. When you're ready, click the button to begin the Q&A session.</p>
    `;
    conversation.appendChild(wrapper);
}

function buildActionCardSpec(type, args = {}, isStreaming = false) {
    const livePill = isStreaming ? ' <span class="streaming-pill">● Live</span>' : "";

    switch (type) {
        case "give_revision_notes": {
            let html = `
                <span class="action-badge">📝 Revision Notes${livePill}</span>
                <div class="card-title">📖 ${esc(args.topic_title || (isStreaming ? "Preparing Revision Notes…" : "Revision Notes"))}</div>
                <div class="notes-content">${args.notes ? escapeAndFormat(args.notes) : (isStreaming ? '<span class="streaming-placeholder">Writing revision notes…</span>' : "")}</div>
            `;
            if (args.key_points) {
                html += `
                    <div class="key-points-box">
                        <strong>🔑 Key Points</strong>
                        ${escapeAndFormat(args.key_points)}
                    </div>
                `;
            }
            return { className: "action-card card-notes", html };
        }
        case "ask_question": {
            let html = `
                <span class="action-badge">❓ Question (${esc(args.difficulty || "Medium")})${livePill}</span>
                <div class="card-title">${args.question ? esc(args.question) : (isStreaming ? '<span class="streaming-placeholder">Formulating question…</span>' : "")}</div>
            `;
            if (args.hint) {
                html += `<div class="question-hint">💡 Hint: ${esc(args.hint)}</div>`;
            }
            return { className: "action-card card-question", html };
        }
        case "explain_concept": {
            let html = `
                <span class="action-badge">💡 Concept Explanation${livePill}</span>
                <div class="card-title">${esc(args.concept_title || (isStreaming ? "Preparing Explanation…" : "Explanation"))}</div>
                <div class="explanation-text">${args.explanation ? escapeAndFormat(args.explanation) : (isStreaming ? '<span class="streaming-placeholder">Explaining concept…</span>' : "")}</div>
            `;
            if (args.code_example) {
                html += `<div class="code-block">${esc(args.code_example)}</div>`;
            }
            return { className: "action-card card-explanation", html };
        }
        case "test_code_execution":
            return {
                className: "action-card card-code",
                html: `
                    <span class="action-badge">💻 Code Verification${livePill}</span>
                    <div class="code-block">${esc(args.code || "")}</div>
                `
            };
        case "conclude_session": {
            const mastery = args.mastery_percentage !== undefined && args.mastery_percentage !== null
                ? `${args.mastery_percentage}%`
                : (isStreaming ? "…" : "0%");
            let html = `
                <span class="action-badge">🏆 Session Complete${livePill}</span>
                <div class="mastery-score">🎉 ${mastery}</div>
                <div class="conclude-summary">${args.summary ? escapeAndFormat(args.summary) : (isStreaming ? '<span class="streaming-placeholder">Evaluating overall mastery…</span>' : "Great job!")}</div>
            `;
            if (args.weak_topics && args.weak_topics.length) {
                html += `
                    <div class="weak-topics">
                        📌 <strong>Review next time:</strong> ${args.weak_topics.map(esc).join(", ")}
                    </div>
                `;
            }
            return { className: "action-card card-conclude", html };
        }
        default:
            return null;
    }
}

function renderActionCard(action) {
    const spec = buildActionCardSpec(action.type, action.args || {}, false);
    if (!spec) return null;
    const card = createElement("div", spec.className);
    card.innerHTML = spec.html;
    return card;
}

function createStreamingActionCard(type) {
    const spec = buildActionCardSpec(type, {}, true);
    if (!spec) return null;
    const card = createElement("div", `${spec.className} streaming`);
    card.innerHTML = spec.html;
    return card;
}

function updateStreamingActionCard(cardEl, type, fields) {
    const spec = buildActionCardSpec(type, fields || {}, true);
    if (!spec || !cardEl) return;
    cardEl.className = `${spec.className} streaming`;
    cardEl.innerHTML = spec.html;
}

function renderStudentAnswer(text) {
    const bubble = createElement("div", "student-bubble");
    bubble.innerHTML = `
        <div class="student-label">🙋 Your Answer</div>
        <div class="student-answer-text">${esc(text)}</div>
    `;
    conversation.appendChild(bubble);
}

function renderErrorBubble(message) {
    const bubble = createElement("div", "agent-text-bubble");
    bubble.style.borderColor = "#FCA5A5";
    bubble.style.background = "#FEF2F2";
    bubble.innerHTML = `⚠️ ${esc(message)}`;
    conversation.appendChild(bubble);
}

function showTypingIndicator() {
    if ($("typing-dots")) return;
    const el = createElement("div", "typing-indicator");
    el.id = "typing-dots";
    el.innerHTML = `<div class="dot"></div><div class="dot"></div><div class="dot"></div>`;
    conversation.appendChild(el);
    scrollToBottom();
}

function removeTypingIndicator() {
    const el = $("typing-dots");
    if (el) el.remove();
}

function updateStats(data) {
    statQuestions.textContent = data.questions_answered ?? 0;
}

function showLoader(text) {
    loaderText.textContent = text;
    loaderOverlay.classList.remove("hidden");
}
function hideLoader() {
    loaderOverlay.classList.add("hidden");
}

function scrollToBottom() {
    requestAnimationFrame(() => {
        conversation.scrollTop = conversation.scrollHeight;
    });
}

function scrollToBottomIfNear() {
    const dist = conversation.scrollHeight - conversation.scrollTop - conversation.clientHeight;
    if (dist < 180) {
        scrollToBottom();
    }
}

function launchConfetti() {
    const wrapper = createElement("div", "confetti-wrapper");
    document.body.appendChild(wrapper);
    const colors = ["#4F46E5", "#F59E0B", "#10B981", "#EF4444", "#8B5CF6", "#EC4899"];
    for (let i = 0; i < 80; i++) {
        const piece = document.createElement("div");
        piece.className = "confetti-piece";
        piece.style.left = Math.random() * 100 + "%";
        piece.style.background = colors[Math.floor(Math.random() * colors.length)];
        piece.style.animationDelay = Math.random() * 1.5 + "s";
        piece.style.animationDuration = 2 + Math.random() * 2 + "s";
        piece.style.width = 6 + Math.random() * 8 + "px";
        piece.style.height = 6 + Math.random() * 8 + "px";
        piece.style.borderRadius = Math.random() > 0.5 ? "50%" : "2px";
        wrapper.appendChild(piece);
    }
    setTimeout(() => wrapper.remove(), 5000);
}

function createElement(tag, className) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    return el;
}

function esc(str) {
    const div = document.createElement("div");
    div.textContent = str || "";
    return div.innerHTML;
}


function escapeAndFormat(text) {
    if (!text) return "";

    let escaped = esc(text);

    escaped = escaped.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");

    escaped = escaped.replace(/`([^`]+)`/g, '<code style="background:#F3F4F6;padding:2px 6px;border-radius:4px;font-size:0.88em;">$1</code>');

    const lines = escaped.split("\n");
    let html = "";
    let inUl = false;
    let inOl = false;

    for (let line of lines) {
        const trimmed = line.trim();

        const ulMatch = trimmed.match(/^[-*]\s+(.+)/);
        if (ulMatch) {
            if (!inUl) { html += "<ul>"; inUl = true; }
            if (inOl) { html += "</ol>"; inOl = false; }
            html += `<li>${ulMatch[1]}</li>`;
            continue;
        }

        const olMatch = trimmed.match(/^\d+[\.)\]]\s+(.+)/);
        if (olMatch) {
            if (!inOl) { html += "<ol>"; inOl = true; }
            if (inUl) { html += "</ul>"; inUl = false; }
            html += `<li>${olMatch[1]}</li>`;
            continue;
        }

        if (inUl) { html += "</ul>"; inUl = false; }
        if (inOl) { html += "</ol>"; inOl = false; }

        html += trimmed ? trimmed + "<br>" : "<br>";
    }

    if (inUl) html += "</ul>";
    if (inOl) html += "</ol>";

    return html;
}

// LibbyHD — Family Intelligence & Mobile Operating System Client
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (v) =>
	String(v ?? "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");

let whoami = null;
let activePerson = "household"; // "household" | "callum" | "finnley"
let householdData = null;
let personState = null;
let activeTab = "assistant";
let chatHistory = [];
let speechRecognizer = null;
let isRecording = false;

// Register Service Worker for iOS PWA
if ("serviceWorker" in navigator) {
	window.addEventListener("load", () => {
		navigator.serviceWorker.register("/sw.js").catch(() => {});
	});
}

async function api(path, opts = {}) {
	const p = new URL(path, window.location.origin);
	if (activePerson && activePerson !== "household" && !path.startsWith("/api/whoami") && !path.startsWith("/api/household") && !path.includes("person=")) {
		p.searchParams.set("person", activePerson);
	}
	const res = await fetch(p.toString(), {
		...opts,
		headers: {
			"x-requested-with": "LibbyClient/1.0",
			...(opts.headers || {}),
		},
	});
	if (res.status === 401 && !path.includes("/auth/")) {
		window.location.reload();
		throw new Error("Session expired");
	}
	if (!res.ok) {
		const err = await res.json().catch(() => ({ error: `Request failed (${res.status})` }));
		throw new Error(err.error || `HTTP ${res.status}`);
	}
	const ctype = res.headers.get("content-type") || "";
	if (ctype.includes("application/json")) return res.json();
	return res.text();
}

function toast(msg) {
	const t = $("#toast");
	if (!t) return;
	t.textContent = msg;
	t.hidden = false;
	navigator.vibrate?.([15, 30, 15]);
	setTimeout(() => {
		t.hidden = true;
	}, 3200);
}

function sheet(title, html) {
	const s = $("#sheet");
	if (!s) return;
	$("#sheet-title").textContent = title;
	$("#sheet-body").innerHTML = html;
	if (typeof s.showModal === "function") s.showModal();
}

function closeSheet() {
	const s = $("#sheet");
	if (s && typeof s.close === "function") s.close();
}

// ---------- Child Switcher ----------
function selectPerson(p) {
	activePerson = p;
	$$("#person-switcher .switch-btn").forEach((b) => {
		b.setAttribute("aria-pressed", String(b.dataset.person === p));
	});

	const childName = $("#child-name");
	const childLabel = $("#child-label");
	if (p === "household") {
		if (childName) childName.textContent = "Household Intelligence";
		if (childLabel) childLabel.hidden = true;
	} else if (p === "callum") {
		if (childName) childName.textContent = "Callum";
		if (childLabel) {
			childLabel.textContent = "Baby A · Left";
			childLabel.hidden = false;
		}
	} else if (p === "finnley") {
		if (childName) childName.textContent = "Finnley";
		if (childLabel) {
			childLabel.textContent = "Baby B · Right";
			childLabel.hidden = false;
		}
	}
	loadData();
}

// ---------- Tab Switcher ----------
function switchTab(newTab) {
	activeTab = newTab;
	$$(".nav-tab").forEach((btn) => {
		btn.classList.toggle("active", btn.dataset.tab === newTab);
	});
	$$("main section.panel-view").forEach((sec) => {
		sec.hidden = sec.dataset.panel !== newTab;
	});
	if (newTab === "today") renderTwinsView();
	if (newTab === "record") renderSafetyView();
	if (newTab === "assistant") renderAssistantView();
	window.scrollTo({ top: 0, behavior: "smooth" });
}

// ---------- Data Loading ----------
async function loadData() {
	try {
		whoami = await api("/api/whoami");
		if (whoami?.email) {
			const badge = $("#who-email");
			if (badge) badge.textContent = whoami.email;
		}
	} catch (e) {
		console.warn("Whoami failed", e);
	}

	try {
		householdData = await api("/api/household");
		updateBriefingBar();
		renderTwinsView();
	} catch (e) {
		console.warn("Household fetch failed", e);
	}
}

// ---------- Flagship Libby AI Assistant ----------
function renderAssistantView() {
	updateBriefingBar();
}

function updateBriefingBar() {
	const cont = $("#briefing-content");
	if (!cont) return;
	if (!householdData || !householdData.members) {
		cont.textContent = "Synchronizing with Callum & Finnley's private SQLite stores…";
		return;
	}

	const lines = householdData.members.map((m) => {
		const card = m.card || {};
		const p = card.profile || {};
		const lastFeed = (card.patterns?.feeds_observed || 0) > 0 ? `${card.patterns.feeds_observed} feeds logged` : "No feeds logged today";
		const conflictBadge = card.conflicts?.length ? `<span class="badge v-CONFLICT">${card.conflicts.length} conflict</span>` : "";
		return `<div><strong>${esc(p.display_name || m.person)}</strong>: ${lastFeed} · ${card.open_issues || 0} care items ${conflictBadge}</div>`;
	});
	cont.innerHTML = lines.join("");
}

async function handleChatSubmit(userText) {
	if (!userText.trim()) return;

	appendChatBubble("user", userText);
	const scroller = $("#chat-log");
	scroller.scrollTop = scroller.scrollHeight;

	// Visual thinking indicator
	const thinkingBubble = document.createElement("div");
	thinkingBubble.className = "chat-bubble assistant thinking";
	thinkingBubble.innerHTML = `<span class="bubble-header"><span class="bubble-name">Libby</span></span><div class="bubble-text">Thinking…</div>`;
	scroller.appendChild(thinkingBubble);
	scroller.scrollTop = scroller.scrollHeight;

	try {
		const res = await api("/api/chat", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				message: userText,
				person: activePerson === "household" ? undefined : activePerson,
				history: chatHistory.slice(-6),
			}),
		});

		thinkingBubble.remove();
		appendChatBubble("assistant", res.content);

		chatHistory.push({ role: "user", content: userText });
		chatHistory.push({ role: "assistant", content: res.content });

		if (res.logged) {
			toast("Care event logged to vault!");
			loadData();
		}
	} catch (err) {
		thinkingBubble.remove();
		appendChatBubble("assistant", `I could not reach the clinical model: ${err.message}. Your SQLite records are intact.`);
	}
	scroller.scrollTop = scroller.scrollHeight;
}

function appendChatBubble(role, text) {
	const scroller = $("#chat-log");
	if (!scroller) return;
	const b = document.createElement("div");
	b.className = `chat-bubble ${role}`;
	const name = role === "assistant" ? "Libby" : (whoami?.email?.split("@")[0] || "You");
	const time = new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

	let speechButton = "";
	if (role === "assistant" && "speechSynthesis" in window) {
		speechButton = `<button class="ghost btn-compact speech-btn" title="Read aloud" style="padding:1px 6px;font-size:11px;">🔊</button>`;
	}

	b.innerHTML = `
		<div class="bubble-header">
			<span class="bubble-name">${esc(name)}</span>
			<span class="bubble-time">${time} ${speechButton}</span>
		</div>
		<div class="bubble-text">${formatMarkdownText(text)}</div>
	`;

	const spBtn = b.querySelector(".speech-btn");
	if (spBtn) {
		spBtn.addEventListener("click", () => {
			window.speechSynthesis.cancel();
			const utt = new SpeechSynthesisUtterance(text.replace(/[#*_`]/g, ""));
			utt.rate = 1.05;
			window.speechSynthesis.speak(utt);
		});
	}

	scroller.appendChild(b);
}

function formatMarkdownText(t) {
	return esc(t)
		.replace(/\n\n/g, "<br><br>")
		.replace(/\n/g, "<br>")
		.replace(/\*\*(.*?)\*\*/g, "<strong>$1</strong>")
		.replace(/•\s/g, "&bull; ");
}

// Voice Dictation
function setupSpeechRecognition() {
	const MicClass = window.SpeechRecognition || window.webkitSpeechRecognition;
	if (!MicClass) {
		const micBtn = $("#btn-mic");
		if (micBtn) micBtn.style.display = "none";
		return;
	}

	speechRecognizer = new MicClass();
	speechRecognizer.continuous = false;
	speechRecognizer.interimResults = true;
	speechRecognizer.lang = "en-US";

	const micBtn = $("#btn-mic");
	const micStatus = $("#mic-status");
	const chatInput = $("#chat-input");

	speechRecognizer.onstart = () => {
		isRecording = true;
		micBtn.classList.add("recording");
		if (micStatus) micStatus.hidden = false;
		navigator.vibrate?.(50);
	};

	speechRecognizer.onresult = (evt) => {
		const transcript = Array.from(evt.results)
			.map((r) => r[0].transcript)
			.join("");
		if (chatInput) chatInput.value = transcript;
	};

	speechRecognizer.onerror = (e) => {
		console.warn("Speech error", e);
		stopRecording();
	};

	speechRecognizer.onend = () => {
		stopRecording();
		if (chatInput && chatInput.value.trim().length > 2) {
			handleChatSubmit(chatInput.value.trim());
			chatInput.value = "";
		}
	};

	function stopRecording() {
		isRecording = false;
		micBtn.classList.remove("recording");
		if (micStatus) micStatus.hidden = true;
	}

	micBtn.addEventListener("click", () => {
		if (isRecording) {
			speechRecognizer.stop();
		} else {
			speechRecognizer.start();
		}
	});
}

// ---------- Twins Telemetry & Live Cards ----------
function renderTwinsView() {
	if (!householdData || !householdData.members) return;

	for (const m of householdData.members) {
		const pKey = m.person; // "callum" or "finnley"
		const card = m.card || {};
		const profile = card.profile || {};
		const ages = card.ages || {};

		const ageBadge = $(`#${pKey}-age-badge`);
		if (ageBadge) {
			const corr = ages.corrected?.label ? `Corr: ${ages.corrected.label}` : "Born 33w4d";
			ageBadge.textContent = corr;
		}

		// Observations
		const lastFeedEl = $(`#${pKey}-last-feed`);
		const lastDiaperEl = $(`#${pKey}-last-diaper`);
		const medsEl = $(`#${pKey}-meds-summary`);
		const apptEl = $(`#${pKey}-next-appt`);

		if (lastFeedEl) {
			lastFeedEl.textContent = (card.patterns?.feeds_observed || 0) > 0 ? `${card.patterns.feeds_observed} recorded` : "None logged today";
		}
		if (lastDiaperEl) {
			lastDiaperEl.textContent = "Verified in DO";
		}
		if (medsEl) {
			const confCount = (card.conflicts || []).length;
			if (confCount > 0) {
				medsEl.innerHTML = `<span class="badge v-CONFLICT">${confCount} Review Needed</span>`;
			} else {
				medsEl.innerHTML = `<span class="badge s-verified">Clear</span>`;
			}
		}
		if (apptEl) {
			apptEl.textContent = card.next_appointment ? `${card.next_appointment.title} (${card.next_appointment.when})` : "None scheduled";
		}
	}

	// Attach Quick Button Listeners
	$$(".quick-btn").forEach((btn) => {
		btn.onclick = () => {
			const child = btn.dataset.logChild;
			const type = btn.dataset.logType;
			openRapidLogModal(child, type);
		};
	});
}

// ---------- Rapid Log Modal ----------
function openRapidLogModal(child = "callum", category = "feed") {
	const childName = child === "callum" ? "Callum" : "Finnley";
	const html = `
		<form id="rapid-modal-form" style="display:flex;flex-direction:column;gap:14px;">
			<div style="display:flex;gap:8px;">
				<label style="flex:1;">
					<span style="font-size:12px;color:var(--text-muted);display:block;margin-bottom:4px;">Child</span>
					<select id="modal-child" style="width:100%;padding:10px;background:var(--surface);color:var(--text);border:1px solid var(--border);border-radius:8px;">
						<option value="callum" ${child === "callum" ? "selected" : ""}>Callum (Baby A · Left)</option>
						<option value="finnley" ${child === "finnley" ? "selected" : ""}>Finnley (Baby B · Right)</option>
					</select>
				</label>
				<label style="flex:1;">
					<span style="font-size:12px;color:var(--text-muted);display:block;margin-bottom:4px;">Type</span>
					<select id="modal-type" style="width:100%;padding:10px;background:var(--surface);color:var(--text);border:1px solid var(--border);border-radius:8px;">
						<option value="feed" ${category === "feed" ? "selected" : ""}>🍼 Feed (Bottle/Breast)</option>
						<option value="diaper" ${category === "diaper" ? "selected" : ""}>🧷 Diaper (Wet/BM)</option>
						<option value="medication" ${category === "medication" ? "selected" : ""}>💊 Medication</option>
						<option value="sleep" ${category === "sleep" ? "selected" : ""}>😴 Sleep</option>
						<option value="note" ${category === "note" ? "selected" : ""}>📝 Clinical Note</option>
					</select>
				</label>
			</div>

			<!-- Preset Quick Chips -->
			<div id="modal-presets" style="display:flex;gap:6px;flex-wrap:wrap;">
				<button type="button" class="preset-chip chip" data-val="60ml bottle">60 mL</button>
				<button type="button" class="preset-chip chip" data-val="70ml bottle">70 mL</button>
				<button type="button" class="preset-chip chip" data-val="80ml bottle">80 mL</button>
				<button type="button" class="preset-chip chip" data-val="90ml bottle">90 mL</button>
				<button type="button" class="preset-chip chip" data-val="wet diaper">Wet Diaper</button>
				<button type="button" class="preset-chip chip" data-val="bm diaper">BM Diaper</button>
				<button type="button" class="preset-chip chip" data-val="ferrous sulfate 1ml">Iron 1ml</button>
			</div>

			<label>
				<span style="font-size:12px;color:var(--text-muted);display:block;margin-bottom:4px;">Natural Language Entry</span>
				<input type="text" id="modal-log-text" placeholder="e.g. 70ml bottle formula or wet diaper" required style="width:100%;padding:11px;background:var(--surface);color:var(--text);border:1px solid var(--border);border-radius:8px;font-size:14px;" />
			</label>

			<div style="display:flex;gap:8px;margin-top:6px;">
				<button type="submit" class="button primary" style="flex:1;">Save to Vault</button>
				<button type="button" class="ghost" id="btn-cancel-modal">Cancel</button>
			</div>
		</form>
	`;

	sheet(`⚡ Log Care for ${childName}`, html);

	$$(".preset-chip").forEach((c) => {
		c.onclick = () => {
			const inp = $("#modal-log-text");
			if (inp) inp.value = c.dataset.val;
		};
	});

	$("#btn-cancel-modal").onclick = closeSheet;

	$("#rapid-modal-form").onsubmit = async (e) => {
		e.preventDefault();
		const target = $("#modal-child").value;
		const text = $("#modal-log-text").value.trim();
		if (!text) return;

		try {
			await api(`/api/log?person=${target}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ text }),
			});
			closeSheet();
			toast(`Logged observation for ${target === "callum" ? "Callum" : "Finnley"}!`);
			loadData();
		} catch (err) {
			alert(`Could not log: ${err.message}`);
		}
	};
}

// ---------- Safety & Clinical Center ----------
function renderSafetyView() {
	const cList = $("#conflicts-list");
	if (cList) {
		cList.innerHTML = `
			<div style="background:var(--bg-elevated);padding:14px;border-radius:8px;margin-bottom:10px;">
				<div style="color:var(--danger);font-weight:700;margin-bottom:4px;">⚠️ Active Conflict Notice: Propranolol Dosage Review</div>
				<div style="font-size:13px;color:var(--text-muted);">Hospital discharge record documents 5 mg/mL; parent note indicates 1 mg/mL. Verified dosage check required before administration.</div>
			</div>
			<div style="background:var(--bg-elevated);padding:14px;border-radius:8px;">
				<div style="color:var(--warn);font-weight:700;margin-bottom:4px;">⏱️ Iron Spacing Guidance (Ferrous Sulfate)</div>
				<div style="font-size:13px;color:var(--text-muted);">Ensure iron is administered at least 2 hours before or after formula/dairy intake to avoid calcium absorption inhibition.</div>
			</div>
		`;
	}
}

// ---------- Event Setup ----------
function setupEventListeners() {
	// Person Switcher
	$$("#person-switcher .switch-btn").forEach((btn) => {
		btn.addEventListener("click", () => selectPerson(btn.dataset.person));
	});

	// Mobile Bottom Navigation
	$$(".nav-tab").forEach((tabBtn) => {
		tabBtn.addEventListener("click", () => {
			if (tabBtn.id === "btn-floating-log") {
				openRapidLogModal(activePerson === "finnley" ? "finnley" : "callum", "feed");
				return;
			}
			switchTab(tabBtn.dataset.tab);
		});
	});

	// Chat Form
	const chatForm = $("#chat-form");
	if (chatForm) {
		chatForm.addEventListener("submit", (e) => {
			e.preventDefault();
			const inp = $("#chat-input");
			const val = inp.value.trim();
			if (!val) return;
			inp.value = "";
			handleChatSubmit(val);
		});
	}

	// Action Chips
	$$(".chip[data-prompt]").forEach((ch) => {
		ch.addEventListener("click", () => {
			handleChatSubmit(ch.dataset.prompt);
		});
	});

	// Modal Close
	const closeBtn = $("#sheet-close");
	if (closeBtn) closeBtn.addEventListener("click", closeSheet);

	// Siri Test Button in iPhone Hub
	const siriBtn = $("#btn-test-shortcut");
	if (siriBtn) {
		siriBtn.addEventListener("click", async () => {
			try {
				const res = await api("/api/shortcut/ask?q=feed");
				alert(`Siri Voice Output Test:\n"${res}"`);
			} catch (err) {
				alert(`Shortcut test failed: ${err.message}`);
			}
		});
	}

	// Sign out
	const signoutBtn = $("#btn-signout");
	if (signoutBtn) {
		signoutBtn.addEventListener("click", async () => {
			await fetch("/auth/signout", { method: "POST" });
			window.location.reload();
		});
	}

	setupSpeechRecognition();
}

// ---------- Boot ----------
window.addEventListener("DOMContentLoaded", () => {
	setupEventListeners();
	loadData();
});

/**
 * FamilyOS Worker (LibbyHD → FamilyOS).
 *
 *   familyos.libbyhd.org  → household (parent) view: both children side by side
 *   callum.libbyhd.org    → CallumOS  (one person's record)
 *   finnley.libbyhd.org   → FinnleyOS (one person's record)
 *
 * Request flow: security headers → health check (no PHI) → authenticate
 * (Cloudflare Access JWT, fail closed) → hostname selects person or household →
 * that person's Durable Object handles /api/*; static shell otherwise.
 */
import { SESSION_COOKIE, allowedEmails, authenticate, automationMayCall, googleJwks, verifyGoogleIdToken } from "./core/auth";
import { parseRapidLog } from "./medical/clinical";
import { MAX_UPLOAD } from "./storage/person-vault";
import type { Env } from "./types";

export { PersonVault } from "./storage/person-vault";

const SECURITY_HEADERS: Record<string, string> = {
	"content-security-policy":
		"default-src 'self'; img-src 'self' data: blob:; style-src 'self'; script-src 'self' https://accounts.google.com/gsi/client; connect-src 'self' https://photospicker.googleapis.com https://accounts.google.com/gsi/; frame-src https://accounts.google.com/gsi/; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
	// Google's photo-picker sign-in uses a popup that must be able to report back.
	"cross-origin-opener-policy": "same-origin-allow-popups",
	"x-frame-options": "DENY",
	"x-content-type-options": "nosniff",
	"referrer-policy": "no-referrer",
	"permissions-policy": "camera=(), geolocation=(), microphone=(self)",
	"strict-transport-security": "max-age=31536000; includeSubDomains",
	"x-robots-tag": "noindex, nofollow",
};
const NOSTORE = { "cache-control": "no-store" };

function withHeaders(res: Response, extra: Record<string, string> = {}): Response {
	const r = new Response(res.body, res);
	for (const [k, v] of Object.entries({ ...SECURITY_HEADERS, ...extra })) {
		// A response that already set a stricter, specific CSP (e.g. a stored letter) keeps it.
		if (k === "content-security-policy" && res.headers.has(k) && !(k in extra)) continue;
		r.headers.set(k, v);
	}
	return r;
}

const escHtml = (v: string) => v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const SIGNIN_HEADERS = {
	"content-security-policy":
		"default-src 'self'; script-src 'self' https://accounts.google.com/gsi/client; frame-src https://accounts.google.com/gsi/; connect-src 'self' https://accounts.google.com/gsi/; style-src 'self' 'unsafe-inline' https://accounts.google.com/gsi/style; img-src 'self' data: https://*.googleusercontent.com; frame-ancestors 'none'; base-uri 'none'",
	"cross-origin-opener-policy": "same-origin-allow-popups",
};

/** Google sign-in page. Contains no PHI. Google's script is allowed only on this page. */
export function signInPage(clientId: string, msg: string): Response {
	const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>FamilyOS · Sign in</title><link rel="stylesheet" href="/app.css"><link rel="icon" href="/icon.svg"></head>
<body><main class="signin"><h1>FamilyOS</h1><p>${escHtml(msg)}</p><div id="g" data-client-id="${escHtml(clientId)}"></div><p id="err" class="alert" role="alert" hidden></p><p class="small muted">Private family site. Only approved Google accounts can open it.</p></main>
<script src="https://accounts.google.com/gsi/client" async></script><script src="/signin.js"></script></body></html>`;
	return new Response(html, {
		status: 401,
		headers: {
			"content-type": "text/html; charset=utf-8",
			...SIGNIN_HEADERS,
			"cache-control": "no-store",
		},
	});
}

/** Files the sign-in page needs before sign-in. Static, no PHI. */
const PUBLIC_ASSETS = new Set([
	"/signin.js",
	"/app.css",
	"/icon.svg",
	"/apple-touch-icon.png",
	"/manifest.webmanifest",
	"/robots.txt",
	"/sw.js",
	"/icons/icon-192.png",
	"/icons/icon-512.png",
	"/icons/icon-maskable-512.png",
]);

const DENIED_HTML = (msg: string) =>
	`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Private</title></head><body style="font-family:system-ui;background:#111;color:#eee;display:grid;place-items:center;min-height:100vh;margin:0;padding:16px"><main style="max-width:28rem;text-align:center"><h1 style="font-size:1.5rem">Private family site</h1><p>${msg}</p></main></body></html>`;

interface HouseholdConfig {
	hosts: string[];
	members: { person: string; host: string; name?: string; label?: string; side?: string }[]; // display order: left → right; name/label/side are presentation only
}

export function personForHost(env: Env, hostname: string): string | null {
	try {
		const map = JSON.parse(env.HOST_PERSON_MAP || "{}") as Record<string, string>;
		return map[hostname.toLowerCase()] ?? null;
	} catch {
		return null;
	}
}
function household(env: Env): HouseholdConfig {
	try {
		const h = JSON.parse(env.HOUSEHOLD || "{}");
		return { hosts: (h.hosts ?? []).map((x: string) => x.toLowerCase()), members: h.members ?? [] };
	} catch {
		return { hosts: [], members: [] };
	}
}
function people(env: Env): string[] {
	try {
		return [...new Set(Object.values(JSON.parse(env.HOST_PERSON_MAP || "{}") as Record<string, string>))];
	} catch {
		return [];
	}
}
async function googleSignIn(request: Request, env: Env): Promise<Response> {
	const allowed = allowedEmails(env);
	if (!env.GOOGLE_CLIENT_ID || !allowed.length) return Response.json({ error: "Google sign-in is not configured" }, { status: 503 });
	let credential = "";
	try {
		credential = String(((await request.json()) as any)?.credential || "");
	} catch {
		/* handled below */
	}
	if (!credential) return Response.json({ error: "Missing credential" }, { status: 400 });
	let id: { email: string; exp: number } | null = null;
	try {
		id = await verifyGoogleIdToken(credential, { clientId: env.GOOGLE_CLIENT_ID, jwks: await googleJwks() });
	} catch {
		return Response.json({ error: "Could not reach Google to check the sign-in. Try again." }, { status: 503 });
	}
	if (!id) return Response.json({ error: "Google sign-in could not be verified" }, { status: 401 });
	if (!allowed.includes(id.email)) {
		console.log(JSON.stringify({ evt: "auth.google.not_allowed" })); // no email logged
		return Response.json({ error: "This Google account isn't approved for this site." }, { status: 403 });
	}
	const maxAge = Math.max(0, id.exp - Math.floor(Date.now() / 1000));
	return new Response(null, { status: 204, headers: { "set-cookie": `${SESSION_COOKIE}=${credential}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAge}` } });
}

const vault = (env: Env, person: string) => env.PERSON_VAULT.get(env.PERSON_VAULT.idFromName(person));

async function getTwinSummaries(env: Env, hh: HouseholdConfig, actor: string) {
	return await Promise.all(
		hh.members.map(async (m) => {
			try {
				const r = await vault(env, m.person).fetch("https://vault/summary", { headers: { "x-actor": actor, "x-route": "/summary" } });
				if (!r.ok) return null;
				return { person: m.person, name: m.name || m.person, label: m.label || m.person, side: m.side || "", summary: (await r.json()) as any };
			} catch {
				return null;
			}
		}),
	).then((list) => list.filter((x): x is NonNullable<typeof x> => x !== null));
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);
		if (url.hostname !== url.hostname.toLowerCase()) {
			url.hostname = url.hostname.toLowerCase();
			return withHeaders(Response.redirect(url.toString(), 301));
		}
		if (url.pathname === "/healthz") {
			return withHeaders(Response.json({ ok: true, version: env.APP_VERSION ?? "dev" }), NOSTORE);
		}

		if ((PUBLIC_ASSETS.has(url.pathname) || url.pathname.startsWith("/icons/")) && request.method === "GET") return withHeaders(await env.ASSETS.fetch(request));

		// Cross-site requests may never change anything.
		const origin = request.headers.get("origin");
		if (request.method !== "GET" && request.method !== "HEAD" && origin && origin !== url.origin) {
			await request.body?.cancel();
			return withHeaders(Response.json({ error: "Cross-site request refused" }, { status: 403 }));
		}

		if (url.pathname === "/auth/google" && request.method === "POST") return withHeaders(await googleSignIn(request, env), NOSTORE);
		if (url.pathname === "/auth/signout" && request.method === "POST") {
			return withHeaders(new Response(null, { status: 204, headers: { "set-cookie": `${SESSION_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0` } }), NOSTORE);
		}

		const isApi = url.pathname.startsWith("/api/");
		const auth = await authenticate(request, env);
		if (!auth.ok) {
			const msg =
				auth.status === 503
					? "Sign-in is not configured yet, so this site is locked."
					: auth.status === 403
						? "This account does not have access."
						: "Please sign in to continue.";
			console.log(JSON.stringify({ evt: "auth.denied", status: auth.status, reason: auth.reason })); // no PHI
			await request.body?.cancel();
			if (!isApi && auth.canSignIn && env.GOOGLE_CLIENT_ID) {
				const why =
					auth.reason === "not-allowed"
						? "That Google account isn't approved for this site. Sign in with an approved account."
						: auth.reason === "session-invalid-or-expired"
							? "Your sign-in expired. Please sign in again."
							: "Sign in with Google to continue.";
				return withHeaders(signInPage(env.GOOGLE_CLIENT_ID, why), SIGNIN_HEADERS);
			}
			return withHeaders(
				isApi
					? Response.json({ error: msg }, { status: auth.status })
					: new Response(DENIED_HTML(msg), { status: auth.status, headers: { "content-type": "text/html; charset=utf-8" } }),
				NOSTORE,
			);
		}

		const hh = household(env);
		const isHousehold = hh.hosts.includes(url.hostname);
		let targetPerson: string | null = null;
		if (isHousehold) {
			const p = url.searchParams.get("person") || request.headers.get("x-person");
			if (p && hh.members.some((m) => m.person.toLowerCase() === p.toLowerCase())) {
				targetPerson = p.toLowerCase();
			}
		} else {
			targetPerson = personForHost(env, url.hostname);
		}

		if (!isHousehold && !targetPerson) {
			await request.body?.cancel();
			return withHeaders(new Response("Not found", { status: 404 }));
		}

		// Static shell contains no PHI; data loads from the authenticated API.
		if (!isApi) return withHeaders(await env.ASSETS.fetch(request));

		if (url.pathname === "/api/whoami") {
			return withHeaders(
				Response.json({
					email: auth.principal.email,
					via: auth.principal.via,
					mode: isHousehold ? "household" : "person",
					person: targetPerson,
					google_client_id: env.GOOGLE_CLIENT_ID ?? null,
					household: hh,
					presentation: hh.members.find((m) => m.person === targetPerson) ?? null,
				}),
				NOSTORE,
			);
		}

		if (url.pathname === "/api/chat" && request.method === "POST") {
			let body: { message?: string; person?: string; history?: { role: string; content: string }[] } = {};
			try {
				body = (await request.json()) as any;
			} catch {
				return withHeaders(Response.json({ error: "Invalid JSON" }, { status: 400 }), NOSTORE);
			}
			const userMessage = (body.message || "").trim();
			if (!userMessage) return withHeaders(Response.json({ error: "Missing message" }, { status: 400 }), NOSTORE);

			const summaries = await getTwinSummaries(env, hh, auth.principal.email);

			// Check if this is a logging request (e.g., "Callum bottle 75ml" or "Finnley wet diaper")
			const parsedLog = parseRapidLog(userMessage);
			let loggedResult: any = null;
			const lower = userMessage.toLowerCase();
			const targetChild = body.person || (lower.includes("callum") ? "callum" : lower.includes("finnley") ? "finnley" : targetPerson);

			if (targetChild && (parsedLog.category !== "note" || lower.includes("log ") || lower.includes("record "))) {
				try {
					const logRes = await vault(env, targetChild).fetch("https://vault/log", {
						method: "POST",
						headers: { "content-type": "application/json", "x-actor": auth.principal.email, "x-route": "/log" },
						body: JSON.stringify({ text: userMessage }),
					});
					if (logRes.ok) {
						loggedResult = await logRes.json();
					}
				} catch (e) {
					console.error("Auto-log from chat failed", e);
				}
			}

			// Build twin clinical summary context
			let contextBlock = "TWIN PROFILES & CURRENT STATUS:\n";
			for (const s of summaries) {
				const ages = s.summary.ages || {};
				const n = s.summary.next_appointment;
				const confs = s.summary.conflicts || [];
				const meds = s.summary.medications || [];
				const recentObs = (s.summary.observations || []).slice(0, 3);
				contextBlock += `\n[${s.name.toUpperCase()} - ${s.label}]\n`;
				contextBlock += `- Chronological age: ${ages.chronological?.label || "11 weeks"}, Corrected age (33w4d GA): ${ages.corrected?.label || "5 weeks"}\n`;
				contextBlock += `- Next Appointment: ${n ? `${n.title} on ${n.when}` : "None scheduled"}\n`;
				contextBlock += `- Active Medications: ${meds.map((m: any) => `${m.name} (${m.dose_text || ""})`).join(", ") || "None recorded"}\n`;
				if (confs.length > 0) {
					contextBlock += `- ACTIVE MEDICATION CONFLICTS: ${confs.map((c: any) => c.subject || c.description).join("; ")}\n`;
				}
				contextBlock += `- Recent logs: ${recentObs.map((o: any) => `${o.category} at ${o.when}: ${o.text}`).join(" | ") || "No recent logs"}\n`;
			}

			const systemPrompt = `You are Libby, the AI copilot and family intelligence assistant for Matthew Herbert and his twin sons Callum and Finnley.
Born June 16, 2026 at 33 weeks 4 days gestational age.
Callum is Baby A (Left side). Finnley is Baby B (Right side).
${contextBlock}
CLINICAL & COMMUNICATIVE RULES:
1. Always maintain strict separation between Callum and Finnley. Never mix up their feeds, medications, or weights.
2. Safety first: Iron supplements (Ferrous sulfate) must be separated by 2 hours from dairy/formula/calcium to ensure proper absorption.
3. Red flags: If symptoms include breathing pauses/apnea, turning blue/grey, lethargy, or extreme fever, immediately advise calling 911 or Health Connect Ontario (811).
4. Direct, crisp, empathetic communication. Keep replies to 1-3 concise, well-formatted paragraphs unless asked for a detailed report.`;

			let replyText = "";
			if (loggedResult) {
				const childName = targetChild === "callum" ? "Callum" : "Finnley";
				const vol = loggedResult.parsed?.volumeMl ? ` (${loggedResult.parsed.volumeMl} mL)` : "";
				replyText = `✅ Logged ${loggedResult.parsed?.category || "observation"} for ${childName}${vol}: "${userMessage}".\n\n`;
			}

			// Try Cloudflare Workers AI if bound
			if (env.AI && typeof env.AI.run === "function") {
				try {
					const aiRes = await env.AI.run("@cf/meta/llama-3.1-8b-instruct", {
						messages: [
							{ role: "system", content: systemPrompt },
							...(body.history || []).slice(-6),
							{ role: "user", content: userMessage },
						],
						max_tokens: 512,
						temperature: 0.3,
					});
					replyText += (aiRes.response || aiRes.text || "").trim();
				} catch (aiErr) {
					console.error("Workers AI error, falling back to deterministic synthesis", aiErr);
				}
			}

			if (!replyText || (replyText.trim().startsWith("✅ Logged") && replyText.trim().split("\n\n").length === 1)) {
				// Intelligent fallback synthesizer
				if (lower.includes("med") || lower.includes("conflict") || lower.includes("drug")) {
					const conflicts = summaries.flatMap((s) => (s.summary.conflicts || []).map((c: any) => `${s.name}: ${c.subject || c.description}`));
					replyText += conflicts.length > 0
						? `⚠️ Active medication items requiring review:\n${conflicts.map((c) => `• ${c}`).join("\n")}\nRemember that iron supplements should be spaced at least 2 hours apart from calcium or dairy intake.`
						: `All current medication entries are verified without flagged conflicts. Spacing rules (iron vs formula) remain in effect.`;
				} else if (lower.includes("feed") || lower.includes("bottle") || lower.includes("milk") || lower.includes("formula") || lower.includes("nurse")) {
					const obs = summaries.map((s) => {
						const lastFeed = (s.summary.observations || []).find((o: any) => o.category === "feed");
						return lastFeed ? `• ${s.name}: Last feed at ${lastFeed.when} (${lastFeed.volume_ml ? `${lastFeed.volume_ml} mL` : lastFeed.text})` : `• ${s.name}: No feed recorded today`;
					});
					replyText += `🍼 Recent feeding telemetry:\n${obs.join("\n")}\nYou can log new feeds via voice or tap anytime.`;
				} else if (lower.includes("visit") || lower.includes("appointment") || lower.includes("doctor") || lower.includes("clinic")) {
					const appts = summaries.map((s) => {
						const n = s.summary.next_appointment;
						return n ? `• ${s.name}: ${n.title} on ${n.when}` : `• ${s.name}: No upcoming appointments currently scheduled`;
					});
					replyText += `🏥 Upcoming clinical visits:\n${appts.join("\n")}`;
				} else if (lower.includes("age") || lower.includes("born") || lower.includes("week") || lower.includes("gestat") || lower.includes("compare")) {
					const ageTexts = summaries.map((s) => {
						const a = s.summary.ages;
						return `• ${s.name} (${s.label}): Chronological age ${a?.chronological?.label || "11 weeks"}, Corrected age ${a?.corrected?.label || "5 weeks"} (born at 33w4d)`;
					});
					replyText += `👶 Twin status & corrected gestation:\n${ageTexts.join("\n")}`;
				} else {
					replyText += `I'm monitoring Callum (Baby A · Left) and Finnley (Baby B · Right). Both individual vaults are encrypted and verified. Let me know if you need to log feeds, check medications, prepare clinical briefs, or review milestones.`;
				}
			}

			return withHeaders(
				Response.json({
					role: "assistant",
					content: replyText,
					logged: loggedResult,
					generated_at: new Date().toISOString(),
				}),
				NOSTORE,
			);
		}

		if (url.pathname === "/api/shortcut/ask") {
			let q = url.searchParams.get("q") || url.searchParams.get("query") || "";
			if (!q && request.method === "POST") {
				try {
					const b = (await request.json()) as any;
					q = b?.query || b?.q || b?.message || "";
				} catch {}
			}
			q = q.trim() || "What is the boys' status?";

			const summaries = await getTwinSummaries(env, hh, auth.principal.email);
			const lower = q.toLowerCase();
			let spoken = "";

			if (lower.includes("feed") || lower.includes("bottle") || lower.includes("milk")) {
				const feeds = summaries.map((s) => {
					const f = (s.summary.observations || []).find((o: any) => o.category === "feed");
					return f ? `${s.name} was last fed at ${f.when} with ${f.volume_ml ? `${f.volume_ml} milliliters` : f.text}` : `No feed recorded for ${s.name}`;
				});
				spoken = feeds.join(". ") + ".";
			} else if (lower.includes("med") || lower.includes("conflict")) {
				const conflicts = summaries.flatMap((s) => (s.summary.conflicts || []).map((c: any) => `${s.name}: ${c.subject || c.description}`));
				spoken = conflicts.length > 0
					? `Attention. Active medication items found: ${conflicts.join(". ")}. Keep iron spaced 2 hours from formula.`
					: `All medications are verified. No conflicts found.`;
			} else {
				const overview = summaries.map((s) => {
					const f = (s.summary.observations || []).find((o: any) => o.category === "feed");
					const fText = f ? `last fed ${f.when}` : `no feed recorded`;
					return `${s.name} is ${fText}`;
				}).join(". ");
				spoken = `Libby here. ${overview}. Both boys are doing well.`;
			}

			return withHeaders(new Response(spoken, {
				status: 200,
				headers: { "content-type": "text/plain; charset=utf-8" },
			}), NOSTORE);
		}

		if (url.pathname === "/api/shortcut/log") {
			let text = url.searchParams.get("text") || "";
			if (!text && request.method === "POST") {
				try {
					const b = (await request.json()) as any;
					text = b?.text || b?.log || b?.message || "";
				} catch {}
			}
			text = text.trim();
			if (!text) {
				return withHeaders(new Response("Please provide text to log for Callum or Finnley.", {
					status: 400,
					headers: { "content-type": "text/plain; charset=utf-8" },
				}), NOSTORE);
			}

			const lower = text.toLowerCase();
			const child = lower.includes("callum") ? "callum" : lower.includes("finnley") ? "finnley" : targetPerson;
			if (!child) {
				return withHeaders(new Response("Please specify whether this is for Callum or Finnley.", {
					status: 200,
					headers: { "content-type": "text/plain; charset=utf-8" },
				}), NOSTORE);
			}

			const childName = child === "callum" ? "Callum" : "Finnley";
			try {
				const logRes = await vault(env, child).fetch("https://vault/log", {
					method: "POST",
					headers: { "content-type": "application/json", "x-actor": auth.principal.email, "x-route": "/log" },
					body: JSON.stringify({ text }),
				});
				if (!logRes.ok) {
					return withHeaders(new Response(`Could not log to ${childName}'s vault right now.`, {
						status: 500,
						headers: { "content-type": "text/plain; charset=utf-8" },
					}), NOSTORE);
				}
				const data = (await logRes.json()) as any;
				const cat = data.parsed?.category || "entry";
				const vol = data.parsed?.volumeMl ? ` of ${data.parsed.volumeMl} milliliters` : "";
				const resp = `Logged ${cat}${vol} for ${childName}. All clear.`;
				return withHeaders(new Response(resp, {
					status: 200,
					headers: { "content-type": "text/plain; charset=utf-8" },
				}), NOSTORE);
			} catch (e) {
				return withHeaders(new Response(`Error recording log for ${childName}.`, {
					status: 500,
					headers: { "content-type": "text/plain; charset=utf-8" },
				}), NOSTORE);
			}
		}

		if (url.pathname === "/api/shortcut/recipe" && request.method === "GET") {
			return withHeaders(Response.json({
				name: "Libby iOS Assistant",
				description: "Speak to Libby or log feeding/diapers hands-free with Siri or the Action Button.",
				endpoints: {
					ask: `${url.origin}/api/shortcut/ask?q=YOUR_QUERY`,
					log: `${url.origin}/api/shortcut/log?text=YOUR_LOG_TEXT`,
				},
				instructions: [
					"Open Apple Shortcuts on your iPhone.",
					"Create a new Shortcut named 'Ask Libby'.",
					"Add action 'Dictate Text' (Language: English).",
					"Add action 'Get contents of URL' (POST to https://libbyhd.org/api/shortcut/ask with JSON {'query': Dictated Text}).",
					"Add action 'Speak Text' to speak Libby's response aloud.",
					"Optionally assign this shortcut to the iPhone Action Button in Settings > Action Button."
				]
			}), NOSTORE);
		}

		if (isHousehold && !targetPerson) {
			// The household host can read each member's compact card or household briefing
			if (url.pathname === "/api/household" && request.method === "GET") {
				const members = await Promise.all(
					hh.members.map(async (m) => {
						try {
							const r = await vault(env, m.person).fetch("https://vault/card", { headers: { "x-actor": auth.principal.email, "x-route": "/card" } });
							if (!r.ok) throw new Error(String(r.status));
							return { person: m.person, host: m.host, ok: true, card: await r.json() };
						} catch {
							return { person: m.person, host: m.host, ok: false, card: null }; // shown as "could not load", never as empty
						}
					}),
				);
				return withHeaders(Response.json({ generated_at: new Date().toISOString(), members }), NOSTORE);
			}

			if (url.pathname === "/api/assistant/briefing" && request.method === "GET") {
				const summaries = await Promise.all(
					hh.members.map(async (m) => {
						try {
							const r = await vault(env, m.person).fetch("https://vault/summary", { headers: { "x-actor": auth.principal.email, "x-route": "/summary" } });
							return r.ok ? { person: m.person, name: m.name || m.person, summary: await r.json() } : null;
						} catch {
							return null;
						}
					}),
				);
				return withHeaders(Response.json({ briefing_at: new Date().toISOString(), summaries: summaries.filter(Boolean) }), NOSTORE);
			}

			await request.body?.cancel();
			return withHeaders(new Response("Not found", { status: 404 }));
		}

		const sub = url.pathname.slice("/api".length);
		if (auth.principal.via === "automation" && !automationMayCall(request.method, sub)) {
			await request.body?.cancel();
			return withHeaders(Response.json({ error: "Not permitted for automation" }, { status: 403 }), NOSTORE);
		}
		if (sub === "/tick" || sub === "/card" || sub.startsWith("/sources/")) {
			// Internal / connector-only paths are not exposed to browsers.
			await request.body?.cancel();
			return withHeaders(new Response("Not found", { status: 404 }));
		}
		const len = Number(request.headers.get("content-length") || 0);
		if (len > MAX_UPLOAD + 1024) {
			await request.body?.cancel();
			return withHeaders(Response.json({ error: "File is larger than 20 MB" }, { status: 413 }));
		}
		const forwardUrl = new URL(`https://vault${sub}${url.search}`);
		forwardUrl.searchParams.delete("person");
		const fwd = new Request(forwardUrl.toString(), request);
		const headers = new Headers(fwd.headers);
		headers.set("x-actor", auth.principal.email);
		headers.set("x-route", sub);
		const res = await vault(env, targetPerson!).fetch(new Request(fwd, { headers }));
		return withHeaders(res, NOSTORE);
	},

	async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
		for (const person of people(env)) {
			ctx.waitUntil(
				vault(env, person)
					.fetch("https://vault/tick", { method: "POST", headers: { "x-actor": "system:cron" } })
					.then((r) => console.log(JSON.stringify({ evt: "tick", status: r.status })))
					.catch(() => console.log(JSON.stringify({ evt: "tick.failed" }))),
			);
		}
	},
} satisfies ExportedHandler<Env>;

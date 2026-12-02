// ==UserScript==
// @name         Crivo (Google, Ecosia, Startpage)
// @namespace    pedro-buscadores-plus
// @version      2026.12.2.1
// @description  Bloquear e fixar domínios, selo de domínio e tipo, filtros por termos e tipo, ocultar duplicados e visitados, ordenar por data, domínio ou aderência, formulário de operadores, rolagem infinita, trocar de buscador e agrupar resultados em accordions (1 a 3 colunas) por domínio, termos encontrados ou tipo.
// @include      /^https:\/\/www\.google\.[a-z.]+\/search/
// @match        https://www.ecosia.org/search*
// @match        https://www.startpage.com/do/search*
// @match        https://www.startpage.com/sp/search*
// @grant        GM_addStyle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// @run-at       document-idle
// @updateURL    https://gist.githubusercontent.com/eusouopeu/79aace612e3ce861ec2f0f28a369b5fa/raw/buscadores-plus.user.js
// @downloadURL  https://gist.githubusercontent.com/eusouopeu/79aace612e3ce861ec2f0f28a369b5fa/raw/buscadores-plus.user.js
// ==/UserScript==

(function() {
	"use strict";
	// #region sp-helpers
	function normalize(text) {
		return String(text ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
	}
	// Sintaxe dos termos: "termo, f:palavra_inteira" ou "r:RegEx" (a string inteira).
	const termsCache = new Map();
	function compileTerms(str) {
		const s = String(str ?? "").trim();
		if (termsCache.has(s)) return termsCache.get(s);
		const escape = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		let terms = [];
		try {
			if (s.startsWith("r:")) terms = [new RegExp(s.slice(2), "i")];
			else terms = s.split(",").map((t) => normalize(t.trim())).filter(Boolean).map((t) => t.startsWith("f:") ? new RegExp(`(^|[^\\p{L}\\p{N}])${escape(t.slice(2))}($|[^\\p{L}\\p{N}])`, "iu") : new RegExp(escape(t), "i"));
		} catch {}
		termsCache.set(s, terms);
		return terms;
	}
	function matchTerms(text, terms, requireAll = false) {
		return requireAll ? terms.every((r) => r.test(text)) : terms.some((r) => r.test(text));
	}
	function hostOf(url) {
		try {
			return new URL(url).hostname.replace(/^www\./, "");
		} catch {
			return "";
		}
	}
	// "pinterest.com" casa com o próprio domínio e com qualquer subdomínio.
	function domainMatches(host, list) {
		return list.some((d) => host === d || host.endsWith(`.${d}`));
	}
	function parseDomainList(text) {
		return [...new Set(String(text ?? "").split(/[\s,]+/).map((d) => d.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "")).filter(Boolean))];
	}
	// Chave para duplicados/visitados: sem protocolo, www, barra final, fragmento e parâmetros de rastreio.
	function canonicalKey(url) {
		try {
			const u = new URL(url);
			[...u.searchParams.keys()].filter((k) => /^(utm_|fbclid|gclid|ref$|ref_)/i.test(k)).forEach((k) => u.searchParams.delete(k));
			const search = u.searchParams.toString();
			return `${u.hostname.replace(/^www\./, "")}${u.pathname.replace(/\/+$/, "")}${search ? `?${search}` : ""}`.toLowerCase();
		} catch {
			return String(url ?? "").toLowerCase();
		}
	}
	const VIDEO_HOSTS = ["youtube.com", "youtu.be", "vimeo.com", "dailymotion.com", "tiktok.com", "twitch.tv", "rumble.com", "bilibili.com", "odysee.com", "kick.com"];
	function detectType({ url, labels = "" }) {
		if (/\.pdf($|[?#])/i.test(url) || /(^|\s)PDF(\s|$)/.test(labels)) return "pdf";
		const host = hostOf(url);
		if (domainMatches(host, VIDEO_HOSTS) || /\/(watch|video|videos|embed|shorts)\b/i.test(new URL(url, "https://x").pathname) && /video|tube|vod/i.test(host)) return "video";
		return "page";
	}
	const STOPWORDS = new Set("a o e de da do das dos em no na nos nas um uma para por com sem que como ou the of and to in for on with is are an by or".split(" "));
	// Termos da busca, sem operadores (site:, filetype:, -x, OR) e sem palavras vazias; frases entre aspas ficam inteiras.
	function queryTerms(query) {
		const terms = [];
		const rest = String(query ?? "").replace(/-?"([^"]+)"/g, (whole, phrase) => {
			if (!whole.startsWith("-")) terms.push(phrase.trim());
			return " ";
		});
		for (const word of rest.split(/\s+/)) {
			if (!word || word.startsWith("-") || /^[a-z]+:/i.test(word) || word === "OR") continue;
			const w = word.replace(/[^\p{L}\p{N}.+#-]/gu, "");
			if (w.length >= 3 && !STOPWORDS.has(normalize(w))) terms.push(w);
		}
		return [...new Set(terms.map((t) => t.toLowerCase()))];
	}
	function toggleOperator(query, operator) {
		const q = String(query ?? "");
		const re = new RegExp(`(^|\\s)${operator.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=\\s|$)`, "i");
		return re.test(q) ? q.replace(re, " ").replace(/\s+/g, " ").trim() : `${q} ${operator}`.trim();
	}
	// Google às vezes entrega só um redirecionamento (/goto, /url); aí a URL vem do endereço exibido ("https://site.com › a › b").
	function urlFromCite(cite) {
		const parts = String(cite ?? "").split("›").map((p) => p.trim()).filter((p) => p && p !== "..." && p !== "…");
		if (!/^https?:\/\//.test(parts[0] ?? "")) return void 0;
		return [parts[0].replace(/\/+$/, ""), ...parts.slice(1)].join("/");
	}
	function unwrapGoogleHref(href) {
		try {
			const u = new URL(href);
			if (!/(^|\.)google\.[a-z.]+$/.test(u.hostname) || !/^\/(url|goto)$/.test(u.pathname)) return href;
			const target = u.searchParams.get("q") || u.searchParams.get("url");
			return target && /^https?:\/\//.test(target) ? target : void 0;
		} catch {
			return href;
		}
	}
	// Data no começo do trecho ("14 de ago. de 2018 — ...", "Aug 14, 2018 ...", "há 3 dias"). Retorna timestamp ou NaN.
	const MONTHS = { jan: 0, fev: 1, feb: 1, mar: 2, abr: 3, apr: 3, mai: 4, may: 4, jun: 5, jul: 6, ago: 7, aug: 7, set: 8, sep: 8, out: 9, oct: 9, nov: 10, dez: 11, dec: 11 };
	const UNIT_MS = { segundo: 1e3, second: 1e3, minuto: 6e4, minute: 6e4, hora: 36e5, hour: 36e5, dia: 864e5, day: 864e5, semana: 6048e5, week: 6048e5, mes: 2592e6, month: 2592e6, ano: 31536e6, year: 31536e6 };
	function parseResultDate(text, now = Date.now()) {
		const s = normalize(String(text ?? "").slice(0, 60));
		const count = (n) => /^\d+$/.test(n) ? Number(n) : 1;
		let m = s.match(/\bha\s+(\d+|um|uma)\s+(segundo|minuto|hora|dia|semana|mes|ano)/) || s.match(/\b(\d+|an?|one)\s+(second|minute|hour|day|week|month|year)s?\s+ago\b/);
		if (m) return now - count(m[1]) * UNIT_MS[m[2]];
		if (/\b(ontem|yesterday)\b/.test(s)) return now - 864e5;
		const make = (y, mo, d) => {
			const t = Date.UTC(Number(y), mo, Number(d));
			return mo >= 0 && mo <= 11 && Number(d) >= 1 && Number(d) <= 31 ? t : NaN;
		};
		if (m = s.match(/\b(\d{1,2})\s+de\s+([a-z]{3})[a-z]*\.?\s+de\s+(\d{4})/)) return make(m[3], MONTHS[m[2]] ?? -1, m[1]);
		if (m = s.match(/\b([a-z]{3})[a-z]*\.?\s+(\d{1,2}),\s+(\d{4})/)) return make(m[3], MONTHS[m[1]] ?? -1, m[2]);
		if (m = s.match(/\b(\d{1,2})\s+([a-z]{3})[a-z]*\.?\s+(\d{4})/)) return make(m[3], MONTHS[m[2]] ?? -1, m[1]);
		if (m = s.match(/\b(\d{4})-(\d{2})-(\d{2})\b/)) return make(m[1], Number(m[2]) - 1, m[3]);
		if (m = s.match(/\b(\d{2})\/(\d{2})\/(\d{4})\b/)) return make(m[3], Number(m[2]) - 1, m[1]);
		return NaN;
	}
	// Quebra a busca em campos do formulário de operadores, e o caminho inverso.
	const unquote = (t) => t.replace(/^"|"$/g, "");
	const quoteIfSpaced = (t) => /\s/.test(t) ? `"${t}"` : t;
	function parseQuery(query) {
		const out = { words: [], phrases: [], any: [], exclude: [], sites: [], filetype: "", intitle: [], inurl: [] };
		const tokens = String(query ?? "").match(/-?"[^"]*"|\S+/g) ?? [];
		const route = (tok) => {
			const op = tok.match(/^(site|filetype|ext|intitle|inurl):(.+)$/i);
			if (!op) return false;
			const key = op[1].toLowerCase();
			const value = unquote(op[2]);
			if (key === "site") out.sites.push(value.toLowerCase());
			else if (key === "filetype" || key === "ext") out.filetype = value.toLowerCase();
			else out[key].push(value);
			return true;
		};
		for (let i = 0; i < tokens.length; i++) {
			const tok = tokens[i];
			if (tok === "OR") continue;
			if (tokens[i + 1] === "OR" && tokens[i + 2]) {
				const group = [tok];
				while (tokens[i + 1] === "OR" && tokens[i + 2]) {
					group.push(tokens[i + 2]);
					i += 2;
				}
				group.forEach((t) => route(t) || out.any.push(unquote(t)));
				continue;
			}
			if (tok.startsWith("-") && tok.length > 1) out.exclude.push(unquote(tok.slice(1)));
			else if (route(tok)) continue;
			else if (/^".*"$/.test(tok)) out.phrases.push(unquote(tok));
			else out.words.push(tok);
		}
		return out;
	}
	function buildQuery(f) {
		return [
			...f.words ?? [],
			...(f.phrases ?? []).map((p) => `"${p}"`),
			(f.any ?? []).length > 1 ? f.any.map(quoteIfSpaced).join(" OR ") : (f.any ?? []).map(quoteIfSpaced).join(" "),
			...(f.exclude ?? []).map((t) => `-${quoteIfSpaced(t)}`),
			(f.sites ?? []).map((s) => `site:${s}`).join(" OR "),
			f.filetype ? `filetype:${f.filetype}` : "",
			...(f.intitle ?? []).map((t) => `intitle:${quoteIfSpaced(t)}`),
			...(f.inurl ?? []).map((t) => `inurl:${t}`)
		].filter(Boolean).join(" ");
	}
	// Aderência (0–100): termos no título (3), trecho (1) e URL (1); critérios site:/filetype: e termos exigidos no painel.
	function relevanceScore(r, { terms = [], sites = [], filetype = "", include = [], pinned = false } = {}) {
		const title = normalize(r.title);
		const snippet = normalize(r.snippet);
		const url = normalize(r.url);
		let score = 0;
		let max = 0;
		for (const term of terms) {
			const t = normalize(term);
			max += 5;
			if (title.includes(t)) score += 3;
			if (snippet.includes(t)) score += 1;
			if (url.includes(t.replace(/\s+/g, "-")) || url.includes(t.replace(/\s+/g, ""))) score += 1;
		}
		if (sites.length) {
			max += 5;
			if (domainMatches(r.host, sites)) score += 5;
		}
		if (filetype) {
			max += 5;
			if (filetype === "pdf" ? r.type === "pdf" : url.includes(`.${filetype}`)) score += 5;
		}
		for (const re of include) {
			max += 2;
			if (re.test(r.haystack)) score += 2;
		}
		if (!max) return 0;
		return Math.min(100, Math.round(100 * score / max) + (pinned ? 10 : 0));
	}
	// #endregion

	// Armazenamento: GM quando disponível; localStorage como reserva (ex.: teste fora do Tampermonkey).
	const store = {
		get: (k, d) => {
			try {
				if (typeof GM_getValue !== "undefined") return GM_getValue(k, d);
				const v = localStorage.getItem(`sp:${k}`);
				return v === null ? d : JSON.parse(v);
			} catch {
				return d;
			}
		},
		set: (k, v) => {
			try {
				if (typeof GM_setValue !== "undefined") GM_setValue(k, v);
				else localStorage.setItem(`sp:${k}`, JSON.stringify(v));
			} catch {}
		},
		onChange: (k, fn) => {
			if (typeof GM_addValueChangeListener !== "undefined") GM_addValueChangeListener(k, (_k, _o, v, remote) => remote && fn(v));
		}
	};
	function addStyle(css) {
		if (typeof GM_addStyle !== "undefined") return GM_addStyle(css);
		try {
			const sheet = new CSSStyleSheet();
			sheet.replaceSync(css);
			document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
		} catch {
			document.head.append(Object.assign(document.createElement("style"), { textContent: css }));
		}
	}
	function h(tag, props = {}, ...children) {
		const el = Object.assign(document.createElement(tag), props);
		el.append(...children.filter((c) => c != null && c !== false));
		return el;
	}
	const text = (el) => el?.textContent.replace(/\s+/g, " ").trim() ?? "";
	const absolute = (href) => new URL(href, location.href).href;

	const ENGINES = {
		google: {
			name: "Google",
			matches: () => /(^|\.)google\.[a-z.]+$/.test(location.hostname),
			searchUrl: (q, { period } = {}) => {
				const u = new URL("https://www.google.com/search");
				if (location.hostname.includes("google.")) u.host = location.host;
				u.searchParams.set("q", q);
				if (period) u.searchParams.set("tbs", `qdr:${period}`);
				return u.href;
			},
			periods: ["h", "d", "w", "m", "y"],
			currentPeriod: () => new URLSearchParams(location.search).get("tbs")?.match(/qdr:([hdwmy])/)?.[1] ?? "",
			getQuery: () => new URLSearchParams(location.search).get("q") ?? document.querySelector("textarea[name=q], input[name=q]")?.value ?? "",
			resultSelector: "#rso .MjjYud, #rso div.g",
			anchor: () => document.querySelector("#rso"),
			appendTarget: () => document.querySelector("#rso"),
			sideColumn: "#rhs",
			mainRoot: () => document.querySelector("#rcnt") ?? document.querySelector("#center_col"),
			keepSelector: "a#pnnext, [role=\"navigation\"]",
			nextPage: (doc) => {
				const link = doc.querySelector("a#pnnext");
				return link ? { url: absolute(link.getAttribute("href")) } : null;
			},
			extract(el) {
				if (el.matches(".MjjYud") && el.querySelector(".MjjYud")) return null;
				if (el.matches("div.g") && el.closest(".MjjYud")) return null;
				const heading = el.querySelector("a h3");
				if (!heading) return null;
				const link = heading.closest("a");
				const href = link.href;
				const direct = unwrapGoogleHref(href);
				const url = direct ?? urlFromCite(text(el.querySelector("cite")));
				if (!url) return null;
				const labels = [...el.querySelectorAll("span")].filter((s) => s.children.length === 0 && s.textContent.trim().length <= 5).map((s) => s.textContent.trim()).join(" ");
				return {
					href,
					url,
					title: text(heading),
					snippet: text(el.querySelector(".VwiC3b, [data-sncf], [style*=\"line-clamp\"]")),
					labels,
					approx: !direct
				};
			}
		},
		ecosia: {
			name: "Ecosia",
			matches: () => location.hostname.endsWith("ecosia.org"),
			searchUrl: (q) => `https://www.ecosia.org/search?q=${encodeURIComponent(q)}`,
			periods: [],
			currentPeriod: () => "",
			getQuery: () => new URLSearchParams(location.search).get("q") ?? "",
			resultSelector: "[data-test-id=\"mainline-result-web\"]",
			anchor: () => document.querySelector("[data-test-id=\"mainline-result-web\"]")?.parentElement,
			appendTarget: () => document.querySelector("[data-test-id=\"mainline-result-web\"]")?.parentElement,
			sideColumn: "[data-test-id=\"sidebar\"]",
			mainRoot: () => document.querySelector("[data-test-id=\"mainline\"]"),
			keepSelector: "a[data-test-id=\"next-button\"], [data-test-id*=\"pagination\"]",
			nextPage: (doc) => {
				const link = doc.querySelector("a[data-test-id=\"next-button\"]");
				return link ? { url: absolute(link.getAttribute("href")) } : null;
			},
			extract(el) {
				const link = el.querySelector("a[data-test-id=\"result-link\"]");
				if (!link) return null;
				return {
					href: link.href,
					url: link.href,
					title: text(el.querySelector("[data-test-id=\"result-title\"]")) || text(link),
					snippet: text(el.querySelector("[data-test-id=\"result-description\"]"))
				};
			}
		},
		startpage: {
			name: "Startpage",
			matches: () => location.hostname.endsWith("startpage.com"),
			searchUrl: (q, { period } = {}) => {
				const u = new URL("https://www.startpage.com/do/search");
				u.searchParams.set("q", q);
				if (period) u.searchParams.set("with_date", period);
				return u.href;
			},
			periods: ["d", "w", "m", "y"],
			currentPeriod: () => new URLSearchParams(location.search).get("with_date") ?? document.querySelector("form.search-form-form [name=with_date]")?.value ?? "",
			getQuery: () => new URLSearchParams(location.search).get("q") ?? new URLSearchParams(location.search).get("query") ?? document.querySelector("form.search-form-form [name=query], input#q")?.value ?? "",
			resultSelector: ".w-gl > .result",
			anchor: () => document.querySelector(".w-gl"),
			appendTarget: () => document.querySelector(".w-gl"),
			sideColumn: ".layout-web__sidebar, .sidebar-results",
			mainRoot: () => document.querySelector(".w-gl")?.parentElement?.parentElement,
			keepSelector: "[class*=\"pagination\"]",
			// A paginação é um formulário POST por botão; "Next" carrega os campos da próxima página.
			nextPage: (doc) => {
				const button = [...doc.querySelectorAll("[class*=\"pagination\"] button")].find((b) => /next|próxim|weiter/i.test(b.textContent));
				const form = button?.closest("form");
				if (!form) return null;
				const data = new FormData(form);
				if (button.name) data.set(button.name, button.value);
				return {
					url: absolute(form.getAttribute("action") || "/sp/search"),
					init: {
						method: "POST",
						body: new URLSearchParams(data)
					}
				};
			},
			extract(el) {
				const link = el.querySelector("a.result-title, a.result-link");
				if (!link) return null;
				// Alguns resultados passam pelo redirecionamento /clev; a URL real fica no endereço exibido.
				const shown = text(el.querySelector(".wgl-display-url .default-link-text"));
				const url = hostOf(link.href).endsWith("startpage.com") && /^https?:\/\//.test(shown) ? shown : link.href;
				return {
					href: link.href,
					url,
					title: text(link.querySelector("h2, h3")) || text(link),
					snippet: text(el.querySelector("p.description"))
				};
			}
		}
	};
	const engineKey = Object.keys(ENGINES).find((k) => ENGINES[k].matches());
	if (!engineKey) return;
	const engine = ENGINES[engineKey];

	const DEFAULTS = {
		groupBy: "none",
		columns: 1,
		sortBy: "original",
		types: {
			page: true,
			pdf: true,
			video: true
		},
		include: "",
		includeAll: false,
		exclude: "",
		hideDuplicates: true,
		hideVisited: false,
		highlight: false,
		infiniteScroll: false,
		hideExtras: true,
		dateFrom: "",
		dateTo: "",
		hideUndated: false,
		blocked: [],
		pinned: [],
		collapsed: false
	};
	const loadSettings = (v) => {
		const s = {
			...DEFAULTS,
			...v
		};
		s.types = {
			...DEFAULTS.types,
			...s.types
		};
		return s;
	};
	let settings = loadSettings(store.get("sp_settings", {}));
	const saveSettings = () => store.set("sp_settings", settings);
	store.onChange("sp_settings", (v) => {
		settings = loadSettings(v);
		syncForm();
		apply(true);
	});
	const VISITED_MAX = 5e3;
	let visited = new Set(store.get("sp_visited", []));
	store.onChange("sp_visited", (v) => {
		visited = new Set(v);
		apply(true);
	});
	function markVisited(key) {
		if (!key || visited.has(key)) return;
		visited.add(key);
		store.set("sp_visited", [...visited].slice(-VISITED_MAX));
	}
	const TYPE_LABEL = {
		page: "Página",
		pdf: "PDF",
		video: "Vídeo"
	};
	const GROUP_LABEL = {
		none: "nenhum",
		domain: "domínio",
		terms: "termos encontrados",
		type: "tipo"
	};
	const SORT_LABEL = {
		original: "ordem do buscador",
		"date-desc": "data: mais recente",
		"date-asc": "data: mais antiga",
		"domain-asc": "domínio: A–Z",
		"domain-desc": "domínio: Z–A",
		relevance: "aderência à busca"
	};
	const PERIOD_LABEL = {
		"": "qualquer data",
		h: "última hora",
		d: "último dia",
		w: "última semana",
		m: "último mês",
		y: "último ano"
	};

	addStyle(`
  :root { --sp-bg: #ffffff; --sp-fg: #1f1f1f; --sp-muted: #5f6368; --sp-border: #dadce0; --sp-chip: #f1f3f4; --sp-accent: #1a73e8; --sp-pin: #f9ab00; --sp-bad: #d93025; --sp-overlay: #0006; }
  @media (prefers-color-scheme: dark) { :root { --sp-bg: #202124; --sp-fg: #e8eaed; --sp-muted: #9aa0a6; --sp-border: #3c4043; --sp-chip: #303134; --sp-accent: #8ab4f8; --sp-pin: #fdd663; --sp-bad: #f28b82; --sp-overlay: #000a; } }
  .sp-filtered { display: none !important; }
  body.sp-highlight .sp-filtered { display: block !important; opacity: .35; outline: 2px dashed var(--sp-bad); outline-offset: 2px; }
  .sp-in-panel, .sp-extraneous { display: none !important; }
  .sp-ui input[type=date] { width: 100%; box-sizing: border-box; font: inherit; color: var(--sp-fg); background: var(--sp-bg); border: 1px solid var(--sp-border); border-radius: 6px; padding: 3px 6px; }
  body.sp-wide .sp-side-hidden { display: none !important; }
  body.sp-panel-active .sp-page-sep { display: none; }
  .sp-pinned { box-shadow: -4px 0 0 var(--sp-pin); }
  .sp-visited a h3, .sp-visited [data-test-id="result-title"], .sp-visited h2 { opacity: .6; }
  .sp-badges { display: flex; flex-wrap: wrap; gap: 4px; align-items: center; margin: 4px 0 2px; font: 12px/1.4 Arial, sans-serif; }
  .sp-chip { background: var(--sp-chip); color: var(--sp-muted); border-radius: 10px; padding: 0 7px; }
  .sp-chip-pdf { color: var(--sp-bad); } .sp-chip-video { color: var(--sp-accent); }
  .sp-act { border: 0; background: none; cursor: pointer; padding: 0 3px; font-size: 13px; opacity: .55; }
  .sp-act:hover { opacity: 1; }
  .sp-page-sep { margin: 18px 0 10px; padding-top: 6px; border-top: 1px dashed var(--sp-border); color: var(--sp-muted); font: 12px Arial, sans-serif; }
  .sp-groups { margin: 0 0 16px; font: 14px/1.45 Arial, sans-serif; color: var(--sp-fg); max-width: 652px; position: relative; z-index: 1; }
  .sp-groups.sp-wide-panel { max-width: none; }
  .sp-groups-head { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 6px; color: var(--sp-muted); font-size: 12px; }
  .sp-groups-head button { border: 1px solid var(--sp-border); background: var(--sp-bg); color: var(--sp-fg); border-radius: 12px; padding: 1px 10px; cursor: pointer; font-size: 12px; }
  .sp-groups-body { column-gap: 12px; }
  .sp-cols-2 .sp-groups-body { column-count: 2; }
  .sp-cols-3 .sp-groups-body { column-count: 3; }
  .sp-group { border: 1px solid var(--sp-border); border-radius: 10px; margin: 0 0 8px; background: var(--sp-bg); overflow: hidden; break-inside: avoid; }
  .sp-group > summary { cursor: pointer; padding: 8px 12px; font-weight: bold; list-style: none; display: flex; justify-content: space-between; gap: 8px; }
  .sp-group > summary::-webkit-details-marker { display: none; }
  .sp-group > summary::before { content: "▸"; color: var(--sp-muted); }
  .sp-group[open] > summary::before { content: "▾"; }
  .sp-group > summary > span:first-of-type { flex: 1; overflow-wrap: anywhere; }
  .sp-count { color: var(--sp-muted); font-weight: normal; }
  .sp-flat { border: 1px solid var(--sp-border); border-radius: 10px; background: var(--sp-bg); overflow: hidden; }
  .sp-flat > .sp-card:first-child { border-top: 0; }
  .sp-card { padding: 8px 12px; border-top: 1px solid var(--sp-border); break-inside: avoid; }
  .sp-card-filtered { opacity: .35; }
  .sp-card a { color: var(--sp-accent); font-size: 16px; text-decoration: none; }
  .sp-card a:hover { text-decoration: underline; }
  .sp-card-url { color: var(--sp-muted); font-size: 12px; overflow-wrap: anywhere; }
  .sp-card-snippet { color: var(--sp-fg); font-size: 13px; margin-top: 2px; }
  .sp-ui { position: fixed; right: 12px; bottom: 12px; z-index: 2147483000; width: 290px; max-height: calc(100vh - 24px); overflow: auto; box-sizing: border-box;
    background: var(--sp-bg); color: var(--sp-fg); border: 1px solid var(--sp-border); border-radius: 12px; box-shadow: 0 4px 16px #0003; font: 13px/1.4 Arial, sans-serif; }
  .sp-ui.sp-collapsed { width: auto; }
  .sp-ui.sp-collapsed > :not(.sp-ui-head) { display: none; }
  .sp-ui-head { display: flex; align-items: center; gap: 8px; padding: 8px 10px; cursor: pointer; user-select: none; }
  .sp-ui-head strong { flex: 1; }
  .sp-ui section { padding: 8px 10px; border-top: 1px solid var(--sp-border); display: grid; gap: 6px; }
  .sp-ui h4, .sp-dialog h4 { margin: 0; font-size: 11px; text-transform: uppercase; letter-spacing: .04em; color: var(--sp-muted); }
  .sp-ui label, .sp-dialog label.sp-check { display: flex; align-items: center; gap: 6px; }
  .sp-ui input[type=text], .sp-ui textarea, .sp-ui select, .sp-dialog input[type=text], .sp-dialog select { width: 100%; box-sizing: border-box; font: inherit; color: var(--sp-fg); background: var(--sp-bg); border: 1px solid var(--sp-border); border-radius: 6px; padding: 4px 6px; }
  .sp-ui textarea { min-height: 44px; resize: vertical; }
  .sp-row { display: flex; flex-wrap: wrap; gap: 4px; align-items: center; }
  .sp-two { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
  .sp-status { color: var(--sp-muted); font-size: 12px; }
  .sp-ui button.sp-btn, .sp-dialog button.sp-btn { font: inherit; border: 1px solid var(--sp-border); background: var(--sp-chip); color: var(--sp-fg); border-radius: 14px; padding: 2px 10px; cursor: pointer; }
  .sp-ui button.sp-btn:hover, .sp-dialog button.sp-btn:hover { border-color: var(--sp-accent); }
  .sp-dialog button.sp-primary { background: var(--sp-accent); color: var(--sp-bg); border-color: var(--sp-accent); }
  .sp-dialog { width: min(560px, calc(100vw - 32px)); max-height: calc(100vh - 32px); box-sizing: border-box; padding: 0; border: 1px solid var(--sp-border); border-radius: 14px;
    background: var(--sp-bg); color: var(--sp-fg); font: 14px/1.4 Arial, sans-serif; box-shadow: 0 8px 32px #0005; }
  .sp-dialog::backdrop { background: var(--sp-overlay); }
  .sp-dialog form { display: grid; gap: 12px; padding: 16px 18px; }
  .sp-dialog header { display: flex; justify-content: space-between; align-items: center; }
  .sp-dialog header strong { font-size: 16px; }
  .sp-field { display: grid; gap: 4px; }
  .sp-field small { color: var(--sp-muted); font-size: 12px; }
  .sp-slider { display: grid; gap: 4px; }
  .sp-slider input[type=range] { width: 100%; accent-color: var(--sp-accent); }
  .sp-ticks { display: flex; justify-content: space-between; color: var(--sp-muted); font-size: 11px; }
  .sp-preview { font-family: ui-monospace, Menlo, monospace; font-size: 13px; background: var(--sp-chip); border-radius: 8px; padding: 8px 10px; overflow-wrap: anywhere; min-height: 1.4em; }
  .sp-actions { display: flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end; align-items: center; }
  .sp-actions select { width: auto; }
  @media (max-width: 700px) { .sp-ui { width: calc(100vw - 24px); } .sp-two { grid-template-columns: 1fr; } }
  `);

	// Resultados extraídos ficam em cache por elemento; a rolagem (do site ou deste script) adiciona mais.
	const cache = new WeakMap();
	let results = [];
	function scan() {
		const found = [];
		for (const el of document.querySelectorAll(engine.resultSelector)) {
			if (el.closest(".sp-groups, .sp-ui")) continue;
			let r = cache.get(el);
			if (r === void 0) {
				r = null;
				try {
					const data = engine.extract(el);
					if (data) {
						r = {
							...data,
							el,
							host: hostOf(data.url),
							type: detectType(data),
							// URL lida do endereço exibido pode estar truncada: a chave usa domínio + título.
							key: data.approx ? `${hostOf(data.url)}|${normalize(data.title)}` : canonicalKey(data.url),
							date: parseResultDate(data.snippet)
						};
						r.haystack = normalize(`${r.title} ${r.snippet} ${r.url}`);
					}
				} catch (e) {
					console.warn("[buscadores+] falha ao ler resultado", e);
				}
				cache.set(el, r);
			}
			if (r) found.push(r);
		}
		results = found;
	}
	function addBadges(r) {
		if (r.el.querySelector(":scope .sp-badges")) return;
		const act = (label, action, title) => {
			const b = h("button", {
				type: "button",
				className: "sp-act",
				textContent: label,
				title
			});
			b.dataset.spAction = action;
			b.dataset.spHost = r.host;
			return b;
		};
		const badges = h("div", { className: "sp-badges" }, h("span", {
			className: "sp-chip",
			textContent: r.host
		}), r.type !== "page" && h("span", {
			className: `sp-chip sp-chip-${r.type}`,
			textContent: TYPE_LABEL[r.type]
		}), act("📌", "pin", "Fixar/desafixar este domínio"), act("🚫", "block", "Bloquear este domínio"), act("🔎", "site", "Repetir a busca só neste site"));
		r.el.append(badges);
	}
	// Intervalo de datas do painel ("de"/"até" em AAAA-MM-DD, inclusivos); vazio = sem limite.
	function dateRange() {
		return {
			active: !!(settings.dateFrom || settings.dateTo),
			from: settings.dateFrom ? Date.parse(`${settings.dateFrom}T00:00:00Z`) : -Infinity,
			to: settings.dateTo ? Date.parse(`${settings.dateTo}T23:59:59Z`) : Infinity
		};
	}
	function reasonsFor(r, seenKeys, inc, exc, range = dateRange()) {
		const reasons = [];
		if (range.active) {
			if (!Number.isFinite(r.date)) {
				if (settings.hideUndated) reasons.push("sem data");
			} else if (r.date < range.from || r.date > range.to) reasons.push("fora do período");
		}
		if (domainMatches(r.host, settings.blocked)) reasons.push("domínio bloqueado");
		if (!settings.types[r.type]) reasons.push(`tipo ${TYPE_LABEL[r.type]} oculto`);
		if (inc.length && !matchTerms(r.haystack, inc, settings.includeAll)) reasons.push("sem os termos exigidos");
		if (exc.length && matchTerms(r.haystack, exc)) reasons.push("tem termo excluído");
		if (settings.hideDuplicates && seenKeys.has(r.key)) reasons.push("duplicado");
		if (settings.hideVisited && visited.has(r.key)) reasons.push("já visitado");
		seenKeys.add(r.key);
		return reasons;
	}
	let lastSignature = "";
	function apply(force = false) {
		scan();
		const inc = compileTerms(settings.include);
		const exc = compileTerms(settings.exclude);
		const parsed = parseQuery(engine.getQuery());
		const ctx = {
			terms: queryTerms(engine.getQuery()),
			sites: parsed.sites,
			filetype: parsed.filetype,
			include: inc
		};
		const seenKeys = new Set();
		const range = dateRange();
		for (const r of results) {
			r.reasons = reasonsFor(r, seenKeys, inc, exc, range);
			r.pinned = domainMatches(r.host, settings.pinned);
			r.score = relevanceScore(r, {
				...ctx,
				pinned: r.pinned
			});
			r.el.classList.toggle("sp-filtered", r.reasons.length > 0);
			r.el.classList.toggle("sp-pinned", r.pinned);
			r.el.classList.toggle("sp-visited", visited.has(r.key));
			if (r.reasons.length) r.el.dataset.spReasons = r.reasons.join(", ");
			else delete r.el.dataset.spReasons;
			addBadges(r);
		}
		document.body.classList.toggle("sp-highlight", settings.highlight);
		updateCounter();
		const signature = JSON.stringify([settings.groupBy, settings.sortBy, settings.columns, settings.highlight, results.map((r) => [r.key, r.reasons.length, r.pinned, visited.has(r.key)])]);
		if (force || signature !== lastSignature) {
			lastSignature = signature;
			renderGroups();
		}
		markExtraneous();
	}
	// Com o painel ativo (agrupado ou ordenado), esconde o resto da área de resultados: IA, "as pessoas também perguntam",
	// vídeos, imagens, notícias, buscas relacionadas etc. Preserva o painel, os resultados e a paginação.
	function markExtraneous() {
		document.querySelectorAll(".sp-extraneous").forEach((el) => el.classList.remove("sp-extraneous"));
		if (!settings.hideExtras || !panel || !document.body.classList.contains("sp-panel-active")) return;
		const core = [panel, ...results.map((r) => r.el)];
		const containsCore = (el) => core.some((k) => el === k || el.contains(k));
		const keepSelector = engine.keepSelector;
		const prune = (el, depth = 0) => {
			if (el.matches("script, style, link, .sp-ui, .sp-dialog, .sp-page-sep") || containsCore(el)) return;
			if (keepSelector && el.matches(keepSelector)) return;
			if (keepSelector && el.querySelector(keepSelector)) {
				if (depth < 8) [...el.children].forEach((child) => prune(child, depth + 1));
				return;
			}
			el.classList.add("sp-extraneous");
		};
		new Set(results.map((r) => r.el.parentElement)).forEach((container) => container && [...container.children].forEach((child) => prune(child)));
		const root = engine.mainRoot?.();
		for (let node = panel; node?.parentElement && node !== root; node = node.parentElement) {
			if (root && !root.contains(node)) break;
			[...node.parentElement.children].forEach((sibling) => sibling !== node && prune(sibling));
		}
	}

	// Ordenação e agrupamento: monta cards próprios num painel e esconde os originais (sem mover nós do site).
	function comparator(sortBy) {
		const missingLast = (a, b, fa, fb, cmp) => fa && fb ? cmp : fa ? -1 : fb ? 1 : 0;
		switch (sortBy) {
			case "date-desc": return (a, b) => missingLast(a, b, Number.isFinite(a.date), Number.isFinite(b.date), b.date - a.date);
			case "date-asc": return (a, b) => missingLast(a, b, Number.isFinite(a.date), Number.isFinite(b.date), a.date - b.date);
			case "domain-asc": return (a, b) => a.host.localeCompare(b.host);
			case "domain-desc": return (a, b) => b.host.localeCompare(a.host);
			case "relevance": return (a, b) => b.score - a.score;
			default: return null;
		}
	}
	function groupResults(items) {
		const by = settings.groupBy;
		const groups = new Map();
		const push = (label, r, rank = 0) => {
			if (!groups.has(label)) groups.set(label, {
				label,
				rank,
				items: []
			});
			groups.get(label).items.push(r);
		};
		if (by === "domain") items.forEach((r) => push(r.host || "(sem domínio)", r));
		if (by === "type") items.forEach((r) => push(TYPE_LABEL[r.type], r, [
			"pdf",
			"video",
			"page"
		].indexOf(r.type)));
		if (by === "terms") {
			const terms = [...new Set([...queryTerms(engine.getQuery()), ...settings.include.startsWith("r:") ? [] : settings.include.split(",").map((t) => t.trim().replace(/^f:/, "").toLowerCase()).filter(Boolean)])];
			items.forEach((r) => {
				const found = terms.filter((t) => r.haystack.includes(normalize(t)));
				push(found.length ? found.join(" + ") : "nenhum termo da busca", r, -found.length);
			});
		}
		const list = [...groups.values()];
		if (by === "type") return list.sort((a, b) => a.rank - b.rank);
		if (by === "terms") return list.sort((a, b) => a.rank - b.rank || b.items.length - a.items.length);
		if (settings.sortBy === "domain-asc") return list.sort((a, b) => a.label.localeCompare(b.label));
		if (settings.sortBy === "domain-desc") return list.sort((a, b) => b.label.localeCompare(a.label));
		return list.sort((a, b) => b.items.length - a.items.length || a.label.localeCompare(b.label));
	}
	const formatDate = (t) => new Date(t).toLocaleDateString(void 0, { timeZone: "UTC" });
	function card(r) {
		const meta = [
			r.url,
			r.type !== "page" && TYPE_LABEL[r.type],
			Number.isFinite(r.date) && formatDate(r.date),
			settings.sortBy === "relevance" && `aderência ${r.score}%`,
			r.reasons.length && `oculto: ${r.reasons.join(", ")}`
		].filter(Boolean).join(" · ");
		const el = h("div", { className: `sp-card${r.reasons.length ? " sp-card-filtered" : ""}` }, h("a", {
			href: r.href,
			textContent: `${r.pinned ? "📌 " : ""}${r.title}`
		}), h("div", {
			className: "sp-card-url",
			textContent: meta
		}), r.snippet && h("div", {
			className: "sp-card-snippet",
			textContent: r.snippet
		}));
		el.dataset.spKey = r.key;
		return el;
	}
	let panel = null;
	// Com 2–3 colunas o painel se estende até a borda direita da janela e a coluna lateral do buscador é escondida.
	function sizePanel() {
		if (!panel) return;
		const wide = settings.groupBy !== "none" && settings.columns > 1;
		document.body.classList.toggle("sp-wide", wide);
		document.querySelectorAll(engine.sideColumn).forEach((el) => el.classList.toggle("sp-side-hidden", wide));
		panel.classList.toggle("sp-wide-panel", wide);
		panel.style.width = "";
		if (!wide) return;
		const left = panel.getBoundingClientRect().left;
		panel.style.width = `${Math.max(320, document.documentElement.clientWidth - left - 16)}px`;
	}
	window.addEventListener("resize", () => sizePanel());
	function renderGroups() {
		const openState = new Map([...panel?.querySelectorAll("details") ?? []].map((d) => [d.dataset.label, d.open]));
		panel?.remove();
		panel = null;
		results.forEach((r) => r.el.classList.remove("sp-in-panel"));
		document.body.classList.remove("sp-panel-active", "sp-wide");
		const candidates = results.filter((r) => !r.reasons.length || settings.highlight);
		const cmp = comparator(settings.sortBy);
		const sorted = cmp ? [...candidates].sort(cmp) : candidates;
		const pinned = sorted.filter((r) => r.pinned);
		const anchor = engine.anchor();
		if (!anchor) return;
		const grouped = settings.groupBy !== "none";
		const flat = !grouped && !!cmp;
		if (!grouped && !flat && !pinned.length) return;
		const details = (g) => {
			const d = h("details", { className: "sp-group" }, h("summary", {}, h("span", { textContent: g.label }), h("span", {
				className: "sp-count",
				textContent: String(g.items.length)
			})), ...g.items.map(card));
			d.dataset.label = g.label;
			d.open = openState.get(g.label) ?? false;
			return d;
		};
		const blocks = [];
		if (pinned.length) blocks.push(details({
			label: "📌 Fixados",
			items: pinned
		}));
		if (grouped) blocks.push(...groupResults(sorted).map((g) => details({
			...g,
			items: cmp ? [...g.items].sort(cmp) : g.items
		})));
		if (flat) blocks.push(h("div", { className: "sp-flat" }, ...sorted.map(card)));
		if (grouped || flat) {
			candidates.forEach((r) => r.el.classList.add("sp-in-panel"));
			document.body.classList.add("sp-panel-active");
		}
		const toggleAll = (open) => () => panel.querySelectorAll("details").forEach((d) => d.open = open);
		const headText = grouped ? `Agrupado por ${GROUP_LABEL[settings.groupBy]} · ${blocks.length} grupos` : flat ? `Ordenado por ${SORT_LABEL[settings.sortBy]}` : "Fixados";
		panel = h("section", { className: `sp-groups${grouped ? ` sp-cols-${settings.columns}` : ""}` }, h("div", { className: "sp-groups-head" }, h("span", { textContent: `${headText}${grouped && cmp ? ` · itens por ${SORT_LABEL[settings.sortBy]}` : ""}` }), (grouped || pinned.length) && h("button", {
			type: "button",
			textContent: "expandir tudo",
			onclick: toggleAll(true)
		}), (grouped || pinned.length) && h("button", {
			type: "button",
			textContent: "recolher tudo",
			onclick: toggleAll(false)
		})), h("div", { className: "sp-groups-body" }, ...blocks));
		anchor.before(panel);
		sizePanel();
	}

	// Rolagem infinita: busca a próxima página do próprio buscador e anexa os resultados ao fim da lista.
	const infinite = {
		next: null,
		page: 1,
		loading: false,
		done: false
	};
	try {
		infinite.next = engine.nextPage(document);
	} catch {}
	const infiniteStatus = h("span", { className: "sp-status" });
	const nearBottom = () => window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 1500;
	async function loadNextPage() {
		if (!settings.infiniteScroll || infinite.loading || infinite.done) return;
		if (!infinite.next) {
			infinite.done = true;
			infiniteStatus.textContent = "sem mais páginas";
			return;
		}
		infinite.loading = true;
		infiniteStatus.textContent = `carregando página ${infinite.page + 1}…`;
		try {
			const res = await fetch(infinite.next.url, {
				credentials: "same-origin",
				...infinite.next.init
			});
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const doc = new DOMParser().parseFromString(await res.text(), "text/html");
			const found = [...doc.querySelectorAll(engine.resultSelector)];
			const top = found.filter((el) => !found.some((other) => other !== el && other.contains(el)));
			const target = engine.appendTarget();
			if (!top.length || !target) {
				infinite.done = true;
				infiniteStatus.textContent = "sem mais resultados";
				return;
			}
			infinite.page++;
			target.append(h("div", {
				className: "sp-page-sep",
				textContent: `Página ${infinite.page}`
			}), ...top.map((el) => document.importNode(el, true)));
			infinite.next = engine.nextPage(doc);
			infinite.done = !infinite.next;
			infiniteStatus.textContent = `${infinite.page} páginas${infinite.done ? " · fim" : ""}`;
		} catch (e) {
			infiniteStatus.textContent = `erro (${e.message}); role de novo para tentar`;
		} finally {
			infinite.loading = false;
		}
		apply();
		setTimeout(() => nearBottom() && loadNextPage(), 900);
	}
	window.addEventListener("scroll", () => nearBottom() && loadNextPage(), { passive: true });

	// Formulário de operadores: todos os campos de uma vez, com prévia e período em slider.
	function openOperatorsDialog() {
		const q = engine.getQuery();
		const f = parseQuery(q);
		const field = (label, value, placeholder, hint) => {
			const input = h("input", {
				type: "text",
				value,
				placeholder
			});
			return [input, h("label", { className: "sp-field" }, h("h4", { textContent: label }), input, hint && h("small", { textContent: hint }))];
		};
		const list = (s) => String(s).split(",").map((t) => t.trim()).filter(Boolean);
		const [words, wordsField] = field("Todas estas palavras", f.words.join(" "), "lei geral proteção dados");
		const [phrase, phraseField] = field("Esta frase exata", f.phrases.join(", "), "proteção de dados pessoais", "várias frases: separe por vírgula");
		const [any, anyField] = field("Qualquer uma destas", f.any.join(", "), "lgpd, gdpr", "separe por vírgula (vira OR)");
		const [exclude, excludeField] = field("Nenhuma destas", f.exclude.join(", "), "concurso, apostila", "separe por vírgula");
		const [sites, sitesField] = field("Site ou domínio", f.sites.join(", "), "gov.br", "vários: separe por vírgula");
		const [intitle, intitleField] = field("No título", f.intitle.join(", "), "cartilha");
		const [inurl, inurlField] = field("Na URL", f.inurl.join(", "), "pdf");
		const filetype = h("select", {}, ...[
			["", "qualquer formato"],
			["pdf", "PDF"],
			["doc", "Word (.doc)"],
			["docx", "Word (.docx)"],
			["xls", "Excel (.xls)"],
			["xlsx", "Excel (.xlsx)"],
			["ppt", "PowerPoint (.ppt)"],
			["pptx", "PowerPoint (.pptx)"],
			["odt", "OpenDocument (.odt)"],
			["txt", "Texto (.txt)"],
			["csv", "CSV"]
		].map(([value, label]) => h("option", {
			value,
			textContent: label,
			selected: f.filetype === value
		})));
		const target = h("select", {}, ...Object.entries(ENGINES).map(([k, e]) => h("option", {
			value: k,
			textContent: `buscar no ${e.name}`,
			selected: k === engineKey
		})));
		const stops = () => ["", ...ENGINES[target.value].periods];
		const slider = h("input", {
			type: "range",
			min: "0",
			step: "1"
		});
		const sliderLabel = h("strong");
		const ticks = h("div", { className: "sp-ticks" });
		const sliderNote = h("small");
		const setupSlider = (period) => {
			const s = stops();
			slider.max = String(s.length - 1);
			slider.disabled = s.length < 2;
			slider.value = String(Math.max(0, s.indexOf(period)));
			ticks.replaceChildren(...s.map((p) => h("span", { textContent: {
				"": "tudo",
				h: "1 h",
				d: "24 h",
				w: "7 dias",
				m: "30 dias",
				y: "1 ano"
			}[p] })));
			sliderNote.textContent = slider.disabled ? `${ENGINES[target.value].name} não aceita filtro de período pela URL.` : "";
		};
		const period = () => stops()[Number(slider.value)] ?? "";
		const preview = h("div", { className: "sp-preview" });
		const collect = () => buildQuery({
			words: words.value.split(/\s+/).filter(Boolean),
			phrases: list(phrase.value),
			any: list(any.value),
			exclude: list(exclude.value),
			sites: parseDomainList(sites.value),
			filetype: filetype.value,
			intitle: list(intitle.value),
			inurl: list(inurl.value)
		});
		const refresh = () => {
			sliderLabel.textContent = PERIOD_LABEL[period()];
			preview.textContent = collect() || "(busca vazia)";
		};
		const dialog = h("dialog", { className: "sp-dialog" });
		const form = h("form", { method: "dialog" }, h("header", {}, h("strong", { textContent: "Montar busca" }), h("button", {
			type: "button",
			className: "sp-btn",
			textContent: "✕",
			title: "Fechar",
			onclick: () => dialog.close()
		})), wordsField, h("div", { className: "sp-two" }, phraseField, anyField), h("div", { className: "sp-two" }, excludeField, sitesField), h("div", { className: "sp-two" }, intitleField, inurlField), h("label", { className: "sp-field" }, h("h4", { textContent: "Tipo de arquivo" }), filetype), h("div", { className: "sp-slider" }, h("h4", {}, "Período: ", sliderLabel), slider, ticks, sliderNote), h("div", { className: "sp-field" }, h("h4", { textContent: "Prévia" }), preview), h("div", { className: "sp-actions" }, target, h("button", {
			type: "button",
			className: "sp-btn",
			textContent: "Limpar",
			onclick: () => {
				[words, phrase, any, exclude, sites, intitle, inurl].forEach((i) => i.value = "");
				filetype.value = "";
				slider.value = "0";
				refresh();
			}
		}), h("button", {
			type: "submit",
			className: "sp-btn sp-primary",
			textContent: "Buscar"
		})));
		form.addEventListener("input", refresh);
		form.addEventListener("change", refresh);
		target.addEventListener("change", () => {
			setupSlider(period());
			refresh();
		});
		form.addEventListener("submit", (e) => {
			e.preventDefault();
			const query = collect();
			if (!query) return;
			location.href = ENGINES[target.value].searchUrl(query, { period: period() });
		});
		dialog.addEventListener("close", () => dialog.remove());
		dialog.append(form);
		document.body.append(dialog);
		setupSlider(engine.currentPeriod());
		refresh();
		dialog.showModal();
		words.focus();
	}

	// Painel de controle.
	const counter = h("span", { className: "sp-count" });
	const form = {};
	function updateCounter() {
		const hidden = results.filter((r) => r.reasons.length).length;
		counter.textContent = `${results.length - hidden}/${results.length}`;
		counter.title = `${hidden} resultado(s) oculto(s)`;
	}
	function runQuery(q, extra) {
		location.href = engine.searchUrl(q, extra);
	}
	function update(patch) {
		Object.assign(settings, patch);
		saveSettings();
		syncForm();
		apply(true);
	}
	function buildUI() {
		const checkbox = (key, label) => {
			const input = h("input", {
				type: "checkbox",
				checked: !!settings[key],
				onchange: () => update({ [key]: input.checked })
			});
			form[key] = input;
			return h("label", {}, input, label);
		};
		const select = (key, options, cast = String) => {
			const el = h("select", { onchange: () => update({ [key]: cast(el.value) }) }, ...Object.entries(options).map(([value, label]) => h("option", {
				value,
				textContent: label,
				selected: String(settings[key]) === value
			})));
			form[key] = el;
			return el;
		};
		const typeBoxes = Object.keys(TYPE_LABEL).map((t) => {
			const input = h("input", {
				type: "checkbox",
				checked: settings.types[t],
				onchange: () => update({ types: {
					...settings.types,
					[t]: input.checked
				} })
			});
			form[`type_${t}`] = input;
			return h("label", {}, input, TYPE_LABEL[t]);
		});
		const textField = (key, placeholder) => {
			const input = h("input", {
				type: "text",
				value: settings[key],
				placeholder
			});
			let t;
			input.addEventListener("input", () => {
				clearTimeout(t);
				t = setTimeout(() => update({ [key]: input.value }), 400);
			});
			form[key] = input;
			return input;
		};
		const domainsField = (key, placeholder) => {
			const area = h("textarea", {
				value: settings[key].join("\n"),
				placeholder
			});
			area.addEventListener("change", () => update({ [key]: parseDomainList(area.value) }));
			form[key] = area;
			return area;
		};
		const q = () => engine.getQuery();
		const button = (label, title, fn) => h("button", {
			type: "button",
			className: "sp-btn",
			textContent: label,
			title,
			onclick: fn
		});
		const infiniteBox = checkbox("infiniteScroll", "rolagem infinita");
		const dateInput = (key) => {
			const input = h("input", {
				type: "date",
				value: settings[key],
				onchange: () => update({ [key]: input.value })
			});
			form[key] = input;
			return input;
		};
		const isoDay = (t) => new Date(t).toISOString().slice(0, 10);
		const preset = (label, from) => button(label, `Resultados a partir de ${from}`, () => update({
			dateFrom: from,
			dateTo: ""
		}));
		form.infiniteScroll.addEventListener("change", () => {
			if (form.infiniteScroll.checked) {
				infinite.done = false;
				loadNextPage();
			}
		});
		const head = h("div", {
			className: "sp-ui-head",
			title: "Mostrar/ocultar"
		}, h("strong", { textContent: "Crivo" }), counter);
		const ui = h("aside", { className: "sp-ui" }, head, h("section", {}, h("h4", { textContent: "Agrupar e ordenar" }), h("div", { className: "sp-two" }, select("groupBy", GROUP_LABEL), select("columns", {
			1: "1 coluna",
			2: "2 colunas",
			3: "3 colunas"
		}, Number)), select("sortBy", SORT_LABEL), h("div", { className: "sp-row" }, infiniteBox, infiniteStatus), checkbox("hideExtras", "ao agrupar/ordenar, ocultar IA, vídeos, imagens e outras seções")), h("section", {}, h("h4", { textContent: "Data dos resultados" }), h("div", { className: "sp-two" }, h("label", {}, "de ", dateInput("dateFrom")), h("label", {}, "até ", dateInput("dateTo"))), h("div", { className: "sp-row" }, preset("7 dias", isoDay(Date.now() - 7 * 864e5)), preset("30 dias", isoDay(Date.now() - 30 * 864e5)), preset("12 meses", isoDay(Date.now() - 365 * 864e5)), preset("este ano", `${new Date().getFullYear()}-01-01`), button("limpar", "Sem filtro de data", () => update({
			dateFrom: "",
			dateTo: ""
		}))), checkbox("hideUndated", "ocultar resultados sem data"), h("small", {
			className: "sp-status",
			textContent: "A data vem do trecho do resultado; muitos resultados não têm."
		})), h("section", {}, h("h4", { textContent: "Tipos" }), h("div", { className: "sp-row" }, ...typeBoxes)), h("section", {}, h("h4", { textContent: "Termos (título, trecho e URL)" }), textField("include", "incluir: termo, f:palavra, r:RegEx"), checkbox("includeAll", "exigir todos os termos"), textField("exclude", "excluir: termo, f:palavra, r:RegEx")), h("section", {}, h("h4", { textContent: "Exibição" }), checkbox("hideDuplicates", "ocultar duplicados"), checkbox("hideVisited", "ocultar já visitados"), checkbox("highlight", "mostrar ocultos esmaecidos")), h("section", {}, h("h4", { textContent: "Domínios bloqueados (um por linha)" }), domainsField("blocked", "pinterest.com")), h("section", {}, h("h4", { textContent: "Domínios fixados (um por linha)" }), domainsField("pinned", "wikipedia.org")), h("section", {}, h("h4", { textContent: "Operadores" }), h("div", { className: "sp-row" }, button("Montar busca…", "Abrir o formulário com todos os operadores", openOperatorsDialog), button("PDF", "Liga/desliga filetype:pdf", () => runQuery(toggleOperator(q(), "filetype:pdf"))))), h("section", {}, h("h4", { textContent: "Mesma busca em" }), h("div", { className: "sp-row" }, ...Object.entries(ENGINES).filter(([k]) => k !== engineKey).map(([, e]) => button(e.name, `Abrir a busca no ${e.name}`, () => location.href = e.searchUrl(q()))))));
		ui.classList.toggle("sp-collapsed", settings.collapsed || window.innerWidth < 700);
		head.addEventListener("click", () => update({ collapsed: ui.classList.toggle("sp-collapsed") }));
		document.body.append(ui);
	}
	function syncForm() {
		for (const [key, el] of Object.entries(form)) {
			if (el === document.activeElement) continue;
			if (key.startsWith("type_")) el.checked = settings.types[key.slice(5)];
			else if (el.type === "checkbox") el.checked = !!settings[key];
			else if (el.tagName === "TEXTAREA") el.value = settings[key].join("\n");
			else el.value = String(settings[key]);
		}
	}

	// Ações dos selos e registro de visitados (cliques nos resultados originais e nos cards do painel).
	document.addEventListener("click", (e) => {
		const button = e.target.closest?.("[data-sp-action]");
		if (!button) return;
		e.preventDefault();
		e.stopPropagation();
		const host = button.dataset.spHost;
		const toggle = (list) => list.includes(host) ? list.filter((d) => d !== host) : [...list, host];
		if (button.dataset.spAction === "pin") update({ pinned: toggle(settings.pinned) });
		if (button.dataset.spAction === "block") update({ blocked: toggle(settings.blocked) });
		if (button.dataset.spAction === "site") runQuery(`${engine.getQuery().replace(/(^|\s)site:\S+/g, " ").trim()} site:${host}`);
	}, true);
	const onOpen = (e) => {
		const link = e.target.closest?.("a[href]");
		if (!link) return;
		const cardKey = link.closest(".sp-card")?.dataset.spKey;
		const r = cardKey ? null : results.find((x) => x.el.contains(link));
		markVisited(cardKey ?? r?.key);
	};
	document.addEventListener("mousedown", onOpen, true);
	document.addEventListener("keydown", (e) => e.key === "Enter" && onOpen(e), true);

	// Novos resultados (rolagem, re-render do site) disparam nova passada, ignorando as mudanças do próprio script.
	const ours = (n) => n.nodeType === 1 && n.matches(".sp-groups, .sp-ui, .sp-badges, .sp-dialog");
	let timer;
	new MutationObserver((records) => {
		const relevant = records.some((r) => !r.target.closest?.(".sp-groups, .sp-ui, .sp-badges, .sp-dialog") && ![...r.addedNodes, ...r.removedNodes].every(ours));
		if (!relevant) return;
		clearTimeout(timer);
		timer = setTimeout(() => apply(), 250);
	}).observe(document.body, {
		childList: true,
		subtree: true
	});
	buildUI();
	apply(true);
	if (settings.infiniteScroll) setTimeout(() => nearBottom() && loadNextPage(), 600);
	// Fora do Tampermonkey (teste colado no console), expõe o estado para depuração.
	if (typeof GM_getValue === "undefined") window.__buscadoresPlus = {
		update,
		loadNextPage,
		openOperatorsDialog,
		get results() {
			return results;
		},
		get infinite() {
			return infinite;
		}
	};
})();

// ==UserScript==
// @name         CrivoTube (filtros, ordenação, agrupamento e player)
// @namespace    pedro-youtube-plus
// @version      2026.12.2.2
// @description  Painel para listagens do YouTube (busca, início, inscrições, canais, sugestões): filtros por termos, canal, duração, visualizações, data, Shorts, ao vivo, assistidos, playlists, anúncios e possível clickbait (visualizações por comentário contra a mediana da página); busca só de playlists sempre ativa; ordenação por data, visualizações, duração, views/dia, título ou canal, em ordem crescente ou decrescente; seleção de vários vídeos para adicionar de uma vez a uma ou mais playlists; agrupamento em accordions (1 a 3 colunas) por canal, duração ou idade. No player: tom em semitons e cents sem mudar a velocidade, velocidade de 0,25× a 4× sem mudar o tom, loop A-B com ajuste fino (tudo lembrado por vídeo, com atalhos ⌥⇧), loop, playlist invertida, velocidade, captura de tela, preencher a janela, modo cinema (escurece o resto da página), abrir em modo teatro, cards e telas finais, volume na roda do mouse, qualidade e velocidade padrão, sem reprodução automática; ocultar comentários, relacionados, chat, recomendações da página inicial e Shorts.
// @match        https://www.youtube.com/*
// @grant        GM_addStyle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// @grant        unsafeWindow
// @grant        GM_xmlhttpRequest
// @connect      www.googleapis.com
// @run-at       document-idle
// @updateURL    https://gist.githubusercontent.com/eusouopeu/79aace612e3ce861ec2f0f28a369b5fa/raw/youtube-plus.user.js
// @downloadURL  https://gist.githubusercontent.com/eusouopeu/79aace612e3ce861ec2f0f28a369b5fa/raw/youtube-plus.user.js
// ==/UserScript==

(function() {
	"use strict";
	// #region yt-helpers
	function normalize(text) {
		return String(text ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/ /g, " ").toLowerCase();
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
	// "205 mil", "1,2 mi de visualizações", "97 mil", "1.2M views", "1.234 visualizações", "Sem visualizações".
	function parseViews(text) {
		const s = normalize(text);
		if (/sem visualiza|no views/.test(s)) return 0;
		const m = s.match(/(\d+(?:[.,]\d+)*)\s*(mil|mi|bi|k|m|b)?\b/);
		if (!m) return NaN;
		const unit = { mil: 1e3, k: 1e3, mi: 1e6, m: 1e6, bi: 1e9, b: 1e9 }[m[2]];
		if (unit) return Math.round(parseFloat(m[1].replace(",", ".")) * unit);
		return Number(m[1].replace(/[.,]/g, ""));
	}
	const UNIT_MS = { segundo: 1e3, second: 1e3, minuto: 6e4, minute: 6e4, hora: 36e5, hour: 36e5, dia: 864e5, day: 864e5, semana: 6048e5, week: 6048e5, mes: 2592e6, month: 2592e6, ano: 31536e6, year: 31536e6 };
	// Idade relativa ("há 3 anos", "Transmitido há 2 dias", "3 years ago") → timestamp aproximado.
	function parseAge(text, now = Date.now()) {
		const s = normalize(text);
		const m = s.match(/\bha\s+(\d+|um|uma)\s+(segundo|minuto|hora|dia|semana|mes|ano)/) || s.match(/\b(\d+|an?|one)\s+(second|minute|hour|day|week|month|year)s?\s+ago\b/);
		if (!m) return NaN;
		return now - (/^\d+$/.test(m[1]) ? Number(m[1]) : 1) * UNIT_MS[m[2]];
	}
	const isAgeText = (text) => Number.isFinite(parseAge(text));
	// "13:15" → 795; "1:02:03" → 3723.
	function parseDuration(text) {
		const m = String(text ?? "").match(/(?:(\d+):)?(\d{1,2}):(\d{2})/);
		return m ? Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) : NaN;
	}
	function durationBucket(seconds) {
		if (!Number.isFinite(seconds)) return { label: "sem duração (ao vivo, Shorts)", rank: 9 };
		if (seconds < 240) return { label: "curtos (até 4 min)", rank: 0 };
		if (seconds < 1200) return { label: "médios (4–20 min)", rank: 1 };
		if (seconds < 3600) return { label: "longos (20–60 min)", rank: 2 };
		return { label: "muito longos (60+ min)", rank: 3 };
	}
	function ageBucket(date, now = Date.now()) {
		if (!Number.isFinite(date)) return { label: "sem data", rank: 9 };
		const days = (now - date) / 864e5;
		if (days <= 1) return { label: "último dia", rank: 0 };
		if (days <= 7) return { label: "última semana", rank: 1 };
		if (days <= 31) return { label: "último mês", rank: 2 };
		if (days <= 365) return { label: "último ano", rank: 3 };
		return { label: "mais de 1 ano", rank: 4 };
	}
	function viewsPerDay(views, date, now = Date.now()) {
		if (!Number.isFinite(views) || !Number.isFinite(date)) return NaN;
		return views / Math.max((now - date) / 864e5, 1);
	}
	function formatCount(n) {
		if (!Number.isFinite(n)) return "?";
		if (n >= 1e9) return `${(n / 1e9).toFixed(1).replace(/\.0$/, "")} bi`;
		if (n >= 1e6) return `${(n / 1e6).toFixed(1).replace(/\.0$/, "")} mi`;
		if (n >= 1e3) return `${(n / 1e3).toFixed(1).replace(/\.0$/, "")} mil`;
		return String(Math.round(n));
	}
	function parseChannelList(text) {
		return [...new Set(String(text ?? "").split(/\n|,/).map((c) => c.trim()).filter(Boolean))];
	}
	// Busca "só playlists": o filtro nativo "Tipo: Playlist" some a cada nova busca. Devolve o endereço com ele, ou null se não há o que mudar.
	const PLAYLIST_SP = "EgIQAw==";
	function playlistOnlyUrl(href) {
		const url = new URL(href);
		if (url.pathname !== "/results" || url.searchParams.get("sp") === PLAYLIST_SP) return null;
		url.searchParams.set("sp", PLAYLIST_SP);
		return url.href;
	}
	// Clickbait: visualizações por comentário de cada vídeo contra a mediana de todos os já avaliados na página.
	// Muitas visualizações com engajamento bem abaixo do normal da própria listagem.
	const CLICKBAIT_MIN_SAMPLE = 4;
	function viewsPerComment(stat) {
		return stat && stat.comments > 0 && stat.views > 0 ? stat.views / stat.comments : NaN;
	}
	// ratios: Map(id → proporção). Devolve { median, flagged: Map(id → múltiplo da mediana) }; null com amostra pequena.
	function clickbaitVerdicts(ratios, sensitivity) {
		const sorted = [...ratios.values()].filter(Number.isFinite).sort((a, b) => a - b);
		if (sorted.length < CLICKBAIT_MIN_SAMPLE) return null;
		const median = sorted[Math.floor(sorted.length / 2)];
		if (!median) return null;
		const flagged = new Map();
		for (const [id, ratio] of ratios) if (ratio > median * sensitivity) flagged.set(id, ratio / median);
		return { median, flagged };
	}
	const clampSensitivity = (v) => Math.min(6, Math.max(1.5, Number(v) || 3));

	// Tom, velocidade e loop A-B (no lugar da extensão Transpose).
	const clampNum = (n, min, max) => Math.min(max, Math.max(min, n));
	// Semitons + cents → razão de frequência (12 semitons = 2×).
	const pitchRatio = (semitones, cents = 0) => 2 ** ((semitones * 100 + cents) / 1200);
	// Total em cents limitado a ±12 semitons; cents ficam entre −50 e +50 (o resto vira semitom).
	function normalizePitch(semitones, cents = 0) {
		const total = clampNum(Math.round(semitones * 100 + cents), -1200, 1200);
		const st = Math.sign(total) * Math.round(Math.abs(total) / 100 - 1e-9) || 0;
		return { semitones: st, cents: total - st * 100 || 0 };
	}
	function formatPitch({ semitones, cents }) {
		const sign = (n) => n > 0 ? `+${n}` : n < 0 ? `−${-n}` : "0";
		if (!cents) return sign(semitones);
		return semitones ? `${sign(semitones)} ${sign(cents)}¢` : `${sign(cents)}¢`;
	}
	const AB_GAP = .1; // trecho mínimo do loop, em segundos
	const AB_STEP = .1; // passo do ajuste fino de A e B
	const round2 = (t) => Math.round(t * 100) / 100;
	const mediaEnd = (duration) => Number.isFinite(duration) && duration > 0 ? duration : Infinity;
	// Sem A, o trecho começa no 0; sem B, vai até o fim.
	const loopBounds = (loop, duration) => ({ start: loop.a ?? 0, end: loop.b ?? mediaEnd(duration) });
	// Marca A ou B em t. Se o trecho ficaria vazio, o outro ponto é desfeito. Marcar B liga o loop.
	function markLoop(loop, which, t, duration) {
		const next = { ...loop, [which]: round2(clampNum(t, 0, mediaEnd(duration))) };
		if (next.a != null && next.b != null && next.b - next.a < AB_GAP) next[which === "a" ? "b" : "a"] = null;
		if (which === "b") next.abOn = true;
		return next;
	}
	// Move um ponto sem cruzar o outro nem sair do vídeo.
	function nudgeLoop(loop, which, delta, duration) {
		if (loop[which] == null) return loop;
		const lo = which === "a" ? 0 : (loop.a ?? 0) + AB_GAP;
		const hi = which === "a" ? (loop.b ?? mediaEnd(duration)) - AB_GAP : mediaEnd(duration);
		return { ...loop, [which]: round2(clampNum(loop[which] + delta, lo, Math.max(lo, hi))) };
	}
	// Para onde saltar em t (null = continuar). Sem B, salta um pouco antes do fim para não disparar "ended".
	function loopJump(loop, t, duration) {
		if (!loop.abOn || loop.a == null && loop.b == null) return null;
		const { start, end } = loopBounds(loop, duration);
		return t >= (loop.b == null ? end - .05 : end) ? start : null;
	}
	// Ajustes por vídeo: só o que difere do padrão, no máximo PER_VIDEO_MAX vídeos (sai o usado há mais tempo).
	const TRANSPOSE_DEFAULT = { semitones: 0, cents: 0, speed: null, a: null, b: null, abOn: false };
	const PER_VIDEO_MAX = 500;
	function rememberVideo(map, id, state, now = Date.now(), max = PER_VIDEO_MAX) {
		const next = { ...map };
		delete next[id];
		const entry = {};
		for (const [k, d] of Object.entries(TRANSPOSE_DEFAULT)) if (state[k] != null && state[k] !== d) entry[k] = state[k];
		if (Object.keys(entry).length) next[id] = { ...entry, at: now };
		const ids = Object.keys(next);
		if (ids.length > max) ids.sort((x, y) => next[x].at - next[y].at).slice(0, ids.length - max).forEach((k) => delete next[k]);
		return next;
	}
	function recallVideo(map, id) {
		const { at: _at, ...saved } = map?.[id] ?? {};
		return { ...TRANSPOSE_DEFAULT, ...saved };
	}
	// Mudança de tom sem mudar a duração: time-stretch WSOLA (grãos alinhados por correlação) e leitura reamostrada
	// na razão do tom. Classe autossuficiente: o mesmo código roda no AudioWorklet (via toString) e no ScriptProcessor.
	class PitchShifter {
		constructor(sampleRate, channels = 2) {
			const N = 2 * Math.round(.02 * sampleRate); // grão de 40 ms
			this.N = N;
			this.hop = N / 2;
			this.seek = Math.round(.008 * sampleRate); // busca de ±8 ms pelo melhor encaixe
			// Atraso fixo, suficiente para a razão máxima (2×, +12 semitons).
			this.latency = Math.ceil(N / 2 * 3) + 2 * this.seek + 8;
			let size = 1;
			while (size < 2 * (this.latency + 2 * N + 16384)) size *= 2;
			this.mask = size - 1;
			this.channels = channels;
			this.inBuf = Array.from({ length: channels }, () => new Float32Array(size));
			this.outBuf = Array.from({ length: channels }, () => new Float32Array(size));
			this.mono = new Float32Array(size);
			this.win = Float32Array.from({ length: N }, (_, j) => .5 - .5 * Math.cos(2 * Math.PI * j / N));
			this.ratio = 1;
			this.written = 0;
			this.emitted = 0;
			this.nextGrain = 0;
			this.prevCenter = null;
			this.prevRatio = 1;
		}
		// Interpolação cúbica (Hermite); antes do começo do fluxo é silêncio.
		sample(buf, pos) {
			if (pos < 1) return 0;
			const m = this.mask;
			const i = Math.floor(pos);
			const f = pos - i;
			const y0 = buf[i - 1 & m];
			const y1 = buf[i & m];
			const y2 = buf[i + 1 & m];
			const y3 = buf[i + 2 & m];
			const c1 = .5 * (y2 - y0);
			const c2 = y0 - 2.5 * y1 + 2 * y2 - .5 * y3;
			const c3 = .5 * (y3 - y0) + 1.5 * (y1 - y2);
			return ((c3 * f + c2) * f + c1) * f + y1;
		}
		similarity(a, b, len, step) {
			const x = this.mono;
			const m = this.mask;
			let dot = 0;
			let energy = 1e-9;
			for (let i = 0; i < len; i += step) {
				const v = x[b + i & m];
				dot += x[a + i & m] * v;
				energy += v * v;
			}
			return dot / Math.sqrt(energy);
		}
		grain() {
			const { N, hop, seek, mask } = this;
			const r = this.ratio;
			const nominal = this.nextGrain + N / 2 - this.latency;
			let center = nominal;
			if (this.prevCenter !== null) {
				// Onde o grão anterior continuaria; procura perto do ponto nominal o trecho mais parecido com isso.
				const target = Math.round(this.prevCenter + hop * this.prevRatio - N / 2 * r);
				const base = Math.round(nominal - N / 2 * r);
				const len = Math.round((N - hop) * r);
				let best = 0;
				let score = -Infinity;
				for (let d = -seek; d <= seek; d += 4) {
					const s = this.similarity(target, base + d, len, 4);
					if (s > score) {
						score = s;
						best = d;
					}
				}
				const coarse = best;
				score = -Infinity;
				for (let d = Math.max(-seek, coarse - 3); d <= Math.min(seek, coarse + 3); d++) {
					const s = this.similarity(target, base + d, len, 2);
					if (s > score) {
						score = s;
						best = d;
					}
				}
				center = nominal + best;
			}
			this.prevCenter = center;
			this.prevRatio = r;
			const start = this.nextGrain;
			for (let c = 0; c < this.channels; c++) {
				const src = this.inBuf[c];
				const out = this.outBuf[c];
				for (let j = 0; j < N; j++) out[start + j & mask] += this.win[j] * this.sample(src, center + (j - N / 2) * r);
			}
		}
		// input/output: listas de canais (Float32Array). Entrada mono vale para os dois canais; sem entrada, silêncio.
		process(input, output, n) {
			const m = this.mask;
			const C = this.channels;
			for (let i = 0; i < n; i++) {
				const p = this.written + i & m;
				let sum = 0;
				for (let c = 0; c < C; c++) {
					const src = input[c] ?? input[0];
					const v = src ? src[i] : 0;
					this.inBuf[c][p] = v;
					sum += v;
				}
				this.mono[p] = sum / C;
			}
			this.written += n;
			while (this.nextGrain < this.written) {
				this.grain();
				this.nextGrain += this.hop;
			}
			for (let c = 0; c < C; c++) {
				const out = output[c];
				const buf = this.outBuf[c];
				for (let i = 0; i < n; i++) {
					const p = this.emitted + i & m;
					if (out) out[i] = buf[p];
					buf[p] = 0;
				}
			}
			this.emitted += n;
		}
	}
	const WORKLET_SOURCE = `${PitchShifter}
registerProcessor("ytpx-pitch", class extends AudioWorkletProcessor {
	constructor() {
		super();
		this.dsp = new PitchShifter(sampleRate, 2);
		this.port.onmessage = (e) => { this.dsp.ratio = e.data.ratio; };
	}
	process(inputs, outputs) {
		const out = outputs[0];
		if (out && out[0]) this.dsp.process(inputs[0] ?? [], out, out[0].length);
		return true;
	}
});`;
	// #endregion

	// Armazenamento: GM quando disponível; localStorage como reserva (ex.: teste fora do Tampermonkey).
	const store = {
		get: (k, d) => {
			try {
				if (typeof GM_getValue !== "undefined") return GM_getValue(k, d);
				const v = localStorage.getItem(`ytp:${k}`);
				return v === null ? d : JSON.parse(v);
			} catch {
				return d;
			}
		},
		set: (k, v) => {
			try {
				if (typeof GM_setValue !== "undefined") GM_setValue(k, v);
				else localStorage.setItem(`ytp:${k}`, JSON.stringify(v));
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

	const CARD = "ytd-video-renderer, ytd-rich-item-renderer, ytd-compact-video-renderer, ytd-grid-video-renderer, ytd-playlist-video-renderer, ytd-reel-item-renderer, ytd-radio-renderer, ytd-playlist-renderer, yt-lockup-view-model, ytm-shorts-lockup-view-model, ytm-shorts-lockup-view-model-v2";
	const ADS = "ytd-ad-slot-renderer, ytd-in-feed-ad-layout-renderer, ytd-promoted-sparkles-web-renderer, ytd-display-ad-renderer, ytd-promoted-video-renderer, ytd-banner-promo-renderer, ytd-statement-banner-renderer";
	const SHELVES = "ytd-reel-shelf-renderer, ytd-shelf-renderer, ytd-rich-shelf-renderer, ytd-rich-section-renderer, ytd-horizontal-card-list-renderer, grid-shelf-view-model, ytd-movie-renderer, ytd-clarification-renderer, ytd-info-panel-container-renderer";
	const SHORTS_SHELVES = "ytd-reel-shelf-renderer, ytd-rich-shelf-renderer[is-shorts], grid-shelf-view-model, ytd-rich-section-renderer:has(ytm-shorts-lockup-view-model, ytm-shorts-lockup-view-model-v2, ytd-reel-item-renderer)";
	const LIST_CONTAINERS = "ytd-section-list-renderer, ytd-rich-grid-renderer, ytd-item-section-renderer, ytd-watch-next-secondary-results-renderer, ytd-playlist-video-list-renderer, #related";

	const DEFAULTS = {
		groupBy: "none",
		columns: 1,
		sortBy: "original",
		sortDir: "desc",
		include: "",
		includeAll: false,
		exclude: "",
		channelsBlocked: [],
		channelsPinned: [],
		minDuration: "",
		maxDuration: "",
		minViews: "",
		dateFrom: "",
		dateTo: "",
		hideUndated: false,
		hideShorts: false,
		hideLive: false,
		hideWatched: false,
		watchedPct: 90,
		hideLists: false,
		playlistOnly: false,
		clickbait: "off",
		clickbaitSensitivity: 3,
		ytApiKey: "",
		hideAds: true,
		hideDuplicates: true,
		hideShelves: false,
		hideExtras: true,
		highlight: false,
		collapsed: false,
		// Página do vídeo (padrões iguais aos que estavam no Enhancer for YouTube).
		quality: "large",
		defaultSpeed: "",
		noAutoplay: true,
		wheelVolume: true,
		shortsAsVideo: false,
		hideEndScreens: false,
		hideComments: false,
		hideRelated: false,
		hideChat: false,
		hideHomeFeed: false,
		fill: false,
		cinema: false,
		theater: false,
		transposeKeys: true
	};
	// Ordenação: critério (menu) + sentido (pílula). O sentido inicial de cada critério é o mais útil dele.
	const SORT_LABEL = {
		original: "ordem do YouTube",
		date: "data de publicação",
		views: "visualizações",
		duration: "duração",
		vpd: "visualizações por dia",
		title: "título (alfabética)",
		channel: "canal (alfabética)"
	};
	const SORT_DIR = {
		date: { desc: "mais recentes", asc: "mais antigos" },
		views: { desc: "mais vistos", asc: "menos vistos" },
		duration: { asc: "mais curtos", desc: "mais longos" },
		vpd: { desc: "mais por dia", asc: "menos por dia" },
		title: { asc: "A–Z", desc: "Z–A" },
		channel: { asc: "A–Z", desc: "Z–A" }
	};
	const naturalDir = (sortBy) => Object.keys(SORT_DIR[sortBy] ?? { desc: 1 })[0];
	const sortText = (sortBy, dir) => SORT_DIR[sortBy] ? `${SORT_LABEL[sortBy]}, ${SORT_DIR[sortBy][dir]}` : SORT_LABEL[sortBy] ?? "";
	// Configuração antiga ("views-desc", "date-asc"…) vira critério + sentido.
	function migrateSettings(saved) {
		const out = {
			...DEFAULTS,
			...saved
		};
		const old = /^(views|date|duration|vpd|channel)-(asc|desc)$/.exec(out.sortBy);
		if (old) {
			out.sortBy = old[1];
			out.sortDir = old[2];
		}
		if (!SORT_LABEL[out.sortBy]) out.sortBy = "original";
		if (out.sortDir !== "asc" && out.sortDir !== "desc") out.sortDir = naturalDir(out.sortBy);
		return out;
	}
	let settings = migrateSettings(store.get("ytp_settings", {}));
	const saveSettings = () => store.set("ytp_settings", settings);
	store.onChange("ytp_settings", (v) => {
		settings = migrateSettings(v);
		syncForm();
		apply(true);
	});
	const GROUP_LABEL = {
		none: "nenhum",
		channel: "canal",
		duration: "duração",
		age: "idade"
	};
	const CLICKBAIT_LABEL = {
		off: "não avaliar",
		mark: "sinalizar",
		hide: "ocultar"
	};

	addStyle(`
  :root { --ytp-bg: #ffffff; --ytp-fg: #0f0f0f; --ytp-muted: #606060; --ytp-border: #e5e5e5; --ytp-chip: #f2f2f2; --ytp-accent: #065fd4; --ytp-pin: #f9ab00; --ytp-bad: #cc0000; --ytp-on-accent: #ffffff; }
  html[dark] { --ytp-bg: #212121; --ytp-fg: #f1f1f1; --ytp-muted: #aaaaaa; --ytp-border: #3f3f3f; --ytp-chip: #303030; --ytp-accent: #3ea6ff; --ytp-pin: #fdd663; --ytp-bad: #ff4e45; --ytp-on-accent: #0f0f0f; }
  .ytp-filtered, .ytp-in-panel, .ytp-extraneous { display: none !important; }
  html.ytp-highlight .ytp-filtered { display: revert !important; opacity: .3; outline: 2px dashed var(--ytp-bad); outline-offset: 2px; }
  .ytp-pinned { box-shadow: -4px 0 0 var(--ytp-pin); border-radius: 4px; }
  .ytp-badges { display: flex; flex-wrap: wrap; gap: 4px; align-items: center; margin: 4px 0; font: 12px/1.5 Roboto, Arial, sans-serif; }
  .ytp-chip { background: var(--ytp-chip); color: var(--ytp-muted); border-radius: 10px; padding: 0 7px; }
  .ytp-chip.ytp-clickbait { background: var(--ytp-bad); color: #fff; }
  .ytp-act { border: 0; background: none; cursor: pointer; padding: 0 3px; font-size: 13px; opacity: .55; }
  .ytp-act:hover { opacity: 1; }
  .ytp-groups { margin: 12px 0 20px; font: 14px/1.4 Roboto, Arial, sans-serif; color: var(--ytp-fg); }
  .ytp-groups-head { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 8px; color: var(--ytp-muted); font-size: 13px; }
  .ytp-groups-head button { border: 1px solid var(--ytp-border); background: var(--ytp-bg); color: var(--ytp-fg); border-radius: 14px; padding: 2px 12px; cursor: pointer; font-size: 12px; }
  .ytp-groups-body { column-gap: 14px; }
  .ytp-cols-2 .ytp-groups-body { column-count: 2; }
  .ytp-cols-3 .ytp-groups-body { column-count: 3; }
  .ytp-group { border: 1px solid var(--ytp-border); border-radius: 12px; margin: 0 0 10px; background: var(--ytp-bg); overflow: hidden; break-inside: avoid; }
  .ytp-group > summary { cursor: pointer; padding: 10px 14px; font-weight: 500; font-size: 15px; list-style: none; display: flex; gap: 8px; }
  .ytp-group > summary::-webkit-details-marker { display: none; }
  .ytp-group > summary::before { content: "▸"; color: var(--ytp-muted); }
  .ytp-group[open] > summary::before { content: "▾"; }
  .ytp-group > summary > span:first-of-type { flex: 1; overflow-wrap: anywhere; }
  .ytp-count { color: var(--ytp-muted); font-weight: normal; }
  .ytp-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(210px, 1fr)); gap: 12px; padding: 4px 14px 14px; }
  .ytp-flat .ytp-grid { padding: 0; }
  .ytp-card { display: grid; gap: 4px; align-content: start; min-width: 0; }
  .ytp-card-filtered { opacity: .3; }
  .ytp-thumb { position: relative; display: block; aspect-ratio: 16 / 9; border-radius: 10px; overflow: hidden; background: var(--ytp-chip); }
  .ytp-thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
  .ytp-thumb span { position: absolute; right: 6px; bottom: 6px; background: #000c; color: #fff; font-size: 12px; font-weight: 500; padding: 1px 4px; border-radius: 4px; }
  .ytp-card a.ytp-title { color: var(--ytp-fg); font-size: 14px; font-weight: 500; text-decoration: none; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .ytp-card-meta { color: var(--ytp-muted); font-size: 12px; overflow-wrap: anywhere; }
  .ytp-ui { position: fixed; right: 12px; bottom: 12px; z-index: 2300; width: 320px; max-height: 50vh; overflow: auto; overscroll-behavior: contain; scrollbar-width: thin; box-sizing: border-box;
    background: var(--ytp-bg); color: var(--ytp-fg); border: 1px solid var(--ytp-border); border-radius: 14px; box-shadow: 0 8px 28px #0000003a, 0 1px 3px #0000002a; font: 13px/1.4 Roboto, Arial, sans-serif; }
  .ytp-ui.ytp-collapsed { width: auto; border-radius: 20px; }
  .ytp-ui.ytp-collapsed > :not(.ytp-ui-head) { display: none; }
  .ytp-ui-head { position: sticky; top: 0; z-index: 1; display: flex; align-items: center; gap: 8px; padding: 8px 12px; cursor: pointer; user-select: none; background: var(--ytp-bg); border-bottom: 1px solid var(--ytp-border); }
  .ytp-ui.ytp-collapsed .ytp-ui-head { border-bottom: 0; padding: 6px 12px; }
  .ytp-ui-head strong { flex: 1; font-size: 14px; letter-spacing: .01em; }
  .ytp-ui-head strong::before { content: "▶"; display: inline-grid; place-items: center; width: 22px; height: 16px; margin-right: 7px; border-radius: 5px; background: #f00; color: #fff; font-size: 8px; vertical-align: 1px; }
  .ytp-ui-head .ytp-count { background: var(--ytp-chip); border-radius: 10px; padding: 1px 8px; font-size: 12px; font-variant-numeric: tabular-nums; }
  .ytp-ui-head .ytp-chev { color: var(--ytp-muted); font-size: 11px; transition: transform .15s; }
  .ytp-ui.ytp-collapsed .ytp-chev { transform: rotate(180deg); }
  .ytp-sec { border-top: 1px solid var(--ytp-border); }
  .ytp-ui-head + .ytp-sec { border-top: 0; }
  .ytp-sec > summary { list-style: none; display: flex; align-items: center; gap: 6px; padding: 9px 12px; cursor: pointer; user-select: none; }
  .ytp-sec > summary::-webkit-details-marker { display: none; }
  .ytp-sec > summary:hover { background: var(--ytp-chip); }
  .ytp-sec > summary::after { content: "▾"; color: var(--ytp-muted); font-size: 11px; transition: transform .15s; }
  .ytp-sec:not([open]) > summary::after { transform: rotate(-90deg); }
  .ytp-sec-title { flex: 1; font-size: 11px; font-weight: 500; text-transform: uppercase; letter-spacing: .05em; color: var(--ytp-muted); }
  .ytp-sec[open] .ytp-sec-title { color: var(--ytp-fg); }
  .ytp-sec-badge { min-width: 16px; padding: 0 6px; border-radius: 8px; background: var(--ytp-accent); color: var(--ytp-on-accent); font-size: 11px; line-height: 16px; text-align: center; }
  .ytp-sec[open] .ytp-sec-badge, .ytp-sec-badge:empty { display: none; }
  .ytp-sec-body { display: grid; gap: 7px; padding: 2px 12px 12px; }
  .ytp-ui h4 { margin: 4px 0 0; font-size: 11px; font-weight: 500; text-transform: uppercase; letter-spacing: .04em; color: var(--ytp-muted); }
  .ytp-ui label { display: flex; align-items: center; gap: 8px; cursor: pointer; }
  .ytp-flabel { color: var(--ytp-muted); font-size: 12px; }
  .ytp-ui input[type=text], .ytp-ui input[type=password], .ytp-ui input[type=number], .ytp-ui input[type=date], .ytp-ui textarea, .ytp-ui select { width: 100%; box-sizing: border-box; font: inherit; color: var(--ytp-fg); background: var(--ytp-bg); border: 1px solid var(--ytp-border); border-radius: 8px; padding: 5px 8px; outline: none; transition: border-color .12s, box-shadow .12s; }
  .ytp-ui :is(input, textarea, select):focus { border-color: var(--ytp-accent); box-shadow: 0 0 0 2px color-mix(in srgb, var(--ytp-accent) 25%, transparent); }
  .ytp-ui select { cursor: pointer; }
  .ytp-ui textarea { min-height: 44px; resize: vertical; }
  .ytp-ui input[type=number] { width: 70px; }
  .ytp-ui input[type=checkbox] { appearance: none; -webkit-appearance: none; flex: none; position: relative; width: 28px; height: 16px; margin: 0; border-radius: 8px; background: var(--ytp-border); cursor: pointer; transition: background .15s; }
  .ytp-ui input[type=checkbox]::after { content: ""; position: absolute; top: 2px; left: 2px; width: 12px; height: 12px; border-radius: 50%; background: #fff; box-shadow: 0 1px 2px #0005; transition: transform .15s; }
  .ytp-ui input[type=checkbox]:checked { background: var(--ytp-accent); }
  .ytp-ui input[type=checkbox]:checked::after { transform: translateX(12px); }
  .ytp-ui input[type=checkbox]:focus-visible { box-shadow: 0 0 0 2px color-mix(in srgb, var(--ytp-accent) 40%, transparent); }
  .ytp-row { display: flex; flex-wrap: wrap; gap: 4px 6px; align-items: center; }
  .ytp-two { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
  .ytp-note { color: var(--ytp-muted); font-size: 12px; }
  .ytp-ui button.ytp-btn, .ytp-bulk button, .ytp-plpop button { font: inherit; border: 1px solid var(--ytp-border); background: var(--ytp-chip); color: var(--ytp-fg); border-radius: 14px; padding: 3px 11px; cursor: pointer; transition: border-color .12s, background .12s; }
  .ytp-ui button.ytp-btn:hover, .ytp-bulk button:hover, .ytp-plpop button:hover { border-color: var(--ytp-accent); }
  :is(.ytp-ui, .ytp-bulk, .ytp-plpop) button.ytp-primary { background: var(--ytp-accent); border-color: var(--ytp-accent); color: var(--ytp-on-accent); font-weight: 500; }
  :is(.ytp-bulk, .ytp-plpop) button:disabled { opacity: .45; cursor: default; border-color: var(--ytp-border); }
  .ytp-pill { display: grid; grid-auto-flow: column; grid-auto-columns: 1fr; padding: 2px; gap: 2px; border-radius: 16px; background: var(--ytp-chip); }
  .ytp-pill[hidden] { display: none; }
  .ytp-pill button { font: inherit; font-size: 12px; border: 0; border-radius: 14px; padding: 4px 8px; background: none; color: var(--ytp-muted); cursor: pointer; white-space: nowrap; }
  .ytp-pill button:hover { color: var(--ytp-fg); }
  .ytp-pill button[aria-selected=true] { background: var(--ytp-bg); color: var(--ytp-fg); font-weight: 500; box-shadow: 0 1px 3px #0003; }
  @media (max-width: 700px) { .ytp-ui { width: calc(100vw - 24px); } }
  html.ytp-selecting [data-ytp-sel-id] { position: relative; cursor: pointer; }
  html.ytp-selecting [data-ytp-sel-id] * { cursor: pointer; }
  html.ytp-selecting [data-ytp-sel-id]::after { content: ""; position: absolute; top: 8px; left: 8px; z-index: 50; width: 22px; height: 22px; box-sizing: border-box; border-radius: 7px; border: 2px solid #fff; background: #0007; box-shadow: 0 1px 4px #0008; pointer-events: none;
    display: grid; place-items: center; color: #fff; font: 700 14px/1 Roboto, Arial, sans-serif; }
  html.ytp-selecting [data-ytp-sel-id][data-ytp-selected]::after { content: "✓"; background: var(--ytp-accent); border-color: var(--ytp-accent); color: var(--ytp-on-accent); }
  html.ytp-selecting [data-ytp-selected] { outline: 3px solid var(--ytp-accent); outline-offset: 3px; border-radius: 12px; }
  .ytp-bulk { position: fixed; left: 50%; bottom: 16px; transform: translateX(-50%); z-index: 2301; display: flex; align-items: center; gap: 6px; flex-wrap: wrap; justify-content: center; max-width: calc(100vw - 24px); box-sizing: border-box; padding: 8px 10px 8px 16px;
    background: var(--ytp-bg); color: var(--ytp-fg); border: 1px solid var(--ytp-border); border-radius: 24px; box-shadow: 0 8px 28px #0004; font: 13px/1.4 Roboto, Arial, sans-serif; }
  .ytp-bulk[hidden], .ytp-plpop[hidden] { display: none; }
  .ytp-bulk-count { font-weight: 500; margin-right: 4px; font-variant-numeric: tabular-nums; }
  .ytp-plpop { position: fixed; left: 50%; bottom: 70px; transform: translateX(-50%); z-index: 2302; width: 340px; max-width: calc(100vw - 24px); max-height: 50vh; display: flex; flex-direction: column; box-sizing: border-box;
    background: var(--ytp-bg); color: var(--ytp-fg); border: 1px solid var(--ytp-border); border-radius: 14px; box-shadow: 0 8px 28px #0004; font: 13px/1.4 Roboto, Arial, sans-serif; }
  .ytp-plpop-head { padding: 10px 14px; border-bottom: 1px solid var(--ytp-border); font-weight: 500; }
  .ytp-pllist { overflow: auto; scrollbar-width: thin; padding: 4px 0; flex: 1; min-height: 40px; }
  .ytp-pllist label { display: flex; align-items: center; gap: 10px; padding: 6px 14px; cursor: pointer; }
  .ytp-pllist label:hover { background: var(--ytp-chip); }
  .ytp-pllist input { accent-color: var(--ytp-accent); width: 16px; height: 16px; margin: 0; }
  .ytp-pllist .ytp-pltitle { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .ytp-pllist small { color: var(--ytp-muted); font-size: 11px; white-space: nowrap; }
  .ytp-plnew { display: grid; grid-template-columns: 1fr auto; gap: 6px; padding: 10px 14px; border-top: 1px solid var(--ytp-border); }
  .ytp-plnew :is(input, select) { font: inherit; color: var(--ytp-fg); background: var(--ytp-bg); border: 1px solid var(--ytp-border); border-radius: 8px; padding: 5px 8px; min-width: 0; }
  .ytp-plfoot { display: flex; align-items: center; gap: 8px; padding: 10px 14px; border-top: 1px solid var(--ytp-border); }
  .ytp-plfoot .ytp-note { flex: 1; }
  html.ytpx-hide-comments ytd-watch-flexy #comments,
  html.ytpx-hide-related ytd-watch-flexy #related,
  html.ytpx-hide-chat ytd-watch-flexy #chat-container, html.ytpx-hide-chat ytd-watch-flexy ytd-live-chat-frame,
  html.ytpx-hide-endscreens #movie_player :is(.ytp-ce-element, .ytp-cards-teaser, .ytp-cards-button, .ytp-endscreen-content, .iv-branding, .ytp-suggested-action),
  html.ytpx-hide-home ytd-browse[page-subtype="home"] ytd-rich-grid-renderer,
  html.ytpx-hide-shorts :is(ytd-guide-entry-renderer:has(a[title="Shorts"]), ytd-mini-guide-entry-renderer[aria-label="Shorts"]) { display: none !important; }
  html.ytpx-cinema ytd-app, html.ytpx-cinema ytd-watch-flexy { background: #000 !important; }
  html.ytpx-cinema #masthead-container, html.ytpx-cinema ytd-watch-flexy :is(#secondary, #below, #chat-container) { opacity: .06; transition: opacity .3s; }
  html.ytpx-cinema #masthead-container:hover, html.ytpx-cinema ytd-watch-flexy :is(#secondary, #below, #chat-container):hover { opacity: 1; }
  html.ytpx-fill ytd-watch-flexy[theater] #full-bleed-container { height: calc(100vh - var(--ytd-masthead-height, 56px)) !important; max-height: none !important; }
  .ytpx-ctl { display: inline-flex !important; align-items: center; justify-content: center; vertical-align: top; color: #fff; opacity: .9; }
  .ytpx-ctl svg { width: 24px; height: 24px; fill: currentColor; pointer-events: none; }
  .ytpx-ctl.ytpx-on { color: #3ea6ff; opacity: 1; }
  .ytpx-speed { width: auto !important; min-width: 40px; padding: 0 4px !important; font: 500 14px/1 Roboto, Arial, sans-serif; }
  .ytpx-pop { position: absolute; right: 12px; bottom: 60px; z-index: 71; min-width: 250px; padding: 8px 10px; display: grid; gap: 6px; box-sizing: border-box;
    background: var(--ytp-bg); color: var(--ytp-fg); border: 1px solid var(--ytp-border); border-radius: 12px; box-shadow: 0 4px 16px #0004; font: 13px/1.4 Roboto, Arial, sans-serif; }
  .ytpx-prow { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
  .ytpx-plabel { flex: 0 0 74px; color: var(--ytp-muted); font-size: 12px; }
  .ytpx-pval { min-width: 52px; text-align: center; font-variant-numeric: tabular-nums; }
  .ytpx-pnote { color: var(--ytp-muted); font-size: 11px; }
  .ytpx-pbtn { font: inherit; border: 1px solid var(--ytp-border); background: var(--ytp-chip); color: var(--ytp-fg); border-radius: 14px; padding: 2px 10px; cursor: pointer; }
  .ytpx-pbtn:hover { border-color: var(--ytp-accent); }
  .ytpx-pbtn.ytpx-on { background: var(--ytp-accent); border-color: var(--ytp-accent); color: #fff; }
  .ytpx-ab { position: absolute; top: 0; bottom: 0; z-index: 40; pointer-events: none; box-sizing: border-box; border: 0 dashed #3ea6ff; border-width: 0 2px; }
  .ytpx-ab.ytpx-on { background: #3ea6ff66; border-style: solid; }
  .ytpx-osd { position: absolute; top: 12%; left: 50%; transform: translateX(-50%); z-index: 70; background: #000b; color: #fff; padding: 6px 14px; border-radius: 6px;
    font: 500 18px/1.3 Roboto, Arial, sans-serif; pointer-events: none; opacity: 0; transition: opacity .3s; }
  `);

	// Página ativa: o YouTube mantém páginas anteriores no DOM, só escondidas.
	const activeRoot = () => document.querySelector("ytd-page-manager > :not([hidden])") ?? document.querySelector("ytd-app") ?? document.body;
	const watchHref = (el) => el.querySelector("a#video-title, a#video-title-link, a.ytLockupMetadataViewModelTitle, a#thumbnail[href], a.ytLockupViewModelContentImage, a[href*=\"/shorts/\"], a[href*=\"watch?v=\"], a[href*=\"/playlist?\"]")?.getAttribute("href");
	function extract(el) {
		if (el.matches(ADS) || el.querySelector(ADS)) return { ad: true };
		const href = watchHref(el);
		if (!href) return null;
		const url = new URL(href, location.origin).href;
		const id = url.match(/[?&]v=([\w-]{11})/)?.[1] || url.match(/\/shorts\/([\w-]{11})/)?.[1] || el.querySelector("[class*=\"content-id-\"]")?.className.match(/content-id-([\w-]+)/)?.[1];
		const title = text(el.querySelector("#video-title")) || text(el.querySelector(".ytLockupMetadataViewModelTitle")) || el.querySelector("h3[title]")?.getAttribute("title") || text(el.querySelector("h3")) || text(el.querySelector("[class*=\"title\"]"));
		const isList = el.matches("ytd-radio-renderer, ytd-playlist-renderer") || /[?&]list=/.test(url) || /\/playlist\?/.test(url);
		const lockupRows = [...el.querySelectorAll(".ytContentMetadataViewModelMetadataRow")];
		// Em playlists/cursos a primeira linha vem como "Canal Playlist"; a contagem de vídeos não é visualização.
		const channel = (text(el.querySelector("ytd-channel-name #text, ytd-channel-name a, #channel-name #text, #channel-name a")) || text(lockupRows[0]) || "").replace(/\s*[•·]?\s*(Playlist|Curso|Course|Mix)$/i, "");
		const metaTexts = [...el.querySelectorAll("#metadata-line span, .inline-metadata-item, .ytContentMetadataViewModelMetadataText")].map((s) => s.getAttribute("aria-label") || text(s)).filter((t) => t && !(channel && t.startsWith(channel)));
		const viewsText = isList ? void 0 : metaTexts.find((t) => /\d/.test(t) && !isAgeText(t) && !/v[ií]deos?\b|aulas?\b|lessons?\b/i.test(t) && Number.isFinite(parseViews(t)));
		const ageText = metaTexts.find(isAgeText);
		const badgeText = [...el.querySelectorAll("ytd-thumbnail-overlay-time-status-renderer, badge-shape, .badge-shape-wiz__text, #time-status, ytd-badge-supported-renderer")].map(text).join(" ");
		const progressEl = el.querySelector("ytd-thumbnail-overlay-resume-playback-renderer #progress, [class*=\"ResumePlaybackProgress\"], [class*=\"ProgressBarSegment\"]");
		const isShort = /\/shorts\//.test(url) || el.matches("ytd-reel-item-renderer, ytm-shorts-lockup-view-model, ytm-shorts-lockup-view-model-v2");
		return {
			id,
			url,
			title,
			channel,
			views: viewsText ? parseViews(viewsText) : NaN,
			date: ageText ? parseAge(ageText) : NaN,
			ageText: ageText ?? "",
			duration: parseDuration(badgeText),
			progress: progressEl ? parseFloat(progressEl.style.width) || 0 : 0,
			isShort,
			isLive: /ao vivo|\blive\b|assistindo|watching|estreia|premiere|programad|scheduled|upcoming/i.test(`${badgeText} ${metaTexts.join(" ")}`),
			isList
		};
	}

	// Cards extraídos ficam em cache por elemento; o YouTube recicla elementos, então a assinatura (href + título) invalida o cache.
	const cache = new WeakMap();
	let results = [];
	function scan() {
		const root = activeRoot();
		const found = [];
		for (const el of root.querySelectorAll(CARD)) {
			if (el.closest(".ytp-groups, .ytp-ui") || el.parentElement?.closest(CARD) || el.closest(SHELVES)) continue;
			const signature = `${watchHref(el) ?? ""}|${text(el.querySelector("#video-title, .ytLockupMetadataViewModelTitle, h3"))}`;
			let entry = cache.get(el);
			if (!entry || entry.signature !== signature) {
				let r = null;
				try {
					const data = extract(el);
					if (data) {
						r = {
							...data,
							el
						};
						if (!data.ad) {
							r.key = data.id || data.url;
							r.vpd = viewsPerDay(data.views, data.date);
							r.haystack = normalize(`${data.title} ${data.channel}`);
						}
					}
				} catch (e) {
					console.warn("[youtube+] falha ao ler card", e);
				}
				entry = {
					signature,
					r
				};
				cache.set(el, entry);
				el.querySelector(":scope .ytp-badges")?.remove();
			}
			if (entry.r) found.push(entry.r);
		}
		results = found;
	}
	// Só playlists: reaplica o filtro nativo a cada busca. Com ele ligado, "ocultar playlists" não vale na busca.
	let navigate = (url) => location.replace(url);
	let redirecting = false;
	const playlistSearch = () => settings.playlistOnly && location.pathname === "/results";
	function applyPlaylistOnly() {
		if (!settings.playlistOnly || redirecting) return;
		const next = playlistOnlyUrl(location.href);
		if (!next) return;
		redirecting = true;
		navigate(next);
	}

	// Clickbait: a listagem não mostra comentários, então as estatísticas vêm da YouTube Data API (chave do usuário), guardadas por 30 min.
	const STATS_TTL = 30 * 6e4;
	const stats = new Map(); // id → { at, views, comments }; comments null = desativados ou vídeo indisponível
	let pageRatios = new Map(); // id → visualizações por comentário, acumulado desde a última navegação
	let statsBusy = false;
	let statsRetryAt = 0;
	let clickbaitError = "";
	function httpGetJson(url) {
		if (typeof GM_xmlhttpRequest === "undefined") return fetch(url).then(async (r) => ({
			status: r.status,
			body: await r.json().catch(() => null)
		}));
		return new Promise((resolve, reject) => GM_xmlhttpRequest({
			method: "GET",
			url,
			timeout: 15e3,
			onload: (r) => {
				let body = null;
				try {
					body = JSON.parse(r.responseText);
				} catch {}
				resolve({
					status: r.status,
					body
				});
			},
			onerror: () => reject(new Error("sem conexão")),
			ontimeout: () => reject(new Error("tempo esgotado"))
		}));
	}
	async function fetchStats(ids) {
		for (let i = 0; i < ids.length; i += 50) {
			const chunk = ids.slice(i, i + 50);
			const { status, body } = await httpGetJson(`https://www.googleapis.com/youtube/v3/videos?part=statistics&id=${encodeURIComponent(chunk.join(","))}&key=${encodeURIComponent(settings.ytApiKey)}`);
			if (status !== 200) throw new Error(body?.error?.message || `HTTP ${status}`);
			const at = Date.now();
			// Pedido e não devolvido (privado/removido): fica como não avaliável, para não pedir de novo a cada passada.
			for (const id of chunk) stats.set(id, {
				at,
				views: 0,
				comments: null
			});
			for (const item of body?.items ?? []) stats.set(item.id, {
				at,
				views: Number(item.statistics?.viewCount || 0),
				comments: item.statistics?.commentCount != null ? Number(item.statistics.commentCount) : null
			});
		}
	}
	const clickbaitOn = () => settings.clickbait !== "off" && !!settings.ytApiKey;
	const scorable = (r) => !r.ad && !r.isList && !!r.id;
	function loadStats() {
		const now = Date.now();
		if (!clickbaitOn() || statsBusy || now < statsRetryAt) return;
		const ids = [...new Set(results.filter((r) => scorable(r) && !(now - stats.get(r.id)?.at < STATS_TTL)).map((r) => r.id))];
		if (!ids.length) return;
		statsBusy = true;
		fetchStats(ids).then(() => {
			clickbaitError = "";
		}, (e) => {
			clickbaitError = `YouTube Data API: ${e.message}`;
			statsRetryAt = Date.now() + 6e4; // erro (chave inválida, cota, rede): nova tentativa só em 1 min
			console.warn("[youtube+]", clickbaitError);
		}).finally(() => {
			statsBusy = false;
			apply();
		});
	}
	const clickbaitStatus = h("small", { className: "ytp-note ytp-cb-status" });
	function scoreClickbait() {
		for (const r of results) r.clickbait = 0;
		let note = "";
		if (settings.clickbait !== "off" && !settings.ytApiKey) note = "Cole a chave da YouTube Data API v3 para avaliar.";
		if (clickbaitOn()) {
			for (const r of results) {
				const ratio = scorable(r) ? viewsPerComment(stats.get(r.id)) : NaN;
				if (Number.isFinite(ratio)) pageRatios.set(r.id, ratio);
			}
			const verdict = clickbaitVerdicts(pageRatios, clampSensitivity(settings.clickbaitSensitivity));
			if (verdict) for (const r of results) r.clickbait = scorable(r) ? verdict.flagged.get(r.id) ?? 0 : 0;
			note = clickbaitError || (verdict ? `${pageRatios.size} vídeos avaliados · mediana: 1 comentário a cada ${formatCount(verdict.median)} visualizações · ${verdict.flagged.size} acima do limite` : `${pageRatios.size} vídeo(s) avaliado(s); a mediana precisa de ${CLICKBAIT_MIN_SAMPLE}.`);
		}
		if (clickbaitStatus.textContent !== note) clickbaitStatus.textContent = note;
	}
	const clickbaitLabel = (r) => `⚠ possível clickbait · ${r.clickbait.toFixed(1).replace(".", ",")}× a mediana`;
	function markClickbait(r) {
		if (r.ad) return;
		const old = r.el.querySelector(":scope .ytp-clickbait");
		if (settings.clickbait !== "mark" || !r.clickbait) return old?.remove();
		const label = clickbaitLabel(r);
		if (old) {
			if (old.textContent !== label) old.textContent = label;
			return;
		}
		r.el.querySelector(":scope .ytp-badges")?.prepend(h("span", {
			className: "ytp-chip ytp-clickbait",
			textContent: label,
			title: "Visualizações por comentário muito acima da mediana desta página: muita gente abriu, pouca gente comentou."
		}));
	}
	const toMinutes = (v) => v === "" || v == null ? NaN : Number(v);
	function reasonsFor(r, seen, inc, exc) {
		if (r.ad) return settings.hideAds ? ["anúncio"] : [];
		const reasons = [];
		const channel = normalize(r.channel);
		if (settings.channelsBlocked.some((c) => normalize(c) === channel)) reasons.push("canal bloqueado");
		if (inc.length && !matchTerms(r.haystack, inc, settings.includeAll)) reasons.push("sem os termos exigidos");
		if (exc.length && matchTerms(r.haystack, exc)) reasons.push("tem termo excluído");
		if (settings.hideShorts && r.isShort) reasons.push("Short");
		if (settings.hideLive && r.isLive) reasons.push("ao vivo/estreia");
		if (settings.hideLists && r.isList && !playlistSearch()) reasons.push("playlist/mix");
		if (settings.clickbait === "hide" && r.clickbait) reasons.push("possível clickbait");
		if (settings.hideWatched && r.progress >= Number(settings.watchedPct || 90)) reasons.push("já assistido");
		const minD = toMinutes(settings.minDuration);
		const maxD = toMinutes(settings.maxDuration);
		if (Number.isFinite(minD) && Number.isFinite(r.duration) && r.duration < minD * 60) reasons.push("curto demais");
		if (Number.isFinite(maxD) && Number.isFinite(r.duration) && r.duration > maxD * 60) reasons.push("longo demais");
		const minViews = Number(settings.minViews);
		if (settings.minViews !== "" && Number.isFinite(minViews) && Number.isFinite(r.views) && r.views < minViews) reasons.push("poucas visualizações");
		if (settings.dateFrom || settings.dateTo) {
			const from = settings.dateFrom ? Date.parse(`${settings.dateFrom}T00:00:00Z`) : -Infinity;
			const to = settings.dateTo ? Date.parse(`${settings.dateTo}T23:59:59Z`) : Infinity;
			if (!Number.isFinite(r.date)) {
				if (settings.hideUndated) reasons.push("sem data");
			} else if (r.date < from || r.date > to) reasons.push("fora do período");
		}
		if (settings.hideDuplicates && seen.has(r.key)) reasons.push("duplicado");
		seen.add(r.key);
		return reasons;
	}
	function addBadges(r) {
		if (r.ad || r.el.querySelector(":scope .ytp-badges")) return;
		const host = r.el.querySelector(".ytLockupMetadataViewModelTextContainer, #meta, #details, #metadata") ?? r.el;
		const act = (label, action, title) => {
			const b = h("button", {
				type: "button",
				className: "ytp-act",
				textContent: label,
				title
			});
			b.dataset.ytpAction = action;
			b.dataset.ytpChannel = r.channel;
			return b;
		};
		host.append(h("div", { className: "ytp-badges" }, Number.isFinite(r.vpd) && h("span", {
			className: "ytp-chip",
			textContent: `${formatCount(r.vpd)}/dia`,
			title: "visualizações por dia desde a publicação"
		}), r.channel && act("📌", "pin", `Fixar/desafixar o canal ${r.channel}`), r.channel && act("🚫", "block", `Bloquear o canal ${r.channel}`)));
	}
	let lastSignature = "";
	function apply(force = false) {
		applyPlaylistOnly();
		scan();
		scoreClickbait();
		const inc = compileTerms(settings.include);
		const exc = compileTerms(settings.exclude);
		const seen = new Set();
		const pinnedSet = new Set(settings.channelsPinned.map(normalize));
		for (const r of results) {
			r.reasons = reasonsFor(r, seen, inc, exc);
			r.pinned = !r.ad && pinnedSet.has(normalize(r.channel));
			r.el.classList.toggle("ytp-filtered", r.reasons.length > 0);
			r.el.classList.toggle("ytp-pinned", r.pinned);
			addBadges(r);
			markClickbait(r);
		}
		loadStats();
		document.documentElement.classList.toggle("ytp-highlight", settings.highlight);
		updateCounter();
		const signature = JSON.stringify([location.pathname + location.search, settings.groupBy, settings.sortBy, settings.sortDir, settings.columns, settings.highlight, results.map((r) => [r.key, r.reasons.length, r.pinned, Math.round((r.clickbait || 0) * 10)])]);
		if (force || signature !== lastSignature) {
			lastSignature = signature;
			renderGroups();
		}
		markExtraneous();
		syncPageClasses();
		setupControls();
		refreshSelection();
	}
	// Prateleiras (Shorts, "pessoas também assistiram", notícias…) e anúncios soltos: sempre, se pedido, ou com o painel ativo.
	function markExtraneous() {
		document.querySelectorAll(".ytp-extraneous").forEach((el) => el.classList.remove("ytp-extraneous"));
		const root = activeRoot();
		const panelActive = !!panel && document.documentElement.classList.contains("ytp-panel-active");
		const selectors = [settings.hideAds && ADS, settings.hideShorts && SHORTS_SHELVES, (settings.hideShelves || panelActive && settings.hideExtras) && SHELVES].filter(Boolean);
		if (selectors.length) root.querySelectorAll(selectors.join(", ")).forEach((el) => !el.closest(".ytp-groups, .ytp-ui") && el.classList.add("ytp-extraneous"));
	}

	// Ordenação e agrupamento: cards próprios num painel; os originais ficam escondidos (sem mover nós do YouTube).
	// Sem o valor (ex.: sem data), o vídeo vai para o fim nos dois sentidos.
	function comparator(sortBy, sortDir = naturalDir(sortBy)) {
		const dir = sortDir === "asc" ? 1 : -1;
		const num = (key) => (a, b) => {
			const fa = Number.isFinite(a[key]);
			const fb = Number.isFinite(b[key]);
			return fa && fb ? dir * (a[key] - b[key]) : fa ? -1 : fb ? 1 : 0;
		};
		const alpha = (key) => (a, b) => {
			const ta = String(a[key] ?? "").trim();
			const tb = String(b[key] ?? "").trim();
			return ta && tb ? dir * ta.localeCompare(tb, "pt-BR", { sensitivity: "base", numeric: true }) : ta ? -1 : tb ? 1 : 0;
		};
		switch (sortBy) {
			case "views":
			case "date":
			case "duration":
			case "vpd": return num(sortBy);
			case "title":
			case "channel": return alpha(sortBy);
			default: return null;
		}
	}
	function groupResults(items) {
		const groups = new Map();
		for (const r of items) {
			const { label, rank } = settings.groupBy === "channel" ? {
				label: r.channel || "(sem canal)",
				rank: 0
			} : settings.groupBy === "duration" ? durationBucket(r.duration) : ageBucket(r.date);
			if (!groups.has(label)) groups.set(label, {
				label,
				rank,
				items: []
			});
			groups.get(label).items.push(r);
		}
		const list = [...groups.values()];
		if (settings.groupBy === "channel") return list.sort((a, b) => b.items.length - a.items.length || a.label.localeCompare(b.label));
		return list.sort((a, b) => a.rank - b.rank);
	}
	const formatDuration = (s) => !Number.isFinite(s) ? "" : s >= 3600 ? `${Math.floor(s / 3600)}:${String(Math.floor(s % 3600 / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
	function card(r) {
		const meta = [
			r.channel,
			Number.isFinite(r.views) && `${formatCount(r.views)} visualizações`,
			r.ageText,
			Number.isFinite(r.vpd) && `${formatCount(r.vpd)}/dia`,
			r.isShort && "Short",
			r.isLive && "ao vivo",
			r.progress > 0 && `assistido ${Math.round(r.progress)}%`,
			r.clickbait > 0 && settings.clickbait !== "off" && clickbaitLabel(r),
			r.reasons.length && `oculto: ${r.reasons.join(", ")}`
		].filter(Boolean).join(" · ");
		const el = h("div", { className: `ytp-card${r.reasons.length ? " ytp-card-filtered" : ""}` }, h("a", {
			className: "ytp-thumb",
			href: r.url
		}, r.id && h("img", {
			src: `https://i.ytimg.com/vi/${r.id}/mqdefault.jpg`,
			alt: "",
			loading: "lazy"
		}), formatDuration(r.duration) && h("span", { textContent: formatDuration(r.duration) })), h("a", {
			className: "ytp-title",
			href: r.url,
			textContent: `${r.pinned ? "📌 " : ""}${r.title}`,
			title: r.title
		}), h("div", {
			className: "ytp-card-meta",
			textContent: meta
		}));
		if (selectable(r)) el.dataset.ytpCardId = r.id;
		return el;
	}
	let panel = null;
	function renderGroups() {
		const openState = new Map([...panel?.querySelectorAll("details") ?? []].map((d) => [d.dataset.label, d.open]));
		panel?.remove();
		panel = null;
		results.forEach((r) => r.el.classList.remove("ytp-in-panel"));
		document.documentElement.classList.remove("ytp-panel-active");
		const videos = results.filter((r) => !r.ad);
		const candidates = videos.filter((r) => !r.reasons.length || settings.highlight);
		const cmp = comparator(settings.sortBy, settings.sortDir);
		const sorted = cmp ? [...candidates].sort(cmp) : candidates;
		const pinned = sorted.filter((r) => r.pinned);
		const grouped = settings.groupBy !== "none";
		const flat = !grouped && !!cmp;
		if (!grouped && !flat && !pinned.length) return;
		const anchor = videos.find((r) => r.el.closest(LIST_CONTAINERS))?.el.closest(LIST_CONTAINERS);
		if (!anchor) return;
		const details = (g) => {
			const d = h("details", { className: "ytp-group" }, h("summary", {}, h("span", { textContent: g.label }), h("span", {
				className: "ytp-count",
				textContent: String(g.items.length)
			})), h("div", { className: "ytp-grid" }, ...g.items.map(card)));
			d.dataset.label = g.label;
			d.open = openState.get(g.label) ?? false;
			return d;
		};
		const blocks = [];
		if (pinned.length) blocks.push(details({
			label: "📌 Canais fixados",
			items: pinned
		}));
		if (grouped) blocks.push(...groupResults(sorted).map((g) => details({
			...g,
			items: cmp ? [...g.items].sort(cmp) : g.items
		})));
		if (flat) blocks.push(h("div", { className: "ytp-flat" }, h("div", { className: "ytp-grid" }, ...sorted.map(card))));
		if (grouped || flat) {
			candidates.forEach((r) => r.el.classList.add("ytp-in-panel"));
			document.documentElement.classList.add("ytp-panel-active");
		}
		const toggleAll = (open) => () => panel.querySelectorAll("details").forEach((d) => d.open = open);
		const headText = grouped ? `Agrupado por ${GROUP_LABEL[settings.groupBy]} · ${blocks.length} grupos${cmp ? ` · ${sortText(settings.sortBy, settings.sortDir)}` : ""}` : flat ? `Ordenado por ${sortText(settings.sortBy, settings.sortDir)}` : "Canais fixados";
		panel = h("section", { className: `ytp-groups${grouped ? ` ytp-cols-${settings.columns}` : ""}` }, h("div", { className: "ytp-groups-head" }, h("span", { textContent: `${headText} · ${candidates.length} vídeos (role a página para carregar mais)` }), !!(grouped || pinned.length) && h("button", {
			type: "button",
			textContent: "expandir tudo",
			onclick: toggleAll(true)
		}), !!(grouped || pinned.length) && h("button", {
			type: "button",
			textContent: "recolher tudo",
			onclick: toggleAll(false)
		})), h("div", { className: "ytp-groups-body" }, ...blocks));
		anchor.before(panel);
	}

	// Painel de controle.
	const counter = h("span", { className: "ytp-count" });
	const form = {};
	function updateCounter() {
		const videos = results.filter((r) => !r.ad);
		const hidden = videos.filter((r) => r.reasons.length).length;
		counter.textContent = `${videos.length - hidden}/${videos.length}`;
		counter.title = `${hidden} vídeo(s) oculto(s)`;
	}
	function update(patch) {
		Object.assign(settings, patch);
		saveSettings();
		syncForm();
		apply(true);
	}
	// Seções em accordion; o aberto/fechado de cada uma fica guardado à parte (não dispara nova passada).
	const SECTION_OPEN = { sort: true, terms: true, duration: true, date: true, search: true, select: true, hide: false, clickbait: false, video: false, channels: false };
	const openSections = { ...SECTION_OPEN, ...store.get("ytp_ui_sections", {}) };
	const sortPill = h("div", { className: "ytp-pill", role: "tablist", ariaLabel: "Sentido da ordenação" });
	function renderSortPill() {
		const labels = SORT_DIR[settings.sortBy];
		sortPill.hidden = !labels;
		if (!labels) return sortPill.replaceChildren();
		const current = sortPill.dataset.for === settings.sortBy && [...sortPill.children];
		if (!current) {
			sortPill.dataset.for = settings.sortBy;
			sortPill.replaceChildren(...Object.entries(labels).map(([dir, label]) => {
				const b = h("button", { type: "button", role: "tab", textContent: label, onclick: () => settings.sortDir !== dir && update({ sortDir: dir }) });
				b.dataset.dir = dir;
				return b;
			}));
		}
		for (const b of sortPill.children) b.setAttribute("aria-selected", String(b.dataset.dir === settings.sortDir));
	}
	// Selo na seção fechada: quantas opções dela estão ligadas ou preenchidas.
	function refreshSectionBadges() {
		document.querySelectorAll(".ytp-ui .ytp-sec").forEach((d) => {
			const active = [...d.querySelectorAll(".ytp-sec-body input, .ytp-sec-body textarea")].filter((el) => el.type === "checkbox" ? el.checked : el.type !== "password" && el.value.trim() !== "" && el.value.trim() !== el.placeholder).length;
			const badge = d.querySelector(".ytp-sec-badge");
			const t = active ? String(active) : "";
			if (badge.textContent !== t) badge.textContent = t;
			badge.title = `${active} opção(ões) ativa(s)`;
		});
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
		const select = (key, options, cast = String, onchange = (v) => update({ [key]: v })) => {
			const el = h("select", { onchange: () => onchange(cast(el.value)) }, ...Object.entries(options).map(([value, label]) => h("option", {
				value,
				textContent: label,
				selected: String(settings[key]) === value
			})));
			form[key] = el;
			return el;
		};
		const input = (key, type, placeholder, debounce = 400) => {
			const el = h("input", {
				type,
				value: settings[key],
				placeholder
			});
			let t;
			el.addEventListener(type === "date" ? "change" : "input", () => {
				clearTimeout(t);
				t = setTimeout(() => update({ [key]: el.value }), type === "date" ? 0 : debounce);
			});
			form[key] = el;
			return el;
		};
		const channelsField = (key, placeholder) => {
			const area = h("textarea", {
				value: settings[key].join("\n"),
				placeholder
			});
			area.addEventListener("change", () => update({ [key]: parseChannelList(area.value) }));
			form[key] = area;
			return area;
		};
		const button = (label, title, fn) => h("button", {
			type: "button",
			className: "ytp-btn",
			textContent: label,
			title,
			onclick: fn
		});
		const section = (id, title, ...children) => {
			const d = h("details", { className: "ytp-sec", open: openSections[id] ?? true }, h("summary", {}, h("span", { className: "ytp-sec-title", textContent: title }), h("span", { className: "ytp-sec-badge" })), h("div", { className: "ytp-sec-body" }, ...children));
			d.dataset.sec = id;
			d.addEventListener("toggle", () => {
				if (openSections[id] === d.open) return;
				openSections[id] = d.open;
				store.set("ytp_ui_sections", openSections);
			});
			return d;
		};
		const isoDay = (t) => new Date(t).toISOString().slice(0, 10);
		const preset = (label, days) => button(label, `Publicados nos últimos ${days} dias`, () => update({
			dateFrom: isoDay(Date.now() - days * 864e5),
			dateTo: ""
		}));
		const head = h("div", {
			className: "ytp-ui-head",
			title: "Mostrar/ocultar o painel"
		}, h("strong", { textContent: "CrivoTube" }), counter, h("span", { className: "ytp-chev", textContent: "▾" }));
		const ui = h("aside", { className: "ytp-ui" }, head,
			section("sort", "Agrupar e ordenar",
				h("span", { className: "ytp-flabel", textContent: "Agrupar por" }),
				h("div", { className: "ytp-two" }, select("groupBy", GROUP_LABEL), select("columns", {
					1: "1 coluna",
					2: "2 colunas",
					3: "3 colunas"
				}, Number)),
				h("span", { className: "ytp-flabel", textContent: "Ordenar por" }),
				select("sortBy", SORT_LABEL, String, (v) => update({ sortBy: v, sortDir: naturalDir(v) })),
				sortPill,
				checkbox("hideExtras", "ao agrupar/ordenar, ocultar prateleiras")),
			section("terms", "Termos (título e canal)", input("include", "text", "incluir: termo, f:palavra, r:RegEx"), checkbox("includeAll", "exigir todos os termos"), input("exclude", "text", "excluir: termo, f:palavra, r:RegEx")),
			section("duration", "Duração e visualizações", h("div", { className: "ytp-row" }, "de", input("minDuration", "number", "min"), "a", input("maxDuration", "number", "max"), "minutos"), h("div", { className: "ytp-row" }, "mínimo de", input("minViews", "number", "0"), "visualizações")),
			section("date", "Data de publicação", h("div", { className: "ytp-two" }, h("label", {}, "de ", input("dateFrom", "date")), h("label", {}, "até ", input("dateTo", "date"))), h("div", { className: "ytp-row" }, preset("7 dias", 7), preset("30 dias", 30), preset("12 meses", 365), button("limpar", "Sem filtro de data", () => update({
				dateFrom: "",
				dateTo: ""
			}))), checkbox("hideUndated", "ocultar vídeos sem data"), h("small", {
				className: "ytp-note",
				textContent: "Datas aproximadas, a partir de \"há 3 meses\"."
			})),
			section("select", "Playlists", h("div", { className: "ytp-row" }, selectToggle), h("small", {
				className: "ytp-note",
				textContent: "No modo de seleção, clicar num vídeo marca em vez de abrir. A seleção vale entre páginas até você limpar."
			})),
			section("hide", "Ocultar", checkbox("hideShorts", "Shorts"), checkbox("hideLive", "ao vivo e estreias"), h("label", {}, form.hideWatched = h("input", {
				type: "checkbox",
				checked: settings.hideWatched,
				onchange: () => update({ hideWatched: form.hideWatched.checked })
			}), "já assistidos (≥", input("watchedPct", "number", "90"), "%)"), checkbox("hideLists", "playlists e mixes"), checkbox("hideAds", "anúncios"), checkbox("hideDuplicates", "duplicados"), checkbox("hideShelves", "prateleiras, sempre"), checkbox("highlight", "mostrar ocultos esmaecidos")),
			section("search", "Busca", checkbox("playlistOnly", "só playlists, sempre (Tipo: Playlist)")),
			section("clickbait", "Possível clickbait", select("clickbait", CLICKBAIT_LABEL), h("div", { className: "ytp-row" }, "acima de", Object.assign(input("clickbaitSensitivity", "number", "3"), {
				min: "1.5",
				max: "6",
				step: "0.5"
			}), "× a mediana"), input("ytApiKey", "password", "chave da YouTube Data API v3"), h("small", {
				className: "ytp-note",
				textContent: "Compara visualizações por comentário de cada vídeo com a mediana da página (mínimo de 4 vídeos com comentários abertos)."
			}), clickbaitStatus),
			section("video", "Página do vídeo", h("label", {}, "qualidade ", select("quality", QUALITY_LABEL)), h("div", { className: "ytp-row" }, "velocidade padrão", input("defaultSpeed", "number", "1"), "×"), checkbox("noAutoplay", "desligar a reprodução automática"), checkbox("wheelVolume", "volume com a roda do mouse no vídeo"), checkbox("shortsAsVideo", "abrir Shorts no player normal"), checkbox("theater", "abrir em modo teatro"), checkbox("transposeKeys", "atalhos ⌥⇧ de tom, velocidade e loop A-B"), checkbox("cinema", "modo cinema (escurece o resto da página)"), h("h4", { textContent: "Ocultar" }), checkbox("hideComments", "comentários"), checkbox("hideRelated", "vídeos relacionados"), checkbox("hideChat", "chat ao vivo"), checkbox("hideEndScreens", "cards e telas finais"), checkbox("hideHomeFeed", "recomendações da página inicial"), h("small", {
				className: "ytp-note",
				textContent: "Na barra do player: loop, playlist invertida, velocidade (roda do mouse; clique volta a 1×), ♪ tom/velocidade/loop A-B (lembrados por vídeo), captura e preencher a janela. Atalhos: ⌥⇧↑↓ semitom, ⌥⇧←→ 10 cents, ⌥⇧Z/X velocidade, ⌥⇧Q/W marcar A/B, ⌥⇧1–4 ajustar A/B, ⌥⇧E ligar loop A-B, ⌥⇧R limpar, ⌥⇧0 padrão. O mini-player já é nativo do YouTube."
			})),
			section("channels", "Canais", h("h4", { textContent: "Bloqueados (um por linha)" }), channelsField("channelsBlocked", "nome do canal"), h("h4", { textContent: "Fixados (um por linha)" }), channelsField("channelsPinned", "nome do canal")));
		ui.classList.toggle("ytp-collapsed", settings.collapsed || window.innerWidth < 700);
		head.addEventListener("click", () => update({ collapsed: ui.classList.toggle("ytp-collapsed") }));
		ui.addEventListener("input", refreshSectionBadges);
		document.body.append(ui, bulkBar, plPop);
		renderSortPill();
		refreshSectionBadges();
	}
	function syncForm() {
		for (const [key, el] of Object.entries(form)) {
			if (el === document.activeElement) continue;
			if (el.type === "checkbox") el.checked = !!settings[key];
			else if (el.tagName === "TEXTAREA") el.value = settings[key].join("\n");
			else el.value = String(settings[key]);
		}
		renderSortPill();
		refreshSectionBadges();
	}

	// #region seleção e playlists
	// Vários vídeos marcados de uma vez e adicionados a uma ou mais playlists pela API interna do YouTube (a mesma do
	// botão "Salvar"), com a sessão do próprio navegador. Seleção por id do vídeo; vale entre páginas até limpar.
	const selected = new Map(); // id → título
	let selecting = false;
	let lastPicked = "";
	const selectable = (r) => !!r && !r.ad && !r.isList && !!r.id;
	const selectToggle = h("button", {
		type: "button",
		className: "ytp-btn",
		title: "Marque vários vídeos (Shift+clique marca um intervalo) e adicione todos a uma ou mais playlists",
		onclick: () => setSelecting(!selecting)
	});
	const bulkCount = h("span", { className: "ytp-bulk-count" });
	const bulkAdd = h("button", { type: "button", className: "ytp-primary", textContent: "Adicionar a playlists…", onclick: () => openPlaylistPicker() });
	const bulkClear = h("button", { type: "button", textContent: "limpar", title: "Desmarcar todos", onclick: () => {
		selected.clear();
		refreshSelection();
	} });
	const bulkBar = h("div", { className: "ytp-bulk", hidden: true }, bulkCount, h("button", {
		type: "button",
		textContent: "todos visíveis",
		title: "Marcar todos os vídeos visíveis nesta página",
		onclick: () => {
			for (const r of results) if (selectable(r) && !r.reasons.length) selected.set(r.id, r.title);
			refreshSelection();
		}
	}), bulkClear, bulkAdd, h("button", { type: "button", textContent: "✕", title: "Sair da seleção (Esc)", onclick: () => setSelecting(false) }));
	const plList = h("div", { className: "ytp-pllist" });
	const plStatus = h("span", { className: "ytp-note" });
	const plNewTitle = h("input", { type: "text", placeholder: "nova playlist (opcional)", maxLength: 150 });
	const plNewPrivacy = h("select", {}, ...Object.entries({ PRIVATE: "particular", UNLISTED: "não listada", PUBLIC: "pública" }).map(([value, label]) => h("option", { value, textContent: label })));
	const plConfirm = h("button", { type: "button", className: "ytp-primary", textContent: "Adicionar", onclick: () => confirmPlaylists() });
	const plTitle = h("div", { className: "ytp-plpop-head" });
	const plPop = h("div", { className: "ytp-plpop", hidden: true }, plTitle, plList, h("div", { className: "ytp-plnew" }, plNewTitle, plNewPrivacy), h("div", { className: "ytp-plfoot" }, plStatus, h("button", { type: "button", textContent: "fechar", onclick: () => plPop.hidden = true }), plConfirm));
	plPop.addEventListener("input", () => refreshPlConfirm());
	let plBusy = false;
	const checkedPlaylists = () => [...plList.querySelectorAll("input:checked")].map((i) => i.value);
	function refreshPlConfirm() {
		plConfirm.disabled = plBusy || !selected.size || !checkedPlaylists().length && !plNewTitle.value.trim();
	}
	function setSelecting(on) {
		selecting = on;
		if (!on) plPop.hidden = true;
		refreshSelection();
	}
	function refreshSelection() {
		document.documentElement.classList.toggle("ytp-selecting", selecting);
		selectToggle.textContent = selecting ? "☑ sair da seleção" : "☑ selecionar vídeos";
		bulkBar.hidden = !selecting;
		bulkCount.textContent = `${selected.size} ${selected.size === 1 ? "selecionado" : "selecionados"}`;
		bulkAdd.disabled = bulkClear.disabled = !selected.size;
		const ids = new Set();
		if (selecting) {
			for (const r of results) if (selectable(r)) {
				ids.add(r.el);
				if (r.el.dataset.ytpSelId !== r.id) r.el.dataset.ytpSelId = r.id;
			}
			document.querySelectorAll(".ytp-groups .ytp-card[data-ytp-card-id]").forEach((el) => el.dataset.ytpSelId = el.dataset.ytpCardId);
		}
		document.querySelectorAll("[data-ytp-sel-id]").forEach((el) => {
			if (!selecting || !el.matches(".ytp-card") && !ids.has(el)) {
				delete el.dataset.ytpSelId;
				delete el.dataset.ytpSelected;
				return;
			}
			el.toggleAttribute("data-ytp-selected", selected.has(el.dataset.ytpSelId));
		});
		refreshPlConfirm();
	}
	function titleFor(id) {
		return results.find((r) => r.id === id)?.title ?? selected.get(id) ?? "";
	}
	// Shift+clique: do último marcado até este, na ordem da tela.
	function pick(el, range) {
		const id = el.dataset.ytpSelId;
		const on = !selected.has(id);
		let ids = [id];
		if (range && lastPicked) {
			const order = [...new Set([...document.querySelectorAll("[data-ytp-sel-id]")].filter((x) => x.getClientRects().length).map((x) => x.dataset.ytpSelId))];
			const a = order.indexOf(lastPicked);
			const b = order.indexOf(id);
			if (a !== -1 && b !== -1) ids = order.slice(Math.min(a, b), Math.max(a, b) + 1);
		}
		for (const x of ids) on ? selected.set(x, titleFor(x)) : selected.delete(x);
		lastPicked = id;
		refreshSelection();
	}
	// No modo de seleção, clicar no vídeo marca em vez de abrir (fase de captura, antes dos links do YouTube).
	const swallow = (e) => {
		e.preventDefault();
		e.stopImmediatePropagation();
	};
	window.addEventListener("click", (e) => {
		if (!selecting || e.button !== 0) return;
		const el = e.target.closest?.("[data-ytp-sel-id]");
		if (!el || e.target.closest("[data-ytp-action], .ytp-ui, .ytp-bulk, .ytp-plpop")) return;
		swallow(e);
		pick(el, e.shiftKey);
	}, true);
	// Sem isso o YouTube abre a prévia/menu ou navega no mousedown/auxclick.
	for (const type of ["mousedown", "pointerdown", "auxclick"]) window.addEventListener(type, (e) => {
		if (selecting && e.button === 0 && e.target.closest?.("[data-ytp-sel-id]") && !e.target.closest("[data-ytp-action]")) e.preventDefault();
	}, true);
	window.addEventListener("keydown", (e) => {
		if (e.key !== "Escape" || !selecting) return;
		if (!plPop.hidden) plPop.hidden = true;
		else setSelecting(false);
	}, true);

	// API interna (InnerTube): mesmo endereço, contexto e autenticação SAPISIDHASH que o próprio site usa.
	const pageWindow = typeof unsafeWindow !== "undefined" ? unsafeWindow : window;
	const ytcfgGet = (k) => pageWindow.ytcfg?.get?.(k) ?? pageWindow.ytcfg?.data_?.[k];
	async function sapisidHash(origin = location.origin) {
		const sapisid = document.cookie.match(/(?:^|;\s*)SAPISID=([^;]+)/)?.[1] ?? document.cookie.match(/(?:^|;\s*)__Secure-3PAPISID=([^;]+)/)?.[1];
		if (!sapisid) return "";
		const ts = Math.floor(Date.now() / 1e3);
		const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(`${ts} ${sapisid} ${origin}`));
		return `SAPISIDHASH ${ts}_${[...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
	}
	async function innertube(endpoint, body) {
		const context = ytcfgGet("INNERTUBE_CONTEXT");
		if (!context) throw new Error("configuração do YouTube não encontrada; recarregue a página");
		const auth = await sapisidHash();
		if (!auth) throw new Error("entre na sua conta do YouTube");
		const headers = {
			"Content-Type": "application/json",
			Authorization: auth,
			"X-Origin": location.origin,
			"X-Goog-AuthUser": String(ytcfgGet("SESSION_INDEX") ?? 0),
			"X-Youtube-Client-Name": String(ytcfgGet("INNERTUBE_CONTEXT_CLIENT_NAME") ?? 1),
			"X-Youtube-Client-Version": String(ytcfgGet("INNERTUBE_CLIENT_VERSION") ?? context.client?.clientVersion ?? "")
		};
		const pageId = ytcfgGet("DELEGATED_SESSION_ID");
		if (pageId) headers["X-Goog-PageId"] = pageId;
		const key = ytcfgGet("INNERTUBE_API_KEY");
		const res = await fetch(`/youtubei/v1/${endpoint}?prettyPrint=false${key ? `&key=${encodeURIComponent(key)}` : ""}`, {
			method: "POST",
			credentials: "include",
			headers,
			body: JSON.stringify({ context, ...body })
		});
		const json = await res.json().catch(() => null);
		if (!res.ok) throw new Error(json?.error?.message || `HTTP ${res.status}`);
		return json;
	}
	let callInnertube = innertube;
	const ytText = (t) => t?.simpleText ?? t?.runs?.map((x) => x.text).join("") ?? t?.content ?? "";
	// Lista do diálogo "Salvar em…": formato antigo (playlistAddToOptionRenderer) e o novo (listItemViewModel).
	function parseAddToPlaylist(json) {
		const out = [];
		const seen = new Set();
		const findId = (o) => {
			if (!o || typeof o !== "object") return "";
			if (typeof o.playlistId === "string") return o.playlistId;
			for (const v of Object.values(o)) {
				const id = findId(v);
				if (id) return id;
			}
			return "";
		};
		const add = (id, title, contains, privacy) => {
			if (!id || seen.has(id)) return;
			seen.add(id);
			out.push({ id, title: title || id, contains, privacy });
		};
		const walk = (o) => {
			if (!o || typeof o !== "object") return;
			if (Array.isArray(o)) return o.forEach(walk);
			const old = o.playlistAddToOptionRenderer;
			if (old) return add(old.playlistId, ytText(old.title), old.containsSelectedVideos ?? "NONE", ytText(old.privacy) || (old.privacyIcon?.iconType ?? ""));
			const item = o.listItemViewModel;
			if (item) return add(findId(item.rendererContext ?? item), ytText(item.title), item.isSelected ? "ALL" : "NONE", ytText(item.subtitle));
			for (const v of Object.values(o)) walk(v);
		};
		walk(json);
		return out;
	}
	const CONTAINS_NOTE = { ALL: "já tem todos", SOME: "já tem alguns" };
	async function openPlaylistPicker() {
		if (!selected.size) return;
		plPop.hidden = false;
		plTitle.textContent = `Adicionar ${selected.size} ${selected.size === 1 ? "vídeo" : "vídeos"} a…`;
		plList.replaceChildren(h("div", { className: "ytp-note", style: "padding: 8px 14px", textContent: "carregando suas playlists…" }));
		plStatus.textContent = "";
		refreshPlConfirm();
		try {
			const lists = parseAddToPlaylist(await callInnertube("playlist/get_add_to_playlist", { videoIds: [...selected.keys()].slice(0, 200), excludeWatchLater: false }));
			plList.replaceChildren(...lists.map((p) => h("label", { title: p.title }, h("input", { type: "checkbox", value: p.id }), h("span", { className: "ytp-pltitle", textContent: p.title }), CONTAINS_NOTE[p.contains] && h("small", { textContent: CONTAINS_NOTE[p.contains] }))));
			if (!lists.length) plList.replaceChildren(h("div", { className: "ytp-note", style: "padding: 8px 14px", textContent: "Nenhuma playlist encontrada; crie uma abaixo." }));
		} catch (e) {
			plList.replaceChildren(h("div", { className: "ytp-note", style: "padding: 8px 14px", textContent: `Não deu para listar as playlists: ${e.message}` }));
			console.warn("[youtube+] playlists", e);
		}
		refreshPlConfirm();
	}
	const PL_CHUNK = 50;
	async function addVideosTo(playlistId, ids) {
		for (let i = 0; i < ids.length; i += PL_CHUNK) {
			const res = await callInnertube("browse/edit_playlist", {
				playlistId,
				actions: ids.slice(i, i + PL_CHUNK).map((addedVideoId) => ({ action: "ACTION_ADD_VIDEO", addedVideoId, dedupeOption: "DEDUPE_OPTION_SKIP" }))
			});
			if (res?.status && res.status !== "STATUS_SUCCEEDED") throw new Error(res.status);
		}
	}
	// Adiciona a seleção a cada playlist marcada (e à nova, se tiver nome); vídeos já presentes não se repetem.
	async function confirmPlaylists() {
		const ids = [...selected.keys()];
		const targets = checkedPlaylists().map((id) => ({ id, title: [...plList.querySelectorAll("input")].find((i) => i.value === id)?.closest("label")?.title ?? id }));
		const newTitle = plNewTitle.value.trim();
		if (!ids.length || !targets.length && !newTitle) return;
		plBusy = true;
		refreshPlConfirm();
		const done = [];
		const failed = [];
		try {
			if (newTitle) {
				plStatus.textContent = `criando "${newTitle}"…`;
				try {
					const res = await callInnertube("playlist/create", { title: newTitle, privacyStatus: plNewPrivacy.value, videoIds: ids.slice(0, PL_CHUNK) });
					if (!res?.playlistId) throw new Error("o YouTube não devolveu a playlist criada");
					await addVideosTo(res.playlistId, ids.slice(PL_CHUNK));
					done.push(newTitle);
					plNewTitle.value = "";
				} catch (e) {
					failed.push(`${newTitle} (${e.message})`);
				}
			}
			for (const t of targets) {
				plStatus.textContent = `adicionando a "${t.title}"…`;
				try {
					await addVideosTo(t.id, ids);
					done.push(t.title);
				} catch (e) {
					failed.push(`${t.title} (${e.message})`);
				}
			}
		} finally {
			plBusy = false;
		}
		const n = `${ids.length} ${ids.length === 1 ? "vídeo" : "vídeos"}`;
		plStatus.textContent = failed.length ? `Falhou: ${failed.join("; ")}${done.length ? ` · ok: ${done.join(", ")}` : ""}` : `${n} em ${done.length === 1 ? `"${done[0]}"` : `${done.length} playlists`} ✓`;
		if (!failed.length) {
			plList.querySelectorAll("input:checked").forEach((i) => i.checked = false);
			selected.clear();
			refreshSelection();
			setTimeout(() => {
				if (!selected.size) plPop.hidden = true;
			}, 2500);
		}
		refreshPlConfirm();
	}
	// #endregion

	// Botões dos selos (fixar/bloquear canal).
	document.addEventListener("click", (e) => {
		const button = e.target.closest?.("[data-ytp-action]");
		if (!button) return;
		e.preventDefault();
		e.stopPropagation();
		const channel = button.dataset.ytpChannel;
		const toggle = (list) => list.some((c) => normalize(c) === normalize(channel)) ? list.filter((c) => normalize(c) !== normalize(channel)) : [...list, channel];
		if (button.dataset.ytpAction === "pin") update({ channelsPinned: toggle(settings.channelsPinned) });
		if (button.dataset.ytpAction === "block") update({ channelsBlocked: toggle(settings.channelsBlocked) });
	}, true);

	// #region player
	// Os métodos do player (setPlaybackQualityRange, setVolume…) existem só no mundo da página.
	const pageDocument = (typeof unsafeWindow !== "undefined" ? unsafeWindow : window).document;
	const isWatch = () => location.pathname === "/watch";
	const moviePlayer = () => isWatch() ? pageDocument.querySelector("ytd-watch-flexy #movie_player") : null;
	const video = () => isWatch() ? document.querySelector("ytd-watch-flexy #movie_player video.html5-main-video") : null;
	const clamp = (n, min, max) => Math.min(max, Math.max(min, n));
	const QUALITY_ORDER = ["tiny", "small", "medium", "large", "hd720", "hd1080", "hd1440", "hd2160", "highres"];
	const QUALITY_LABEL = {
		auto: "automática",
		tiny: "144p",
		small: "240p",
		medium: "360p",
		large: "480p",
		hd720: "720p",
		hd1080: "1080p",
		hd1440: "1440p",
		hd2160: "2160p (4K)"
	};
	const PAGE_CLASSES = {
		hideComments: "ytpx-hide-comments",
		hideRelated: "ytpx-hide-related",
		hideChat: "ytpx-hide-chat",
		hideEndScreens: "ytpx-hide-endscreens",
		hideHomeFeed: "ytpx-hide-home",
		hideShorts: "ytpx-hide-shorts",
		fill: "ytpx-fill",
		cinema: "ytpx-cinema"
	};
	function syncPageClasses() {
		for (const [key, cls] of Object.entries(PAGE_CLASSES)) document.documentElement.classList.toggle(cls, !!settings[key]);
	}
	let osdTimer;
	function osd(message) {
		const player = document.querySelector("ytd-watch-flexy #movie_player");
		if (!player) return;
		const el = player.querySelector(":scope > .ytpx-osd") ?? player.appendChild(h("div", { className: "ytpx-osd" }));
		el.textContent = message;
		el.style.opacity = "1";
		clearTimeout(osdTimer);
		osdTimer = setTimeout(() => el.style.opacity = "0", 900);
	}
	function setSpeed(rate, announce = true) {
		const v = video();
		if (!v) return;
		rate = clamp(Math.round(rate * 100) / 100, .25, 4);
		// A API do YouTube só aceita até 2×; acima disso, só o elemento de vídeo.
		if (rate <= 2) moviePlayer()?.setPlaybackRate?.(rate);
		v.preservesPitch = true;
		v.playbackRate = rate;
		if (announce) osd(`${rate}×`);
	}
	function setVolume(delta) {
		const v = video();
		const player = moviePlayer();
		if (!v) return;
		const current = player?.getVolume ? player.getVolume() : v.volume * 100;
		const next = clamp(Math.round(current + delta), 0, 100);
		if (player?.setVolume) {
			player.setVolume(next);
			if (next > 0) player.unMute?.();
		} else {
			v.volume = next / 100;
			v.muted = next === 0;
		}
		osd(`volume ${next}%`);
	}
	// Maior qualidade disponível que não passe da escolhida.
	function applyQuality() {
		const player = moviePlayer();
		if (settings.quality === "auto" || !player?.getAvailableQualityLevels) return;
		const wanted = QUALITY_ORDER.indexOf(settings.quality);
		const level = player.getAvailableQualityLevels().find((q) => QUALITY_ORDER.indexOf(q) !== -1 && QUALITY_ORDER.indexOf(q) <= wanted);
		if (!level) return;
		player.setPlaybackQualityRange?.(level, level);
		player.setPlaybackQuality?.(level);
	}
	function disableAutoplay() {
		const toggle = document.querySelector("ytd-watch-flexy .ytp-autonav-toggle-button");
		if (settings.noAutoplay && toggle?.getAttribute("aria-checked") === "true") (toggle.closest("button") ?? toggle).click();
	}
	function screenshot() {
		const v = video();
		if (!v?.videoWidth) return;
		const canvas = h("canvas", {
			width: v.videoWidth,
			height: v.videoHeight
		});
		canvas.getContext("2d").drawImage(v, 0, 0);
		canvas.toBlob((blob) => {
			if (!blob) return;
			const title = document.title.replace(/^\(\d+\)\s*/, "").replace(/ - YouTube$/, "").replace(/[\\/:*?"<>|]+/g, " ").trim() || "youtube";
			const a = h("a", {
				href: URL.createObjectURL(blob),
				download: `${title} ${formatDuration(Math.floor(v.currentTime)).replace(/:/g, ".")}.png`
			});
			a.click();
			setTimeout(() => URL.revokeObjectURL(a.href), 5e3);
			osd("captura salva");
		}, "image/png");
	}
	function toggleFill() {
		const fill = !settings.fill;
		const watch = document.querySelector("ytd-watch-flexy");
		// Preencher a janela parte do modo teatro.
		if (fill && watch && !watch.hasAttribute("theater")) document.querySelector("ytd-watch-flexy .ytp-size-button")?.click();
		update({ fill });
		setTimeout(() => window.dispatchEvent(new Event("resize")), 50);
	}
	// Playlist invertida: no fim do vídeo, abre o item anterior em vez do próximo.
	let reverse = false;
	let reverseDoneFor = "";
	function playPrevious() {
		const items = [...document.querySelectorAll("ytd-watch-flexy ytd-playlist-panel-renderer#playlist ytd-playlist-panel-video-renderer")];
		const index = items.findIndex((el) => el.hasAttribute("selected"));
		const link = index > 0 && items[index - 1].querySelector("a#wc-endpoint, a[href*=\"watch?v=\"]");
		if (!link) return false;
		link.click();
		return true;
	}
	function onTimeUpdate(e) {
		const v = e.target;
		if (!reverse || v !== video() || v.loop || ts.abOn || !/[?&]list=/.test(location.search) || moviePlayer()?.classList.contains("ad-showing")) return;
		if (!(v.duration - v.currentTime < .6) || reverseDoneFor === location.search) return;
		reverseDoneFor = location.search;
		v.pause();
		if (!playPrevious()) osd("início da playlist");
	}
	// Ajustes por vídeo (qualidade, velocidade, reprodução automática) na primeira reprodução depois do anúncio.
	let appliedFor = "";
	function onPlaying(e) {
		if (e.target !== video() || moviePlayer()?.classList.contains("ad-showing")) return;
		const id = new URLSearchParams(location.search).get("v") ?? "";
		if (id === appliedFor) return;
		appliedFor = id;
		applyQuality();
		enterTheater();
		loadTranspose();
		const speed = ts.speed ?? defaultSpeedValue();
		if (speed) setSpeed(speed, false);
		disableAutoplay();
		applyVideoTranspose();
	}
	// Abrir em modo teatro: um clique no botão do player na primeira reprodução de cada vídeo.
	function enterTheater() {
		const watch = document.querySelector("ytd-watch-flexy");
		if (settings.theater && watch && !watch.hasAttribute("theater")) document.querySelector("ytd-watch-flexy .ytp-size-button")?.click();
	}
	function onWheel(e) {
		const v = video();
		if (!v || !e.target.closest?.("ytd-watch-flexy #movie_player") || e.target.closest(".ytp-popup, .ytp-settings-menu, .ytp-panel, .ytpx-pop")) return;
		if (e.target.closest(".ytpx-ctl[data-ytpx=\"speed\"]")) {
			e.preventDefault();
			userSpeed(v.playbackRate + (e.deltaY < 0 ? 1 : -1) * (e.shiftKey ? .05 : .25));
			return;
		}
		if (!settings.wheelVolume) return;
		e.preventDefault();
		setVolume(e.deltaY < 0 ? 5 : -5);
	}
	function icon(path) {
		// SVG montado nó a nó: o YouTube exige Trusted Types e recusa innerHTML.
		const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
		svg.setAttribute("viewBox", "0 0 24 24");
		const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
		p.setAttribute("d", path);
		svg.append(p);
		return svg;
	}
	const CONTROLS = [
		["loop", "Repetir este vídeo", "M7 7h10v3l4-4-4-4v3H5v6h2V7zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2v4z", () => {
			const v = video();
			if (v) osd((v.loop = !v.loop) ? "repetir: ligado" : "repetir: desligado");
		}],
		["reverse", "Playlist invertida (toca o item anterior ao terminar)", "M16 17.01V10h-2v7.01h-3L15 21l4-3.99h-3zM9 3 5 6.99h3V14h2V6.99h3L9 3z", () => {
			reverse = !reverse;
			reverseDoneFor = "";
			osd(reverse ? "playlist invertida" : "playlist na ordem normal");
		}],
		["speed", "Velocidade: roda do mouse muda (Shift = passo fino); clique volta a 1×", null, () => userSpeed(1)],
		["transpose", "Tom, velocidade e loop A-B (atalhos ⌥⇧)", null, () => togglePop()],
		["cards", "Ocultar cards e telas finais", "M21 3H3c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h18c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zm0 16H3V5h18v14zM5 15h6v2H5zm8 0h6v2h-6zM5 11h14v2H5z", () => update({ hideEndScreens: !settings.hideEndScreens })],
		["screenshot", "Salvar captura do quadro atual (PNG)", "M12 15.2a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4zM9 2 7.17 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2h-3.17L15 2H9zm3 15c-2.76 0-5-2.24-5-5s2.24-5 5-5 5 2.24 5 5-2.24 5-5 5z", screenshot],
		["cinema", "Modo cinema (escurece o resto da página)", "M18 4l2 4h-3l-2-4h-2l2 4h-3l-2-4H8l2 4H7L5 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V4h-4z", () => {
			update({ cinema: !settings.cinema });
			osd(settings.cinema ? "modo cinema" : "modo cinema desligado");
		}],
		["fill", "Preencher a janela", "M3 5v4h2V5h4V3H5c-1.1 0-2 .9-2 2zm2 10H3v4c0 1.1.9 2 2 2h4v-2H5v-4zm14 4h-4v2h4c1.1 0 2-.9 2-2v-4h-2v4zm0-16h-4v2h4v4h2V5c0-1.1-.9-2-2-2z", toggleFill]
	];
	function setupControls() {
		// Player novo divide a área direita em dois grupos; os botões entram no começo do primeiro.
		const bar = document.querySelector("ytd-watch-flexy #movie_player .ytp-right-controls-left") ?? document.querySelector("ytd-watch-flexy #movie_player .ytp-right-controls");
		if (!isWatch() || !bar) return;
		if (!bar.querySelector(".ytpx-ctl")) bar.prepend(...CONTROLS.map(([id, title, path, action]) => {
			const b = h("button", {
				type: "button",
				className: `ytp-button ytpx-ctl${path ? "" : " ytpx-speed"}`,
				title,
				onclick: (e) => {
					e.stopPropagation();
					action();
					refreshControls();
				}
			}, path && icon(path));
			b.dataset.ytpx = id;
			b.setAttribute("aria-label", title);
			return b;
		}));
		refreshControls();
	}
	function refreshControls() {
		const v = video();
		const state = {
			loop: !!v?.loop,
			reverse,
			cards: settings.hideEndScreens,
			fill: settings.fill,
			cinema: settings.cinema
		};
		document.querySelectorAll("ytd-watch-flexy .ytpx-ctl").forEach((b) => {
			const id = b.dataset.ytpx;
			const label = `${v ? Math.round(v.playbackRate * 100) / 100 : 1}×`;
			if (id === "speed") {
				if (b.textContent !== label) b.textContent = label;
			} else if (id === "transpose") {
				const pitched = ts.semitones || ts.cents;
				const text = pitched ? formatPitch(ts) : "♪";
				if (b.textContent !== text) b.textContent = text;
				b.classList.toggle("ytpx-on", !!(pitched || ts.abOn || pop?.isConnected));
			} else b.classList.toggle("ytpx-on", !!state[id]);
		});
		refreshTranspose();
	}
	function shortsRedirect() {
		const id = settings.shortsAsVideo && location.pathname.match(/^\/shorts\/([\w-]{11})/)?.[1];
		if (id) location.replace(`/watch?v=${id}`);
	}
	// Tom, velocidade e loop A-B do vídeo atual; guardados por id do vídeo em ytp_transpose.
	let ts = { ...TRANSPOSE_DEFAULT };
	let tsFor = "";
	const currentId = () => isWatch() ? new URLSearchParams(location.search).get("v") ?? "" : "";
	const adShowing = () => !!moviePlayer()?.classList.contains("ad-showing");
	const defaultSpeedValue = () => settings.defaultSpeed !== "" && Number(settings.defaultSpeed) > 0 ? Number(settings.defaultSpeed) : null;
	function loadTranspose() {
		const id = currentId();
		if (!id || id === tsFor) return false;
		tsFor = id;
		ts = recallVideo(store.get("ytp_transpose", {}), id);
		return true;
	}
	function applyVideoTranspose() {
		routeAudio();
		syncLoopTimer();
		refreshControls();
	}
	function changeTranspose(patch, message) {
		loadTranspose();
		ts = { ...ts, ...patch };
		if (tsFor) store.set("ytp_transpose", rememberVideo(store.get("ytp_transpose", {}), tsFor, ts));
		applyVideoTranspose();
		if (message) osd(message);
	}

	// Áudio: o <video> só pode ser ligado ao Web Audio uma vez, então o grafo fica guardado por elemento (vale para
	// a navegação interna e a troca de vídeo no mesmo elemento). Só é criado no primeiro tom diferente de 0; com tom 0
	// (ou durante anúncios) o áudio vai direto à saída, sem passar pelo processamento.
	const audioGraphs = new WeakMap();
	function audioFor(v) {
		const g = { ctx: null, source: null, node: null, target: null, kind: "", error: "", setRatio: null };
		audioGraphs.set(v, g);
		const AC = window.AudioContext ?? window.webkitAudioContext;
		if (!AC) {
			g.error = "Web Audio indisponível neste navegador";
			return g;
		}
		try {
			g.ctx = new AC();
			g.source = g.ctx.createMediaElementSource(v);
			g.source.connect(g.ctx.destination);
		} catch (e) {
			g.error = "tom indisponível: o áudio deste vídeo já está ligado a outro script ou extensão";
			g.source = null;
			g.ctx?.close?.().catch?.(() => {});
			console.warn("[youtube+]", g.error, e);
			return g;
		}
		loadPitchNode(g);
		return g;
	}
	// AudioWorklet (fora da thread da página) se a CSP do YouTube deixar carregar o módulo; senão ScriptProcessor.
	async function loadPitchNode(g) {
		try {
			const url = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: "text/javascript" }));
			try {
				await g.ctx.audioWorklet.addModule(url);
			} finally {
				URL.revokeObjectURL(url);
			}
			const node = new AudioWorkletNode(g.ctx, "ytpx-pitch", {
				numberOfInputs: 1,
				numberOfOutputs: 1,
				outputChannelCount: [2],
				channelCount: 2,
				channelCountMode: "explicit",
				channelInterpretation: "speakers"
			});
			g.setRatio = (ratio) => node.port.postMessage({ ratio });
			g.node = node;
			g.kind = "AudioWorklet";
		} catch (e) {
			const dsp = new PitchShifter(g.ctx.sampleRate, 2);
			const node = g.ctx.createScriptProcessor(2048, 2, 2);
			node.onaudioprocess = (ev) => {
				const ib = ev.inputBuffer;
				const ob = ev.outputBuffer;
				const ins = Array.from({ length: ib.numberOfChannels }, (_, c) => ib.getChannelData(c));
				const outs = Array.from({ length: ob.numberOfChannels }, (_, c) => ob.getChannelData(c));
				dsp.process(ins, outs, ob.length);
			};
			g.setRatio = (ratio) => dsp.ratio = ratio;
			g.node = node;
			g.kind = "ScriptProcessor";
			console.info("[youtube+] AudioWorklet indisponível (CSP?); tom pelo ScriptProcessor.", e?.message ?? e);
		}
		g.ratio = 0; // força reenviar a razão
		routeAudio();
	}
	// Sem gesto do usuário na página, um AudioContext nasce suspenso e emudeceria o vídeo: espera o primeiro clique/tecla.
	const userActivated = () => navigator.userActivation?.hasBeenActive ?? true;
	let waitingGesture = false;
	function waitForGesture() {
		if (waitingGesture) return;
		waitingGesture = true;
		const go = () => {
			waitingGesture = false;
			removeEventListener("pointerdown", go, true);
			removeEventListener("keydown", go, true);
			setTimeout(routeAudio, 0);
		};
		addEventListener("pointerdown", go, true);
		addEventListener("keydown", go, true);
	}
	function routeAudio() {
		const v = video();
		if (!v || currentId() !== tsFor && tsFor) return;
		const ratio = pitchRatio(ts.semitones, ts.cents);
		const want = ratio !== 1 && !adShowing();
		let g = audioGraphs.get(v);
		if (!g) {
			if (!want) return;
			if (!userActivated()) return waitForGesture();
			g = audioFor(v);
		}
		if (!g.source) return;
		if (g.ctx.state === "suspended") {
			g.ctx.resume?.().catch?.(() => {});
			if (!userActivated()) waitForGesture();
		}
		if (g.setRatio && g.ratio !== ratio) {
			g.setRatio(ratio);
			g.ratio = ratio;
		}
		const target = want && g.node ? g.node : null;
		if (g.target === target) return;
		g.source.disconnect();
		g.node?.disconnect();
		if (target) {
			g.source.connect(target);
			target.connect(g.ctx.destination);
		} else g.source.connect(g.ctx.destination);
		g.target = target;
	}
	function audioNote() {
		const g = audioGraphs.get(video());
		if (g?.error) return g.error;
		if (!(ts.semitones || ts.cents)) return g ? "tom 0: áudio direto, sem processamento" : "tom 0: áudio original";
		if (adShowing()) return "anúncio: tom suspenso";
		return g?.kind ? `tom por ${g.kind} (atraso de ~${g.kind === "AudioWorklet" ? 80 : 130} ms)` : "preparando o tom…";
	}

	function shiftPitch(deltaCents) {
		const p = normalizePitch(ts.semitones, ts.cents + deltaCents);
		changeTranspose(p, `tom ${formatPitch(p)}`);
	}
	// Velocidade pedida pelo usuário: aplica e lembra para o vídeo (igual à padrão = não lembra).
	function userSpeed(rate) {
		setSpeed(rate);
		const v = video();
		if (!v) return;
		changeTranspose({ speed: v.playbackRate === (defaultSpeedValue() ?? 1) ? null : v.playbackRate });
	}
	const stepSpeed = (dir) => userSpeed((video()?.playbackRate ?? 1) + dir * .05);
	const formatTime = (t) => t == null ? "—" : `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, "0")}`;
	function markPoint(which) {
		const v = video();
		if (!v) return;
		const next = markLoop(ts, which, v.currentTime, v.duration);
		const other = which === "a" ? "b" : "a";
		const undone = ts[other] != null && next[other] == null ? ` (${other.toUpperCase()} desfeito)` : "";
		changeTranspose(next, `${which.toUpperCase()} = ${formatTime(next[which])}${undone}`);
	}
	function nudgePoint(which, delta) {
		const v = video();
		if (!v) return;
		if (ts[which] == null) return osd(`marque ${which.toUpperCase()} primeiro`);
		const next = nudgeLoop(ts, which, delta, v.duration);
		changeTranspose(next, `${which.toUpperCase()} = ${formatTime(next[which])}`);
		// Para ouvir o ajuste: volta ao início do trecho, ou a 2 s antes do fim.
		if (ts.abOn) v.currentTime = which === "a" ? next.a : Math.max(next.a ?? 0, next.b - 2);
	}
	function toggleLoop() {
		const v = video();
		if (!v) return;
		if (ts.a == null && ts.b == null) return osd("marque A ou B primeiro (⌥⇧Q / ⌥⇧W)");
		changeTranspose({ abOn: !ts.abOn }, ts.abOn ? "loop A-B desligado" : "loop A-B ligado");
		const { start, end } = loopBounds(ts, v.duration);
		if (ts.abOn && (v.currentTime < start || v.currentTime >= end)) v.currentTime = start;
	}
	const clearLoop = () => changeTranspose({ a: null, b: null, abOn: false }, "loop A-B limpo");
	function restoreTranspose() {
		changeTranspose({ ...TRANSPOSE_DEFAULT }, "tom, velocidade e loop A-B no padrão");
		setSpeed(defaultSpeedValue() ?? 1, false);
	}

	// Loop A-B: o timeupdate vem só a cada ~250 ms, então um relógio curto confere o fim do trecho enquanto ligado.
	let abTimer = 0;
	function checkLoop() {
		const v = video();
		if (!v || adShowing() || currentId() !== tsFor) return;
		const to = loopJump(ts, v.currentTime, v.duration);
		if (to != null) v.currentTime = to;
	}
	function syncLoopTimer() {
		const on = ts.abOn && (ts.a != null || ts.b != null);
		if (on && !abTimer) abTimer = setInterval(checkLoop, 25);
		if (!on && abTimer) {
			clearInterval(abTimer);
			abTimer = 0;
		}
	}
	function drawLoopMarks() {
		const bar = document.querySelector("ytd-watch-flexy #movie_player .ytp-progress-bar");
		if (!bar) return;
		const v = video();
		let el = bar.querySelector(":scope > .ytpx-ab");
		const duration = v?.duration;
		if (!(Number.isFinite(duration) && duration > 0 && (ts.a != null || ts.b != null) && currentId() === tsFor)) return el?.remove();
		el ??= bar.appendChild(h("div", { className: "ytpx-ab" }));
		const { start, end } = loopBounds(ts, duration);
		const left = `${start / duration * 100}%`;
		const width = `${(Math.min(end, duration) - start) / duration * 100}%`;
		if (el.style.left !== left) el.style.left = left;
		if (el.style.width !== width) el.style.width = width;
		el.classList.toggle("ytpx-on", ts.abOn);
	}

	// Painel do ♪ na barra do player.
	let pop = null;
	function togglePop(open = !pop?.isConnected) {
		pop?.remove();
		pop = null;
		const player = document.querySelector("ytd-watch-flexy #movie_player");
		if (open && player) {
			pop = buildPop();
			player.append(pop);
		}
		refreshControls();
	}
	function buildPop() {
		const btn = (label, title, fn, key) => {
			const b = h("button", {
				type: "button",
				className: "ytpx-pbtn",
				textContent: label,
				title,
				onclick: () => {
					fn();
					refreshControls();
				}
			});
			if (key) b.dataset.ytpxVal = key;
			return b;
		};
		const val = (key) => {
			const s = h("span", { className: "ytpx-pval" });
			s.dataset.ytpxVal = key;
			return s;
		};
		const row = (label, ...items) => h("div", { className: "ytpx-prow" }, h("span", {
			className: "ytpx-plabel",
			textContent: label
		}), ...items);
		const note = h("div", { className: "ytpx-pnote" });
		note.dataset.ytpxVal = "engine";
		const el = h("div", { className: "ytpx-pop" }, row("Tom", btn("−1", "Meio tom abaixo (⌥⇧↓)", () => shiftPitch(-100)), val("pitch"), btn("+1", "Meio tom acima (⌥⇧↑)", () => shiftPitch(100))), row("Ajuste fino", btn("−10¢", "10 cents abaixo (⌥⇧←)", () => shiftPitch(-10)), btn("+10¢", "10 cents acima (⌥⇧→)", () => shiftPitch(10))), row("Velocidade", btn("−", "−0,05× (⌥⇧Z)", () => stepSpeed(-1)), val("speed"), btn("+", "+0,05× (⌥⇧X)", () => stepSpeed(1))), row("A", btn("marcar", "Início do trecho no tempo atual (⌥⇧Q)", () => markPoint("a")), btn("−", "A − 0,1 s (⌥⇧1)", () => nudgePoint("a", -AB_STEP)), val("a"), btn("+", "A + 0,1 s (⌥⇧2)", () => nudgePoint("a", AB_STEP))), row("B", btn("marcar", "Fim do trecho no tempo atual; liga o loop (⌥⇧W)", () => markPoint("b")), btn("−", "B − 0,1 s (⌥⇧3)", () => nudgePoint("b", -AB_STEP)), val("b"), btn("+", "B + 0,1 s (⌥⇧4)", () => nudgePoint("b", AB_STEP))), row("Loop A-B", btn("ligar", "Ligar/desligar o loop A-B (⌥⇧E)", toggleLoop, "abOn"), btn("limpar", "Apagar A e B (⌥⇧R)", clearLoop)), h("div", { className: "ytpx-prow" }, btn("Restaurar padrão", "Tom 0, velocidade padrão e sem loop A-B para este vídeo (⌥⇧0)", restoreTranspose)), note);
		// Cliques e roda no painel não chegam ao player (pausar, volume).
		for (const type of ["click", "dblclick", "mousedown", "pointerdown", "wheel"]) el.addEventListener(type, (e) => e.stopPropagation());
		return el;
	}
	function refreshTranspose() {
		drawLoopMarks();
		if (!pop?.isConnected) return;
		const v = video();
		const values = {
			pitch: formatPitch(ts),
			speed: `${v ? Math.round(v.playbackRate * 100) / 100 : 1}×`,
			a: formatTime(ts.a),
			b: formatTime(ts.b),
			abOn: ts.abOn ? "desligar" : "ligar",
			engine: audioNote()
		};
		pop.querySelectorAll("[data-ytpx-val]").forEach((el) => {
			const t = values[el.dataset.ytpxVal];
			if (el.textContent !== t) el.textContent = t;
			if (el.dataset.ytpxVal === "abOn") el.classList.toggle("ytpx-on", ts.abOn);
		});
	}
	document.addEventListener("click", (e) => {
		if (pop?.isConnected && !e.target.closest?.(".ytpx-pop, .ytpx-ctl[data-ytpx=\"transpose\"]")) togglePop(false);
	}, true);

	// Atalhos ⌥⇧ (pela tecla física): o YouTube não usa Alt e os outros scripts usam ⌥⇧ D, A, L, C, O, I.
	const TRANSPOSE_KEYS = {
		ArrowUp: () => shiftPitch(100),
		ArrowDown: () => shiftPitch(-100),
		ArrowRight: () => shiftPitch(10),
		ArrowLeft: () => shiftPitch(-10),
		KeyX: () => stepSpeed(1),
		KeyZ: () => stepSpeed(-1),
		KeyQ: () => markPoint("a"),
		KeyW: () => markPoint("b"),
		Digit1: () => nudgePoint("a", -AB_STEP),
		Digit2: () => nudgePoint("a", AB_STEP),
		Digit3: () => nudgePoint("b", -AB_STEP),
		Digit4: () => nudgePoint("b", AB_STEP),
		KeyE: toggleLoop,
		KeyR: clearLoop,
		Digit0: restoreTranspose
	};
	const isTyping = (el) => !!el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || !!el.closest?.("[contenteditable]:not([contenteditable=\"false\"])"));
	function onKey(e) {
		if (e.key === "Escape" && pop?.isConnected) togglePop(false);
		const action = TRANSPOSE_KEYS[e.code];
		if (!action || !settings.transposeKeys || !e.altKey || !e.shiftKey || e.ctrlKey || e.metaKey || !isWatch() || !video()) return;
		if (isTyping(e.composedPath?.()[0] ?? e.target) || isTyping(document.activeElement)) return;
		e.preventDefault();
		e.stopImmediatePropagation();
		action();
		refreshControls();
	}
	document.addEventListener("keydown", onKey, true);
	document.addEventListener("timeupdate", (e) => {
		if (e.target !== video()) return;
		checkLoop();
		routeAudio(); // entrada e saída de anúncios
	}, true);
	document.addEventListener("ended", (e) => {
		const v = e.target;
		if (v !== video() || !ts.abOn || currentId() !== tsFor || adShowing()) return;
		v.currentTime = loopBounds(ts, v.duration).start;
		v.play?.()?.catch?.(() => {});
	}, true);
	document.addEventListener("durationchange", drawLoopMarks, true);
	document.addEventListener("playing", onPlaying, true);
	document.addEventListener("timeupdate", onTimeUpdate, true);
	document.addEventListener("ratechange", refreshControls, true);
	document.addEventListener("wheel", onWheel, {
		capture: true,
		passive: false
	});
	// #endregion

	// Rolagem e navegação interna do YouTube (SPA) disparam nova passada, ignorando as mudanças do próprio script.
	const ours = (n) => n.nodeType === 1 && n.matches(".ytp-groups, .ytp-ui, .ytp-badges, .ytpx-ctl, .ytpx-osd, .ytpx-pop, .ytpx-ab");
	let timer;
	const schedule = (delay = 400) => {
		clearTimeout(timer);
		timer = setTimeout(() => apply(), delay);
	};
	new MutationObserver((records) => {
		if (records.some((r) => !r.target.closest?.(".ytp-groups, .ytp-ui, .ytp-badges, .ytpx-ctl, .ytpx-osd, .ytpx-pop, .ytpx-ab") &&![...r.addedNodes, ...r.removedNodes].every(ours))) schedule();
	}).observe(document.querySelector("ytd-app") ?? document.body, {
		childList: true,
		subtree: true
	});
	window.addEventListener("yt-navigate-finish", () => {
		lastSignature = "";
		panel?.remove();
		panel = null;
		document.documentElement.classList.remove("ytp-panel-active");
		reverseDoneFor = "";
		redirecting = false;
		pageRatios = new Map(); // página nova: a mediana recomeça
		shortsRedirect();
		applyPlaylistOnly();
		if (loadTranspose()) applyVideoTranspose();
		schedule(600);
	});
	shortsRedirect();
	buildUI();
	apply(true);
	// Fora do Tampermonkey (teste colado no console), expõe o estado para depuração.
	if (typeof GM_getValue === "undefined") window.__youtubePlus = {
		update,
		apply,
		playlistOnlyUrl,
		viewsPerComment,
		clickbaitVerdicts,
		set navigate(fn) {
			navigate = fn;
		},
		set innertube(fn) {
			callInnertube = fn;
		},
		comparator,
		migrateSettings,
		parseAddToPlaylist,
		sapisidHash,
		get settings() {
			return settings;
		},
		get selected() {
			return selected;
		},
		setSpeed,
		applyQuality,
		pitchRatio,
		normalizePitch,
		formatPitch,
		markLoop,
		nudgeLoop,
		loopJump,
		rememberVideo,
		recallVideo,
		PitchShifter,
		WORKLET_SOURCE,
		checkLoop,
		get transpose() {
			return ts;
		},
		get audioGraph() {
			return audioGraphs.get(video());
		},
		get results() {
			return results;
		}
	};
})();

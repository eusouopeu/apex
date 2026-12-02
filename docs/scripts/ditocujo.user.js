// ==UserScript==
// @name         Citação ABNT
// @namespace    pedro-citacao-abnt
// @version      2026.11.12.1
// @description  Gera a referência ABNT (NBR 6023:2018) e a citação (NBR 10520) da página aberta — página web, artigo de periódico, livro ou tese — lendo citation_*, Dublin Core, JSON-LD e Open Graph, completando pelo DOI (Crossref). Campos editáveis, cópia com negrito, citação direta do trecho selecionado (com página no Leitor de PDF) e lista de referências em ordem alfabética para o TCC. Alt+Shift+A.
// @match        *://*/*
// @noframes
// @connect      api.crossref.org
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_setClipboard
// @grant        GM_registerMenuCommand
// @run-at       document-idle
// @updateURL    https://gist.githubusercontent.com/eusouopeu/79aace612e3ce861ec2f0f28a369b5fa/raw/citacao-abnt.user.js
// @downloadURL  https://gist.githubusercontent.com/eusouopeu/79aace612e3ce861ec2f0f28a369b5fa/raw/citacao-abnt.user.js
// ==/UserScript==

(function() {
	"use strict";
	const IS_TM = typeof GM_xmlhttpRequest === "function";
	const store = {
		get: (k, d) => IS_TM ? GM_getValue(k, d) : JSON.parse(localStorage.getItem(`abnt:${k}`) ?? JSON.stringify(d)),
		set: (k, v) => IS_TM ? GM_setValue(k, v) : localStorage.setItem(`abnt:${k}`, JSON.stringify(v))
	};

	// #region nomes e datas (puros, testados)
	const PARENTESCO = new Set(["filho", "filha", "júnior", "junior", "jr.", "jr", "neto", "neta", "sobrinho", "sobrinha", "segundo"]);
	const ENTIDADE = /\b(universidade|university|instituto|institute|ministério|ministry|secretaria|agência|agency|associação|association|fundação|foundation|conselho|council|departamento|department|organização|organization|organisation|empresa|ltda|s\.a\.|inc\.?|corporation|ibge|ipea|governo|government|prefeitura|tribunal|senado|câmara|banco|sebrae|redação|equipe|comitê|committee)\b/i;
	const up = (s) => s.toLocaleUpperCase("pt-BR");
	// "João da Silva Souza Filho" ou "Souza Filho, João da Silva" → { entrada: "SOUZA FILHO", prenomes: "João da Silva" }
	function nome(raw) {
		const s = String(raw ?? "").replace(/\s+/g, " ").replace(/^(por|by)\s+/i, "").trim();
		if (!s) return null;
		if (ENTIDADE.test(s) || /^[A-Z0-9&.-]{2,}$/.test(s)) return { entrada: up(s), prenomes: "", entidade: true };
		if (s.includes(",")) {
			const [last, ...rest] = s.split(",");
			return { entrada: up(last.trim()), prenomes: rest.join(",").trim() };
		}
		const words = s.split(" ");
		if (words.length === 1) return { entrada: up(s), prenomes: "" };
		let i = words.length - 1;
		if (PARENTESCO.has(words[i].toLowerCase()) && i > 1) i--;
		const entrada = words.slice(i).join(" ");
		const pre = words.slice(0, i);
		// Partícula logo antes do sobrenome fica com os prenomes ("Ives Gandra da" → "SILVA, Ives Gandra da").
		return { entrada: up(entrada), prenomes: pre.join(" ") };
	}
	const fmtNome = (n) => n.prenomes ? `${n.entrada}, ${n.prenomes}` : n.entrada;
	function autoresABNT(lista, todos = false) {
		const ns = lista.map(nome).filter(Boolean);
		if (!ns.length) return "";
		if (ns.length > 3 && !todos) return `${fmtNome(ns[0])} et al`;
		return ns.map(fmtNome).join("; ");
	}
	const MESES = ["jan.", "fev.", "mar.", "abr.", "maio", "jun.", "jul.", "ago.", "set.", "out.", "nov.", "dez."];
	// "2020-03-05", "2020-03", "2020" ou Date → "5 mar. 2020", "mar. 2020", "2020"
	function dataABNT(d, comDia = true) {
		if (typeof d?.getFullYear === "function") d = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
		const br = String(d ?? "").match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
		if (br) return dataABNT(`${br[3]}-${br[2]}-${br[1]}`, comDia);
		const m = String(d ?? "").match(/(\d{4})(?:[-/](\d{1,2}))?(?:[-/](\d{1,2}))?/);
		if (!m) return "";
		const [, y, mo, dd] = m;
		if (!mo) return y;
		const mes = MESES[Number(mo) - 1];
		if (!mes) return y;
		return dd && comDia ? `${Number(dd)} ${mes} ${y}` : `${mes} ${y}`;
	}
	const ano = (d) => String(d ?? "").match(/\d{4}/)?.[0] ?? "";
	// Sem autoria: entrada pelo título, primeira palavra em maiúsculas (e a seguinte, se a primeira for artigo/monossílabo).
	function tituloEntrada(titulo) {
		const w = String(titulo).split(" ");
		const n = w.length > 1 && (w[0].length <= 2 || /^(um|uma|uns|umas|the|an)$/i.test(w[0])) ? 2 : 1;
		return [up(w.slice(0, n).join(" ")), ...w.slice(n)].join(" ");
	}
	function separarSubtitulo(titulo, subtitulo) {
		if (subtitulo) return [titulo.trim(), subtitulo.trim()];
		const i = titulo.indexOf(": ");
		return i > 0 ? [titulo.slice(0, i).trim(), titulo.slice(i + 2).trim()] : [titulo.trim(), ""];
	}
	const fim = (s) => s ? (/[.?!]$/.test(s) ? s : `${s}.`) : "";
	// #endregion

	// #region formatação
	// Devolve { html, texto }: html com <b> no destaque; texto sem marcação.
	function formatar(m, opcoes = {}) {
		const acesso = dataABNT(opcoes.acesso ?? new Date());
		const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
		const b = (s) => `<b>${esc(s)}</b>`;
		const [tit, sub] = separarSubtitulo(m.titulo || "[Sem título]", m.subtitulo);
		const autores = autoresABNT(m.autores ?? [], opcoes.todosAutores);
		const partes = [];
		// Título: em negrito, exceto quando é a entrada (sem autor) ou no artigo (o destaque vai no periódico).
		const destaqueNoTitulo = m.tipo !== "artigo";
		let titulo;
		if (!autores) titulo = esc(tituloEntrada(tit)) + (sub ? `: ${esc(sub)}` : "");
		else titulo = (destaqueNoTitulo ? b(tit) : esc(tit)) + (sub ? `: ${esc(sub)}` : "");
		if (autores) partes.push(esc(fim(autores)));
		partes.push(fim(titulo));
		const local = m.local?.trim();
		const editora = m.editora?.trim();
		const dataTxt = m.tipo === "web" ? dataABNT(m.data) : m.tipo === "artigo" ? dataABNT(m.data, false) : ano(m.data);
		if (m.tipo === "artigo") {
			const per = [m.periodico ? b(m.periodico) : "", local ? esc(local) : "", m.volume && `v. ${esc(m.volume)}`, m.numero && `n. ${esc(m.numero)}`, m.paginas && `p. ${esc(m.paginas.replace(/\s*[–—-]\s*/, "-"))}`, dataTxt || "[s. d.]"].filter(Boolean);
			partes.push(fim(per.join(", ")));
		} else if (m.tipo === "livro") {
			if (m.edicao) partes.push(`${esc(String(m.edicao).replace(/\D.*$/, ""))}. ed.`);
			partes.push(fim(`${local ? esc(local) : "[<i>S. l.</i>]"}: ${editora ? esc(editora) : "[<i>s. n.</i>]"}, ${dataTxt || "[s. d.]"}`));
		} else if (m.tipo === "tese") {
			if (dataTxt) partes.push(fim(dataTxt));
			const trabalho = m.grau || "Trabalho acadêmico";
			partes.push(fim(`${esc(trabalho)} – ${[editora || "[Instituição]", local].filter(Boolean).map(esc).join(", ")}, ${dataTxt || "[s. d.]"}`));
		} else {
			const pub = [local && editora ? `${esc(local)}: ${esc(editora)}` : esc(editora || local || ""), dataTxt].filter(Boolean).join(", ");
			if (pub) partes.push(fim(pub));
		}
		if (m.doi) partes.push(`DOI: ${esc(/^https?:/.test(m.doi) ? m.doi : `https://doi.org/${m.doi}`)}.`);
		if (m.url && !(m.doi && m.url.includes(m.doi))) partes.push(`Disponível em: ${esc(m.url)}. Acesso em: ${acesso}.`);
		const html = partes.join(" ").replace(/\.\./g, ".").replace(/\s+/g, " ").trim();
		const texto = html.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
		return { html, texto };
	}
	// (SOBRENOME, 2020, p. 3) / Sobrenome (2020, p. 3)
	function citacao(m, { pagina = "", narrativa = false } = {}) {
		const ns = (m.autores ?? []).map(nome).filter(Boolean);
		const a = ano(m.data) || "[s. d.]";
		const p = pagina ? `, p. ${pagina}` : "";
		if (!ns.length) {
			const w = separarSubtitulo(m.titulo || "", "")[0].split(" ");
			const curto = tituloEntrada(w.slice(0, w[0]?.length <= 2 ? 2 : 1).join(" "));
			return narrativa ? `${curto} (${a}${p})` : `(${curto}..., ${a}${p})`;
		}
		const cap = (e) => e.entidade ? e.entrada : e.entrada.toLocaleLowerCase("pt-BR").replace(/(^|\s)\p{L}/gu, (c) => c.toLocaleUpperCase("pt-BR"));
		if (narrativa) {
			const lista = ns.length > 3 ? `${cap(ns[0])} et al.` : ns.length === 1 ? cap(ns[0]) : `${ns.slice(0, -1).map(cap).join(", ")} e ${cap(ns.at(-1))}`;
			return `${lista} (${a}${p})`;
		}
		const lista = ns.length > 3 ? `${ns[0].entrada} et al.` : ns.map((n) => n.entrada).join("; ");
		return `(${lista}, ${a}${p})`;
	}
	// #endregion

	// #region leitura dos metadados da página
	function jsonLd(doc) {
		const out = [];
		const walk = (o) => {
			if (!o || typeof o !== "object") return;
			if (Array.isArray(o)) return o.forEach(walk);
			if (o["@graph"]) walk(o["@graph"]);
			if (o["@type"]) out.push(o);
		};
		for (const s of doc.querySelectorAll("script[type=\"application/ld+json\"]")) {
			try {
				walk(JSON.parse(s.textContent));
			} catch {}
		}
		const tipo = (o) => [].concat(o["@type"]).join(" ");
		return out.find((o) => /ScholarlyArticle|NewsArticle|BlogPosting|Article|Report|Thesis|Book|Chapter/.test(tipo(o))) ?? out.find((o) => /WebPage/.test(tipo(o))) ?? null;
	}
	function coletar(doc = document, loc = location) {
		const metas = (...names) => names.flatMap((n) => [...doc.querySelectorAll(`meta[name="${n}" i], meta[property="${n}" i]`)].map((m) => m.content?.trim()).filter(Boolean));
		const meta = (...names) => metas(...names)[0] ?? "";
		const ld = jsonLd(doc);
		const ldNames = (v) => [].concat(v ?? []).map((a) => typeof a === "string" ? a : a?.name).filter(Boolean);
		const ldTipo = ld ? [].concat(ld["@type"]).join(" ") : "";
		let autores = metas("citation_author");
		if (!autores.length) autores = metas("dc.creator", "dcterms.creator");
		if (!autores.length && ld) autores = ldNames(ld.author);
		if (!autores.length) autores = metas("author", "article:author", "parsely-author").filter((a) => !/^https?:/.test(a));
		autores = [...new Set(autores.flatMap((a) => a.split(/\s*;\s*/)))];
		const site = meta("og:site_name", "application-name") || (ld && ldNames(ld.publisher)[0]) || "";
		let titulo = meta("citation_title", "dc.title", "dcterms.title") || ld?.headline || ld?.name || meta("og:title", "twitter:title") || doc.title || "";
		if (site) titulo = titulo.replace(new RegExp(`\\s*[|–—-]\\s*${site.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "i"), "");
		titulo = titulo.replace(/\s+/g, " ").trim();
		const canonical = doc.querySelector("link[rel=canonical]")?.href;
		let url = canonical && /^https?:/.test(canonical) ? canonical : loc.href;
		try {
			const u = new URL(url);
			[...u.searchParams.keys()].filter((k) => /^(utm_|fbclid|gclid|mc_)/.test(k)).forEach((k) => u.searchParams.delete(k));
			u.hash = "";
			url = u.href;
		} catch {}
		if (/^https?:\/\/(127\.0\.0\.1|localhost)/.test(url)) url = meta("citation_pdf_url");
		const doi = (meta("citation_doi", "dc.identifier", "prism.doi", "bepress_citation_doi").match(/10\.\d{4,9}\/\S+/) ?? [""])[0];
		const periodico = meta("citation_journal_title", "prism.publicationname", "citation_conference_title") || (ld?.isPartOf && ldNames(ld.isPartOf)[0]) || "";
		const isbn = meta("citation_isbn", "books:isbn") || ld?.isbn || "";
		const instituicao = meta("citation_dissertation_institution", "citation_technical_report_institution");
		const tipo = instituicao ? "tese" : periodico ? "artigo" : isbn || /Book/.test(ldTipo) || meta("og:type") === "books.book" ? "livro" : "web";
		const primeira = meta("citation_firstpage");
		const ultima = meta("citation_lastpage");
		return {
			tipo,
			autores,
			titulo,
			subtitulo: "",
			periodico,
			local: "",
			editora: tipo === "tese" ? instituicao : meta("citation_publisher", "dc.publisher", "dcterms.publisher") || (tipo === "web" ? site : ld && ldNames(ld.publisher)[0]) || "",
			data: meta("citation_publication_date", "citation_date", "citation_online_date", "dc.date", "dcterms.issued", "article:published_time", "date", "pubdate") || ld?.datePublished || doc.querySelector("time[datetime]")?.getAttribute("datetime") || "",
			volume: meta("citation_volume", "prism.volume"),
			numero: meta("citation_issue", "prism.number"),
			paginas: primeira ? [primeira, ultima].filter(Boolean).join("-") : "",
			edicao: "",
			grau: "",
			doi,
			isbn,
			url
		};
	}
	// Completa com o Crossref quando há DOI (só o DOI sai do navegador).
	function crossref(doi) {
		return new Promise((resolve) => {
			if (!IS_TM || !doi) return resolve(null);
			GM_xmlhttpRequest({
				method: "GET",
				url: `https://api.crossref.org/works/${encodeURIComponent(doi)}`,
				timeout: 10000,
				responseType: "json",
				onload: (r) => resolve(r.status === 200 ? (r.response ?? JSON.parse(r.responseText)).message : null),
				onerror: () => resolve(null),
				ontimeout: () => resolve(null)
			});
		});
	}
	function mesclarCrossref(m, c) {
		if (!c) return m;
		const parts = (c["published-print"] ?? c["published-online"] ?? c.issued)?.["date-parts"]?.[0] ?? [];
		const tipos = { "journal-article": "artigo", "proceedings-article": "artigo", book: "livro", monograph: "livro", "edited-book": "livro", dissertation: "tese" };
		return {
			...m,
			tipo: tipos[c.type] ?? m.tipo,
			autores: c.author?.length ? c.author.map((a) => a.family ? `${a.family}, ${a.given ?? ""}`.trim().replace(/,$/, "") : a.name).filter(Boolean) : m.autores,
			titulo: c.title?.[0] ?? m.titulo,
			subtitulo: c.subtitle?.[0] ?? m.subtitulo,
			periodico: c["container-title"]?.[0] ?? m.periodico,
			editora: c.publisher ?? m.editora,
			data: parts.length ? parts.map((p, i) => i ? String(p).padStart(2, "0") : p).join("-") : m.data,
			volume: c.volume ?? m.volume,
			numero: c.issue ?? m.numero,
			paginas: c.page ?? m.paginas,
			isbn: c.ISBN?.[0] ?? m.isbn
		};
	}
	// Página do trecho selecionado no Leitor de PDF (marcadores [data-pg]).
	function paginaDaSelecao(sel = window.getSelection()) {
		if (!sel?.rangeCount) return "";
		const start = sel.getRangeAt(0).startContainer;
		const marks = [...document.querySelectorAll("[data-pg]")];
		let pg = "";
		for (const el of marks) {
			if (el === start || el.compareDocumentPosition(start) & Node.DOCUMENT_POSITION_FOLLOWING) pg = el.dataset.pg;
			else break;
		}
		return pg;
	}
	// #endregion

	// #region interface
	const h = (tag, props = {}, ...kids) => {
		const el = Object.assign(document.createElement(tag), props);
		el.append(...kids.flat().filter((k) => k != null && k !== false));
		return el;
	};
	const CSS = `
		:host { all: initial; }
		.ov { position: fixed; inset: 0; z-index: 2147483647; background: #0006; display: grid; place-items: center; font: 13px/1.45 system-ui, sans-serif; }
		.dlg { width: min(720px, calc(100vw - 32px)); max-height: calc(100vh - 32px); overflow: auto; background: #fff; color: #222; border-radius: 12px; padding: 16px; box-shadow: 0 10px 40px #0007; }
		@media (prefers-color-scheme: dark) { .dlg { background: #232325; color: #eee; } input, select, textarea { background: #2d2d30 !important; color: #eee !important; border-color: #444 !important; } .prev { background: #2a2a2d !important; } }
		h3 { margin: 0 0 10px; font-size: 15px; } .tabs { display: flex; gap: 6px; margin-bottom: 10px; }
		.grid { display: grid; grid-template-columns: 110px 1fr; gap: 6px 10px; align-items: center; }
		label { color: #888; text-align: right; } input, select, textarea { font: inherit; width: 100%; box-sizing: border-box; padding: 4px 6px; border: 1px solid #ccc; border-radius: 5px; }
		textarea { min-height: 44px; resize: vertical; }
		.prev { margin: 12px 0; padding: 10px 12px; background: #f6f4ee; border-radius: 8px; font: 14px/1.5 Georgia, serif; user-select: text; }
		.btns { display: flex; flex-wrap: wrap; gap: 6px; } button { font: inherit; border: 1px solid #2563eb; background: transparent; color: #2563eb; padding: 4px 10px; border-radius: 6px; cursor: pointer; }
		button.on, button.pri { background: #2563eb; color: #fff; } .muted { color: #888; } .item { display: flex; gap: 8px; padding: 6px 0; border-bottom: 1px solid #8883; } .item div { flex: 1; font: 13px/1.45 Georgia, serif; }
		@media (max-width: 560px) { .grid { grid-template-columns: 1fr; } label { text-align: left; } }
	`;
	const CAMPOS = {
		web: ["autores", "titulo", "subtitulo", "editora:Site", "local", "data", "url"],
		artigo: ["autores", "titulo", "subtitulo", "periodico", "local", "volume", "numero", "paginas", "data", "doi", "url"],
		livro: ["autores", "titulo", "subtitulo", "edicao", "local", "editora", "data", "isbn", "url"],
		tese: ["autores", "titulo", "subtitulo", "grau", "editora:Instituição", "local", "data", "url"]
	};
	const ROTULO = { autores: "Autores (um por linha)", titulo: "Título", subtitulo: "Subtítulo", periodico: "Periódico", local: "Local", editora: "Editora", volume: "Volume", numero: "Número", paginas: "Páginas", data: "Data (AAAA-MM-DD)", doi: "DOI", url: "URL", edicao: "Edição", isbn: "ISBN", grau: "Grau", pagina: "Página citada" };
	async function copiar(texto, html) {
		try {
			if (html && window.ClipboardItem) {
				await navigator.clipboard.write([new ClipboardItem({ "text/html": new Blob([html], { type: "text/html" }), "text/plain": new Blob([texto], { type: "text/plain" }) })]);
				return;
			}
			await navigator.clipboard.writeText(texto);
		} catch {
			if (IS_TM) GM_setClipboard(texto, "text");
		}
	}
	let host;
	function abrir() {
		host?.remove();
		const trecho = String(window.getSelection() ?? "").replace(/\s+/g, " ").trim();
		const m = coletar();
		const opcoes = { todosAutores: store.get("todosAutores", false), pagina: paginaDaSelecao() };
		host = h("div", { id: "pedro-abnt" });
		const root = host.attachShadow({ mode: "open" });
		const prev = h("div", { className: "prev" });
		const cit = h("div", { className: "muted" });
		const corpo = h("div");
		const fechar = () => host.remove();
		const ov = h("div", { className: "ov", onclick: (e) => e.target === ov && fechar() }, h("div", { className: "dlg" },
			h("h3", { textContent: "Referência ABNT" }),
			h("div", { className: "tabs" },
				h("button", { className: "on", textContent: "Esta página", onclick: (e) => mostrarForm(e.target) }),
				h("button", { textContent: `Lista (${store.get("lista", []).length})`, onclick: (e) => mostrarLista(e.target) })),
			corpo));
		root.append(h("style", { textContent: CSS }), ov);
		document.documentElement.append(host);
		const ativar = (btn) => root.querySelectorAll(".tabs button").forEach((b) => b.classList.toggle("on", b === btn));
		function render() {
			const r = formatar(m, opcoes);
			prev.innerHTML = r.html;
			cit.textContent = `Citação: ${citacao(m, opcoes)} · narrativa: ${citacao(m, { ...opcoes, narrativa: true })}`;
			return r;
		}
		function mostrarForm(btn) {
			if (btn) ativar(btn);
			const grid = h("div", { className: "grid" });
			const campos = () => {
				grid.replaceChildren(h("label", { textContent: "Tipo" }), h("select", { onchange: (e) => {
					m.tipo = e.target.value;
					campos();
					render();
				} }, Object.entries({ web: "Página web", artigo: "Artigo de periódico", livro: "Livro", tese: "Tese, dissertação, TCC" }).map(([v, t]) => h("option", { value: v, textContent: t, selected: m.tipo === v }))));
				for (const spec of [...CAMPOS[m.tipo], "pagina"]) {
					const [k, rot] = spec.split(":");
					const alvo = k === "pagina" ? opcoes : m;
					const valor = k === "autores" ? m.autores.join("\n") : alvo[k] ?? "";
					const input = k === "autores" ? h("textarea", { value: valor }) : h("input", { value: valor, placeholder: k === "grau" ? "Dissertação (Mestrado em Economia)" : k === "local" ? "Salvador" : "" });
					input.oninput = () => {
						if (k === "autores") m.autores = input.value.split("\n").map((s) => s.trim()).filter(Boolean);
						else alvo[k] = input.value;
						render();
					};
					grid.append(h("label", { textContent: rot ?? ROTULO[k] }), input);
				}
			};
			campos();
			const todos = h("label", { style: "text-align:left" }, h("input", { type: "checkbox", checked: opcoes.todosAutores, style: "width:auto", onchange: (e) => {
				opcoes.todosAutores = e.target.checked;
				store.set("todosAutores", e.target.checked);
				render();
			} }), " todos os autores (sem et al.)");
			corpo.replaceChildren(grid, todos, prev, cit, h("div", { className: "btns", style: "margin-top:10px" },
				h("button", { className: "pri", textContent: "Copiar referência", onclick: async (e) => {
					const r = render();
					await copiar(r.texto, r.html);
					e.target.textContent = "Copiada ✓";
				} }),
				h("button", { textContent: "Copiar citação", onclick: () => copiar(citacao(m, opcoes)) }),
				trecho && h("button", { title: trecho, textContent: "Copiar citação direta do trecho", onclick: () => copiar(trecho.length > 240 ? `${trecho} ${citacao(m, opcoes)}` : `“${trecho}” ${citacao(m, opcoes)}`) }),
				h("button", { textContent: "Salvar na lista", onclick: (e) => {
					const r = render();
					const lista = store.get("lista", []).filter((x) => x.url !== m.url || !m.url);
					lista.push({ ...r, url: m.url, salva: Date.now() });
					store.set("lista", lista);
					e.target.textContent = "Salva ✓";
					root.querySelectorAll(".tabs button")[1].textContent = `Lista (${lista.length})`;
				} }),
				h("button", { textContent: "Fechar", onclick: fechar })));
			render();
		}
		function mostrarLista(btn) {
			ativar(btn);
			const ordenar = (l) => [...l].sort((a, b) => a.texto.localeCompare(b.texto, "pt-BR", { sensitivity: "base" }));
			const desenhar = () => {
				const lista = ordenar(store.get("lista", []));
				btn.textContent = `Lista (${lista.length})`;
				corpo.replaceChildren(
					lista.length ? h("div", {}, lista.map((x) => {
						const d = h("div");
						d.innerHTML = x.html;
						return h("div", { className: "item" }, d, h("button", { textContent: "✕", title: "Tirar da lista", onclick: () => {
							store.set("lista", store.get("lista", []).filter((y) => y.salva !== x.salva));
							desenhar();
						} }));
					})) : h("p", { className: "muted", textContent: "Nenhuma referência salva. Use “Salvar na lista” em cada fonte." }),
					h("div", { className: "btns", style: "margin-top:10px" },
						h("button", { className: "pri", textContent: "Copiar todas (ordem alfabética)", onclick: () => copiar(lista.map((x) => x.texto).join("\n\n"), lista.map((x) => `<p>${x.html}</p>`).join("")) }),
						h("button", { textContent: "Esvaziar", onclick: () => {
							if (confirm(`Apagar as ${lista.length} referências da lista?`)) {
								store.set("lista", []);
								desenhar();
							}
						} }),
						h("button", { textContent: "Fechar", onclick: fechar })));
			};
			desenhar();
		}
		mostrarForm();
		if (m.doi) {
			cit.textContent = "Consultando o DOI no Crossref…";
			crossref(m.doi).then((c) => {
				if (!host.isConnected || !c) return render();
				Object.assign(m, mesclarCrossref(m, c));
				mostrarForm();
			});
		}
		root.addEventListener("keydown", (e) => e.key === "Escape" && fechar());
	}
	document.addEventListener("keydown", (e) => {
		if (e.altKey && e.shiftKey && e.code === "KeyA") {
			e.preventDefault();
			abrir();
		}
	}, true);
	if (IS_TM) GM_registerMenuCommand("Referência ABNT desta página", abrir);
	// #endregion

	if (!IS_TM) window.__abnt = { nome, autoresABNT, dataABNT, formatar, citacao, coletar, mesclarCrossref, abrir, tituloEntrada };
})();

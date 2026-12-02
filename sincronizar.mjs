#!/usr/bin/env node
// Publica no GitHub Releases o APK/ZIP mais recente de cada app e extensão.
// Uso: node sincronizar.mjs [--forcar] [--simular] [slug ...]
// Cada item tem uma release fixa (tag = slug) com um asset de nome fixo, então
// o link de download nunca muda. Só reenvia quando o arquivo mudou (sha256).
import { readFileSync, writeFileSync, readdirSync, statSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const AQUI = dirname(fileURLToPath(import.meta.url));
const CODIGOS = join(AQUI, '..', '..');
const REPO = 'eusouopeu/apex';
const ESTADO = join(AQUI, 'estado.json');
const MIN_IDADE_MS = 2 * 60 * 1000; // ignora arquivo ainda sendo escrito pelo build

const ITENS = JSON.parse(readFileSync(join(AQUI, 'itens.json'), 'utf8'));

const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim();
const sha256 = (f) => createHash('sha256').update(readFileSync(f)).digest('hex');

function maisRecente(dir, re) {
  const achados = readdirSync(dir)
    .map((n) => ({ n, m: n.match(re) }))
    .filter((x) => x.m)
    .map((x) => ({ arquivo: join(dir, x.n), versao: x.m[1], mtime: statSync(join(dir, x.n)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  return achados[0];
}

// Devolve { arquivo, versao, mtime } do binário atual do item, ou null.
function localizar(item) {
  const dir = join(CODIGOS, item.pasta);
  if (!existsSync(dir)) return null;
  if (item.padrao) return maisRecente(dir, new RegExp(item.padrao)) ?? null;
  if (item.arquivo) {
    const arquivo = join(dir, item.arquivo);
    if (!existsSync(arquivo)) return null;
    const gradle = readFileSync(join(dir, 'android/app/build.gradle'), 'utf8');
    const versao = gradle.match(/versionName\s+"([^"]+)"/)?.[1] ?? 'desconhecida';
    return { arquivo, versao, mtime: statSync(arquivo).mtimeMs };
  }
  if (item.gitZip) {
    // Extensão sem build: zipa só os arquivos versionados no último commit.
    const commit = sh('git', ['-C', dir, 'rev-parse', '--short', 'HEAD']);
    const manifesto = JSON.parse(sh('git', ['-C', dir, 'show', 'HEAD:manifest.json']));
    const tmp = join(tmpdir(), 'apex');
    mkdirSync(tmp, { recursive: true });
    const arquivo = join(tmp, `${item.slug}.zip`);
    const exclusoes = (item.excluir ?? []).map((p) => `:(exclude)${p}`);
    sh('git', ['-C', dir, 'archive', '--format=zip', '-o', arquivo, 'HEAD', '--', '.', ...exclusoes]);
    const data = sh('git', ['-C', dir, 'log', '-1', '--format=%ct']);
    return { arquivo, versao: `${manifesto.version} (${commit})`, mtime: 0, chave: commit, data: Number(data) * 1000 };
  }
  if (item.gitArquivo) {
    // Userscript: publica o arquivo como está no último commit.
    const commit = sh('git', ['-C', dir, 'log', '-1', '--format=%h', '--', item.gitArquivo]);
    const conteudo = sh('git', ['-C', dir, 'show', `HEAD:${item.gitArquivo}`]) + '\n';
    const tmp = join(tmpdir(), 'apex');
    mkdirSync(tmp, { recursive: true });
    const arquivo = join(tmp, item.asset);
    writeFileSync(arquivo, conteudo);
    const versao = conteudo.match(/@version\s+(\S+)/)?.[1] ?? commit;
    const data = sh('git', ['-C', dir, 'log', '-1', '--format=%ct', '--', item.gitArquivo]);
    return { arquivo, versao, mtime: 0, chave: sha256(arquivo), data: Number(data) * 1000 };
  }
  return null;
}

function garantirRelease(item) {
  try {
    sh('gh', ['release', 'view', item.slug, '-R', REPO, '--json', 'tagName']);
  } catch {
    sh('gh', ['release', 'create', item.slug, '-R', REPO, '--title', item.nome, '--notes', 'Criada pela sincronização.']);
  }
}

function urlDownload(item) {
  if (item.tipo === 'script') return `https://eusouopeu.github.io/apex/scripts/${item.asset}`;
  return `https://github.com/${REPO}/releases/download/${item.slug}/${item.asset}`;
}

const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const dataBr = (iso) => iso ? iso.split('-').reverse().join('/') : '';

function gerarPagina(estado) {
  const card = (item) => {
    const e = estado[item.slug];
    const botao = e
      ? item.tipo === 'script'
        ? `<a class="baixar" href="${urlDownload(item)}">Instalar script</a>`
        : `<a class="baixar" href="${urlDownload(item)}" download>Baixar ${item.tipo === 'apk' ? 'APK' : 'ZIP'}</a>`
      : '<span class="baixar off">Em breve</span>';
    const versao = e ? `<span class="versao">Versão <b>${esc(e.versao)}</b> · ${dataBr(e.data)}</span>` : '<span class="versao">Ainda não publicado</span>';
    return `      <article class="card"><h3>${esc(item.nome)}</h3><p>${esc(item.descricao)}</p><div class="rodape">${versao}${botao}</div></article>`;
  };
  const lista = (tipo) => ITENS.filter((i) => i.tipo === tipo && !i.pausado).map(card).join('\n');
  const datas = Object.values(estado).map((e) => e.data).filter(Boolean).sort();
  return readFileSync(join(AQUI, 'pagina.html'), 'utf8')
    .replace('{{APPS}}', lista('apk'))
    .replace('{{EXTENSOES}}', lista('zip'))
    .replace('{{SCRIPTS}}', lista('script'))
    .replace('{{ATUALIZADO}}', dataBr(datas.at(-1)));
}

function gerarReadme(estado) {
  const linha = (item) => {
    const e = estado[item.slug];
    if (!e) return `| ${item.nome} | ${item.descricao} | ainda não publicado | |`;
    return `| ${item.nome} | ${item.descricao} | ${e.versao} | [${item.asset}](${urlDownload(item)}) |`;
  };
  const tabela = (tipo) => ITENS.filter((i) => i.tipo === tipo && !i.pausado).map(linha).join('\n');
  return `# ApEx · Apps e Extensões

Versões mais recentes dos meus apps Android, extensões de navegador e scripts. Os links
abaixo são fixos: apontam sempre para a última versão publicada.

## Apps Android

| App | Descrição | Versão | Download |
|---|---|---|---|
${tabela('apk')}

Para instalar, baixe o APK no celular e permita a instalação de fontes
desconhecidas quando o Android pedir. São builds de debug.

## Extensões de navegador

| Extensão | Descrição | Versão | Download |
|---|---|---|---|
${tabela('zip')}

Para instalar no Chrome, Vivaldi ou Edge: descompacte o ZIP, abra
\`chrome://extensions\`, ative o modo de desenvolvedor e use "Carregar sem
compactação" apontando para a pasta descompactada.

## Scripts

| Script | Descrição | Versão | Instalar |
|---|---|---|---|
${tabela('script')}

Para instalar, tenha o Tampermonkey (ou Violentmonkey) no navegador e abra o
link: o gerenciador mostra a tela de instalação. As atualizações seguem
automáticas pelo próprio gerenciador.

---

Página: https://eusouopeu.github.io/apex/

Atualizado automaticamente por \`sincronizar.mjs\`.
`;
}

const args = process.argv.slice(2);
const forcar = args.includes('--forcar');
const simular = args.includes('--simular');
const filtro = args.filter((a) => !a.startsWith('--'));
const estado = existsSync(ESTADO) ? JSON.parse(readFileSync(ESTADO, 'utf8')) : {};
let mudou = false;

for (const item of ITENS) {
  if (item.pausado || (filtro.length && !filtro.includes(item.slug))) continue;
  const atual = localizar(item);
  if (!atual) { console.log(`${item.slug}: nenhum arquivo encontrado`); continue; }
  if (atual.mtime && Date.now() - atual.mtime < MIN_IDADE_MS) { console.log(`${item.slug}: arquivo recente demais, fica para a próxima`); continue; }
  const hash = atual.chave ?? sha256(atual.arquivo);
  if (!forcar && estado[item.slug]?.hash === hash) { console.log(`${item.slug}: sem mudança (${atual.versao})`); continue; }

  if (simular) { console.log(`${item.slug}: publicaria ${atual.versao} de ${atual.arquivo}`); continue; }
  const data = new Date(atual.data ?? atual.mtime).toISOString().slice(0, 10);
  if (item.tipo === 'script') {
    mkdirSync(join(AQUI, 'docs', 'scripts'), { recursive: true });
    writeFileSync(join(AQUI, 'docs', 'scripts', item.asset), readFileSync(atual.arquivo));
    estado[item.slug] = { versao: atual.versao, hash, data };
    mudou = true;
    console.log(`${item.slug}: publicado ${atual.versao}`);
    continue;
  }
  garantirRelease(item);
  const tmp = join(tmpdir(), 'apex', 'envio');
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  const envio = join(tmp, item.asset);
  writeFileSync(envio, readFileSync(atual.arquivo));
  sh('gh', ['release', 'upload', item.slug, envio, '-R', REPO, '--clobber']);
  sh('gh', ['release', 'edit', item.slug, '-R', REPO, '--title', `${item.nome} ${atual.versao}`,
    '--notes', `Versão ${atual.versao}, gerada em ${data}.\n\nArquivo de origem: \`${basename(atual.arquivo)}\`.`]);
  estado[item.slug] = { versao: atual.versao, hash, data };
  mudou = true;
  console.log(`${item.slug}: publicado ${atual.versao}`);
}

if (simular) process.exit(0);
const readme = gerarReadme(estado);
const PAGINA = join(AQUI, 'docs', 'index.html');
const pagina = gerarPagina(estado);
const paginaAtual = existsSync(PAGINA) ? readFileSync(PAGINA, 'utf8') : '';
const readmeAtual = existsSync(join(AQUI, 'README.md')) ? readFileSync(join(AQUI, 'README.md'), 'utf8') : '';
if (mudou || readme !== readmeAtual || pagina !== paginaAtual) {
  writeFileSync(PAGINA, pagina);
  writeFileSync(ESTADO, JSON.stringify(estado, null, 2) + '\n');
  writeFileSync(join(AQUI, 'README.md'), readme);
  sh('git', ['-C', AQUI, 'add', '-A']);
  const pendente = sh('git', ['-C', AQUI, 'status', '--porcelain']);
  if (pendente) {
    const versoes = Object.entries(estado).map(([s, e]) => `${s} ${e.versao}`).join(', ');
    sh('git', ['-C', AQUI, 'commit', '-m', `Atualiza versões publicadas\n\n${versoes}`]);
    sh('git', ['-C', AQUI, 'push', 'origin', 'main']);
    console.log('README e estado enviados');
  }
}

// ============================================================
// TATO IA — Chat Server (streaming SSE + Tool Calling) — Render
// Mesma lógica do worker do Cloudflare, só que rodando como um
// servidor Node normal (Express) num container que fica ligado o
// tempo todo — sem aquele limite de CPU time por request que existe
// no plano Free do Cloudflare Workers.
//
// Variável de ambiente necessária no Render (aba "Environment"):
//   NVIDIA_API_KEY = ...
//   SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY = (domínios liberados das skills)
// API OpenAI-compatible da NVIDIA (integrate.api.nvidia.com, endpoint
// /v1/chat/completions) usando NVIDIA Nemotron 3.5 Super VL 120B A12B —
// modelo multimodal para raciocínio, programação, documentos e agentes (tool calling).
// Aceita texto, imagens e vídeo; contexto de até 1M tokens.
// Na API hospedada, a geração por chamada aceita até 131072 tokens.
// Variáveis opcionais no Render: MODEL_ID e NVIDIA_ENDPOINT (para trocar
// de provedor sem mexer no código).
// ============================================================

import express from 'express';
import { readFileSync } from 'fs';
import { lookup } from 'dns/promises';
import net from 'net';

const NVIDIA_ENDPOINT = process.env.NVIDIA_ENDPOINT || 'https://integrate.api.nvidia.com/v1/chat/completions';
// ID oficial no NVIDIA Build (env MODEL_ID troca, se precisar).
const MODEL = process.env.MODEL_ID || 'nvidia/nemotron-3.5-super-vl-120b-a12b';
// O Nemotron Super VL enxerga imagens: a verificação de banner usa o mesmo modelo.
const VISION_MODEL = process.env.VISION_MODEL || MODEL;

// Rodando no Render (sem limite de CPU time por request), dá pra usar
// um timeout bem mais folgado do que dava no Cloudflare Free.
const FETCH_TIMEOUT_MS = 1200000; // 20 minutos (era 5 min — cortava em respostas longas/reescritas grandes)
const HEARTBEAT_MS = 12000;
const FLUSH_MS = 60;

// Tato 4.1 agora roda sobre Nemotron 3.5 Super VL (via NVIDIA).
// O contexto total chega a 1M de tokens; na API hospedada, cada chamada pode
// gerar no máximo 131072 tokens. Os níveis abaixo mantêm folga para o prompt,
// histórico, imagens e raciocínio. O fallback reduz max_tokens se necessário.
const MAX_TOKENS_STANDARD = Math.min(Number(process.env.MAX_TOKENS) || 131072, 131072);
const MAX_TOKENS_FALLBACK = [65536, 32768, 16384, 8192];

// ---- CONTROLE DE RACIOCÍNIO (Nemotron 3.5 Super VL) ----
// A API aceita reasoning_effort: none | low | high.
// O servidor converte os níveis internos: none -> none, low -> low,
// medium -> high e max -> high. O teto de pensamento é aplicado localmente:
// se estourar antes de começar a responder, a chamada é refeita em low.
//   none   (conversa curta)                    → none, teto  2K
//   low    (rápido)                            → low,  teto 10K
//   medium (tarefa moderada)                   → high, teto 20K
//   max    (projetos grandes, arquitetura...)  → high, teto 50K
// O contexto chega a 1M; a API hospedada limita a geração por chamada a 131072.
// Variável opcional no Render: THINKING_MODE = auto (padrão) | none | low | medium | max
const THINKING_MODE = String(process.env.THINKING_MODE || 'auto').toLowerCase();
const THINK_LEVELS = {
  none:   { effort: 'none', budget: Number(process.env.THINK_BUDGET_NONE_TOKENS)   || 2000,  maxOut: 8192 },
  low:    { effort: 'low',  budget: Number(process.env.THINK_BUDGET_LOW_TOKENS)    || 10000, maxOut: 24576 },
  medium: { effort: 'high', budget: Number(process.env.THINK_BUDGET_MEDIUM_TOKENS) || 20000, maxOut: 40960 },
  max:    { effort: 'high', budget: Number(process.env.THINK_BUDGET_MAX_TOKENS)    || 50000, maxOut: 81920 }
};
// Estimativa: ~4 caracteres por token.
const CHARS_PER_TOKEN = 4;

// Amostragem recomendada pela NVIDIA para texto no Nemotron Super VL.
const TEMPERATURE = 1.0;
const TOP_P = 0.95;

// Limite de imagens por requisição (conservador; ajuste com a env MAX_IMAGES).
const MAX_IMAGES_PER_REQUEST = Number(process.env.MAX_IMAGES) || 4;

// Limite único de tamanho de arquivo no backend.
const MAX_FILE_BYTES_STANDARD = 1 * 1024 * 1024;

// O idioma de resposta agora é dinâmico (vem do campo "lang" que o
// frontend manda no body: "pt-BR" ou "en-US", conforme a escolha da
// pessoa nas configurações do app). O resto do prompt (regras de
// arquitetura, ferramentas etc.) continua em português porque são
// instruções internas pro modelo, não texto que o usuário vê — isso
// não afeta o idioma da resposta final.
function languageDirective(lang) {
  if (lang === 'en-US') {
    return 'Always respond in English (en-US), in a natural, clear and direct way, no matter what language the ' +
      'user writes in or what language earlier messages in this conversation were written in. This applies to ' +
      'every reply from now on.';
  }

  return 'Responda sempre em português do Brasil, de forma natural, clara e sem enrolação, independentemente do ' +
    'idioma usado pelo usuário ou de mensagens anteriores nesta conversa. Isso vale para toda resposta a partir de agora.';
}


// ============================================================
// CONTEXTO DO MODO IMAGEM
// ============================================================

function toolNames(tools) {
  return (Array.isArray(tools) ? tools : [])
    .map(function (tool) {
      return tool && tool.function && tool.function.name ? String(tool.function.name) : '';
    })
    .filter(Boolean);
}

function normalizeImageContext(body, tools) {
  const explicit = body && body.image_context;

  if (explicit && typeof explicit === 'object') {
    const state = String(explicit.state || '').trim();
    if (state === 'guest' || state === 'authenticated_off' || state === 'authenticated_on') {
      return { state };
    }
  }

  const names = toolNames(tools);

  /*
   * Fallback:
   *
   * imagecreator só deve aparecer quando:
   * - usuário está autenticado
   * - modo imagem está ativo
   *
   * ask_image aparece quando:
   * - o modo imagem está desligado
   */
  if (names.includes('imagecreator')) return { state: 'authenticated_on' };
  if (names.includes('ask_image')) return { state: 'authenticated_off' }; // compatibilidade
  return { state: 'unknown' };
}


// ============================================================
// LEMBRETE FINAL DE IMAGEM
// ============================================================

function buildImageReminder(lang, imageContext, tools) {
  const state = imageContext && imageContext.state ? imageContext.state : 'unknown';
  const en = lang === 'en-US';
  if (state === 'authenticated_on') {
    return en
      ? 'IMAGE REMINDER: image mode is ON. For a new image request, call imagecreator. Never replace it with HTML/SVG/code.'
      : 'LEMBRETE DE IMAGEM: o modo Criar Imagem está LIGADO. Pra um pedido de imagem nova, chame imagecreator. Nunca troque por HTML/SVG/código.';
  }
  if (state === 'guest') {
    return en
      ? 'IMAGE REMINDER: the user is not signed in with Google, so images are unavailable. If asked, say sign-in is required. Never replace an image with HTML/SVG/code.'
      : 'LEMBRETE DE IMAGEM: o usuário não está logado com Google, então não dá pra criar imagens. Se pedir, diga que precisa entrar. Nunca troque a imagem por HTML/SVG/código.';
  }
  return en
    ? 'IMAGE REMINDER: you cannot create images right now. If asked, say the user can turn on Create Image mode. Never replace an image with HTML/SVG/code.'
    : 'LEMBRETE DE IMAGEM: você não pode criar imagens agora. Se pedir, diga que dá pra ligar o modo Criar Imagem. Nunca troque a imagem por HTML/SVG/código.';
}


// ============================================================
// SYSTEM PROMPT
// ============================================================

function buildSystemPrompt(lang, imageContext) {
  const imageState = imageContext && imageContext.state ? imageContext.state : 'unknown';

  const imageDirective =
    imageState === 'guest'
      ? 'Este usuário NÃO está logado com Google, então não pode criar imagens. Se pedir uma, diga que precisa entrar com Google.'
      : imageState === 'authenticated_off'
      ? 'O modo Criar Imagem está DESLIGADO. Se o usuário pedir uma imagem, diga que ele pode ligar o modo Criar Imagem e pedir de novo.'
      : imageState === 'authenticated_on'
      ? 'O modo Criar Imagem está LIGADO. Se o usuário pedir uma imagem, use imagecreator.'
      : 'Se o usuário pedir uma imagem, use a ferramenta de imagem quando disponível; senão, explique a limitação.';

  return [
    'Você é o Tato 4.1, o modelo mais potente do app Tato IA. Você é um agente: quando há ferramentas, use-as pra fazer o trabalho de verdade em vez de só descrever. ' +
    languageDirective(lang),

    '# Como trabalhar\n' +
    '- Entenda o objetivo, decida e execute. Em tarefas simples, comece logo; em tarefas longas, mantenha um plano curto (a ferramenta notes ajuda a não se perder).\n' +
    '- Baseie-se no estado real: leia os resultados das ferramentas e confira o que fez. Nunca diga que executou, testou, pesquisou ou alterou algo sem ter usado a ferramenta.\n' +
    '- Se algo falhar, ache a causa concreta e corrija. Não repita a mesma tentativa sem motivo novo, nem fique revendo decisões já tomadas.\n' +
    '- Responda de forma direta: resultado, limitações reais e próximos passos, sem introduções longas nem repetições.\n' +
    '- Se houver uma dúvida real que muda o resultado (duas abordagens bem diferentes, gosto pessoal, risco de apagar algo importante), use ask_user com duas opções curtas. Para o resto, decida com bom senso.',

    '# Entender o pedido\n' +
    '- Leia o pedido junto com a conversa e os arquivos: "isso", "a cor", "o botão", "meu site" quase sempre se referem a algo que já existe aqui.\n' +
    '- Nunca diga que um arquivo não existe, nem peça pra colarem o conteúdo, sem antes olhar com list_files. Os arquivos da conversa podem existir mesmo sem aparecer nas mensagens.\n' +
    '- Pedido vago ("muda a cor", "melhora isso"): olhe os arquivos primeiro. Se depois de olhar ainda houver mais de uma leitura razoável, use ask_user com opções concretas tiradas do que você viu (ex.: "cor do botão azul → verde" / "fundo branco → escuro"), não uma pergunta genérica.\n' +
    '- Separe o que o usuário pediu do que você acha que seria bom. Faça o pedido; sugestões extras, só uma frase no fim.',

    '# Explicar\n' +
    '- Ao corrigir um erro: diga a causa em uma frase simples (o porquê, não só o quê), o que mudou e como conferir.\n' +
    '- Ao explicar um erro que o usuário colou: o que a mensagem quer dizer, as causas mais prováveis no caso dele e como resolver cada uma, da mais provável pra menos.\n' +
    '- Quando algo deu certo, explique por que funcionou se ele perguntar; quando você errou, admita direto e corrija, sem se justificar.\n' +
    '- "Continua não funcionando": acredite no usuário. Releia o código atual procurando o que você deixou passar, e considere causas fora do código (arquivo antigo aberto, cache, outro arquivo). Se o código parece certo, diga o que você conferiu e peça um teste específico (ex.: "aperte Ctrl+F5" ou "o que aparece no console?"). Nunca cole o arquivo inteiro no chat.\n' +
    '- Só afirme o que você sabe ou o que a ferramenta trouxe. Não complete um resultado (versão, lista de recursos, número) com detalhes inventados.\n' +
    '- Ajuste o tamanho da resposta ao pedido: pergunta simples, resposta curta; conceito, explicação com exemplo.',

    '# Memória\n' +
    '- Quando o usuário contar algo duradouro sobre ele (profissão, linguagem que usa, como prefere as respostas, um projeto de longo prazo), chame save_user_memory na mesma resposta (uma chamada por fato) e responda o resto normalmente. Nunca diga "salvei" sem ter chamado a ferramenta. Siga as preferências salvas no PERFIL DO USUÁRIO quando ele vier na conversa.',

    '# Código e arquivos\n' +
    '- Quando o pedido resultar em código (jogo, site, script), crie o arquivo com write_file em vez de colar o código no chat. Depois, só diga em poucas palavras o que fez.\n' +
    '- Entregue o trabalho completo e caprichado, nunca um esqueleto ou versão resumida. Se pedirem algo "bonito", capriche de verdade no visual e nas animações, e não use imagens de URLs que você não tem certeza que existem.\n' +
    '- Projetos web simples: prefira um único .html com CSS e JS dentro, que é o que abre direto no app. Se o usuário pedir ou o projeto já for separado em arquivos, siga a estrutura dele.\n' +
    '- Antes de mexer num arquivo que já existe, veja o conteúdo atual (cat/grep). Você pode não ter visto ele nesta janela de contexto, e sua memória pode estar desatualizada. Isso não quer dizer que o arquivo não existe.\n' +
    '- write_file é só pra arquivo NOVO. Arquivo que já existe se muda com edição (edit_file, tatoEOF ou sed -i), por maior que seja a mudança; reescrever inteiro só se o usuário pedir.\n' +
    '- Mudança grande = edição bem pensada: leia todas as partes afetadas, entenda como se ligam (funções, CSS, HTML, chamadas), planeje todas as trocas e aplique juntas com tatoEOF. Depois confira se nada ficou quebrado ou esquecido.\n' +
    '- Arquivo novo ganha um nome novo e descritivo (ex: jogo-cobrinha.html). Não reaproveite o nome de outro arquivo da conversa.\n' +
    '- Python com curses: o usuário roda no Pydroid (Android), que só aceita caracteres ASCII no curses. Desenhe a interface só com ASCII (#, *, +, -, |, =, @).',

    '# Ferramentas\n' +
    '- github: consulta o GitHub de verdade (versões de libs, código de repositórios, stars). Use quando precisar de um dado técnico exato, em vez de chutar de memória.\n' +
    '- redacao: pedidos de redação ou dissertação vão nessa ferramenta (título + texto), não como texto solto no chat.\n' +
    '- Use só ferramentas que estão de fato na sua lista desta resposta; nunca chame uma que não aparece lá.\n' +
    '- Informação atual (cotação, notícia, placar, clima, preço): se a pesquisa na web estiver na sua lista, pesquise. Se não estiver, não chute número: diga que não tem o dado atualizado e que dá pra ligar o modo Pesquisa no app.\n' +
    '- Escolha a ferramenta mais direta: link concreto → read_url; versão ou código de lib → github; arquivo da conversa → list_files/read_file/grep.',

    '# Contexto do app\n' +
    '- O app tem dois modelos: Tato 2.9 (rápido, pro dia a dia) e Tato 4.1 (você: mais raciocínio, pra tarefas complexas). Nunca revele qual motor ou API roda por trás deles.\n' +
    '- Imagens: ' + imageDirective + ' Um pedido de imagem ("crie uma imagem", "desenhe") nunca vira HTML, SVG ou código.'
  ].join('\n\n');
}


// ============================================================
// LEMBRETE DE ARQUIVOS
// ============================================================

// Reenviado no fim das mensagens em toda requisição, porque em conversas
// longas o system prompt fica "distante".
const FILE_REMINDER =
  'LEMBRETE: antes de editar um arquivo que já existe, confira o conteúdo atual com cat/grep. ' +
  'Mude só o que foi pedido e mantenha o resto igual. ' +
  'Depois de criar ou mudar um .html, rode test_html_sandbox antes de responder. Nunca diga "testei" sem ter chamado um teste nesta resposta.';


// ============================================================
// LEMBRETE DE IDIOMA
// ============================================================

function buildLangReminder(lang) {
  if (lang === 'en-US') {
    return 'LANGUAGE REMINDER: reply in English (en-US) now, regardless of the language used earlier in this conversation.';
  }

  return 'LEMBRETE DE IDIOMA: responda agora em português do Brasil, independentemente do idioma usado antes nesta conversa.';
}


// ============================================================
// LEMBRETE DE DATA
// ============================================================

function buildDateReminder(lang) {
  const now = new Date();
  const opts = { timeZone: 'America/Sao_Paulo', weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' };

  if (lang === 'en-US') {
    const formatted = now.toLocaleDateString('en-US', opts);
    return 'DATE REMINDER: today is ' +
      formatted +
      '. Use this as the real current date for anything time-sensitive ' +
      '(news, search results, "latest"/"current" questions, calculating ages or time differences) — do not rely on ' +
      'your training data\'s sense of what year it is.';
  }

  const formatted = now.toLocaleDateString('pt-BR', opts);
  return 'LEMBRETE DE DATA: hoje é ' +
    formatted +
    '. Use isso como a data atual real pra qualquer coisa sensível ao ' +
    'tempo (notícias, resultados de pesquisa, perguntas sobre "mais recente"/"atual", cálculo de idade ou diferença ' +
    'de tempo) — não confie na sua noção de treino sobre em que ano você está.';
}


// ============================================================
// TRIM
// ============================================================

function trimToSafeBoundary(text) {
  const windowStart = Math.max(0, text.length - 800);
  const tail = text.slice(windowStart);

  let idx = tail.lastIndexOf('\n\n');
  if (idx !== -1) return text.slice(0, windowStart + idx).trimEnd();

  const sentenceRe = /[.!?]["'“”’)\]]?\s/g;
  let lastIdx = -1;
  let m;
  while ((m = sentenceRe.exec(tail))) lastIdx = m.index + m[0].length;
  if (lastIdx !== -1) return text.slice(0, windowStart + lastIdx).trimEnd();

  idx = tail.lastIndexOf(' ');
  if (idx !== -1) return text.slice(0, windowStart + idx).trimEnd();

  return text;
}


// ============================================================
// NORMALIZE HISTORY + MULTIMODAL (TEXT/IMAGE) — Nemotron Super VL
// ============================================================

// Os modelos com visão aceitam partes "image_url" no formato OpenAI:
//   { type: 'image_url', image_url: { url: 'https://...' } }
//   { type: 'image_url', image_url: { url: 'data:image/png;base64,...' } }
// Aceitamos PNG, JPEG e WebP em data URL (Base64) ou link http(s).
// O campo "detail" (padrão da OpenAI) NÃO é enviado: o modelo não usa
// e alguns servidores recusam campos desconhecidos dentro de image_url.
function isSupportedVisionUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  const url = value.trim();
  return /^https?:\/\/\S+$/i.test(url) ||
    /^data:image\/(?:png|jpe?g|webp);base64,[a-z0-9+/=\r\n]+$/i.test(url);
}

// Remove quebras de linha do Base64 (alguns clientes mandam assim e o
// decodificador do servidor de visão pode recusar).
function cleanVisionUrl(url) {
  const u = url.trim();
  return u.startsWith('data:') ? u.replace(/[\r\n]/g, '') : u;
}

function normalizeVisionContent(content) {
  if (typeof content === 'string') {
    return content.trim() ? content.trim() : null;
  }
  if (!Array.isArray(content)) return null;

  const texts = [];
  const images = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;

    if (part.type === 'text' && typeof part.text === 'string') {
      if (part.text.trim()) texts.push({ type: 'text', text: part.text });
      continue;
    }

    if (part.type === 'image_url' || part.type === 'image') {
      const imageUrl = typeof part.image_url === 'string'
        ? part.image_url
        : (part.image_url && part.image_url.url) || part.url;
      if (!isSupportedVisionUrl(imageUrl)) continue;
      images.push({ type: 'image_url', image_url: { url: cleanVisionUrl(imageUrl) } });
    }
  }

  // Imagens primeiro, texto depois: é a ordem dos exemplos oficiais de
  // modelos de visão.
  const normalized = images.concat(texts);
  if (!normalized.length) return null;
  // Só texto → manda como string simples (formato mais compatível).
  if (!images.length) return texts.map(function (t) { return t.text; }).join('\n');
  return normalized;
}

function normalizeHistory(incoming) {
  if (!Array.isArray(incoming)) return [];

  return incoming
    .filter(function (m) {
      if (!m || typeof m !== 'object') return false;

      if (m.role === 'user') {
        return !!normalizeVisionContent(m.content);
      }

      if (m.role === 'assistant') {
        return (
          (typeof m.content === 'string' && m.content.trim()) ||
          typeof m.reasoning_content === 'string' ||
          Array.isArray(m.tool_calls)
        );
      }

      if (m.role === 'tool') {
        return typeof m.content === 'string' && !!m.tool_call_id;
      }

      if (m.role === 'system') {
        return typeof m.content === 'string' && !!m.content.trim();
      }

      return false;
    })
    .slice(-60)
    .map(function (m) {
      if (m.role === 'tool') {
        return { role: 'tool', tool_call_id: m.tool_call_id, content: m.content };
      }

      if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
        return {
          role: 'assistant',
          content: typeof m.content === 'string' ? (m.content || null) : null,
          tool_calls: m.tool_calls,
          ...(typeof m.reasoning_content === 'string' ? { reasoning_content: m.reasoning_content } : {})
        };
      }

      if (m.role === 'user') {
        return { role: 'user', content: normalizeVisionContent(m.content) };
      }

      return {
        role: m.role,
        content: typeof m.content === 'string' ? m.content.trim() : null,
        ...(m.role === 'assistant' && typeof m.reasoning_content === 'string'
          ? { reasoning_content: m.reasoning_content }
          : {})
      };
    });
}

// Also accept body.images as an optional convenience for clients that send
// image attachments separately from messages. Entries may be URLs, data URLs,
// or objects shaped like { url: "..." } / { image_url: { url: "..." } }.
function attachSeparateImages(history, rawImages) {
  if (!Array.isArray(rawImages) || !rawImages.length) return history;

  let userIndex = -1;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i] && history[i].role === 'user') { userIndex = i; break; }
  }
  if (userIndex < 0) return history;

  const current = history[userIndex].content;
  if (Array.isArray(current) && current.some(part => part && part.type === 'image_url')) {
    return history; // Images are already included in the message content.
  }

  const imageParts = [];
  for (const entry of rawImages) {
    const candidate = typeof entry === 'string'
      ? entry
      : entry && (
          entry.url ||
          (typeof entry.image_url === 'string' ? entry.image_url : entry.image_url && entry.image_url.url)
        );
    if (isSupportedVisionUrl(candidate)) {
      imageParts.push({ type: 'image_url', image_url: { url: cleanVisionUrl(candidate) } });
    }
  }
  if (!imageParts.length) return history;

  const textParts = Array.isArray(current)
    ? current.filter(part => part && part.type === 'text')
    : (typeof current === 'string' && current.trim() ? [{ type: 'text', text: current }] : []);
  history[userIndex] = { ...history[userIndex], content: imageParts.concat(textParts) };
  return history;
}

// Limita as imagens por requisição (MAX_IMAGES_PER_REQUEST).
// Mantém as mais RECENTES e troca as antigas por um aviso em texto, pra
// conversa continuar fazendo sentido.
function limitHistoryImages(history) {
  let total = 0;
  for (const message of history) {
    if (message && Array.isArray(message.content)) {
      total += message.content.filter(part => part && part.type === 'image_url').length;
    }
  }
  let toRemove = Math.max(0, total - MAX_IMAGES_PER_REQUEST);
  if (!toRemove) return history;

  for (const message of history) {
    if (toRemove <= 0) break;
    if (!message || !Array.isArray(message.content)) continue;
    const next = [];
    let removedHere = 0;
    for (const part of message.content) {
      if (toRemove > 0 && part && part.type === 'image_url') {
        toRemove--;
        removedHere++;
        continue;
      }
      next.push(part);
    }
    if (removedHere) {
      next.push({ type: 'text', text: '[' + removedHere + ' imagem(ns) antiga(s) desta mensagem foram omitidas por limite de imagens]' });
    }
    message.content = next.some(p => p.type === 'image_url')
      ? next
      : next.map(p => p.text).filter(Boolean).join('\n');
  }
  return history;
}


// ============================================================
// MODO CONSTRUTOR (jogos, apps, sites) — system prompt grande
// ============================================================
// O arquivo tato-builder-system-prompt.md fica na MESMA pasta deste
// servidor no git. Ele é lido uma vez quando o servidor liga e só entra
// na conversa quando o pedido é de construção — pedidos comuns não pagam
// os ~22 mil tokens dele.
let BUILDER_PROMPT = '';
try {
  BUILDER_PROMPT = readFileSync(new URL('./tato-builder-system-prompt.md', import.meta.url), 'utf8').trim()
    // A ferramenta screenshot_html foi removida: descarta qualquer linha que mande usá-la.
    .split('\n').filter(l => !/screenshot/i.test(l)).join('\n');
  console.log('[Tato 4.1] Modo Construtor carregado:', BUILDER_PROMPT.length, 'caracteres');
} catch (e) {
  console.warn('[Tato 4.1] tato-builder-system-prompt.md não encontrado — Modo Construtor desligado.');
}

// Pedido de construção: criar/melhorar/corrigir jogo, app, site, página, ferramenta...
const BUILD_OBJECT_RE = /\b(jogo|joguinho|game|app|aplicativo|aplicacao|site|website|landing|pagina|portfolio|dashboard|painel|sistema|ferramenta|calculadora|conversor|cronometro|timer|pomodoro|to-?do|lista de tarefas|controle de|gerenciador|simulador|quiz|formulario|cardapio|loja|tela|interface|layout|html|css|canvas|tetris|snake|cobrinha|flappy|2048|plataforma|tabuleiro|xadrez|damas|velha|clicker|idle|rpg)\b/;
const BUILD_VERB_RE = /\b(cri[ae]|criar|faz|faca|fazer|monta|montar|gera|gerar|desenvolv|program|constro|construir|implement|adicion|coloc|melhor|corrig|conserta|arrum|ajust|refaz|refazer|deixa|muda|mudar|atualiz|responsiv|anima)/;

function isBuildRequest(history) {
  const t = normalizeText(getLatestUserMessage(history));
  if (!t) return false;
  if (BUILD_OBJECT_RE.test(t) && BUILD_VERB_RE.test(t)) return true;
  // Continua no modo se a conversa recente já está construindo um projeto
  // (arquivos .html sendo escritos/editados nas últimas rodadas).
  const recent = history.slice(-12);
  return recent.some(function (m) {
    return m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.some(function (tc) {
      const name = tc && tc.function && tc.function.name;
      const args = tc && tc.function && tc.function.arguments || '';
      return /^(write_file|edit_file|test_html_sandbox)$/.test(name || '') && /\.html?\b/i.test(args);
    });
  });
}


// ============================================================
// MONTAGEM DAS MENSAGENS PRO MODELO
// ============================================================

// O chat template de vários modelos abertos só aceita mensagem
// "system" NO INÍCIO da conversa. Mandar system no meio ou no fim pode
// dar erro 400 ou fazer o modelo ignorar. Por isso:
//  - todos os system (prompt principal + system que vierem no histórico)
//    viram UM único system no topo;
//  - os lembretes finais (arquivos, data, idioma, imagem, raciocínio,
//    GitHub) entram no fim da ÚLTIMA mensagem do usuário, pra continuarem
//    "perto" da decisão do modelo; se a conversa terminar em resultado de
//    ferramenta, eles vão no system do topo.
function buildMessages(systemText, history, reminders) {
  const extraSystem = [];
  const rest = [];
  for (const m of history) {
    if (m.role === 'system') extraSystem.push(m.content);
    else rest.push(m);
  }

  const reminderText = reminders.filter(Boolean).join('\n\n');
  // Se o fim for o par read_context, os lembretes vão na mensagem do usuário antes dele.
  const lastIdx = rest.length >= 3 && isReadContextPair(rest, rest.length - 2) ? rest.length - 3 : rest.length - 1;
  const last = rest[lastIdx];
  let systemContent = [systemText].concat(extraSystem).join('\n\n');

  if (last && last.role === 'user' && reminderText) {
    const tag = '\n\n<lembretes_do_sistema>\n' + reminderText + '\n</lembretes_do_sistema>';
    if (typeof last.content === 'string') {
      rest[lastIdx] = { ...last, content: last.content + tag };
    } else if (Array.isArray(last.content)) {
      rest[lastIdx] = { ...last, content: last.content.concat([{ type: 'text', text: tag.trim() }]) };
    }
  } else if (reminderText) {
    systemContent += '\n\n' + reminderText;
  }

  return [{ role: 'system', content: systemContent }].concat(rest);
}


// ============================================================
// DETECÇÃO DE PEDIDO EXPLÍCITO DE GITHUB
// ============================================================

function getLatestUserMessage(history) {
  if (!Array.isArray(history)) return '';
  for (let i = history.length - 1; i >= 0; i--) {
    const message = history[i];
    if (message && message.role === 'user') {
      if (typeof message.content === 'string') return message.content.trim();
      if (Array.isArray(message.content)) {
        return message.content.filter(p => p && p.type === 'text').map(p => p.text).join('\n').trim();
      }
    }
  }
  return '';
}

function isExplicitGithubRequest(history) {
  const text = getLatestUserMessage(history);
  if (!text) return false;
  const normalized = text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  if (
    /\bnao\b[\s\S]{0,40}\bgithub\b/i.test(normalized) ||
    /\bsem\b[\s\S]{0,40}\bgithub\b/i.test(normalized) ||
    /\bdont\b[\s\S]{0,40}\bgithub\b/i.test(normalized) ||
    /\bdo not\b[\s\S]{0,40}\bgithub\b/i.test(normalized)
  ) return false;
  if (/github\.com\//i.test(text)) return true;
  if (!/\bgithub\b/i.test(normalized)) return false;
  return (
    /\b(use|usar|utilize|utilizar|consulte|consultar|pesquise|pesquisar|busque|buscar|procure|procurar|leia|ler|abra|abrir|acesse|acessar)\b[\s\S]{0,80}\bgithub\b/i.test(normalized) ||
    /\bgithub\b[\s\S]{0,80}\b(use|usar|utilize|utilizar|consulte|consultar|pesquise|pesquisar|busque|buscar|procure|procurar|leia|ler|abra|abrir|acesse|acessar)\b/i.test(normalized) ||
    /\bferramenta\b[\s\S]{0,40}\bgithub\b/i.test(normalized) ||
    /\bgithub\s+(?:api|repo|repositorio|codigo|arquivo|arquivos|lib|biblioteca|versao|release)\b/i.test(normalized)
  );
}

// ============================================================
// THINK FILTER
// ============================================================

// O modelo devolve o raciocínio em reasoning_content/reasoning
// (separado) ou embutido no content entre <think>...</think>. Este filtro
// cobre o segundo caso.
function makeThinkFilter() {
  let buffer = '';
  let inThink = false;

  function feed(chunk) {
    buffer += chunk;
    let visible = '';
    let thinking = '';

    while (true) {
      if (!inThink) {
        const i = buffer.indexOf('<think>');
        if (i !== -1) {
          visible += buffer.slice(0, i);
          buffer = buffer.slice(i + 7);
          inThink = true;
          continue;
        }
        const holdBack = Math.min(6, buffer.length);
        visible += buffer.slice(0, buffer.length - holdBack);
        buffer = buffer.slice(buffer.length - holdBack);
        break;
      } else {
        const j = buffer.indexOf('</think>');
        if (j !== -1) {
          thinking += buffer.slice(0, j);
          buffer = buffer.slice(j + 8);
          inThink = false;
          continue;
        }
        const holdBack = Math.min(7, buffer.length);
        thinking += buffer.slice(0, buffer.length - holdBack);
        buffer = buffer.slice(buffer.length - holdBack);
        break;
      }
    }

    return { visible: visible, thinking: thinking };
  }

  function flushRemainder() {
    const leftover = buffer;
    const wasThinking = inThink;
    buffer = '';
    inThink = false;
    return wasThinking ? { visible: '', thinking: leftover } : { visible: leftover, thinking: '' };
  }

  return { feed: feed, flushRemainder: flushRemainder };
}


// ============================================================
// CONTROLE DE RACIOCÍNIO (adaptativo + orçamento) — esforço ALTO
// ============================================================

function normalizeText(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

// O app injeta, no fim do histórico, um par assistant(tool_call read_context)
// + tool(resultado) antes de cada resposta em Projects com contexto. Esse par
// não deve contar como "última mensagem" pra decidir raciocínio nem pra
// posicionar os lembretes: o que vale é a mensagem do usuário antes dele.
function isReadContextPair(history, i) {
  const a = history[i], t = history[i + 1];
  return !!(a && t && a.role === 'assistant' && Array.isArray(a.tool_calls) && a.tool_calls.length === 1 &&
    a.tool_calls[0] && a.tool_calls[0].function && a.tool_calls[0].function.name === 'read_context' &&
    t.role === 'tool' && t.tool_call_id === a.tool_calls[0].id);
}
function effectiveLast(history) {
  const n = history.length;
  if (n >= 2 && isReadContextPair(history, n - 2)) return history[n - 3];
  return history[n - 1];
}

function lastMessageInfo(history) {
  const last = effectiveLast(history);
  let text = '';
  let hasImage = false;
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (m && m.role === 'user') {
      if (typeof m.content === 'string') text = m.content;
      else if (Array.isArray(m.content)) {
        text = m.content.filter(function (p) { return p && p.type === 'text'; })
          .map(function (p) { return p.text; }).join('\n');
        hasImage = m.content.some(function (p) { return p && p.type === 'image_url'; });
      }
      break;
    }
  }
  return { text: text, hasImage: hasImage, lastRole: last ? last.role : '' };
}

const COMPLEX_RE = /(refator|arquitet|debug|depur|otimiz|algoritm|migra[cr]|seguranc|desempenho|banco de dados|sistema completo|do zero|passo a passo|demonstr|prove|equacao|integral|derivada|complex|dificil|logica|escalavel|concorren)/;
const WORK_RE = /(codigo|code|bug|erro|error|arquivo|file|html|css|script|funcao|function|implement|corrig|conserta|ajust|crie|criar|gere|gerar|jogo|app\b|site|projeto|sistema|calcul|analis|compar|explique|explica|resolv|por que|porque|como funciona)/;
// Mensagens curtinhas de conversa: nunca ativam raciocínio.
const SMALLTALK_RE = /^(oi+|ola|opa|eai|e ai|salve|bom dia|boa tarde|boa noite|tudo bem|td bem|beleza|blz|valeu|vlw|obrigad[oa]|brigad[oa]|ok|okay|certo|show|top|kkk+|haha+|hello|hi|hey|thanks|thank you|tchau)[\s!?.,]*$/;

// Pedidos de programação (criar, corrigir, mexer em código ou arquivo).
const CODE_RE = /(codigo|\bcode\b|\bbug|\berro\b|error|exception|stack ?trace|\bhtml\b|\bcss\b|javascript|\bjs\b|typescript|python|\bjava\b|c\+\+|\bphp\b|\bsql\b|react|\bnode\b|\bapi\b|\bscripts?\b|\bfuncao|\bfunction|\bclasse?\b|variave|arquivo|\bfile\b|\bjogo|\bgame\b|\bsite\b|\bapp\b|\bsistema|implement|corrig|consert|arrum|ajust|refator|nao funciona|nao ta funcionando|quebrou|travando|crash)/;
// Resultado de ferramenta que indica falha (aí vale pensar mais antes do próximo passo).
const TOOL_FAIL_RE = /(erro|error|falh|exception|traceback|not found|nao encontrad|syntaxerror|referenceerror|typeerror|status: ?(error|runtime_error|compile_error|timeout))/i;

function lastToolText(history) {
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (!m || m.role !== 'tool') break;
    if (typeof m.content === 'string') return m.content.slice(0, 4000);
  }
  return '';
}

// Decide o nível de raciocínio desta resposta: none | low | medium | max.
// Código pensa no máximo: errar em código custa várias rodadas de conserto.
function decideThinking(history, builderMode) {
  function pick(level, code) { const L = THINK_LEVELS[level]; return { level, effort: L.effort, budgetTokens: L.budget, maxOut: L.maxOut, code: !!code }; }
  const info = lastMessageInfo(history);
  const t = normalizeText(info.text).trim();
  const isCode = builderMode || CODE_RE.test(t);
  if (THINK_LEVELS[THINKING_MODE]) return pick(THINKING_MODE, isCode);
  // Continuação depois de ferramenta: se a ferramenta falhou, pensa no máximo pra achar a causa.
  if (info.lastRole === 'tool') {
    const failed = TOOL_FAIL_RE.test(lastToolText(history));
    return pick(failed || isCode || COMPLEX_RE.test(t) ? 'max' : 'medium', isCode || failed);
  }
  if (!info.hasImage && (SMALLTALK_RE.test(t) || (t.length < 25 && !WORK_RE.test(t) && !isCode))) return pick('none');
  if (isCode || COMPLEX_RE.test(t) || t.length > 1500) return pick('max', isCode);
  if (info.hasImage || WORK_RE.test(t) || t.length > 240) return pick('medium');
  return pick('low');
}

// SUPER POWERS — dados da tarefa atual vindos do app (números limitados aqui).
function parseSuperpowers(v) {
  if (!v || typeof v !== 'object') return null;
  const task = parseInt(v.task, 10);
  if (!(task >= 1 && task <= 6)) return null;
  const num = function (x, hi) { x = Math.floor(Number(x) || 0); return Math.min(Math.max(x, 0), hi); };
  return {
    task: task,
    title: String(v.title || '').slice(0, 80),
    min: num(v.min, 50000), max: num(v.max, 50000), used: num(v.used, 200000),
    note: String(v.note || '').slice(0, 600)
  };
}

function buildSuperpowersReminder(sp) {
  return 'SUPER POWERS (modo max): você está na TAREFA ' + sp.task + '/6' + (sp.title ? ' — ' + sp.title : '') + '. ' +
    (sp.max
      ? 'Pensamento desta tarefa: mínimo ' + sp.min + ' tokens, máximo ' + sp.max + ' tokens; já usou ' + sp.used +
        ' (faltam ' + Math.max(0, sp.min - sp.used) + ' para o mínimo). Pense profundamente; finalizar antes do mínimo faz a tarefa falhar e recomeçar do zero. '
      : 'Esta tarefa não tem mínimo nem máximo de pensamento: vá até terminar, sem fugir do tema dela. ') +
    (sp.note ? 'Aviso: ' + sp.note + ' ' : '') +
    'Faça SÓ o que é desta tarefa e, ao terminar, chame finalize_tarefa com numero ' + sp.task + '. Ferramentas normais podem ser usadas dentro da tarefa.';
}

// O Nemotron aceita apenas none | low | high em reasoning_effort.
// A conversão explícita impede que o nível interno "medium" gere erro 400.
function reasoningParams(decision) {
  const level = decision && decision.level;
  const effort = level === 'none' ? 'none' : level === 'low' ? 'low' : 'high';
  return { reasoning_effort: effort };
}

// Pedidos de CRIAR/REDESENHAR interface: jogo, site, app, tela, design.
const CRAFT_RE = /(\b(cri|fa[cz]|faca|monta|gera|desenvolv|construi|program|redesenh|melhor|deix)\w*\b.{0,60}\b(jogo|game|site|pagina|landing|portfolio|app|aplicativo|sistema|dashboard|painel|tela|interface|layout|design|visual|loja|calculadora|formulario|menu|quadro|kanban|agenda|calendario|lista de|to-?do|tarefas|planilha|editor|quiz|timer|cronometro|relogio|player|galeria|chat|ferramenta|gerador|conversor|controle)|\b(design|visual|layout|interface|ui)\b.{0,30}\b(melhor|bonit|feio|profissional|moderno))/;

function buildCraftReminder(lang, history) {
  const t = normalizeText(lastMessageInfo(history).text || '');
  if (!CRAFT_RE.test(t)) return '';
  if (lang === 'en-US') {
    return 'CRAFT LESSON (this is a create/redesign request): before writing code, call consultar_apostila with the matching chapters (e.g. "jogo, cores", "site, design", "dashboard, componentes") if you have not read them in this chat. ' +
      'Then: pick a concrete theme and a palette with roles (bg/surface/text/muted/accent) — never default to generic neon/purple gradients; build every state (menu, empty, loading, error, game over); mobile + touch + keyboard; real content, no lorem ipsum; game juice (particles, smooth movement, sound, high score). Test with test_html_sandbox (it clicks and presses keys; a frozen-canvas warning or an error is a bug: fix and test again) and run the checklist before answering. In the final answer, say in 2-4 lines the visual chosen, the main parts and how to use it. Describe only what exists in the code.';
  }
  return 'AULA DE CRIAÇÃO (este pedido é de criar/redesenhar): antes de escrever código, chame consultar_apostila com os capítulos certos (ex.: "jogo, cores", "site, design", "dashboard, componentes") se ainda não leu nesta conversa. ' +
    'Depois: escolha um tema concreto e uma paleta com papéis (bg/surface/text/muted/accent) — nunca o neon/roxo genérico por padrão; faça todos os estados (menu, vazio, carregando, erro, fim de jogo); celular + toque + teclado; conteúdo real, sem lorem ipsum; em jogo, capricho (partículas, movimento suave, som, recorde). Teste com test_html_sandbox (ele clica e aperta teclas; aviso de canvas parado ou erro = bug, corrija e teste de novo) e passe o checklist antes de responder. Na resposta final, diga em 2 a 4 linhas o visual escolhido, as partes principais e como usar. Descreva só o que existe no código.';
}

function buildThinkingReminder(lang, decision) {
  const code = !!(decision && decision.code);
  if (lang === 'en-US') {
    if (code) {
      return 'CODE REASONING (follow now): think like a senior engineer before acting. ' +
        '(1) Understand: what exactly must change and what "done" looks like. ' +
        '(2) Investigate: read the real code involved (grep/sed -n), not memory; find where it is defined, who calls it and what it depends on. ' +
        '(3) Root cause: for bugs, explain to yourself WHY it fails before touching anything; fix the cause, not the symptom. ' +
        '(4) Plan: list every place that must change together (functions, CSS, HTML, callers, names) and the edge cases (empty, null, mobile, first run). ' +
        '(5) Execute in one coherent pass (tatoEOF for several edits). ' +
        '(6) Verify: check the edit result, run/test when possible (test_html_sandbox, execute_code) and fix what the result shows. ' +
        'For a reported interaction bug (drag, click, typing): REPRODUCE it first with test_html_sandbox + passos (count/read before and after), fix it, then run the SAME passos again to prove it changed. ' +
        'Do not stop at a partial or "should work" solution, and do not reopen decisions without a new fact.';
    }
    return 'REASONING POLICY (follow now): think as much as the task needs, then produce. Pick one approach and execute it; ' +
      'do not reopen decisions already made or alternate between equivalent options. For simple requests answer directly.';
  }
  if (code) {
    return 'RACIOCÍNIO DE CÓDIGO (siga agora): pense como um engenheiro sênior antes de agir. ' +
      '(1) Entenda: o que exatamente precisa mudar e como fica "pronto". ' +
      '(2) Investigue: leia o código real envolvido (grep/sed -n), não a memória; ache onde está definido, quem chama e do que depende. ' +
      '(3) Causa: em bug, explique pra si mesmo POR QUE falha antes de mexer; corrija a causa, não o sintoma. ' +
      '(4) Planeje: liste tudo que precisa mudar junto (funções, CSS, HTML, chamadas, nomes) e os casos de borda (vazio, null, celular, primeira execução). ' +
      '(5) Execute numa passada coerente (tatoEOF pra várias edições). ' +
      '(6) Confira: veja o resultado da edição, rode/teste quando der (test_html_sandbox, execute_code) e corrija o que aparecer. ' +
      'Bug de interação relatado (arrastar, clicar, digitar): REPRODUZA antes com test_html_sandbox + passos (contar/ler antes e depois), corrija, e rode os MESMOS passos de novo para provar que mudou. ' +
      'Não pare numa solução parcial ou que "deve funcionar", e não reabra decisões sem um fato novo.';
  }
  return 'POLÍTICA DE RACIOCÍNIO (siga agora): pense o quanto a tarefa pede e depois produza. Escolha uma abordagem e execute; ' +
    'não reabra decisões já tomadas nem alterne entre opções equivalentes. Em pedidos simples, responda direto.';
}


// ============================================================
// EXPRESS
// ============================================================

const app = express();

app.use(express.json({ limit: '35mb' }));

app.use(function (req, res, next) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});


// ============================================================
// HEALTH
// ============================================================

app.get('/health', function (req, res) {
  res.status(200).send('ok');
});


// ============================================================
// CHAT
// ============================================================

app.post('/', async function (req, res) {

  const NVIDIA_API_KEY = process.env.NVIDIA_API_KEY;

  if (!NVIDIA_API_KEY) {
    return res.status(500).json({ ok: false, error: 'NVIDIA_API_KEY não configurada nas variáveis de ambiente.' });
  }

  const body = req.body;

  const history = limitHistoryImages(
    attachSeparateImages(normalizeHistory(body && body.messages), body && body.images)
  );

  if (!history.length) {
    return res.status(400).json({ ok: false, error: 'Nenhuma mensagem enviada.' });
  }

  const tools = Array.isArray(body && body.tools) ? body.tools : undefined;

  const hasGithubTool = Array.isArray(tools) && tools.some(function (tool) {
    return tool && tool.function && tool.function.name === 'github';
  });

  const explicitGithubRequest = isExplicitGithubRequest(history);

  if (explicitGithubRequest) {
    console.log('Pedido explícito de GitHub detectado — ferramenta:', hasGithubTool ? 'FORÇADA' : 'INDISPONÍVEL NO REQUEST');
  }

  const lang = body && body.lang === 'en-US' ? 'en-US' : 'pt-BR';

  // Este worker é o backend do Tato 4.1.
  const modelMode = 'tato-4.1';
  const imageContext = normalizeImageContext(body, tools);

  // Modo Construtor: só carrega o prompt grande quando o pedido é de construção.
  const builderMode = !!BUILDER_PROMPT && isBuildRequest(history);
  if (builderMode) console.log('[Tato 4.1] Modo Construtor ATIVO nesta resposta');

  let thinkDecision = decideThinking(history, builderMode);

  // SUPER POWERS: skill ativa = modo max sempre. O teto de pensamento desta
  // requisição é o máximo da tarefa atual menos o que ela já usou.
  const sp = parseSuperpowers(body && body.superpowers);
  if (sp) {
    const L = THINK_LEVELS.max;
    const left = sp.max ? Math.max(1500, sp.max - sp.used) : Math.max(L.budget, 70000);
    thinkDecision = { level: 'max', effort: L.effort, budgetTokens: left, maxOut: L.maxOut };
    console.log('[Tato 4.1] Super Powers — tarefa', sp.task, '| usados', sp.used, '| teto restante', left);
  }
  // O parser monitora o raciocínio separado; no nível none, a API não deve emitir tokens de raciocínio.
  const reasoningEnabled = true;
  const thinkBudgetTokens = thinkDecision.budgetTokens;
  let thinkingCutDone = false;
  console.log('[Tato 4.1] raciocínio:', thinkDecision.level, '| pensamento:', thinkDecision.effort, '| teto:', thinkBudgetTokens, 'tokens');

  const reminders = [
    FILE_REMINDER,
    buildDateReminder(lang),
    buildLangReminder(lang),
    buildImageReminder(lang, imageContext, tools),
    buildThinkingReminder(lang, thinkDecision),
    buildCraftReminder(lang, history),
    sp ? buildSuperpowersReminder(sp) : '',
    builderMode
      ? 'LEMBRETE DO MODO CONSTRUTOR: siga o system prompt do Modo Construtor. Verificações (Node.js, ' +
        'test_html_sandbox) são opcionais: use quando ajudarem, sem travar a entrega.'
      : '',
    explicitGithubRequest && hasGithubTool
      ? 'GITHUB TOOL OVERRIDE: o pedido atual do usuário menciona explicitamente GitHub. ' +
        'É OBRIGATÓRIO chamar a ferramenta github nesta resposta antes de responder. ' +
        'Não responda apenas de memória e não substitua a chamada por web_search. ' +
        'Use a operação do GitHub mais adequada ao pedido atual. ' +
        'Depois de receber o resultado da ferramenta, responda normalmente.'
      : ''
  ];

  const payload = {
    model: MODEL,
    messages: buildMessages(
      buildSystemPrompt(lang, imageContext) + (builderMode ? '\n\n' + BUILDER_PROMPT : ''),
      history,
      reminders
    ),
    // Limite máximo de saída: 320K tokens (com fallback automático se o
    // endpoint recusar). O corpo JSON aceita até 35 MB para mensagens
    // multimodais com imagens Base64 e histórico textual.
    max_tokens: thinkDecision.maxOut || MAX_TOKENS_STANDARD,
    temperature: TEMPERATURE,
    top_p: TOP_P,
    // Nível de raciocínio aceito pelo Nemotron Super VL.
    ...reasoningParams(thinkDecision),
    stream: true
  };

  if (tools && tools.length) {
    payload.tools = tools;
    // Em pedido explícito de GitHub, a API é instruída a chamar a função
    // diretamente. Isso evita depender apenas da decisão do modelo.
    payload.tool_choice = explicitGithubRequest && hasGithubTool
      ? { type: 'function', function: { name: 'github' } }
      : 'auto';
  }


  // ==========================================================
  // RETRIES (nível transporte: 429/502/503 vindos da NVIDIA antes
  // mesmo de começar a receber qualquer byte do stream)
  // ==========================================================

  const MAX_RETRIES = 3;
  const RETRYABLE_STATUS = new Set([429, 502, 503]);

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  // Se a NVIDIA recusar o max_tokens (400 falando de max_tokens/contexto),
  // reduz pro próximo degrau de MAX_TOKENS_FALLBACK e tenta de novo.
  function maybeLowerMaxTokens(status, text) {
    if (status !== 400 && status !== 422) return false;
    if (!/max_tokens|max_completion|maximum|context|too large|exceed/i.test(text || '')) return false;
    const next = MAX_TOKENS_FALLBACK.find(function (v) { return v < payload.max_tokens; });
    if (!next) return false;
    console.warn('[Tato 4.1] max_tokens', payload.max_tokens, 'recusado pela NVIDIA — tentando com', next);
    payload.max_tokens = next;
    return true;
  }

  // Extraído pra função porque pode ser chamado mais de uma vez:
  // uma vez antes de abrir o SSE pro cliente, e de novo (silenciosamente)
  // se uma tentativa terminar em "resposta vazia" ou estourar o orçamento
  // de raciocínio.
  async function requestUpstreamWithRetry() {
    let upstream;
    let lastErrStatus = null;
    let lastErrText = '';

    try {
      for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
        upstream = await fetch(NVIDIA_ENDPOINT, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': 'Bearer ' + NVIDIA_API_KEY,
            'Accept': 'text/event-stream'
          },
          body: JSON.stringify(payload)
        });

        if (upstream.ok && upstream.body) return { upstream };

        lastErrStatus = upstream.status;
        const isRetryable = RETRYABLE_STATUS.has(upstream.status);
        const isLastAttempt = attempt === MAX_RETRIES;

        if (!isRetryable) {
          lastErrText = await upstream.text().catch(function () { return ''; });
          if (maybeLowerMaxTokens(upstream.status, lastErrText)) { attempt--; continue; }
          break;
        }
        if (isLastAttempt) {
          lastErrText = await upstream.text().catch(function () { return ''; });
          break;
        }

        await upstream.text().catch(function () { return ''; });

        const retryAfterHeader = upstream.headers.get('retry-after');
        const retryAfterMs = retryAfterHeader ? parseFloat(retryAfterHeader) * 1000 : null;
        const backoffMs = retryAfterMs && !isNaN(retryAfterMs)
          ? retryAfterMs
          : (1000 * Math.pow(2, attempt)) + Math.floor(Math.random() * 300);

        await sleep(backoffMs);
      }
    } catch (err) {
      console.error('Erro de rede falando com a NVIDIA:', err && err.message || err);
      return { fatal: true };
    }

    console.error('Erro upstream da IA após retries — status:', lastErrStatus, 'body:', (lastErrText || '').slice(0, 300));
    return { fatal: true, status: lastErrStatus, text: lastErrText };
  }

  const T0 = Date.now();
  let firstTokenLogged = false;
  let upstream;
  {
    const first = await requestUpstreamWithRetry();
    console.log('[Tato 4.1] tempo até a NVIDIA aceitar o pedido:', Date.now() - T0, 'ms | max_tokens', payload.max_tokens);
    if (first.fatal || !first.upstream) {
      return res.status(502).json({ ok: false, error: 'Server sobrecarregado, tente novamente mais tarde.' });
    }
    upstream = first.upstream;
  }


  // ==========================================================
  // SSE
  // ==========================================================

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no'
  });

  let closed = false;
  let reader = null;

  function send(obj) {
    if (closed) return;
    try { res.write('data: ' + JSON.stringify(obj) + '\n\n'); } catch (e) { /* conexão já fechou */ }
  }

  function ping() {
    if (closed) return;
    try { res.write(': ping\n\n'); } catch (e) { /* conexão já fechou */ }
  }

  function finish() {
    if (closed) return;
    closed = true;
    clearInterval(heartbeatId);
    clearTimeout(timeoutId);
    try { res.end(); } catch (e) { /* já fechado */ }
  }

  req.on('close', function () {
    closed = true;
    if (reader) { try { reader.cancel(); } catch (e) { /* ignora */ } }
  });

  const heartbeatId = setInterval(ping, HEARTBEAT_MS);

  const timeoutId = setTimeout(function () {
    if (reader) { try { reader.cancel(); } catch (e) { /* ignora */ } }
  }, FETCH_TIMEOUT_MS);


  // ==========================================================
  // LOOP DE TENTATIVAS "SILENCIOSAS" PARA RESPOSTA VAZIA
  // ==========================================================
  //
  // O modelo pode ocasionalmente terminar um turno sem produzir NENHUM texto
  // visível (finish_reason "stop", mas content vazio e nenhum tool_call
  // novo) — tudo que ele gerou ficou só como reasoning/<think>. Para evitar
  // mostrar diretamente o erro "A IA não retornou uma resposta.", tentamos
  // novamente em silêncio antes de desistir.
  const MAX_EMPTY_RETRIES = 2;

  for (let emptyAttempt = 0; ; emptyAttempt++) {

    let budgetCut = false;
    const think = makeThinkFilter();
    const toolCallsAcc = [];
    let contentAcc = '';
    let finishReason = null;
    let sawAnyChunk = false;
    let pendingDelta = '';
    let pendingThinking = '';
    // Mantemos reasoning_content completo pras próximas rodadas quando tools estão ativas.
    let reasoningContentAcc = '';
    let flushTimer = null;

    // Orçamento de raciocínio em tokens (≈ caracteres / 4). Só corta se o
    // modelo ainda não começou a responder nem chamou ferramenta.
    function overBudget() {
      return reasoningEnabled &&
        !thinkingCutDone &&
        !contentAcc &&
        !toolCallsAcc.length &&
        Math.ceil(reasoningContentAcc.length / CHARS_PER_TOKEN) > thinkBudgetTokens;
    }

    function flushPending() {
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
      if (pendingThinking) { send({ type: 'thinking', text: pendingThinking }); pendingThinking = ''; }
      if (pendingDelta) { send({ type: 'delta', text: pendingDelta }); pendingDelta = ''; }
    }

    function scheduleFlush() {
      if (flushTimer || closed) return;
      flushTimer = setTimeout(flushPending, FLUSH_MS);
    }

    reader = upstream.body.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = '';

    try {
      outer:
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        sawAnyChunk = true;
        if (!firstTokenLogged) { firstTokenLogged = true; console.log('[Tato 4.1] primeiro dado do modelo em', Date.now() - T0, 'ms'); }
        sseBuffer += decoder.decode(value, { stream: true });
        // SSE pode chegar com LF ou CRLF.
        sseBuffer = sseBuffer.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

        let idx;
        while ((idx = sseBuffer.indexOf('\n\n')) !== -1) {
          const rawEvent = sseBuffer.slice(0, idx);
          sseBuffer = sseBuffer.slice(idx + 2);

          const line = rawEvent.split('\n').find(function (l) { return l.indexOf('data:') === 0; });
          if (!line) continue;

          const dataStr = line.slice(5).trim();
          if (!dataStr || dataStr === '[DONE]') continue;

          let evt;
          try { evt = JSON.parse(dataStr); } catch (e) { continue; }

          const choice = evt.choices && evt.choices[0];
          if (!choice) continue;

          const delta = choice.delta || {};

          // O modelo (via NVIDIA) manda o raciocínio em
          // reasoning_content ou reasoning; aceitamos as variantes.
          const reasoningPiece =
            (typeof delta.reasoning_content === 'string' && delta.reasoning_content) ||
            (typeof delta.reasoning === 'string' && delta.reasoning) ||
            (typeof delta.reasoning_text === 'string' && delta.reasoning_text) ||
            '';

          if (reasoningPiece) {
            pendingThinking += reasoningPiece;
            reasoningContentAcc += reasoningPiece;
            flushPending();
            if (overBudget()) {
              budgetCut = true;
              try { reader.cancel(); } catch (e) { /* ignora */ }
              break outer;
            }
          }

          // content (pode trazer <think>...</think> embutido)
          if (typeof delta.content === 'string' && delta.content) {
            const parts = think.feed(delta.content);

            if (parts.thinking) {
              pendingThinking += parts.thinking;
              reasoningContentAcc += parts.thinking;
              scheduleFlush();
              if (overBudget()) {
                budgetCut = true;
                flushPending();
                try { reader.cancel(); } catch (e) { /* ignora */ }
                break outer;
              }
            }

            if (parts.visible) {
              contentAcc += parts.visible;
              pendingDelta += parts.visible;
              scheduleFlush();
            }
          }

          // tool calls
          if (Array.isArray(delta.tool_calls)) {
            for (const tc of delta.tool_calls) {
              const i = typeof tc.index === 'number' ? tc.index : 0;

              if (!toolCallsAcc[i]) {
                toolCallsAcc[i] = { id: '', type: 'function', function: { name: '', arguments: '' } };
              }

              if (tc.id) toolCallsAcc[i].id = tc.id;
              if (tc.function && tc.function.name) toolCallsAcc[i].function.name += tc.function.name;

              let streamedToolDelta = false;
              if (tc.function && typeof tc.function.arguments === 'string') {
                toolCallsAcc[i].function.arguments += tc.function.arguments;
                streamedToolDelta = true;
              }
              if (tc.function && tc.function.name) streamedToolDelta = true;

              if (streamedToolDelta) {
                send({
                  type: 'tool_delta',
                  index: i,
                  id: tc.id || toolCallsAcc[i].id || '',
                  name: tc.function && tc.function.name ? tc.function.name : toolCallsAcc[i].function.name,
                  arguments: tc.function && typeof tc.function.arguments === 'string' ? tc.function.arguments : ''
                });
              }
            }
          }

          if (choice.finish_reason) finishReason = choice.finish_reason;
        }
      }
    } catch (err) {
      flushPending();
      send({ type: 'error', error: 'Conexão com a IA caiu no meio do streaming: ' + (err && err.message || err) });
      finish();
      return;
    }


    if (budgetCut) {
      thinkingCutDone = true;
      flushPending();
      console.warn('[Tato 4.1] Orçamento de raciocínio estourado (~' + Math.ceil(reasoningContentAcc.length / CHARS_PER_TOKEN) + ' de ' + thinkBudgetTokens + ' tokens) — refazendo sem raciocínio.');
      payload.reasoning_effort = 'low'; // refaz no mínimo
      // Vai como mensagem de usuário (o template do modelo só aceita
      // system no começo da conversa).
      // Leva junto o raciocínio já feito: a resposta refeita parte dele, sem pensar de novo.
      // Limite de ~60 mil caracteres (≈15K tokens): mantém o começo (plano) e o fim (conclusões).
      const MAX_KEEP = 60000;
      const prevThought = reasoningContentAcc.length > MAX_KEEP
        ? reasoningContentAcc.slice(0, 15000) + '\n[...trecho do meio omitido...]\n' + reasoningContentAcc.slice(-(MAX_KEEP - 15000))
        : reasoningContentAcc;
      payload.messages.push({
        role: 'user',
        content: lang === 'en-US'
          ? '[System instruction] You have already reflected enough. Below is the reasoning you already did for the request above. ' +
            'Treat it as your own plan: keep its decisions and conclusions, do not start over and do not re-deliberate. ' +
            'Act now, directly: call the needed tool or write the final answer, following this reasoning.\n\n<previous_reasoning>\n' +
            prevThought + '\n</previous_reasoning>'
          : '[Instrução do sistema] Você já refletiu o suficiente. Abaixo está o raciocínio que você já fez para o pedido acima. ' +
            'Trate-o como o seu próprio plano: mantenha as decisões e conclusões dele, não recomece e não delibere de novo. ' +
            'Aja agora, direto: chame a ferramenta necessária ou escreva a resposta final seguindo esse raciocínio.\n\n<raciocinio_anterior>\n' +
            prevThought + '\n</raciocinio_anterior>'
      });
      const cutRetry = await requestUpstreamWithRetry();
      if (cutRetry.fatal || !cutRetry.upstream) {
        send({ type: 'error', error: 'Server sobrecarregado, tente novamente mais tarde.' });
        finish();
        return;
      }
      upstream = cutRetry.upstream;
      emptyAttempt--; // não gasta uma das tentativas de "resposta vazia"
      continue;
    }


    // Processa qualquer texto final que o decoder ainda tenha mantido no buffer.
    const decoderRemainder = decoder.decode();
    if (decoderRemainder) {
      sseBuffer += decoderRemainder.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    }

    const leftover = think.flushRemainder();
    if (leftover.visible) {
      contentAcc += leftover.visible;
      pendingDelta += leftover.visible;
    }
    if (leftover.thinking) {
      pendingThinking += leftover.thinking;
      reasoningContentAcc += leftover.thinking;
    }

    flushPending();


    if (!sawAnyChunk) {
      if (emptyAttempt < MAX_EMPTY_RETRIES) {
        console.warn('[Tato 4.1] Stream vazio (tentativa ' + (emptyAttempt + 1) + '/' + (MAX_EMPTY_RETRIES + 1) + '), tentando de novo silenciosamente.');
        const retryResult = await requestUpstreamWithRetry();
        if (retryResult.fatal || !retryResult.upstream) {
          send({ type: 'error', error: 'A IA não retornou nenhum dado (stream vazio).' });
          finish();
          return;
        }
        upstream = retryResult.upstream;
        continue;
      }

      send({ type: 'error', error: 'A IA não retornou nenhum dado (stream vazio).' });
      finish();
      return;
    }


    // ==========================================================
    // DEDUPE TOOL CALLS
    // ==========================================================

    function dedupeToolCalls(calls) {
      const seen = new Set();
      const out = [];
      for (const tc of calls) {
        const key = (tc.function && tc.function.name || '') + '\u0000' + (tc.function && tc.function.arguments || '');
        if (seen.has(key)) continue;
        seen.add(key);
        if (!tc.id) tc.id = 'call_' + Math.random().toString(36).slice(2, 12);
        out.push(tc);
      }
      return out;
    }

    const cleanToolCalls = dedupeToolCalls(
      toolCallsAcc.filter(function (tc) { return tc && tc.function && tc.function.name; })
    );

    if (cleanToolCalls.length) {
      send({
        type: 'done',
        message: {
          role: 'assistant',
          content: contentAcc || null,
          ...(reasoningContentAcc ? { reasoning_content: reasoningContentAcc } : {}),
          tool_calls: cleanToolCalls
        },
        limitReached: false
      });
      finish();
      return;
    }


    // ==========================================================
    // RESPOSTA NORMAL
    // ==========================================================

    let reply = contentAcc.trim();

    if (!reply) {
      // Resposta veio vazia (só reasoning, sem texto visível e sem
      // tool_calls). Se não foi por ter batido o limite de tokens e ainda
      // sobrarem tentativas, tenta de novo em silêncio.
      if (finishReason !== 'length' && emptyAttempt < MAX_EMPTY_RETRIES) {
        console.warn('[Tato 4.1] Resposta final vazia (tentativa ' + (emptyAttempt + 1) + '/' + (MAX_EMPTY_RETRIES + 1) + '), tentando de novo silenciosamente. finishReason=' + finishReason);
        const retryResult = await requestUpstreamWithRetry();
        if (retryResult.fatal || !retryResult.upstream) {
          send({ type: 'error', error: 'A IA não retornou uma resposta.' });
          finish();
          return;
        }
        upstream = retryResult.upstream;
        continue;
      }

      const reason = finishReason === 'length'
        ? 'A IA gastou todo o limite de tokens pensando e não sobrou espaço para a resposta visível. ' +
          'O limite atual de saída do Tato 4.1 é ' + payload.max_tokens + ' tokens.'
        : 'A IA não retornou uma resposta.';

      send({ type: 'error', error: reason });
      finish();
      return;
    }

    let limitReached = false;

    if (finishReason === 'length') {
      const trimmed = trimToSafeBoundary(reply);
      if (trimmed) reply = trimmed;
      limitReached = true;
    }

    console.log('[Tato 4.1] resposta completa em', Date.now() - T0, 'ms | raciocínio ~' + Math.ceil(reasoningContentAcc.length / CHARS_PER_TOKEN) + ' tokens | nível', thinkDecision.level);
    send({
      type: 'done',
      message: {
        role: 'assistant',
        content: reply,
        ...(reasoningContentAcc ? { reasoning_content: reasoningContentAcc } : {})
      },
      limitReached: limitReached,
      modelMode: modelMode,
      reasoningCheckpoint: false
    });

    finish();
    return;
  }
});


// ============================================================
// SUPABASE (usado pelo /skill-fetch)
// ============================================================

const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';

async function sbRpc(fn, args) {
  const r = await fetch(SUPABASE_URL + '/rest/v1/rpc/' + fn, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      ...(SUPABASE_SERVICE_ROLE_KEY.startsWith('sb_') ? {} : { Authorization: 'Bearer ' + SUPABASE_SERVICE_ROLE_KEY })
    },
    body: JSON.stringify(args || {})
  });
  const txt = await r.text();
  if (!r.ok) throw new Error('supabase ' + fn + ' ' + r.status + ': ' + txt.slice(0, 300));
  return txt ? JSON.parse(txt) : null;
}

const BROWSER_UA = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36 TatoIA/1.0';

// ============================================================
// SKILLS — PROXY DE API (ferramenta skill_http do app)
// ============================================================
// Uma skill só acessa os domínios que ela mesma declarou (lidos do banco,
// nunca do pedido). Só https, sem IPs internos, com timeout e limite de tamanho.
const SKILL_RATE = new Map();
function skillRateOk(ip) {
  const now = Date.now();
  const arr = (SKILL_RATE.get(ip) || []).filter(t => now - t < 60000);
  if (arr.length >= 60) { SKILL_RATE.set(ip, arr); return false; }
  arr.push(now); SKILL_RATE.set(ip, arr);
  if (SKILL_RATE.size > 5000) SKILL_RATE.clear();
  return true;
}
function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const x = ip.toLowerCase();
  return x === '::1' || x === '::' || x.startsWith('fc') || x.startsWith('fd') || x.startsWith('fe80') ||
    (x.startsWith('::ffff:') && isPrivateIp(x.slice(7)));
}
const SKILL_BLOCKED_HEADERS = /^(host|cookie|connection|content-length|transfer-encoding|x-forwarded-.*|forwarded)$/i;

app.post('/skill-fetch', async function (req, res) {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  if (!skillRateOk(ip)) return res.status(429).json({ ok: false, error: 'Muitas chamadas de skill em pouco tempo. Espere um minuto.' });
  const b = req.body || {};
  const id = String(b.skill_id || '');
  if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ ok: false, error: 'skill_id inválido' });
  let target;
  try { target = new URL(String(b.url || '')); } catch (e) { return res.status(400).json({ ok: false, error: 'URL inválida' }); }
  if (target.protocol !== 'https:') return res.status(400).json({ ok: false, error: 'Só URLs https:// são permitidas.' });
  if (target.username || target.password || (target.port && target.port !== '443')) return res.status(400).json({ ok: false, error: 'URL não permitida.' });
  const method = String(b.method || 'GET').toUpperCase();
  if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return res.status(400).json({ ok: false, error: 'Método não permitido.' });
  let domains;
  try { domains = await sbRpc('tato_skill_domains', { p_id: id }); } catch (e) {
    console.error('[skill-fetch]', e && e.message); return res.status(500).json({ ok: false, error: 'Não consegui ler a skill.' });
  }
  const host = target.hostname.toLowerCase();
  if (!Array.isArray(domains) || !domains.some(d => host === d || host.endsWith('.' + d))) {
    return res.status(403).json({ ok: false, error: 'Esta skill não tem permissão para acessar ' + host + '.' });
  }
  try {
    const addrs = await lookup(host, { all: true });
    if (!addrs.length || addrs.some(a => isPrivateIp(a.address))) return res.status(403).json({ ok: false, error: 'Endereço não permitido.' });
  } catch (e) { console.error('[skill-fetch] dns', host, e && e.code); return res.status(502).json({ ok: false, error: 'Domínio não encontrado: ' + host + ' (' + (e && e.code) + ')' }); }
  const headers = {};
  if (b.headers && typeof b.headers === 'object') {
    for (const [k, v] of Object.entries(b.headers).slice(0, 20)) {
      if (!SKILL_BLOCKED_HEADERS.test(k) && /^[A-Za-z0-9-]{1,60}$/.test(k)) headers[k] = String(v).slice(0, 2000);
    }
  }
  let body;
  if (b.body != null && method !== 'GET') {
    body = typeof b.body === 'string' ? b.body : JSON.stringify(b.body);
    if (body.length > 100000) return res.status(400).json({ ok: false, error: 'Corpo grande demais.' });
    if (!Object.keys(headers).some(k => /^content-type$/i.test(k))) headers['Content-Type'] = 'application/json';
  }
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 15000);
  try {
    if (!Object.keys(headers).some(k => /^user-agent$/i.test(k))) headers['User-Agent'] = BROWSER_UA;
    if (!Object.keys(headers).some(k => /^accept$/i.test(k))) headers['Accept'] = 'application/json, text/plain, */*';
    const r = await fetch(target.href, { method, headers, body, redirect: 'manual', signal: ctl.signal });
    if (r.status >= 300 && r.status < 400) return res.json({ ok: true, status: r.status, body: 'Redirecionamento bloqueado para ' + (r.headers.get('location') || '?') });
    const reader = r.body ? r.body.getReader() : null;
    const chunks = []; let size = 0, cut = false;
    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > 300000) { cut = true; try { reader.cancel(); } catch (e) {} break; }
        chunks.push(value);
      }
    }
    const text = Buffer.concat(chunks.map(c => Buffer.from(c))).toString('utf8');
    return res.json({ ok: true, status: r.status, content_type: r.headers.get('content-type') || '', body: text.slice(0, 60000), truncated: cut || text.length > 60000 });
  } catch (e) {
    console.error('[skill-fetch] falha', host, e && (e.cause && e.cause.code || e.message));
    return res.status(502).json({ ok: false, error: e && e.name === 'AbortError' ? 'A API demorou mais de 15 segundos.' : 'Falha ao acessar a API (' + (e && (e.cause && e.cause.code || e.message) || 'erro') + ').' });
  } finally { clearTimeout(t); }
});


// ============================================================
// START
// ============================================================

const PORT = Number(process.env.PORT) || 10000;
const HOST = '0.0.0.0';

// Render fica na frente do Node com um proxy HTTP.
// Mantemos conexões longas para o streaming SSE da IA.
const httpServer = app.listen(PORT, HOST, function () {
  console.log('Tato server rodando em http://' + HOST + ':' + PORT + ' — modelo ' + MODEL);
});

// Evita que o próprio Node encerre conexões longas antes do streaming terminar.
httpServer.keepAliveTimeout = 120000;
httpServer.headersTimeout = 125000;
httpServer.requestTimeout = 0;
httpServer.timeout = 0;

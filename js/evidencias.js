const fs = require("fs");
const path = require("path");

const EVIDENCIAS_PATH = path.join(__dirname, "../data/evidencias.json");
const UPLOADS_DIR = path.join(__dirname, "../uploads");

function formatarHorarioSP(data = new Date()) {
  return data.toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" });
}

function garantirPastaDados() {
  const dir = path.dirname(EVIDENCIAS_PATH);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function carregarEvidencias() {
  try {
    if (!fs.existsSync(EVIDENCIAS_PATH)) {
      return [];
    }
    const conteudo = fs.readFileSync(EVIDENCIAS_PATH, "utf8").trim();
    if (!conteudo) {
      return [];
    }
    const dados = JSON.parse(conteudo);
    return Array.isArray(dados) ? dados : [];
  } catch (error) {
    console.error("Erro ao ler data/evidencias.json:", error?.message || error);
    return [];
  }
}

function gravarEvidencias(lista) {
  garantirPastaDados();
  const tempPath = `${EVIDENCIAS_PATH}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(lista, null, 2), "utf8");
  fs.renameSync(tempPath, EVIDENCIAS_PATH);
}

function normalizarCaminhoRelativo(filePath) {
  if (!filePath) return "";
  const rootDir = path.join(__dirname, "..");
  const rel = path.relative(rootDir, filePath);
  return rel.replace(/\\/g, "/");
}

function salvarEvidencia(dados) {
  const lista = carregarEvidencias();
  const maiorNumero = lista.reduce((max, item) => {
    const n = Number(item?.numero);
    return Number.isFinite(n) && n > max ? n : max;
  }, 0);

  const agora = new Date();
  const criadoPor =
    typeof dados.criadoPor === "string" && dados.criadoPor.trim()
      ? dados.criadoPor.trim()
      : null;
  const responsavel = criadoPor
    ? criadoPor.replace("@s.whatsapp.net", "").replace("@lid", "")
    : "Não informado";

  const registro = {
    numero: maiorNumero + 1,
    tipo: "evidencia",
    codigoVenda: dados.codigoVenda || "Não informado",
    produto: dados.produto || "Não informado",
    valor: dados.valor ?? null,
    comprador: dados.comprador || "Não informado",
    vendedor: dados.vendedor || "Não informado",
    origemPagina: dados.origemPagina || "Carteira — Enviar fotos/vídeos",
    grupoId: dados.grupoId || null,
    grupoNome: dados.grupoNome || "Não identificado",
    criadoPor,
    responsavel,
    arquivo: normalizarCaminhoRelativo(dados.filePath),
    nomeArquivo: dados.nomeArquivo || (dados.filePath ? path.basename(dados.filePath) : ""),
    nomeOriginal: dados.nomeOriginal || "",
    mimeType: dados.mimeType || "application/octet-stream",
    tamanhoBytes: Number.isFinite(dados.tamanhoBytes) ? dados.tamanhoBytes : 0,
    horarioSP: dados.horarioSP || formatarHorarioSP(agora),
    criadoEm: agora.toISOString(),
    enviadoWhatsApp: Boolean(dados.enviadoWhatsApp),
  };

  lista.push(registro);
  gravarEvidencias(lista);
  return registro;
}

function atualizarStatusEnvioEvidencia(numero, enviadoWhatsApp) {
  const lista = carregarEvidencias();
  const item = lista.find((entry) => Number(entry?.numero) === Number(numero));
  if (!item) return null;

  item.enviadoWhatsApp = Boolean(enviadoWhatsApp);
  item.atualizadoEm = new Date().toISOString();
  gravarEvidencias(lista);
  return item;
}

function buscarEvidenciaPorNumero(numero) {
  const alvo = Number(numero);
  if (!Number.isInteger(alvo) || alvo <= 0) return null;
  const lista = carregarEvidencias();
  return lista.find((item) => Number(item?.numero) === alvo) || null;
}

function resolverCaminhoArquivoEvidencia(evidencia) {
  if (!evidencia || typeof evidencia.arquivo !== "string" || !evidencia.arquivo.trim()) {
    return null;
  }
  const rootDir = path.join(__dirname, "..");
  const absoluto = path.resolve(rootDir, evidencia.arquivo);
  const uploadsResolvido = path.resolve(UPLOADS_DIR);
  if (!absoluto.startsWith(uploadsResolvido + path.sep)) {
    return null;
  }
  return absoluto;
}

function filtrarEvidenciasPorGrupo(lista, termo) {
  const busca = String(termo || "").trim().toLowerCase();
  if (!busca) return lista;
  return lista.filter((item) => {
    const nome = String(item?.grupoNome || "").toLowerCase();
    const id = String(item?.grupoId || "").toLowerCase();
    const codigo = String(item?.codigoVenda || "").toLowerCase();
    const produto = String(item?.produto || "").toLowerCase();
    return (
      nome.includes(busca) ||
      id.includes(busca) ||
      codigo.includes(busca) ||
      produto.includes(busca)
    );
  });
}

module.exports = {
  EVIDENCIAS_PATH,
  formatarHorarioSP,
  carregarEvidencias,
  salvarEvidencia,
  atualizarStatusEnvioEvidencia,
  buscarEvidenciaPorNumero,
  resolverCaminhoArquivoEvidencia,
  filtrarEvidenciasPorGrupo,
};

const fs = require("fs");
const path = require("path");

const MANUTENCAO_PATH = path.join(__dirname, "../data/manutencao.json");

const ESTADO_PADRAO = {
  ativo: false,
  motivo: "",
  ativadoPor: null,
  ativadoEm: null,
  desativadoEm: null,
};

function formatarHorarioSP(data = new Date()) {
  return data.toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" });
}

function garantirPastaDados() {
  const dir = path.dirname(MANUTENCAO_PATH);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function lerEstadoManutencao() {
  try {
    if (!fs.existsSync(MANUTENCAO_PATH)) {
      return { ...ESTADO_PADRAO };
    }
    const conteudo = fs.readFileSync(MANUTENCAO_PATH, "utf8").trim();
    if (!conteudo) {
      return { ...ESTADO_PADRAO };
    }
    const dados = JSON.parse(conteudo);
    return {
      ...ESTADO_PADRAO,
      ...dados,
      ativo: Boolean(dados?.ativo),
      motivo: typeof dados?.motivo === "string" ? dados.motivo : "",
    };
  } catch (error) {
    console.error("Erro ao ler data/manutencao.json:", error?.message || error);
    return { ...ESTADO_PADRAO };
  }
}

function gravarEstadoManutencao(estado) {
  garantirPastaDados();
  const tempPath = `${MANUTENCAO_PATH}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(estado, null, 2), "utf8");
  fs.renameSync(tempPath, MANUTENCAO_PATH);
  return estado;
}

function ativarManutencao({ motivo = "", ativadoPor = null } = {}) {
  const anterior = lerEstadoManutencao();
  const novoEstado = {
    ...anterior,
    ativo: true,
    motivo: String(motivo || "").trim(),
    ativadoPor: ativadoPor || null,
    ativadoEm: formatarHorarioSP(),
    desativadoEm: null,
  };
  return gravarEstadoManutencao(novoEstado);
}

function desativarManutencao() {
  const anterior = lerEstadoManutencao();
  const novoEstado = {
    ...anterior,
    ativo: false,
    motivo: "",
    desativadoEm: formatarHorarioSP(),
  };
  return gravarEstadoManutencao(novoEstado);
}

module.exports = {
  MANUTENCAO_PATH,
  lerEstadoManutencao,
  ativarManutencao,
  desativarManutencao,
};
